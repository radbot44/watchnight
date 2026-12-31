const PLEX_TV = 'https://plex.tv/api/v2';
const KEY_CLIENT = 'watchnight.plex.clientId';
const KEY_TOKEN = 'watchnight.plex.token';
const KEY_USER = 'watchnight.plex.user';
const KEY_SERVERS = 'watchnight.plex.servers';
const memStore = new Map();

function readStore(key) {
  try {
    if (globalThis.localStorage) return globalThis.localStorage.getItem(key);
  } catch {}
  return memStore.get(key) ?? null;
}

function writeStore(key, val) {
  memStore.set(key, String(val));
  try { globalThis.localStorage?.setItem(key, String(val)); } catch {}
}

function removeStore(key) {
  memStore.delete(key);
  try { globalThis.localStorage?.removeItem(key); } catch {}
}

export function getClientId() {
  let id = readStore(KEY_CLIENT);
  if (!id) {
    id = crypto.randomUUID();
    writeStore(KEY_CLIENT, id);
  }
  return id;
}

export function getStoredAuth() {
  const token = readStore(KEY_TOKEN) || '';
  let user = null;
  try { user = JSON.parse(readStore(KEY_USER) || 'null'); } catch {}
  return { token, user };
}

export function signOutPlex() {
  removeStore(KEY_TOKEN);
  removeStore(KEY_USER);
  removeStore(KEY_SERVERS);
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

export async function signInWithPlex(options = {}) {
  const popup = options.popup !== undefined
    ? options.popup
    : (globalThis.window?.open?.('about:blank', 'watchnight-plex-auth', 'width=520,height=680') ?? null);
  if (!popup) {
    throw new Error('Allow pop-ups for WatchNight to sign in with Plex.');
  }
  const pollMs = Math.max(10, Number(options.pollMs) || 1500);
  const timeoutMs = Math.max(pollMs, Number(options.timeoutMs) || 180_000);
  let succeeded = false;
  try {
    if (popup.closed) throw new Error('Plex sign-in was cancelled.');
    const clientId = getClientId();
    const pinRes = await fetch(`${PLEX_TV}/pins?strong=true`, { method: 'POST', headers: plexTvHeaders() });
    if (!pinRes.ok) throw new Error('Could not start Plex sign-in.');
    const pin = await pinRes.json();
    if (popup.closed) throw new Error('Plex sign-in was cancelled.');
    const authUrl = `https://app.plex.tv/auth#?clientID=${encodeURIComponent(clientId)}&code=${encodeURIComponent(pin.code)}&context%5Bdevice%5D%5Bproduct%5D=Watch%20Night`;
    if (typeof popup.location?.replace === 'function') popup.location.replace(authUrl);
    else if (popup.location) popup.location.href = authUrl;

    const deadline = Date.now() + timeoutMs;
    let authToken = '';
    while (Date.now() < deadline) {
      const closedBeforeWait = Boolean(popup.closed);
      if (!closedBeforeWait) await new Promise(r => setTimeout(r, pollMs));
      const closedNow = closedBeforeWait || Boolean(popup.closed);
      const check = await fetch(`${PLEX_TV}/pins/${pin.id}?code=${encodeURIComponent(pin.code)}`, {
        headers: plexTvHeaders(),
      }).catch(() => null);
      if (check?.ok) {
        const data = await check.json();
        if (data.authToken) { authToken = data.authToken; break; }
      }
      if (closedNow) break;
    }
    if (!authToken) throw new Error('Plex sign-in was cancelled.');
    try { popup.close?.(); } catch {}
    const userRes = await fetch(`${PLEX_TV}/user`, { headers: plexTvHeaders(authToken) });
    if (!userRes.ok) throw new Error('Could not load Plex account.');
    const raw = await userRes.json();
    const user = { id: String(raw.id || ''), name: raw.friendlyName || raw.username || raw.title || 'Viewer', thumb: raw.thumb || '' };
    removeStore(KEY_SERVERS);
    writeStore(KEY_TOKEN, authToken);
    writeStore(KEY_USER, JSON.stringify(user));
    succeeded = true;
    return { token: authToken, user };
  } finally {
    if (!succeeded) {
      try { popup.close?.(); } catch {}
    }
  }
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
  const isHttpPage = globalThis.location?.protocol === 'http:';
  const conns = (resource.connections || []).filter(c => c.protocol === 'https' || isHttpPage);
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
  const res = await fetch(`${PLEX_TV}/resources?includeHttps=1&includeRelay=1`, {
    headers: plexTvHeaders(accountToken),
    signal: AbortSignal.any([AbortSignal.timeout(12_000), signal].filter(Boolean)),
  });
  if (res.status === 401) {
    throw Object.assign(new Error('Your Plex session expired. Sign in again.'), { status: 401 });
  }
  if (!res.ok) {
    throw Object.assign(new Error('Could not list Plex servers.'), { status: res.status });
  }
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

function savedServers() {
  try {
    const list = JSON.parse(readStore(KEY_SERVERS) || '[]');
    return list.filter(s => s?.machineId && s.accessToken && /^https?:\/\//.test(s.conn?.uri));
  } catch {
    return [];
  }
}

// Discovery waits for every server on the account, including ones that are
// offline. Open on the connections that worked last time and let discovery
// finish behind them. `settled` has the complete, current list.
export async function openServers(accountToken, signal) {
  const current = () => !signal?.aborted && readStore(KEY_TOKEN) === accountToken;
  const saved = current() ? savedServers() : [];
  const settled = discoverServers(accountToken, signal).then(list => {
    if (current()) {
      writeStore(KEY_SERVERS, JSON.stringify(list.map(({ name, machineId, accessToken, owned, conn }) => (
        { name, machineId, accessToken, owned, conn: { uri: conn.uri, local: conn.local, relay: conn.relay } }
      ))));
    }
    return list;
  });
  settled.catch(() => {}); // The consumer of this promise reports errors.
  const probes = saved.map(s => probeConnection(s.conn, s.accessToken, 1500, signal).then(() => s, () => null));
  const servers = (await Promise.all(probes)).filter(Boolean);
  return { servers: servers.length ? servers : await settled, settled };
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
  if (!res.ok) throw Object.assign(new Error(`Plex ${res.status}`), { status: res.status });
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
  // A Plex stream id addresses the provider. Only an explicit container
  // index can identify an embedded subtitle in the viewer's own decoder.
  const subtitleTracks = streams.filter(s => Number(s.streamType) === 3 && s.id != null).map((s, idx) => ({
    id: String(s.id),
    index: idx,
    streamIndex: Number.isInteger(s.index) && s.index >= 0 ? s.index : null,
    external: s.key != null || [true, 1, '1'].includes(s.external),
    key: typeof s.key === 'string' ? s.key : '',
    codec: s.codec || '',
    lang: s.languageCode || s.language || '',
    title: s.extendedDisplayTitle || s.displayTitle || s.title || s.language || `Subtitle ${idx + 1}`,
    selected: Boolean(s.selected),
    forced: Boolean(s.forced),
  }));
  return { audioTracks, subtitleTracks };
}

function subtitleFormat(codec) {
  switch (String(codec).toLowerCase()) {
    case 'ass': case 'ssa': return 'ass';
    case 'pgs': case 'pgssub': case 'hdmv_pgs_subtitle': case 'sup': return 'pgs';
    case 'srt': case 'subrip': case 'webvtt': case 'vtt': case 'mov_text': case 'text': case 'tx3g': return 'cues';
    default: return null;
  }
}

export function embeddedSubtitleId(track, decoded) {
  if (!track || track.external || !Number.isInteger(track.streamIndex)) return null;
  const matches = decoded?.filter(t => t.index === track.streamIndex && t.available !== false);
  if (matches?.length !== 1) return null;
  const target = matches[0];
  if (track.codec && subtitleFormat(track.codec) !== target.delivery) return null;
  return target.id;
}

// A requested burn is not evidence that Plex accepted this particular track.
export function confirmsBurn(decision, id) {
  const items = decision?.MediaContainer;
  if (!items || Number(items.generalDecisionCode) >= 2000 || items.Metadata?.length !== 1) return false;
  const media = items.Metadata[0]?.Media;
  if (media?.length !== 1 || media[0]?.Part?.length !== 1) return false;
  const streams = media[0].Part[0]?.Stream;
  if (!Array.isArray(streams)) return false;
  const tracks = streams.filter(s => Number(s?.streamType) === 3);
  let chosen = tracks.filter(s => s.decision === 'burn');
  if (!chosen.length && media[0].subtitleDecision === 'burn') {
    chosen = tracks.length === 1 ? tracks : tracks.filter(s => [true, 1, '1'].includes(s.selected));
  }
  return chosen.length === 1 && String(chosen[0].id) === id;
}

const MAX_SUBTITLE_BYTES = 16 * 1024 * 1024;

export async function readPlexSubtitle(server, track, signal) {
  // Never follow a provider-supplied URL or redirect with a viewer credential.
  const path = /^\/library\/streams\/(\d+)(?:\.[a-z0-9]+)?$/i.exec(track.key);
  const format = subtitleFormat(track.codec);
  if (!format || !path || path[1] !== track.id) throw new Error('Unsupported subtitle source');
  const url = server.conn.uri + track.key + '?' + new URLSearchParams({ 'X-Plex-Token': server.accessToken });
  const response = await fetch(url, {
    mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
  });
  const reader = response.body?.getReader();
  const parts = [];
  let length = 0;
  try {
    if (!response.ok || !reader || Number(response.headers.get('content-length')) > MAX_SUBTITLE_BYTES) {
      throw new Error('Subtitle unavailable');
    }
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_SUBTITLE_BYTES) throw new Error('Subtitle too large');
      parts.push(value);
    }
  } finally {
    await reader?.cancel().catch(() => {});
  }
  if (!length) throw new Error('Empty subtitle');
  const data = new Uint8Array(await new Blob(parts).arrayBuffer());
  if (format === 'pgs' && (data.length < 13 || data[0] !== 80 || data[1] !== 71)) throw new Error('Invalid PGS');
  return { format, data };
}

function pickMedia(meta) {
  const list = Array.isArray(meta?.Media) ? meta.Media : [];
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (m?.Part?.length === 1 && m.Part[0]?.key && m.Part[0].accessible !== false) return [i, m, m.Part[0]];
  }
  return null;
}

