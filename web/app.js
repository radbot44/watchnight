import { UbuPlayer, warmUbuPlayerGpu } from '/ubuplayer.js';

const STORAGE_CLIENT_ID = 'watchnight.clientId';
const STORAGE_PLEX_TOKEN = 'watchnight.plexToken';
const PLEX_PRODUCT = 'Watch Night';
const PIN_POLL_INTERVAL_MS = 2000;

// --- Secret Redaction ---
const activeSecrets = new Set();

function registerSecret(value) {
  if (typeof value === 'string' && value.trim().length >= 6) {
    activeSecrets.add(value.trim());
  }
}

function clearRegisteredSecrets() {
  activeSecrets.clear();
}

/**
 * Scrub any tokens, client IDs, machine IDs, *.plex.direct hosts, IP addresses,
 * and query strings before rendering in the DOM or copying to a report.
 */
function redactSecrets(input) {
  let text = String(input ?? '');
  if (!text) return '';

  // Scrub URLs with query strings or plex.direct hosts
  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, '[redacted-url]');
  text = text.replace(/[a-z0-9.-]+\.plex\.direct(?::\d+)?/gi, '[redacted-plex-host]');
  text = text.replace(/([?&])(X-Plex-Token|X-Plex-Client-Identifier|authToken|accessToken|token)=[^&\s"'<>]*/gi, '$1$2=[redacted]');
  text = text.replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '[redacted-ip]');
  text = text.replace(/\[?[0-9a-f]{1,4}(?::[0-9a-f]{0,4}){2,7}\]?(?::\d+)?/gi, (match) => {
    // Avoid redacting simple HH:MM:SS timestamps like 01:23:45
    if (/^\d{1,2}:\d{2}:\d{2}$/.test(match)) return match;
    return '[redacted-ipv6]';
  });

  for (const secret of activeSecrets) {
    if (secret && text.includes(secret)) {
      text = text.split(secret).join('[redacted]');
    }
  }
  return text;
}

// --- Client ID & Storage ---
function getOrCreateClientId() {
  let id = localStorage.getItem(STORAGE_CLIENT_ID);
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(STORAGE_CLIENT_ID, id);
  }
  registerSecret(id);
  return id;
}

function getStoredPlexToken() {
  const token = localStorage.getItem(STORAGE_PLEX_TOKEN);
  if (token) registerSecret(token);
  return token;
}

// --- DOM References ---
const els = {
  authStatusPill: document.getElementById('auth-status-pill'),
  signOutBtn: document.getElementById('sign-out-btn'),
  signInBtn: document.getElementById('sign-in-btn'),
  cancelPinBtn: document.getElementById('cancel-pin-btn'),
  pinStatus: document.getElementById('pin-status'),
  pinStatusText: document.getElementById('pin-status-text'),
  pinAuthLink: document.getElementById('pin-auth-link'),

  serverCard: document.getElementById('server-card'),
  refreshServersBtn: document.getElementById('refresh-servers-btn'),
  serverSelect: document.getElementById('server-select'),
  connectServerBtn: document.getElementById('connect-server-btn'),
  connectionStatus: document.getElementById('connection-status'),
  relayWarning: document.getElementById('relay-warning'),

  libraryCard: document.getElementById('library-card'),
  sectionSelect: document.getElementById('section-select'),
  searchForm: document.getElementById('search-form'),
  searchInput: document.getElementById('search-input'),
  episodesBar: document.getElementById('episodes-bar'),
  backToShowsBtn: document.getElementById('back-to-shows-btn'),
  selectedShowName: document.getElementById('selected-show-name'),
  libraryStatus: document.getElementById('library-status'),
  itemsList: document.getElementById('items-list'),

  partsCard: document.getElementById('parts-card'),
  selectedItemTitle: document.getElementById('selected-item-title'),
  partsList: document.getElementById('parts-list'),

  playerStateBadge: document.getElementById('player-state-badge'),
  stageContainer: document.getElementById('stage-container'),
  playerErrorBox: document.getElementById('player-error-box'),
  bufferTrack: document.getElementById('buffer-track'),
  seekSlider: document.getElementById('seek-slider'),
  playPauseBtn: document.getElementById('play-pause-btn'),
  muteBtn: document.getElementById('mute-btn'),
  volumeSlider: document.getElementById('volume-slider'),
  timeDisplay: document.getElementById('time-display'),
  seekTestBtn: document.getElementById('seek-test-btn'),
  bufferedRangesText: document.getElementById('buffered-ranges-text'),

  copyReportBtn: document.getElementById('copy-report-btn'),
  diagAccess: document.getElementById('diag-access'),
  diagRoute: document.getElementById('diag-route'),
  diagRelay: document.getElementById('diag-relay'),
  diagMedia: document.getElementById('diag-media'),
  diagPlayback: document.getElementById('diag-playback'),
  diagSeek: document.getElementById('diag-seek'),
  diagUa: document.getElementById('diag-ua'),
};

// --- Application State ---
const state = {
  clientId: getOrCreateClientId(),
  plexToken: getStoredPlexToken(),
  pinAbort: null,
  servers: [],
  activeServer: null,      // Plex resource object
  activeConnection: null,  // Selected connection object
  sections: [],
  activeSection: null,
  browsingShow: null,
  items: [],
  selectedItem: null,
  player: null,
  playerLoadId: 0,
  isScrubbing: false,
  uiTimer: null,
  seekTestRunning: false,
  diagnostics: {
    accessMode: null,      // 'owner' | 'shared'
    route: null,           // 'LAN' | 'WAN'
    relayUsed: null,       // boolean
    media: null,           // { container, videoCodec, audioCodec, resolution, fileSizeMB, durationSec }
    initialPlayback: null, // { status, readyState, videoWidth, videoHeight, framesPresented, errorKind, errorStatus, errorMessage }
    unbufferedSeek: null,  // { status, targetSec, wasUnbufferedBeforeSeek, seekLatencyMs, errorKind, errorStatus, errorMessage }
    browserUa: summarizeUserAgent(navigator.userAgent),
  },
};

