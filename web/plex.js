const PLEX_TV = 'https://plex.tv/api/v2';
const KEY_CLIENT = 'watchnight.plex.clientId';
const KEY_TOKEN = 'watchnight.plex.token';
const KEY_USER = 'watchnight.plex.user';

export function getClientId() {
  let id = localStorage.getItem(KEY_CLIENT);
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(KEY_CLIENT, id);
  }
  return id;
}

export function getStoredAuth() {
  const token = localStorage.getItem(KEY_TOKEN) || '';
  let user = null;
  try { user = JSON.parse(localStorage.getItem(KEY_USER) || 'null'); } catch {}
  return { token, user };
}

export function signOutPlex() {
  localStorage.removeItem(KEY_TOKEN);
  localStorage.removeItem(KEY_USER);
}

function plexTvHeaders(token = '') {
  return {
    Accept: 'application/json',
    'X-Plex-Product': 'Watch Night',
    'X-Plex-Version': '1.0.0',
    'X-Plex-Client-Identifier': getClientId(),
    ...(token ? { 'X-Plex-Token': token } : {}),
  };
}

export async function signInWithPlex() {
  const clientId = getClientId();
  const pinRes = await fetch(`${PLEX_TV}/pins?strong=true`, { method: 'POST', headers: plexTvHeaders() });
  if (!pinRes.ok) throw new Error('Could not start Plex sign-in.');
  const pin = await pinRes.json();
  const authUrl = `https://app.plex.tv/auth#?clientID=${encodeURIComponent(clientId)}&code=${encodeURIComponent(pin.code)}&context%5Bdevice%5D%5Bproduct%5D=Watch%20Night`;
  const popup = window.open(authUrl, 'watchnight-plex-auth', 'width=520,height=680');
  const deadline = Date.now() + 180_000;
  let authToken = '';
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 1500));
    const check = await fetch(`${PLEX_TV}/pins/${pin.id}?code=${encodeURIComponent(pin.code)}`, { headers: plexTvHeaders() });
    if (check.ok) {
      const data = await check.json();
      if (data.authToken) { authToken = data.authToken; break; }
    }
    if (popup && popup.closed) break;
  }
  if (!authToken) throw new Error('Plex sign-in was cancelled.');
  try { popup?.close(); } catch {}
  const userRes = await fetch(`${PLEX_TV}/user`, { headers: plexTvHeaders(authToken) });
  if (!userRes.ok) throw new Error('Could not load Plex account.');
  const raw = await userRes.json();
  const user = { id: String(raw.id || ''), name: raw.friendlyName || raw.username || raw.title || 'Viewer', thumb: raw.thumb || '' };
  localStorage.setItem(KEY_TOKEN, authToken);
  localStorage.setItem(KEY_USER, JSON.stringify(user));
  return { token: authToken, user };
}

async function probeConnection(conn, token, timeoutMs, signal) {
  const signals = [AbortSignal.timeout(timeoutMs), signal].filter(Boolean);
  const res = await fetch(`${conn.uri}/identity?X-Plex-Token=${encodeURIComponent(token)}`, {
    headers: { Accept: 'application/json' },
    mode: 'cors',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
  });
  if (!res.ok) throw new Error('Probe failed');
  return conn;
}

async function bestConnection(resource, signal) {
  const conns = (resource.connections || []).filter(c => c.protocol === 'https' || location.protocol === 'http:');
  const local = conns.filter(c => c.local && !c.relay);
  const wan = conns.filter(c => !c.local && !c.relay);
  const relay = conns.filter(c => c.relay);
  const ac = new AbortController();
  const probeSignal = signal ? AbortSignal.any([ac.signal, signal]) : ac.signal;
  const timers = [];
  const wait = (ms, early) => new Promise(resolve => {
    const t = setTimeout(resolve, ms);
    timers.push(t);
    const done = () => { clearTimeout(t); resolve(); };
    probeSignal.addEventListener('abort', done, { once: true });
    early?.then(done, done);
  });
  const raceGroup = (list, ms) => (
    !probeSignal.aborted && list.length
      ? Promise.any(list.map(c => probeConnection(c, resource.accessToken, ms, probeSignal)))
      : Promise.reject()
  );
  const localP = raceGroup(local, 2500);
  const wanP = wait(150, localP).then(() => raceGroup(wan, 4500));
  const relayP = wait(750, Promise.allSettled([localP, wanP])).then(() => raceGroup(relay, 5000));
  try {
    return await Promise.any([localP, wanP, relayP]);
  } catch {
    return null;
  } finally {
    ac.abort();
    for (const t of timers) clearTimeout(t);
  }
}

