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

async function probeConnection(conn, token, timeoutMs) {
  const res = await fetch(`${conn.uri}/identity?X-Plex-Token=${encodeURIComponent(token)}`, {
    headers: { Accept: 'application/json' },
    mode: 'cors',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error('Probe failed');
  return conn;
}

async function bestConnection(resource) {
  const conns = (resource.connections || []).filter(c => c.protocol === 'https' || location.protocol === 'http:');
  const local = conns.filter(c => c.local && !c.relay);
  const wan = conns.filter(c => !c.local && !c.relay);
  const relay = conns.filter(c => c.relay);
  const raceGroup = (list, ms) => (list.length ? Promise.any(list.map(c => probeConnection(c, resource.accessToken, ms))) : Promise.reject());
  try { return await raceGroup(local, 2500); } catch {}
  try { return await raceGroup(wan, 10_000); } catch {}
  try { return await raceGroup(relay, 10_000); } catch {}
  return null;
}

export async function discoverServers(accountToken) {
  const res = await fetch(`${PLEX_TV}/resources?includeHttps=1&includeRelay=1`, { headers: plexTvHeaders(accountToken) });
  if (!res.ok) throw new Error('Could not list Plex servers.');
  const list = await res.json();
  const servers = list.filter(r => String(r.provides || '').includes('server') && r.accessToken);
  const probed = await Promise.all(servers.map(async s => {
    const conn = await bestConnection(s);
    return conn ? { name: s.name, machineId: s.clientIdentifier, accessToken: s.accessToken, owned: Boolean(s.owned), conn } : null;
  }));
  return probed.filter(Boolean);
}

export async function plexJson(server, path) {
  const sep = path.includes('?') ? '&' : '?';
  const url = `${server.conn.uri}${path}${sep}X-Plex-Token=${encodeURIComponent(server.accessToken)}`;
  const res = await fetch(url, {
    headers: { Accept: 'application/json' },
    mode: 'cors',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`Plex ${res.status}`);
  return res.json();
}

export function thumbUrl(server, thumb) {
  if (!server || !thumb) return '';
  return `${server.conn.uri}/photo/:/transcode?width=200&height=300&minSize=1&url=${encodeURIComponent(thumb)}&X-Plex-Token=${encodeURIComponent(server.accessToken)}`;
}

export async function getSections(server) {
  const data = await plexJson(server, '/library/sections');
  return (data.MediaContainer?.Directory || []).filter(d => d.type === 'movie' || d.type === 'show');
}

export async function getSectionItems(server, sectionKey, query = '') {
  const ex = 'excludeElements=Summary,Role,Director,Writer,Producer,Similar';
  const q = query.trim()
    ? `/library/sections/${sectionKey}/all?title=${encodeURIComponent(query.trim())}&${ex}&X-Plex-Container-Start=0&X-Plex-Container-Size=60`
    : `/library/sections/${sectionKey}/all?${ex}&X-Plex-Container-Start=0&X-Plex-Container-Size=60`;
  const data = await plexJson(server, q);
  return data.MediaContainer?.Metadata || [];
}

export async function getChildren(server, ratingKey) {
  const ex = 'excludeElements=Summary,Role,Director,Writer,Producer,Similar';
  const data = await plexJson(server, `/library/metadata/${ratingKey}/children?${ex}`);
  return data.MediaContainer?.Metadata || [];
}

export async function getMetadata(server, ratingKey) {
  const data = await plexJson(server, `/library/metadata/${ratingKey}`);
  return data.MediaContainer?.Metadata?.[0] || null;
}

export function extractTracks(part) {
  const streams = Array.isArray(part?.Stream) ? part.Stream : [];
  const audioTracks = streams.filter(s => Number(s.streamType) === 2).map((s, idx) => ({
    id: String(s.id),
    index: idx,
    codec: s.codec || '',
    lang: s.languageCode || s.language || '',
    title: s.extendedDisplayTitle || s.displayTitle || s.title || s.language || `Audio ${idx + 1}`,
    channels: Number(s.channels) || 2,
    selected: Boolean(s.selected),
  }));
  const subtitleTracks = streams.filter(s => Number(s.streamType) === 3).map((s, idx) => ({
    id: String(s.id),
    index: idx,
    codec: s.codec || '',
    lang: s.languageCode || s.language || '',
    title: s.extendedDisplayTitle || s.displayTitle || s.title || s.language || `Subtitle ${idx + 1}`,
    selected: Boolean(s.selected),
    forced: Boolean(s.forced),
  }));
  return { audioTracks, subtitleTracks };
}

export function buildMediaDescriptor(server, meta, addedBy) {
  const media = meta?.Media?.[0];
  const part = media?.Part?.[0];
  if (!media || !part) throw new Error('No playable media part found.');
  const { audioTracks, subtitleTracks } = extractTracks(part);
  const subtitle = meta.type === 'episode'
    ? `${meta.grandparentTitle || ''} · S${String(meta.parentIndex || 0).padStart(2, '0')}E${String(meta.index || 0).padStart(2, '0')}`.replace(/^ · /, '')
    : meta.year ? String(meta.year) : '';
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
    year: Number(meta.year) || undefined,
    durationMs: Number(meta.duration || media.duration) || 0,
    audioTracks,
    subtitleTracks,
    addedBy,
  };
}

export function directPartUrl(server, partKey) {
  return `${server.conn.uri}${partKey}?download=1&X-Plex-Token=${encodeURIComponent(server.accessToken)}`;
}

export async function resolveMediaForViewer(servers, descriptor) {
  if (!descriptor || !servers.length) return null;
  const origin = servers.find(s => s.machineId === descriptor.originMachineId);
  const pack = (server, meta) => {
    const part = meta?.Media?.[0]?.Part?.[0];
    if (!part?.key) return null;
    const { audioTracks, subtitleTracks } = extractTracks(part);
    return { server, meta, part, directUrl: directPartUrl(server, part.key), audioTracks, subtitleTracks };
  };
  if (origin) {
    try {
      const meta = await getMetadata(origin, descriptor.ratingKey);
      const resolved = pack(origin, meta);
      if (resolved) return resolved;
    } catch {}
  }
  const guids = [descriptor.guid, ...(descriptor.extraGuids || [])].filter(Boolean);
  for (const server of servers) {
    for (const guid of guids) {
      try {
        const data = await plexJson(server, `/library/all?guid=${encodeURIComponent(guid)}`);
        const match = (data.MediaContainer?.Metadata || []).find(m => {
          const parts = m.Media?.[0]?.Part || [];
          return parts.length === 1 && Math.abs((Number(m.duration) || 0) - descriptor.durationMs) <= 2000;
        });
        if (match) {
          const full = await getMetadata(server, match.ratingKey);
          const resolved = pack(server, full || match);
          if (resolved) return resolved;
        }
      } catch {}
    }
  }
  return null;
}