function summarizeUserAgent(ua) {
  const raw = String(ua || 'Unknown');
  const os = /Windows NT/i.test(raw)
    ? 'Windows'
    : /Mac OS X/i.test(raw)
      ? 'macOS'
      : /Android/i.test(raw)
        ? 'Android'
        : /iPhone|iPad|iPod/i.test(raw)
          ? 'iOS'
          : /Linux/i.test(raw)
            ? 'Linux'
            : 'Other OS';

  const edge = raw.match(/Edg\/([\d.]+)/);
  if (edge) return `Edge ${edge[1]} (${os})`;
  const firefox = raw.match(/Firefox\/([\d.]+)/);
  if (firefox) return `Firefox ${firefox[1]} (${os})`;
  const chrome = raw.match(/Chrome\/([\d.]+)/);
  if (chrome) return `Chrome ${chrome[1]} (${os})`;
  const safari = raw.match(/Version\/([\d.]+).*Safari/);
  if (safari) return `Safari ${safari[1]} (${os})`;
  return `${raw.slice(0, 80)} (${os})`;
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatSizeMB(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return 'unknown';
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function setBadge(el, text, variant = 'neutral') {
  el.textContent = text;
  el.className = `badge badge-${variant}`;
}

// --- Diagnostics Rendering & Report ---
function renderDiagnostics() {
  const d = state.diagnostics;
  els.diagAccess.textContent = d.accessMode ?? '—';
  els.diagRoute.textContent = d.route ?? '—';
  els.diagRelay.textContent = d.relayUsed === null ? '—' : d.relayUsed ? 'yes' : 'no';

  if (d.media) {
    const m = d.media;
    els.diagMedia.textContent = `${m.container} | ${m.videoCodec}/${m.audioCodec} | ${m.resolution} | ${m.fileSizeMB} MB | ${m.durationSec}s`;
  } else {
    els.diagMedia.textContent = '—';
  }

  if (d.initialPlayback) {
    const p = d.initialPlayback;
    if (p.status === 'PASS') {
      els.diagPlayback.textContent = `PASS (readyState=${p.readyState}, ${p.videoWidth}x${p.videoHeight}, frames=${p.framesPresented})`;
    } else if (p.status === 'FAIL') {
      const errBits = [p.errorKind && `kind=${p.errorKind}`, p.errorStatus && `status=${p.errorStatus}`]
        .filter(Boolean)
        .join(', ');
      els.diagPlayback.textContent = `FAIL (${errBits || redactSecrets(p.errorMessage || 'error')})`;
    } else {
      els.diagPlayback.textContent = `${p.status} (readyState=${p.readyState ?? 0}, frames=${p.framesPresented ?? 0})`;
    }
  } else {
    els.diagPlayback.textContent = '—';
  }

  if (d.unbufferedSeek) {
    const s = d.unbufferedSeek;
    if (s.status === 'PASS') {
      els.diagSeek.textContent = `PASS (target=${s.targetSec}s, unbufferedBefore=${s.wasUnbufferedBeforeSeek}, latency=${s.seekLatencyMs}ms)`;
    } else if (s.status === 'FAIL') {
      const errBits = [
        s.targetSec != null && `target=${s.targetSec}s`,
        s.wasUnbufferedBeforeSeek != null && `unbufferedBefore=${s.wasUnbufferedBeforeSeek}`,
        s.errorKind && `kind=${s.errorKind}`,
        s.errorStatus && `status=${s.errorStatus}`,
        s.errorMessage && redactSecrets(s.errorMessage),
      ]
        .filter(Boolean)
        .join(', ');
      els.diagSeek.textContent = `FAIL (${errBits})`;
    } else {
      els.diagSeek.textContent = s.status;
    }
  } else {
    els.diagSeek.textContent = '—';
  }

  els.diagUa.textContent = d.browserUa;
}

function buildSpike1Report() {
  const d = state.diagnostics;
  const lines = [
    'Watch Night — Spike 1 Report (Redacted)',
    '========================================',
    `Server access mode: ${d.accessMode ?? 'unknown'}`,
    `Connection route:   ${d.route ?? 'unknown'}`,
    `Relay used:         ${d.relayUsed === null ? 'unknown' : d.relayUsed ? 'yes' : 'no'}`,
  ];

  if (d.media) {
    lines.push(
      `Media summary:      container=${d.media.container}, video=${d.media.videoCodec}, audio=${d.media.audioCodec}, resolution=${d.media.resolution}, fileSizeMB=${d.media.fileSizeMB}, durationSec=${d.media.durationSec}`,
    );
  } else {
    lines.push('Media summary:      none');
  }

  if (d.initialPlayback) {
    const p = d.initialPlayback;
    const parts = [
      p.status,
      `readyState=${p.readyState ?? 0}`,
      `decoded=${p.videoWidth || 0}x${p.videoHeight || 0}`,
      `framesPresented=${p.framesPresented ?? 0}`,
    ];
    if (p.errorKind) parts.push(`kind=${p.errorKind}`);
    if (p.errorStatus) parts.push(`status=${p.errorStatus}`);
    if (p.errorMessage) parts.push(`error=${redactSecrets(p.errorMessage)}`);
    lines.push(`Initial playback:   ${parts.join(' | ')}`);
  } else {
    lines.push('Initial playback:   not run');
  }

  if (d.unbufferedSeek) {
    const s = d.unbufferedSeek;
    const parts = [s.status];
    if (s.targetSec != null) parts.push(`targetSec=${s.targetSec}`);
    if (s.wasUnbufferedBeforeSeek != null) parts.push(`wasUnbufferedBeforeSeek=${s.wasUnbufferedBeforeSeek}`);
    if (s.seekLatencyMs != null) parts.push(`seekLatencyMs=${s.seekLatencyMs}`);
    if (s.errorKind) parts.push(`kind=${s.errorKind}`);
    if (s.errorStatus) parts.push(`status=${s.errorStatus}`);
    if (s.errorMessage) parts.push(`error=${redactSecrets(s.errorMessage)}`);
    lines.push(`Unbuffered seek:    ${parts.join(' | ')}`);
  } else {
    lines.push('Unbuffered seek:    not run');
  }

  lines.push(`Browser UA:         ${d.browserUa}`);
  return redactSecrets(lines.join('\n'));
}

// --- Plex.tv PIN Auth ---
function cancelPinPolling() {
  if (state.pinAbort) {
    state.pinAbort.abort();
    state.pinAbort = null;
  }
  els.cancelPinBtn.hidden = true;
  els.signInBtn.disabled = false;
}

async function startPlexPinFlow() {
  cancelPinPolling();
  const controller = new AbortController();
  state.pinAbort = controller;
  els.signInBtn.disabled = true;
  els.cancelPinBtn.hidden = false;
  els.pinStatus.hidden = false;
  els.pinStatusText.textContent = 'Requesting Plex sign-in PIN...';
  els.pinAuthLink.hidden = true;

  // Open a popup synchronously from the user gesture so popup blockers allow it.
  const authWindow = window.open('about:blank', '_blank', 'noopener,noreferrer');

  try {
    const pinUrl = new URL('https://plex.tv/api/v2/pins');
    pinUrl.searchParams.set('strong', 'true');
    pinUrl.searchParams.set('X-Plex-Product', PLEX_PRODUCT);
    pinUrl.searchParams.set('X-Plex-Client-Identifier', state.clientId);

    const res = await fetch(pinUrl.toString(), {
      method: 'POST',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Plex PIN request failed (HTTP ${res.status})`);
    }
    const pin = await res.json();
    if (!pin?.id || !pin?.code) {
      throw new Error('Plex PIN response missing id or code.');
    }

    const authPageUrl =
      `https://app.plex.tv/auth#?clientID=${encodeURIComponent(state.clientId)}` +
      `&code=${encodeURIComponent(pin.code)}` +
      `&context%5Bdevice%5D%5Bproduct%5D=${encodeURIComponent(PLEX_PRODUCT)}`;

    if (authWindow && !authWindow.closed) {
      authWindow.location.href = authPageUrl;
    }

    els.pinAuthLink.href = authPageUrl;
    els.pinAuthLink.hidden = false;
    els.pinStatusText.textContent = 'Complete sign-in in the Plex tab. Waiting for authorization...';

    const pollUrl = new URL(`https://plex.tv/api/v2/pins/${encodeURIComponent(pin.id)}`);
    pollUrl.searchParams.set('X-Plex-Client-Identifier', state.clientId);

    while (!controller.signal.aborted) {
      await sleep(PIN_POLL_INTERVAL_MS, controller.signal);
      const pollRes = await fetch(pollUrl.toString(), {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!pollRes.ok) {
        if (pollRes.status === 404) {
          throw new Error('Plex PIN expired. Please try signing in again.');
        }
        continue;
      }
      const data = await pollRes.json();
      if (data?.authToken) {
        state.plexToken = data.authToken;
        registerSecret(data.authToken);
        localStorage.setItem(STORAGE_PLEX_TOKEN, data.authToken);
        cancelPinPolling();
        els.pinStatus.hidden = true;
        onSignedIn();
        return;
      }
    }
  } catch (err) {
    if (authWindow && !authWindow.closed) {
      try {
        authWindow.close();
      } catch {}
    }
    if (err?.name === 'AbortError') {
      els.pinStatus.hidden = true;
      return;
    }
    els.pinStatusText.textContent = `Sign-in failed: ${redactSecrets(err?.message || err)}`;
    els.pinAuthLink.hidden = true;
    els.cancelPinBtn.hidden = true;
    els.signInBtn.disabled = false;
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    if (signal) {
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(new DOMException('Aborted', 'AbortError'));
        },
        { once: true },
      );
    }
  });
}

function signOut() {
  cancelPinPolling();
  destroyPlayer();
  localStorage.removeItem(STORAGE_PLEX_TOKEN);
  clearRegisteredSecrets();
  registerSecret(state.clientId);

  state.plexToken = null;
  state.servers = [];
  state.activeServer = null;
  state.activeConnection = null;
  state.sections = [];
  state.activeSection = null;
  state.browsingShow = null;
  state.items = [];
  state.selectedItem = null;
  state.diagnostics = {
    accessMode: null,
    route: null,
    relayUsed: null,
    media: null,
    initialPlayback: null,
    unbufferedSeek: null,
    browserUa: summarizeUserAgent(navigator.userAgent),
  };

  setBadge(els.authStatusPill, 'Signed out', 'neutral');
  els.signOutBtn.hidden = true;
  els.signInBtn.hidden = false;
  els.pinStatus.hidden = true;
  els.serverCard.hidden = true;
  els.libraryCard.hidden = true;
  els.partsCard.hidden = true;
  els.relayWarning.hidden = true;
  els.connectionStatus.hidden = true;
  els.itemsList.innerHTML = '';
  els.partsList.innerHTML = '';
  renderDiagnostics();
}

function onSignedIn() {
  setBadge(els.authStatusPill, 'Signed in', 'ok');
  els.signOutBtn.hidden = false;
  els.signInBtn.hidden = true;
  els.serverCard.hidden = false;
  void loadPlexServers();
}

// --- Server Discovery & Connection Probing ---
async function loadPlexServers() {
  if (!state.plexToken) return;
  els.connectionStatus.hidden = false;
  els.connectionStatus.textContent = 'Discovering Plex Media Servers...';
  els.relayWarning.hidden = true;
  els.serverSelect.innerHTML = '';
  els.connectServerBtn.disabled = true;

  try {
    const url = new URL('https://plex.tv/api/v2/resources');
    url.searchParams.set('includeHttps', '1');
    url.searchParams.set('includeRelay', '1');
    url.searchParams.set('includeIPv6', '1');
    url.searchParams.set('X-Plex-Token', state.plexToken);
    url.searchParams.set('X-Plex-Client-Identifier', state.clientId);

    const res = await fetch(url.toString(), {
      headers: { Accept: 'application/json' },
      mode: 'cors',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });

    if (res.status === 401) {
      signOut();
      els.pinStatus.hidden = false;
      els.pinStatusText.textContent = 'Stored Plex token expired. Please sign in again.';
      return;
    }
    if (!res.ok) {
      throw new Error(`Failed to fetch Plex resources (HTTP ${res.status})`);
    }

    const resources = await res.json();
    const servers = (Array.isArray(resources) ? resources : []).filter((r) =>
      String(r?.provides || '')
        .split(',')
        .map((s) => s.trim())
        .includes('server'),
    );

    for (const s of servers) {
      if (s.accessToken) registerSecret(s.accessToken);
      if (s.clientIdentifier) registerSecret(s.clientIdentifier);
    }

    state.servers = servers;

    if (servers.length === 0) {
      els.connectionStatus.textContent = 'No Plex Media Servers found on this account.';
      return;
    }

    for (let i = 0; i < servers.length; i++) {
      const s = servers[i];
      const opt = document.createElement('option');
      opt.value = String(i);
      const accessLabel = s.owned ? 'owner' : 'shared';
      opt.textContent = `${s.name || 'Plex Server'} (${accessLabel})`;
      els.serverSelect.appendChild(opt);
    }

    els.connectServerBtn.disabled = false;
    els.connectionStatus.textContent = `Found ${servers.length} server(s). Select one and click Connect.`;
  } catch (err) {
    els.connectionStatus.textContent = `Discovery failed: ${redactSecrets(err?.message || err)}`;
  }
}

async function probeConnection(conn, serverToken, timeoutMs) {
  const probeUrl = `${conn.uri}/?X-Plex-Token=${encodeURIComponent(serverToken)}`;
  const t0 = performance.now();
  const res = await fetch(probeUrl, {
    headers: { Accept: 'application/json' },
    mode: 'cors',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return Math.round(performance.now() - t0);
}

async function connectSelectedServer() {
  const idx = Number(els.serverSelect.value);
  const server = state.servers[idx];
  if (!server) return;

  // CRITICAL SHARED-SERVER TOKEN RULE: always use resource.accessToken, never plex.tv authToken.
  const serverToken = server.accessToken;
  if (!serverToken) {
    els.connectionStatus.hidden = false;
    els.connectionStatus.textContent = 'Selected server resource does not include an access token.';
    return;
  }
  registerSecret(serverToken);

  destroyPlayer();
  state.activeServer = null;
  state.activeConnection = null;
  els.libraryCard.hidden = true;
  els.partsCard.hidden = true;
  els.relayWarning.hidden = true;
  els.connectServerBtn.disabled = true;
  els.connectionStatus.hidden = false;

  const httpsConns = (Array.isArray(server.connections) ? server.connections : []).filter(
    (c) => typeof c?.uri === 'string' && c.uri.startsWith('https://'),
  );

  // Priority tiers:
  // 1. local === true && !relay (2.5s)
  // 2. local === false && !relay (6s)
  // 3. relay === true (6s, last resort)
  const tiers = [
    { label: 'LAN direct', timeoutMs: 2500, conns: httpsConns.filter((c) => c.local === true && !c.relay) },
    { label: 'WAN direct', timeoutMs: 6000, conns: httpsConns.filter((c) => c.local === false && !c.relay) },
    { label: 'Relay (last resort)', timeoutMs: 6000, conns: httpsConns.filter((c) => c.relay === true) },
  ];

  let chosen = null;
  let latencyMs = 0;

  for (const tier of tiers) {
    if (tier.conns.length === 0) continue;
    els.connectionStatus.textContent = `Probing ${tier.label} (${tier.conns.length} candidate${tier.conns.length > 1 ? 's' : ''})...`;

    // Probe candidates in this tier concurrently and pick the first that succeeds
    try {
      const winner = await Promise.any(
        tier.conns.map(async (conn) => {
          const ms = await probeConnection(conn, serverToken, tier.timeoutMs);
          return { conn, ms };
        }),
      );
      chosen = winner.conn;
      latencyMs = winner.ms;
      break;
    } catch {
      // All candidates in this tier failed or timed out; continue to next tier
    }
  }

  els.connectServerBtn.disabled = false;

  if (!chosen) {
    els.connectionStatus.textContent =
      'Could not reach any HTTPS connection for this server (LAN, WAN, and Relay all failed or were blocked).';
    return;
  }

  state.activeServer = server;
  state.activeConnection = chosen;

  const accessMode = server.owned ? 'owner' : 'shared';
  const route = chosen.local ? 'LAN' : 'WAN';
  const relayUsed = Boolean(chosen.relay);

  state.diagnostics.accessMode = accessMode;
  state.diagnostics.route = route;
  state.diagnostics.relayUsed = relayUsed;
  state.diagnostics.media = null;
  state.diagnostics.initialPlayback = null;
  state.diagnostics.unbufferedSeek = null;
  renderDiagnostics();

  els.relayWarning.hidden = !relayUsed;
  els.connectionStatus.textContent = `Connected to "${server.name}" (${accessMode} · ${route}${relayUsed ? ' · RELAY' : ' · direct'} · ${latencyMs} ms).`;

  els.libraryCard.hidden = false;
  await loadLibrarySections();
}

// --- Direct Plex API Helper (never sends custom X-Plex-* headers) ---
async function plexServerGet(pathAndQuery) {
  if (!state.activeServer || !state.activeConnection) {
    throw new Error('No active Plex server connection.');
  }
  const serverToken = state.activeServer.accessToken;
  const sep = pathAndQuery.includes('?') ? '&' : '?';
  const url = `${state.activeConnection.uri}${pathAndQuery}${sep}X-Plex-Token=${encodeURIComponent(serverToken)}`;
  const res = await fetch(url, {
    headers: { Accept: 'application/json' },
    mode: 'cors',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (!res.ok) {
    throw new Error(`Plex server request failed (HTTP ${res.status})`);
  }
  return res.json();
}

// --- Library & Title Picker ---
async function loadLibrarySections() {
  els.sectionSelect.innerHTML = '';
  els.itemsList.innerHTML = '';
  els.partsCard.hidden = true;
  els.episodesBar.hidden = true;
  state.browsingShow = null;
  els.libraryStatus.textContent = 'Loading library sections...';

  try {
    const data = await plexServerGet('/library/sections');
    const dirs = data?.MediaContainer?.Directory || [];
    const videoSections = dirs.filter((d) => d.type === 'movie' || d.type === 'show');
    state.sections = videoSections;

    if (videoSections.length === 0) {
      els.libraryStatus.textContent = 'No Movie or Show library sections found.';
      return;
    }

    for (const sec of videoSections) {
      const opt = document.createElement('option');
      opt.value = sec.key;
      opt.textContent = `${sec.title} (${sec.type})`;
      els.sectionSelect.appendChild(opt);
    }

    state.activeSection = videoSections[0];
    await loadSectionItems();
  } catch (err) {
    els.libraryStatus.textContent = `Could not load sections: ${redactSecrets(err?.message || err)}`;
  }
}

async function loadSectionItems(query = '') {
  const sec = state.activeSection;
  if (!sec) return;
  state.browsingShow = null;
  els.episodesBar.hidden = true;
  els.itemsList.innerHTML = '';
  els.libraryStatus.textContent = query ? `Searching "${query}"...` : `Loading ${sec.title}...`;

  try {
    const params = new URLSearchParams();
    params.set('X-Plex-Container-Start', '0');
    params.set('X-Plex-Container-Size', '80');
    if (query.trim()) {
      params.set('title', query.trim());
    }
    const data = await plexServerGet(`/library/sections/${encodeURIComponent(sec.key)}/all?${params.toString()}`);
    const list = data?.MediaContainer?.Metadata || [];
    state.items = list;
    renderItemsList(list, sec.type === 'show');
    els.libraryStatus.textContent =
      list.length === 0 ? 'No matching items.' : `Showing ${list.length} item${list.length === 1 ? '' : 's'}.`;
  } catch (err) {
    els.libraryStatus.textContent = `Could not load items: ${redactSecrets(err?.message || err)}`;
  }
}

async function loadShowEpisodes(showItem) {
  state.browsingShow = showItem;
  els.episodesBar.hidden = false;
  els.selectedShowName.textContent = showItem.title || 'Show';
  els.itemsList.innerHTML = '';
  els.libraryStatus.textContent = 'Loading episodes...';

  try {
    const data = await plexServerGet(
      `/library/metadata/${encodeURIComponent(showItem.ratingKey)}/allLeaves?X-Plex-Container-Start=0&X-Plex-Container-Size=100`,
    );
    const episodes = data?.MediaContainer?.Metadata || [];
    state.items = episodes;
    renderItemsList(episodes, false);
    els.libraryStatus.textContent = `${episodes.length} episode${episodes.length === 1 ? '' : 's'}.`;
  } catch (err) {
    els.libraryStatus.textContent = `Could not load episodes: ${redactSecrets(err?.message || err)}`;
  }
}

function renderItemsList(items, isShowList) {
  els.itemsList.innerHTML = '';
  for (const item of items) {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'item-btn';

    const titleSpan = document.createElement('span');
    if (item.type === 'episode') {
      const s = item.parentIndex != null ? `S${String(item.parentIndex).padStart(2, '0')}` : '';
      const e = item.index != null ? `E${String(item.index).padStart(2, '0')}` : '';
      const prefix = s || e ? `${s}${e} · ` : '';
      titleSpan.textContent = `${prefix}${item.title || 'Untitled'}`;
    } else {
      titleSpan.textContent = item.title || 'Untitled';
    }

    const metaSpan = document.createElement('span');
    metaSpan.className = 'item-meta';
    if (isShowList) {
      metaSpan.textContent = item.leafCount ? `${item.leafCount} eps` : 'Show';
    } else if (item.year) {
      metaSpan.textContent = String(item.year);
    } else if (item.duration) {
      metaSpan.textContent = formatTime(Number(item.duration) / 1000);
    }

    btn.append(titleSpan, metaSpan);
    btn.addEventListener('click', () => {
      if (item.type === 'show') {
        void loadShowEpisodes(item);
      } else {
        for (const b of els.itemsList.querySelectorAll('.item-btn.selected')) {
          b.classList.remove('selected');
        }
        btn.classList.add('selected');
        void loadItemMetadata(item.ratingKey);
      }
    });

    li.appendChild(btn);
    els.itemsList.appendChild(li);
  }
}

async function loadItemMetadata(ratingKey) {
  els.partsCard.hidden = false;
  els.selectedItemTitle.textContent = 'Loading media details...';
  els.partsList.innerHTML = '';

  try {
    const data = await plexServerGet(`/library/metadata/${encodeURIComponent(ratingKey)}`);
    const item = data?.MediaContainer?.Metadata?.[0];
    if (!item) {
      els.selectedItemTitle.textContent = 'Metadata not found.';
      return;
    }
    state.selectedItem = item;

    const label =
      item.type === 'episode' && item.grandparentTitle
        ? `${item.grandparentTitle} — ${item.title}`
        : `${item.title}${item.year ? ` (${item.year})` : ''}`;
    els.selectedItemTitle.textContent = label;

    const mediaList = Array.isArray(item.Media) ? item.Media : [];
    if (mediaList.length === 0) {
      els.partsList.textContent = 'No media streams found for this item.';
      return;
    }

    let renderedCount = 0;
    for (const media of mediaList) {
      const parts = Array.isArray(media.Part) ? media.Part : [];
      const isSinglePart = parts.length === 1;

      for (const part of parts) {
        renderedCount++;
        const container = String(part.container || media.container || 'unknown').toLowerCase();
        const videoCodec = String(media.videoCodec || 'unknown').toLowerCase();
        const audioCodec = String(media.audioCodec || 'unknown').toLowerCase();
        const resolution =
          media.width && media.height
            ? `${media.width}x${media.height}`
            : media.videoResolution
              ? `${media.videoResolution}p`
              : 'unknown';
        const durationSec = Number(part.duration || media.duration || item.duration || 0) / 1000;
        const sizeBytes = Number(part.size || 0);
        const isIdeal =
          isSinglePart &&
          container === 'mp4' &&
          (videoCodec === 'h264' || videoCodec === 'avc1') &&
          audioCodec === 'aac';

        const card = document.createElement('div');
        card.className = `part-card${isIdeal ? ' ideal' : ''}`;

        const top = document.createElement('div');
        top.className = 'part-top';

        const title = document.createElement('strong');
        title.textContent = `${container.toUpperCase()} · ${videoCodec.toUpperCase()} / ${audioCodec.toUpperCase()} · ${resolution}`;

        const badge = document.createElement('span');
        if (isIdeal) {
          badge.className = 'badge badge-ok';
          badge.textContent = 'Ideal (H.264/AAC MP4)';
        } else if (!isSinglePart) {
          badge.className = 'badge badge-warn';
          badge.textContent = 'Multi-part';
        } else {
          badge.className = 'badge badge-neutral';
          badge.textContent = 'Single-part';
        }
        top.append(title, badge);

        const specs = document.createElement('div');
        specs.className = 'part-specs mono';
        specs.textContent = `Size: ${formatSizeMB(sizeBytes)} · Duration: ${formatTime(durationSec)}`;

        const loadBtn = document.createElement('button');
        loadBtn.type = 'button';
        loadBtn.className = isIdeal ? 'btn btn-accent btn-sm' : 'btn btn-primary btn-sm';
        loadBtn.textContent = 'Load in UbuPlayer';
        loadBtn.disabled = !isSinglePart || !part.key;
        loadBtn.addEventListener('click', () => {
          loadMediaInUbuPlayer({
            item,
            media,
            part,
            summary: {
              container,
              videoCodec,
              audioCodec,
              resolution,
              fileSizeMB: Number.isFinite(sizeBytes) && sizeBytes > 0 ? Number((sizeBytes / (1024 * 1024)).toFixed(1)) : 0,
              durationSec: Math.round(durationSec),
            },
          });
        });

        card.append(top, specs, loadBtn);
        els.partsList.appendChild(card);
      }
    }

    if (renderedCount === 0) {
      els.partsList.textContent = 'No playable media parts found.';
    }
  } catch (err) {
    els.selectedItemTitle.textContent = `Metadata error: ${redactSecrets(err?.message || err)}`;
  }
}

// --- UbuPlayer Lifecycle & Controls ---
function destroyPlayer() {
  state.playerLoadId++;
  state.seekTestRunning = false;
  if (state.uiTimer) {
    clearInterval(state.uiTimer);
    state.uiTimer = null;
  }
  if (state.player) {
    try {
      state.player.destroy();
    } catch {}
    state.player = null;
  }
  els.stageContainer.innerHTML =
    '<div class="stage-placeholder">Select a media file to start direct playback via UbuPlayer.</div>';
  els.playerErrorBox.hidden = true;
  els.playerErrorBox.textContent = '';
  els.playPauseBtn.disabled = true;
  els.playPauseBtn.textContent = 'Play';
  els.muteBtn.disabled = true;
  els.muteBtn.textContent = 'Mute';
  els.volumeSlider.disabled = true;
  els.seekSlider.disabled = true;
  els.seekSlider.value = '0';
  els.seekTestBtn.disabled = true;
  els.timeDisplay.textContent = '00:00 / 00:00';
  els.bufferedRangesText.textContent = 'none';
  els.bufferTrack.innerHTML = '';
  setBadge(els.playerStateBadge, 'Idle', 'neutral');
}

function loadMediaInUbuPlayer({ item, media, part, summary }) {
  if (!state.activeServer || !state.activeConnection) return;

  // Always destroy old player and create a brand-new <canvas> before transferControlToOffscreen()
  destroyPlayer();
  const loadId = ++state.playerLoadId;

  const canvas = document.createElement('canvas');
  canvas.id = 'ubuplayer-canvas';
  els.stageContainer.innerHTML = '';
  els.stageContainer.appendChild(canvas);

  const serverToken = state.activeServer.accessToken;
  const mediaUrl = `${state.activeConnection.uri}${part.key}?download=1&X-Plex-Token=${encodeURIComponent(serverToken)}`;
  const durationSec = Number(part.duration || media.duration || item.duration || 0) / 1000;

  state.diagnostics.media = summary;
  state.diagnostics.initialPlayback = {
    status: 'LOADING',
    readyState: 0,
    videoWidth: 0,
    videoHeight: 0,
    framesPresented: 0,
    errorKind: null,
    errorStatus: null,
    errorMessage: null,
  };
  state.diagnostics.unbufferedSeek = null;
  renderDiagnostics();

  setBadge(els.playerStateBadge, 'Loading', 'warn');

  const player = new UbuPlayer(
    canvas,
    { url: mediaUrl, direct: true, fileSize: Number(part.size) },
    () => 0,
    (msg, err) => {
      if (state.playerLoadId !== loadId) return;
      handlePlayerFailure(msg, err);
    },
    {
      duration: durationSec,
      volume: Number(els.volumeSlider.value) || 1,
      muted: false,
      onStateChange: (type) => {
        if (state.playerLoadId !== loadId) return;
        updatePlayerUi(type);
      },
    },
  );

  state.player = player;
  els.playPauseBtn.disabled = false;
  els.muteBtn.disabled = false;
  els.volumeSlider.disabled = false;
  els.seekSlider.disabled = false;
  els.seekTestBtn.disabled = false;
  if (Number.isFinite(durationSec) && durationSec > 0) {
    els.seekSlider.max = String(durationSec);
  }

  // Attempt playback immediately since loadMediaInUbuPlayer is triggered by a user click gesture
  void player.play().catch((err) => {
    if (state.playerLoadId !== loadId) return;
    if (err?.name === 'NotAllowedError') {
      setBadge(els.playerStateBadge, 'Ready (click Play)', 'neutral');
    }
  });

  state.uiTimer = setInterval(() => {
    if (state.playerLoadId !== loadId || !state.player || state.player.destroyed) return;
    updatePlayerUi('tick');
  }, 200);
}

function handlePlayerFailure(msg, err) {
  const safeMsg = redactSecrets(msg || err?.message || 'Playback failed.');
  const kind = err?.kind || null;
  const status = err?.status || null;

  els.playerErrorBox.hidden = false;
  els.playerErrorBox.textContent = `UbuPlayer error${kind ? ` [${kind}]` : ''}${status ? ` (HTTP ${status})` : ''}: ${safeMsg}`;
  setBadge(els.playerStateBadge, 'Failed', 'error');

  if (state.diagnostics.initialPlayback && state.diagnostics.initialPlayback.status !== 'PASS') {
    state.diagnostics.initialPlayback = {
      ...state.diagnostics.initialPlayback,
      status: 'FAIL',
      errorKind: kind,
      errorStatus: status,
      errorMessage: safeMsg,
    };
  }
  if (state.seekTestRunning) {
    state.seekTestRunning = false;
    state.diagnostics.unbufferedSeek = {
      ...(state.diagnostics.unbufferedSeek || {}),
      status: 'FAIL',
      errorKind: kind,
      errorStatus: status,
      errorMessage: safeMsg,
    };
    els.seekTestBtn.disabled = false;
  }
  renderDiagnostics();
}

function updatePlayerUi(eventType) {
  const p = state.player;
  if (!p || p.destroyed) return;

  const duration = Number.isFinite(p.duration) && p.duration > 0 ? p.duration : Number(els.seekSlider.max) || 0;
  const current = Number.isFinite(p.currentTime) ? p.currentTime : 0;

  if (duration > 0) {
    els.seekSlider.max = String(duration);
  }
  if (!state.isScrubbing) {
    els.seekSlider.value = String(current);
  }

  els.timeDisplay.textContent = `${formatTime(current)} / ${formatTime(duration)}`;
  els.playPauseBtn.textContent = p.paused ? 'Play' : 'Pause';
  els.muteBtn.textContent = p.muted ? 'Unmute' : 'Mute';

  // Render buffered ranges (visual + numeric)
  const ranges = Array.isArray(p.bufferedRanges) ? p.bufferedRanges : [];
  if (ranges.length === 0) {
    els.bufferedRangesText.textContent = 'none';
    els.bufferTrack.innerHTML = '';
  } else {
    els.bufferedRangesText.textContent = ranges
      .map(([a, b]) => `[${formatTime(a)}–${formatTime(b)}]`)
      .join('  ');

    els.bufferTrack.innerHTML = '';
    if (duration > 0) {
      for (const [a, b] of ranges) {
        const seg = document.createElement('div');
        seg.className = 'buffer-seg';
        const leftPct = Math.max(0, Math.min(100, (a / duration) * 100));
        const widthPct = Math.max(0.4, Math.min(100 - leftPct, ((b - a) / duration) * 100));
        seg.style.left = `${leftPct}%`;
        seg.style.width = `${widthPct}%`;
        els.bufferTrack.appendChild(seg);
      }
    }
  }

  // Update player status badge
  if (p.seeking) {
    setBadge(els.playerStateBadge, 'Seeking...', 'warn');
  } else if (!p.paused && p.readyState >= 3) {
    setBadge(els.playerStateBadge, 'Playing', 'ok');
  } else if (p.paused && p.readyState >= 2) {
    setBadge(els.playerStateBadge, 'Paused', 'neutral');
  } else if (eventType === 'waiting') {
    setBadge(els.playerStateBadge, 'Buffering...', 'warn');
  }

  // Track initial playback PASS once frames are presented and readyState >= 2
  const frames = p.totalVideoFrames || 0;
  if (state.diagnostics.initialPlayback) {
    const ip = state.diagnostics.initialPlayback;
    ip.readyState = p.readyState;
    ip.videoWidth = p.videoWidth || 0;
    ip.videoHeight = p.videoHeight || 0;
    ip.framesPresented = frames;
    if (ip.status !== 'FAIL' && frames > 0 && p.readyState >= 2 && p.videoWidth > 0 && p.videoHeight > 0) {
      ip.status = 'PASS';
    }
    renderDiagnostics();
  }
}

// --- Unbuffered Seek Verification ---
function chooseUnbufferedTarget(player, duration) {
  const candidates = [0.5, 0.75, 0.85, 0.35, 0.9, 0.2];
  for (const frac of candidates) {
    const t = Math.floor(duration * frac);
    if (t > 2 && t < duration - 3 && !player.isBufferedAt(t, 5)) {
      return t;
    }
  }
  // Fallback: scan in 5% steps for any timestamp not buffered within 1s
  for (let frac = 0.55; frac <= 0.92; frac += 0.05) {
    const t = Math.floor(duration * frac);
    if (t > 2 && t < duration - 3 && !player.isBufferedAt(t, 1)) {
      return t;
    }
  }
  return Math.floor(duration * 0.5);
}

async function runUnbufferedSeekTest() {
  const player = state.player;
  if (!player || player.destroyed || state.seekTestRunning) return;

  const duration = Number(player.duration);
  if (!Number.isFinite(duration) || duration < 8) {
    state.diagnostics.unbufferedSeek = {
      status: 'FAIL',
      targetSec: null,
      wasUnbufferedBeforeSeek: null,
      seekLatencyMs: null,
      errorKind: 'invalid-duration',
      errorStatus: null,
      errorMessage: 'Media duration is too short or unknown for unbuffered seek test.',
    };
    renderDiagnostics();
    return;
  }

  state.seekTestRunning = true;
  els.seekTestBtn.disabled = true;
  const loadId = state.playerLoadId;

  const targetSec = chooseUnbufferedTarget(player, duration);
  const wasUnbufferedBeforeSeek = player.isBufferedAt(targetSec, 1) === false;

  state.diagnostics.unbufferedSeek = {
    status: 'RUNNING',
    targetSec,
    wasUnbufferedBeforeSeek,
    seekLatencyMs: null,
    errorKind: null,
    errorStatus: null,
    errorMessage: null,
  };
  renderDiagnostics();

  if (!wasUnbufferedBeforeSeek) {
    state.seekTestRunning = false;
    els.seekTestBtn.disabled = false;
    state.diagnostics.unbufferedSeek = {
      status: 'FAIL',
      targetSec,
      wasUnbufferedBeforeSeek: false,
      seekLatencyMs: 0,
      errorKind: 'already-buffered',
      errorStatus: null,
      errorMessage: 'Could not find an unbuffered target timestamp (file may already be fully buffered).',
    };
    renderDiagnostics();
    return;
  }

  const startPerf = performance.now();
  const TIMEOUT_MS = 25000;

  try {
    await new Promise((resolve, reject) => {
      let seekedSeen = false;
      let done = false;

      const cleanup = () => {
        clearTimeout(timeoutId);
        clearInterval(checkTimer);
        player.removeEventListener('seeked', onSeeked);
      };

      const finish = (err) => {
        if (done) return;
        done = true;
        cleanup();
        if (err) reject(err);
        else resolve();
      };

      const onSeeked = () => {
        seekedSeen = true;
      };

      const timeoutId = setTimeout(() => {
        finish(new Error(`Timed out waiting for seeked + 0.5s advance past ${targetSec}s.`));
      }, TIMEOUT_MS);

      const checkTimer = setInterval(() => {
        if (state.playerLoadId !== loadId || player.destroyed) {
          finish(new Error('Player was destroyed or failed during seek test.'));
          return;
        }
        if (seekedSeen && !player.seeking && player.currentTime >= targetSec + 0.5) {
          finish();
        }
      }, 50);

      player.addEventListener('seeked', onSeeked);
      player.seek(targetSec);
      if (player.paused) {
        void player.play().catch((err) => finish(err));
      }
    });

    const elapsedMs = Math.round(performance.now() - startPerf);
    state.diagnostics.unbufferedSeek = {
      status: 'PASS',
      targetSec,
      wasUnbufferedBeforeSeek,
      seekLatencyMs: elapsedMs,
      errorKind: null,
      errorStatus: null,
      errorMessage: null,
    };
  } catch (err) {
    const elapsedMs = Math.round(performance.now() - startPerf);
    // Preserve any more specific error already captured by handlePlayerFailure
    if (state.diagnostics.unbufferedSeek?.status !== 'FAIL') {
      state.diagnostics.unbufferedSeek = {
        status: 'FAIL',
        targetSec,
        wasUnbufferedBeforeSeek,
        seekLatencyMs: elapsedMs,
        errorKind: err?.kind || 'seek-test-error',
        errorStatus: err?.status || null,
        errorMessage: redactSecrets(err?.message || err),
      };
    }
  } finally {
    state.seekTestRunning = false;
    if (state.player && !state.player.destroyed) {
      els.seekTestBtn.disabled = false;
    }
    renderDiagnostics();
  }
}

// --- Event Listeners ---
els.signInBtn.addEventListener('click', () => void startPlexPinFlow());
els.cancelPinBtn.addEventListener('click', () => cancelPinPolling());
els.signOutBtn.addEventListener('click', () => signOut());

els.refreshServersBtn.addEventListener('click', () => void loadPlexServers());
els.connectServerBtn.addEventListener('click', () => void connectSelectedServer());

els.sectionSelect.addEventListener('change', () => {
  const sec = state.sections.find((s) => String(s.key) === String(els.sectionSelect.value));
  if (sec) {
    state.activeSection = sec;
    els.searchInput.value = '';
    void loadSectionItems();
  }
});

els.searchForm.addEventListener('submit', (ev) => {
  ev.preventDefault();
  void loadSectionItems(els.searchInput.value);
});

els.backToShowsBtn.addEventListener('click', () => {
  void loadSectionItems(els.searchInput.value);
});

els.playPauseBtn.addEventListener('click', async () => {
  const p = state.player;
  if (!p || p.destroyed) return;
  if (p.paused) {
    try {
      await p.play();
    } catch (err) {
      handlePlayerFailure('Play failed', err);
    }
  } else {
    p.pause();
  }
  updatePlayerUi('toggle');
});

els.muteBtn.addEventListener('click', () => {
  const p = state.player;
  if (!p || p.destroyed) return;
  p.setAudio(p.volume, !p.muted);
  updatePlayerUi('volumechange');
});

els.volumeSlider.addEventListener('input', () => {
  const p = state.player;
  if (!p || p.destroyed) return;
  const vol = Number(els.volumeSlider.value);
  p.setAudio(vol, vol === 0 ? true : false);
  updatePlayerUi('volumechange');
});

els.seekSlider.addEventListener('pointerdown', () => {
  state.isScrubbing = true;
});

els.seekSlider.addEventListener('input', () => {
  const p = state.player;
  if (!p || p.destroyed) return;
  const duration = Number(els.seekSlider.max) || 0;
  els.timeDisplay.textContent = `${formatTime(Number(els.seekSlider.value))} / ${formatTime(duration)}`;
});

els.seekSlider.addEventListener('change', () => {
  state.isScrubbing = false;
  const p = state.player;
  if (!p || p.destroyed) return;
  p.seek(Number(els.seekSlider.value));
});

els.seekTestBtn.addEventListener('click', () => void runUnbufferedSeekTest());

els.copyReportBtn.addEventListener('click', async () => {
  const report = buildSpike1Report();
  try {
    await navigator.clipboard.writeText(report);
    const prev = els.copyReportBtn.textContent;
    els.copyReportBtn.textContent = 'Copied!';
    setTimeout(() => {
      els.copyReportBtn.textContent = prev;
    }, 1800);
  } catch {
    els.copyReportBtn.textContent = 'Copy failed';
  }
});

// --- Boot ---
warmUbuPlayerGpu();
renderDiagnostics();
if (state.plexToken) {
  onSignedIn();
}