export async function discoverServers(accountToken, signal) {
  const res = await fetch(`${PLEX_TV}/resources?includeHttps=1&includeRelay=1`, { headers: plexTvHeaders(accountToken), signal });
  if (!res.ok) throw new Error('Could not list Plex servers.');
  const list = await res.json();
  const servers = list
    .filter(r => String(r.provides || '').includes('server') && r.accessToken)
    .sort((a, b) => Number(b.presence !== false) - Number(a.presence !== false) || Number(Boolean(b.owned)) - Number(Boolean(a.owned)));
  const found = await Promise.all(servers.map(async s => {
    const conn = await bestConnection(s, signal);
    if (!conn) return;
    return { name: s.name, machineId: s.clientIdentifier, accessToken: s.accessToken, owned: Boolean(s.owned), conn };
  }));
  return found.filter(Boolean);
}

export async function plexJson(server, path, signal) {
  const sep = path.includes('?') ? '&' : '?';
  const url = `${server.conn.uri}${path}${sep}X-Plex-Token=${encodeURIComponent(server.accessToken)}`;
  const signals = [AbortSignal.timeout(12_000), signal].filter(Boolean);
  const res = await fetch(url, {
    headers: { Accept: 'application/json' },
    mode: 'cors',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
  });
  if (!res.ok) throw new Error(`Plex ${res.status}`);
  return res.json();
}

export function thumbUrl(server, thumb, width = 200, height = 300) {
  if (!server || !thumb) return '';
  return `${server.conn.uri}/photo/:/transcode?width=${width}&height=${height}&minSize=1&url=${encodeURIComponent(thumb)}&X-Plex-Token=${encodeURIComponent(server.accessToken)}`;
}

export async function getSections(server, signal) {
  const data = await plexJson(server, '/library/sections', signal);
  return (data.MediaContainer?.Directory || []).filter(d => d.type === 'movie' || d.type === 'show');
}

export async function getMetadata(server, ratingKey, signal) {
  const data = await plexJson(server, `/library/metadata/${ratingKey}`, signal);
  return data.MediaContainer?.Metadata?.[0] || null;
}

export function extractTracks(part) {
  const streams = Array.isArray(part?.Stream) ? part.Stream : [];
  const audioTracks = streams.filter(s => Number(s.streamType) === 2).map((s, idx) => ({
    id: String(s.id),
    index: idx,
    streamIndex: Number.isInteger(s.index) ? s.index : idx,
    codec: s.codec || '',
    lang: s.languageCode || s.language || '',
    title: s.extendedDisplayTitle || s.displayTitle || s.title || s.language || `Audio ${idx + 1}`,
    channels: Number(s.channels) || 2,
    selected: Boolean(s.selected),
  }));
  const subtitleTracks = streams.filter(s => Number(s.streamType) === 3).map((s, idx) => ({
    id: String(s.id),
    index: idx,
    streamIndex: Number.isInteger(s.index) ? s.index : idx,
    codec: s.codec || '',
    lang: s.languageCode || s.language || '',
    title: s.extendedDisplayTitle || s.displayTitle || s.title || s.language || `Subtitle ${idx + 1}`,
    selected: Boolean(s.selected),
    forced: Boolean(s.forced),
  }));
  return { audioTracks, subtitleTracks };
}

function pickMedia(meta) {
  const list = Array.isArray(meta?.Media) ? meta.Media : [];
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (m?.Part?.length === 1 && m.Part[0]?.key && m.Part[0].accessible !== false) return [i, m, m.Part[0]];
  }
  const m = list[0];
  const part = m?.Part?.[0];
  return m && part?.key ? [0, m, part] : null;
}