export function buildMediaDescriptor(server, meta, addedBy) {
  const picked = pickMedia(meta);
  if (!picked) throw new Error('No playable media part found.');
  const [, media] = picked;
  const durationMs = Number(meta.duration || media.duration);
  if (!meta.ratingKey || !Number.isFinite(durationMs) || durationMs < 1000 || durationMs > 86_400_000) {
    throw new Error('Missing or invalid Plex title information.');
  }
  const subtitle = meta.type === 'episode'
    ? `${meta.grandparentTitle || ''} · S${String(meta.parentIndex || 0).padStart(2, '0')}E${String(meta.index || 0).padStart(2, '0')}`.replace(/^ · /, '')
    : meta.year ? String(meta.year) : '';
  const thumb = meta.type === 'episode'
    ? (meta.grandparentThumb || meta.parentThumb || meta.thumb || '')
    : (meta.thumb || meta.parentThumb || meta.grandparentThumb || '');
  return {
    guid: meta.guid || '',
    extraGuids: (meta.Guid || []).map(g => g.id).filter(Boolean).slice(0, 4),
    originMachineId: server.machineId,
    ratingKey: String(meta.ratingKey),
    title: meta.title || 'Untitled',
    subtitle,
    summary: meta.summary?.slice(0, 240) || undefined,
    grandparentTitle: meta.grandparentTitle || undefined,
    parentTitle: meta.parentTitle || undefined,
    index: Number.isInteger(meta.index) ? meta.index : undefined,
    type: meta.type || '',
    thumb,
    year: Number(meta.year) || undefined,
    durationMs,
    addedBy,
  };
}