export function buildMediaDescriptor(server, meta, addedBy) {
  const picked = pickMedia(meta);
  if (!picked) throw new Error('No playable media part found.');
  const [, media, part] = picked;
  const { audioTracks, subtitleTracks } = extractTracks(part);
  const subtitle = meta.type === 'episode'
    ? `${meta.grandparentTitle || ''} · S${String(meta.parentIndex || 0).padStart(2, '0')}E${String(meta.index || 0).padStart(2, '0')}`.replace(/^ · /, '')
    : meta.year ? String(meta.year) : '';
  const thumb = meta.type === 'episode'
    ? (meta.grandparentThumb || meta.parentThumb || meta.thumb || '')
    : (meta.thumb || meta.parentThumb || meta.grandparentThumb || '');
  return {
    guid: meta.guid || '',
    extraGuids: (meta.Guid || []).map(g => g.id).filter(Boolean),
    originMachineId: server.machineId,
    ratingKey: String(meta.ratingKey),
    partKey: part.key,
    partSize: Number(part.size) || 0,
    container: media.container || part.container || '',
    videoCodec: media.videoCodec || '',
    audioCodec: media.audioCodec || '',
    width: Number(media.width) || 0,
    height: Number(media.height) || 0,
    bitrateKbps: Number(media.bitrate) || 0,
    title: meta.title || 'Untitled',
    subtitle,
    summary: meta.summary || undefined,
    grandparentTitle: meta.grandparentTitle || undefined,
    parentTitle: meta.parentTitle || undefined,
    index: Number.isInteger(meta.index) ? meta.index : undefined,
    type: meta.type || '',
    thumb,
    year: Number(meta.year) || undefined,
    durationMs: Number(meta.duration || media.duration) || 0,
    audioTracks,
    subtitleTracks,
    addedBy,
  };
}

const EPISODE_LIST_QUERY = '?includeGuids=1&excludeElements=Role,Director,Writer,Producer,Country,Similar,Rating,UltraBlurColors,Field';

export async function getEpisodesForContainer(server, ratingKey, type, addedBy, signal, limit = 102) {
  const path = type === 'season'
    ? `/library/metadata/${ratingKey}/children${EPISODE_LIST_QUERY}`
    : `/library/metadata/${ratingKey}/allLeaves${EPISODE_LIST_QUERY}`;
  const data = await plexJson(server, path, signal);
  const rawRows = (data.MediaContainer?.Metadata || []).filter(m => m.type === 'episode');
  const rows = type === 'show' && rawRows.some(m => Number(m.parentIndex) > 0)
    ? rawRows.filter(m => Number(m.parentIndex) !== 0)
    : rawRows;
  const out = [];
  for (const row of rows) {
    if (out.length >= limit) break;
    if (!pickMedia(row)) continue;
    try {
      out.push(buildMediaDescriptor(server, row, addedBy));
    } catch {}
  }
  return out;
}

export async function getNextEpisodeDescriptor(server, currentMedia, addedBy, signal) {
  if (!server || !currentMedia || currentMedia.type !== 'episode' || !currentMedia.ratingKey) return null;
  try {
    const meta = await getMetadata(server, currentMedia.ratingKey, signal);
    const parentKey = meta?.grandparentRatingKey || meta?.parentRatingKey;
    if (!parentKey) return null;
    const path = meta.grandparentRatingKey
      ? `/library/metadata/${parentKey}/allLeaves${EPISODE_LIST_QUERY}`
      : `/library/metadata/${parentKey}/children${EPISODE_LIST_QUERY}`;
    const data = await plexJson(server, path, signal);
    const excludeSpecials = Number(meta.parentIndex) > 0;
    const rows = (data.MediaContainer?.Metadata || []).filter(
      r => r.type === 'episode' && (!excludeSpecials || Number(r.parentIndex) !== 0),
    );
    const idx = rows.findIndex(r => String(r.ratingKey) === String(currentMedia.ratingKey));
    if (idx < 0 || idx + 1 >= rows.length) return null;
    const nextRow = rows[idx + 1];
    if (!pickMedia(nextRow)) return null;
    return buildMediaDescriptor(server, nextRow, addedBy);
  } catch {
    return null;
  }
}

export function directPartUrl(server, partKey) {
  return `${server.conn.uri}${partKey}?download=1&X-Plex-Token=${encodeURIComponent(server.accessToken)}`;
}