const EPISODE_LIST_QUERY = '?includeGuids=1&excludeElements=Role,Director,Writer,Producer,Country,Similar,Rating,UltraBlurColors,Field';

export async function getEpisodesForContainer(server, ratingKey, type, addedBy, signal, limit = 101) {
  const path = type === 'season'
    ? `/library/metadata/${ratingKey}/children${EPISODE_LIST_QUERY}`
    : `/library/metadata/${ratingKey}/allLeaves${EPISODE_LIST_QUERY}`;
  const data = await plexJson(server, path, signal);
  const rawRows = (data.MediaContainer?.Metadata || []).filter(m => m.type === 'episode');
  const rows = type === 'show' && rawRows.some(m => Number(m.parentIndex) > 0)
    ? rawRows.filter(m => Number(m.parentIndex) !== 0)
    : rawRows;
  const items = [];
  for (const row of rows) {
    try {
      const item = buildMediaDescriptor(server, row, addedBy);
      if (items.length === limit) return { items, truncated: true };
      items.push(item);
    } catch { /* Skip inaccessible episodes. */ }
  }
  return { items, truncated: false };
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

export async function resolveMediaForViewer(servers, descriptor, signal, onUnavailable) {
  if (!descriptor || !servers.length) return null;
  const origin = servers.find(s => s.machineId === descriptor.originMachineId);
  let denied = false;
  let lookupFailed = false;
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
    } catch (err) {
      // Only an explicit refusal for this title supports an access message.
      denied = err.status === 403;
      lookupFailed = err.status !== 404;
    }
  }
  const others = servers.filter(s => s !== origin);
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
    } catch (err) {
      if (err.status !== 404) lookupFailed = true;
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
  onUnavailable?.(denied ? 'The original Plex server denied access to this title.'
    : lookupFailed ? 'Could not check this title on Plex.'
    : 'No matching video found on your available Plex servers.');
  return null;
}

const SORT_MAP = {
  title: 'titleSort',
  added: 'addedAt',
  year: 'year',
  runtime: 'duration',
  random: 'random',
};

function putBounded(map, key, val, limit = 1200) {
  map.delete(key);
  map.set(key, val);
  while (map.size > limit) map.delete(map.keys().next().value);
}

function sortMergedItems(items, sort = 'title', order = 'asc', seed = '0') {
  const copy = items.slice();
  if (sort === 'random') {
    const hash = key => {
      let h = 2166136261;
      const s = `${seed}:${key}`;
      for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
      return h >>> 0;
    };
    return copy.sort((a, b) => hash(`${a.serverId}:${a.id}`) - hash(`${b.serverId}:${b.id}`));
  }
  if (sort === 'runtime') {
    const dir = order === 'desc' ? -1 : 1;
    return copy.sort((a, b) => dir * ((Number(a.duration) || 0) - (Number(b.duration) || 0)));
  }
  if (sort === 'year') {
    const dir = order === 'asc' ? 1 : -1;
    return copy.sort((a, b) => dir * ((Number(a.year) || 0) - (Number(b.year) || 0)));
  }
  if (sort === 'added') {
    const dir = order === 'asc' ? 1 : -1;
    return copy.sort((a, b) => dir * ((Number(a.addedAt) || 0) - (Number(b.addedAt) || 0)));
  }
  const dir = order === 'desc' ? -1 : 1;
  return copy.sort((a, b) => dir * String(a.sortTitle || a.title || '').localeCompare(String(b.sortTitle || b.title || '')));
}