export async function resolveMediaForViewer(servers, descriptor, signal) {
  if (!descriptor || !servers.length) return null;
  const origin = servers.find(s => s.machineId === descriptor.originMachineId);
  const pack = (server, meta) => {
    const picked = pickMedia(meta);
    if (!picked) return null;
    const [mediaIndex, , part] = picked;
    const { audioTracks, subtitleTracks } = extractTracks(part);
    return { server, meta, mediaIndex, part, directUrl: directPartUrl(server, part.key), audioTracks, subtitleTracks };
  };
  if (origin) {
    try {
      const meta = await getMetadata(origin, descriptor.ratingKey, signal);
      const resolved = pack(origin, meta);
      if (resolved) return resolved;
    } catch {}
  }
  const others = servers.filter(s => s !== origin);
  if (!others.length) return null;
  const findOnServer = async (server, guid) => {
    try {
      const data = await plexJson(server, `/library/all?guid=${encodeURIComponent(guid)}`, signal);
      const match = (data.MediaContainer?.Metadata || []).find(m =>
        (m.Media || []).some(med => med.Part?.length === 1 && med.Part[0]?.accessible !== false) &&
        Math.abs((Number(m.duration) || 0) - descriptor.durationMs) <= 2000
      );
      if (!match) return null;
      const full = await getMetadata(server, match.ratingKey, signal);
      return pack(server, full || match);
    } catch {
      return null;
    }
  };
  if (descriptor.guid) {
    const primary = (await Promise.all(others.map(s => findOnServer(s, descriptor.guid)))).find(Boolean);
    if (primary) return primary;
  }
  for (const guid of (descriptor.extraGuids || []).filter(g => g && g !== descriptor.guid)) {
    const match = (await Promise.all(others.map(s => findOnServer(s, guid)))).find(Boolean);
    if (match) return match;
  }
  return null;
}

const SORT_MAP = {
  title: 'titleSort',
  added: 'addedAt',
  year: 'year',
  runtime: 'duration',
  random: 'random',
};

export function createPlexLibraryAdapter(getServers) {
  const artCache = new Map();
  const findServer = id => {
    const list = getServers();
    return id ? list.find(s => s.machineId === id) : list.find(s => s.owned) || list[0] || null;
  };
  const cacheArt = (serverId, id, paths) => {
    const k = `${serverId}:${id}`;
    artCache.delete(k);
    artCache.set(k, paths);
    while (artCache.size > 1200) artCache.delete(artCache.keys().next().value);
  };
  const mapItem = (server, x, extra = {}) => {
    const id = String(x.ratingKey);
    const poster = x.type === 'episode' ? x.grandparentThumb || x.parentThumb || x.thumb : x.thumb;
    const landscape = x.thumb || x.art;
    const backdrop = x.art || x.grandparentArt;
    const logo = ['movie', 'show'].includes(x.type)
      ? (Array.isArray(x.Image) ? x.Image.find(i => i?.type === 'clearLogo')?.url : undefined)
      : undefined;
    cacheArt(server.machineId, id, { poster, landscape, backdrop, logo });
    const durSec = Number(x.duration || 0) / 1000;
    const viewOffsetSec = Number(x.viewOffset || 0) > 0 ? Math.round(Number(x.viewOffset) / 1000) : undefined;
    const hasProgress = viewOffsetSec && viewOffsetSec >= 10 && (!durSec || viewOffsetSec <= durSec * 0.92);
    const year = x.year || Number(x.originallyAvailableAt?.slice(0, 4)) || undefined;
    const subtitle = x.type === 'episode'
      ? [
          x.grandparentTitle,
          Number.isInteger(x.parentIndex) ? `Season ${x.parentIndex}` : x.parentTitle,
          Number.isInteger(x.index) ? `Episode ${x.index}` : '',
          year,
        ].filter(Boolean).join(' · ')
      : [year, x.editionTitle].filter(Boolean).join(' · ');
    const media = x.Media?.[0];
    const part = media?.Part?.[0];
    const detail = extra.detail ? {
      summary: String(x.summary || '').slice(0, 1000),
      tagline: x.tagline || undefined,
      studio: x.studio || undefined,
      directors: (x.Director || []).map(d => d.tag).filter(Boolean).slice(0, 6),
      writers: (x.Writer || []).map(w => w.tag).filter(Boolean).slice(0, 6),
      cast: (x.Role || []).map(r => r.tag).filter(Boolean).slice(0, 10),
      resolution: media?.videoResolution ? (String(media.videoResolution).match(/^\d+$/) ? `${media.videoResolution}p` : String(media.videoResolution).toUpperCase()) : undefined,
      videoCodec: media?.videoCodec?.toUpperCase() || undefined,
      audioCodec: media?.audioCodec?.toUpperCase() || undefined,
      channels: Number(media?.audioChannels) || undefined,
      container: media?.container || part?.container || undefined,
    } : {};
    return {
      id,
      type: x.type,
      title: String(x.title || 'Untitled').slice(0, 200),
      subtitle,
      duration: durSec,
      year,
      edition: x.editionTitle || undefined,
      sortTitle: x.titleSort || undefined,
      contentRating: x.contentRating || undefined,
      addedAt: Number(x.addedAt || 0),
      genres: (x.Genre || []).map(g => g.tag).filter(Boolean).slice(0, 12),
      count: Number(x.childCount || 0),
      episodeCount: Number(x.leafCount || 0),
      index: x.index,
      seasonIndex: x.parentIndex,
      showTitle: x.grandparentTitle || undefined,
      parentTitle: x.parentTitle || undefined,
      parentId: x.parentRatingKey ? String(x.parentRatingKey) : undefined,
      showId: x.grandparentRatingKey ? String(x.grandparentRatingKey) : undefined,
      section: x.librarySectionID != null ? String(x.librarySectionID) : extra.section,
      sectionTitle: x.librarySectionTitle || undefined,
      serverId: server.machineId,
      serverName: server.name,
      hasPoster: Boolean(poster),
      hasLandscape: Boolean(landscape),
      hasBackdrop: Boolean(backdrop),
      hasLogo: Boolean(logo),
      ...(['movie', 'episode'].includes(x.type) ? { available: true, summary: String(x.summary || '').slice(0, 500) } : {}),
      ...(hasProgress ? { viewOffset: viewOffsetSec } : {}),
      ...detail,
    };
  };

  async function request(action, params = {}, signal) {
    const servers = getServers();
    if (!servers.length) return { items: [], genres: [], years: [], continueWatching: [], recentlyAdded: [], progress: { history: [] }, roomItems: [] };

    if (action === 'library.room') return { progress: { history: [] }, roomItems: [] };
    if (action === 'library.availability') {
      const ids = String(params.items || '').split(',').filter(Boolean);
      return { items: ids.map(id => ({ id, available: true })) };
    }
    if (action === 'library.shelves') {
      const server = findServer(params.server);
      if (!server) return { continueWatching: [], recentlyAdded: [] };
      const ex = 'excludeElements=Role,Director,Writer,Producer,Country,Similar,Guid,Rating,UltraBlurColors,Field';
      const [onDeck, recent] = await Promise.all([
        plexJson(server, `/library/onDeck?${ex}&X-Plex-Container-Start=0&X-Plex-Container-Size=20`, signal).catch(() => null),
        plexJson(server, `/library/recentlyAdded?${ex}&excludeFields=summary,tagline&X-Plex-Container-Start=0&X-Plex-Container-Size=24`, signal).catch(() => null),
      ]);
      const okType = x => ['movie', 'episode', 'show', 'season'].includes(x?.type) && x.ratingKey;
      return {
        continueWatching: (onDeck?.MediaContainer?.Metadata || []).filter(okType).map(x => mapItem(server, x)),
        recentlyAdded: (recent?.MediaContainer?.Metadata || []).filter(okType).map(x => mapItem(server, x)),
      };
    }
    if (action === 'library.filters') {
      const server = findServer(params.server);
      if (!server || !params.section) return { genres: [], years: [] };
      const [gData, yData] = await Promise.all([
        plexJson(server, `/library/sections/${encodeURIComponent(params.section)}/genre`, signal).catch(() => null),
        plexJson(server, `/library/sections/${encodeURIComponent(params.section)}/year`, signal).catch(() => null),
      ]);
      const mapDir = d => ({ id: String(d.key), title: String(d.title) });
      return {
        genres: (gData?.MediaContainer?.Directory || []).map(mapDir),
        years: (yData?.MediaContainer?.Directory || []).map(mapDir).sort((a, b) => Number(b.title) - Number(a.title)),
      };
    }
    if (action === 'library.item') {
      const server = findServer(params.server);
      if (!server || !params.item) throw new Error('Item not found.');
      const data = await plexJson(server, `/library/metadata/${encodeURIComponent(String(params.item).split(':')[0])}?includeRelated=0`, signal);
      const meta = data.MediaContainer?.Metadata?.[0];
      if (!meta) throw new Error('Item not found.');
      return { item: mapItem(server, meta, { detail: true }) };
    }
    if (action === 'library.browse') {
      if (!params.section && !params.parent) {
        const all = await Promise.all(servers.map(async s => {
          const secs = await getSections(s, signal).catch(() => []);
          return secs.map(d => ({
            id: String(d.key),
            type: 'section',
            title: String(d.title || 'Library'),
            sectionType: d.type,
            serverId: s.machineId,
            serverName: s.name,
            source: 'plex',
          }));
        }));
        return { items: all.flat() };
      }
      const server = findServer(params.server);
      if (!server) return { items: [], total: 0, nextOffset: null };
      const offset = Math.max(0, Number(params.offset) || 0);
      const limit = Math.min(100, Math.max(20, Number(params.limit) || 60));
      const ex = 'Role,Director,Writer,Producer,Country,Similar,Guid,Rating,UltraBlurColors,Field';
      if (params.parent) {
        const pId = encodeURIComponent(String(params.parent).split(':')[0]);
        const isCol = params.parentType === 'collection';
        const path = isCol
          ? `/library/collections/${pId}/children?excludeElements=${ex}&X-Plex-Container-Start=${offset}&X-Plex-Container-Size=${limit}`
          : `/library/metadata/${pId}/children?excludeElements=${ex}&X-Plex-Container-Start=${offset}&X-Plex-Container-Size=${limit}`;
        const data = await plexJson(server, path, signal);
        const list = (data.MediaContainer?.Metadata || []).filter(x => x.ratingKey);
        const total = Number(data.MediaContainer?.totalSize ?? list.length);
        return {
          items: list.map(x => mapItem(server, x, { section: params.section })),
          total,
          nextOffset: offset + list.length < total ? offset + list.length : null,
        };
      }
      const q = new URLSearchParams({
        excludeElements: ex,
        excludeFields: 'summary,tagline',
        'X-Plex-Container-Start': String(offset),
        'X-Plex-Container-Size': String(limit),
      });
      if (params.q) q.set('title', String(params.q).trim());
      if (params.genre) q.set('genre', String(params.genre));
      if (params.year) q.set('year', String(params.year));
      const sortKey = SORT_MAP[params.sort];
      if (sortKey) q.set('sort', sortKey === 'random' ? 'random' : `${sortKey}:${params.order === 'desc' ? 'desc' : 'asc'}`);
      const sub = params.tab === 'collections' ? 'collections' : 'all';
      const data = await plexJson(server, `/library/sections/${encodeURIComponent(params.section)}/${sub}?${q}`, signal);
      const list = (data.MediaContainer?.Metadata || []).filter(x => x.ratingKey);
      const total = Number(data.MediaContainer?.totalSize ?? list.length);
      return {
        items: list.map(x => mapItem(server, x, { section: params.section })),
        total,
        nextOffset: offset + list.length < total ? offset + list.length : null,
      };
    }
    return { items: [] };
  }

  async function artwork(url, signal) {
    const parsed = new URL(url, location.origin);
    const serverId = parsed.searchParams.get('server') || '';
    const itemId = parsed.searchParams.get('item') || '';
    const kind = parsed.searchParams.get('kind') || 'poster';
    const server = findServer(serverId);
    const entry = artCache.get(`${server?.machineId}:${itemId}`);
    const path = entry?.[kind];
    if (!server || !path) throw new Error('No art');
    const dims = kind === 'backdrop' ? [1280, 720] : kind === 'landscape' ? [480, 270] : kind === 'logo' ? [600, 240] : [300, 450];
    const fullUrl = kind === 'logo' && /^https?:\/\//i.test(path)
      ? path
      : `${server.conn.uri}/photo/:/transcode?width=${dims[0]}&height=${dims[1]}&minSize=1&url=${encodeURIComponent(path)}&X-Plex-Token=${encodeURIComponent(server.accessToken)}`;
    const res = await fetch(fullUrl, { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', signal });
    if (!res.ok) throw new Error(`Art ${res.status}`);
    return res.blob();
  }

  function seedArt(serverId, itemId, thumb) {
    if (!serverId || !itemId || !thumb) return;
    const k = `${serverId}:${itemId}`;
    const existing = artCache.get(k);
    if (existing?.poster) return;
    cacheArt(serverId, itemId, { ...(existing || {}), poster: thumb });
  }

  return { request, artwork, findServer, seedArt };
}