export function createPlexLibraryAdapter(getServers) {
  const artCache = new Map();
  const availCache = new Map();
  const aliasCache = new Map();
  const descriptorCache = new Map();

  const findServer = id => {
    const list = getServers();
    return id ? list.find(s => s.machineId === id) : list.find(s => s.owned) || list[0] || null;
  };
  const cacheArt = (serverId, id, paths) => {
    putBounded(artCache, `${serverId}:${id}`, paths, 1200);
  };
  const extractArtPaths = x => ({
    poster: x.type === 'episode' ? x.grandparentThumb || x.parentThumb || x.thumb : x.thumb,
    landscape: x.thumb || x.art,
    backdrop: x.art || x.grandparentArt,
    logo: ['movie', 'show'].includes(x.type)
      ? (Array.isArray(x.Image) ? x.Image.find(i => i?.type === 'clearLogo')?.url : undefined)
      : undefined,
  });

  function aliasItem(originServerId, originItemId, resolved) {
    const targetServer = resolved?.server;
    const meta = resolved?.meta;
    if (!targetServer?.machineId || !meta?.ratingKey) return;
    const targetId = String(meta.ratingKey);
    const paths = extractArtPaths(meta);
    cacheArt(targetServer.machineId, targetId, paths);
    if (originServerId && originItemId) {
      putBounded(aliasCache, `${originServerId}:${originItemId}`, {
        serverId: targetServer.machineId,
        itemId: targetId,
      }, 400);
    }
  }

  async function resolveTarget(serverId, rawItemId, signal) {
    const itemId = String(rawItemId || '').split(':')[0];
    const direct = findServer(serverId);
    if (direct) return { server: direct, itemId };
    if (serverId && itemId) {
      const alias = aliasCache.get(`${serverId}:${itemId}`);
      if (alias) {
        const aliasedServer = findServer(alias.serverId);
        if (aliasedServer) return { server: aliasedServer, itemId: alias.itemId };
      }
      const desc = descriptorCache.get(`${serverId}:${itemId}`);
      if (desc) {
        const matched = await resolveMediaForViewer(getServers(), desc, signal);
        if (matched?.server && matched?.meta?.ratingKey) {
          aliasItem(serverId, itemId, matched);
          return { server: matched.server, itemId: String(matched.meta.ratingKey), meta: matched.meta };
        }
      }
    }
    return { server: null, itemId };
  }

  const mapItem = (server, x, extra = {}) => {
    const id = String(x.ratingKey);
    const { poster, landscape, backdrop, logo } = extractArtPaths(x);
    cacheArt(server.machineId, id, { poster, landscape, backdrop, logo });
    const isPlayableLeaf = ['movie', 'episode'].includes(x.type);
    const available = isPlayableLeaf ? (Array.isArray(x.Media) ? Boolean(pickMedia(x)) : true) : undefined;
    if (isPlayableLeaf) putBounded(availCache, `${server.machineId}:${id}`, available, 1200);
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
      ...(isPlayableLeaf ? { available, summary: String(x.summary || '').slice(0, 500) } : {}),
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
      const server = findServer(params.server);
      return {
        items: ids.map(id => {
          const rawId = String(id).split(':')[0];
          const known = server ? availCache.get(`${server.machineId}:${rawId}`) : undefined;
          return { id, available: known ?? true };
        }),
      };
    }
    if (action === 'library.shelves') {
      const targets = params.server ? [findServer(params.server)].filter(Boolean) : servers;
      if (!targets.length) return { continueWatching: [], recentlyAdded: [] };
      const ex = 'excludeElements=Role,Director,Writer,Producer,Country,Similar,Guid,Rating,UltraBlurColors,Field';
      const okType = x => ['movie', 'episode', 'show', 'season'].includes(x?.type) && x.ratingKey;
      const perServer = await Promise.all(targets.map(async s => {
        const [onDeck, recent] = await Promise.all([
          plexJson(s, `/library/onDeck?${ex}&X-Plex-Container-Start=0&X-Plex-Container-Size=20`, signal).catch(() => null),
          plexJson(s, `/library/recentlyAdded?${ex}&excludeFields=summary,tagline&X-Plex-Container-Start=0&X-Plex-Container-Size=24`, signal).catch(() => null),
        ]);
        return {
          server: s,
          onDeck: (onDeck?.MediaContainer?.Metadata || []).filter(okType),
          recent: (recent?.MediaContainer?.Metadata || []).filter(okType),
        };
      }));
      if (perServer.length === 1) {
        const [{ server, onDeck, recent }] = perServer;
        return {
          continueWatching: onDeck.map(x => mapItem(server, x)),
          recentlyAdded: recent.map(x => mapItem(server, x)),
        };
      }
      const deckPairs = perServer.flatMap(({ server, onDeck }) => onDeck.map(x => [server, x]));
      deckPairs.sort((a, b) => Number(b[1].lastViewedAt || b[1].updatedAt || 0) - Number(a[1].lastViewedAt || a[1].updatedAt || 0));
      const recentPairs = perServer.flatMap(({ server, recent }) => recent.map(x => [server, x]));
      recentPairs.sort((a, b) => Number(b[1].addedAt || 0) - Number(a[1].addedAt || 0));
      return {
        continueWatching: deckPairs.slice(0, 20).map(([s, x]) => mapItem(s, x)),
        recentlyAdded: recentPairs.slice(0, 24).map(([s, x]) => mapItem(s, x)),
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
      if (!params.item) throw new Error('Item not found.');
      const resolved = await resolveTarget(params.server, params.item, signal);
      if (!resolved.server) throw new Error('Item not found.');
      const meta = resolved.meta || (
        await plexJson(resolved.server, `/library/metadata/${encodeURIComponent(resolved.itemId)}?includeRelated=0`, signal)
      ).MediaContainer?.Metadata?.[0];
      if (!meta) throw new Error('Item not found.');
      return { item: mapItem(resolved.server, meta, { detail: true }) };
    }
    if (action === 'library.browse') {
      const term = String(params.q || '').trim();
      const offset = Math.max(0, Number(params.offset) || 0);
      const limit = Math.min(100, Math.max(20, Number(params.limit) || 60));
      const ex = 'Role,Director,Writer,Producer,Country,Similar,Guid,Rating,UltraBlurColors,Field';
      if (!params.section && !params.parent) {
        if (!term) {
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
        const targets = params.server ? [findServer(params.server)].filter(Boolean) : servers;
        if (!targets.length) return { items: [], total: 0, nextOffset: null };
        const fetchCap = 100;
        const q = new URLSearchParams({
          excludeElements: ex,
          excludeFields: 'summary,tagline',
          title: term,
          'X-Plex-Container-Start': '0',
          'X-Plex-Container-Size': String(fetchCap),
        });
        const sortKey = SORT_MAP[params.sort];
        if (sortKey && sortKey !== 'random') {
          q.set('sort', `${sortKey}:${params.order === 'desc' ? 'desc' : 'asc'}`);
        }
        const okVideo = x => ['movie', 'show', 'episode'].includes(x?.type) && x.ratingKey;
        const settled = await Promise.allSettled(targets.map(async s => {
          const data = await plexJson(s, `/library/all?${q}`, signal);
          const rawList = data.MediaContainer?.Metadata || [];
          const totalSize = Number(data.MediaContainer?.totalSize ?? rawList.length);
          return {
            items: rawList.filter(okVideo).map(x => mapItem(s, x)),
            capped: rawList.length >= fetchCap && totalSize > fetchCap,
          };
        }));
        const fulfilled = settled.filter(r => r.status === 'fulfilled').map(r => r.value);
        if (!fulfilled.length) {
          const firstErr = settled.find(r => r.status === 'rejected')?.reason;
          throw firstErr || new Error('Search failed.');
        }
        const partial = fulfilled.length < settled.length;
        const limited = fulfilled.some(f => f.capped);
        const merged = sortMergedItems(
          fulfilled.flatMap(f => f.items),
          params.sort || 'title',
          params.order || 'asc',
          params.seed || '0',
        );
        const page = merged.slice(offset, offset + limit);
        return {
          items: page,
          total: merged.length,
          nextOffset: offset + page.length < merged.length ? offset + page.length : null,
          ...(partial ? { partial: true } : {}),
          ...(limited ? { limited: true } : {}),
        };
      }
      const server = findServer(params.server);
      if (!server) return { items: [], total: 0, nextOffset: null };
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
      if (term) q.set('title', term);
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
    const base = globalThis.location?.origin || 'https://watchnight.invalid';
    const parsed = new URL(url, base);
    const serverId = parsed.searchParams.get('server') || '';
    const rawItemId = parsed.searchParams.get('item') || '';
    const kind = parsed.searchParams.get('kind') || 'poster';
    const resolved = await resolveTarget(serverId, rawItemId, signal);
    const server = resolved.server;
    const entry = server ? artCache.get(`${server.machineId}:${resolved.itemId}`) : null;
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

  function seedArt(serverId, itemId, thumb, descriptor = null) {
    if (!serverId || !itemId) return;
    const cleanId = String(itemId).split(':')[0];
    const k = `${serverId}:${cleanId}`;
    if (thumb) {
      const existing = artCache.get(k);
      if (!existing?.poster) {
        cacheArt(serverId, cleanId, { ...(existing || {}), poster: thumb });
      }
    }
    if (descriptor && (descriptor.guid || descriptor.extraGuids?.length) && Number(descriptor.durationMs) > 0) {
      putBounded(descriptorCache, k, {
        originMachineId: serverId,
        ratingKey: cleanId,
        guid: descriptor.guid || '',
        extraGuids: Array.isArray(descriptor.extraGuids) ? descriptor.extraGuids : [],
        durationMs: Number(descriptor.durationMs),
      }, 400);
    }
  }

  return { request, artwork, findServer, seedArt, aliasItem };
}
