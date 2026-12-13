import { glyphs } from '/shared/icons-data.mjs';
import { icon, volumeName } from '/icons.js';
import * as uburoomControls from '/watch-controls.js';
import * as uburoomPlayback from '/playback-policy.js';
import * as uburoomPlayerUI from '/watch-player-ui.js';
import * as uburoomQueueUI from '/watch-queue-ui.js';
import * as uburoomShare from '/watch-share.js';
import { formatSubtitleOffset, normalizeSubtitleOffset, parseSubtitleText, uburoomSubtitles } from '/watch-subtitles.js';
import { mount as mountLibrary } from '/watch-library.js';
import { mount as mountSidebar } from '/watch-sidebar.js';
import {
  buildMediaDescriptor, createPlexLibraryAdapter, discoverServers, getMetadata,
  getStoredAuth, resolveMediaForViewer, signInWithPlex, signOutPlex,
} from './plex.js';
import { QUALITIES, SUPPORTS_WEBCODECS, createWatchPlayer } from './player.js';
import { createRoomClient } from './room.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const PREFS_KEY = 'watchnight.playerPrefs';
const PHONE_MQ = matchMedia('(max-width: 700px), (pointer: coarse) and (max-height: 700px)');
const SINGLE_COL_MQ = matchMedia('(max-width: 1100px)');
let pipWindow = null;
const $ = id => document.getElementById(id) || pipWindow?.document?.getElementById(id);

const DEFAULT_PREFS = {
  volume: 100,
  muted: false,
  hdrMode: 'auto',
  tonemap: 'dynamic',
  deband: 'auto',
  scaling: 'high',
  bufferPreset: 'auto',
  syncCorrection: 'speed',
  audioMode: 'normal',
  audioOutput: 'auto',
  useUbuPlayer: SUPPORTS_WEBCODECS,
  subtitleMode: 'auto',
  subtitleColor: '#ffffff',
  subtitleSize: 'medium',
  subtitlePosition: 'video',
  subtitleBg: 'shadow',
  subtitleBrightness: 100,
};

function loadPrefs() {
  try { return { ...DEFAULT_PREFS, ...(JSON.parse(localStorage.getItem(PREFS_KEY) || 'null') || {}) }; }
  catch { return { ...DEFAULT_PREFS }; }
}
function savePrefs() {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch {}
}

function mountIconSprite() {
  const sprite = $('icon-sprite');
  const defs = document.createElementNS(SVG_NS, 'defs');
  for (const [id, shapes] of Object.entries(glyphs)) {
    const sym = document.createElementNS(SVG_NS, 'symbol');
    sym.setAttribute('id', `icon-${id}`);
    sym.setAttribute('viewBox', id === 'oomark' ? '528.41 544.4 298.99 249.1061' : '0 0 24 24');
    if (id !== 'oomark' && id !== 'brand-youtube') {
      sym.setAttribute('fill', 'currentColor');
      sym.setAttribute('stroke', 'none');
      sym.setAttribute('fill-rule', 'evenodd');
    }
    for (const [tag, attrs] of shapes) {
      const el = document.createElementNS(SVG_NS, tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      sym.append(el);
    }
    defs.append(sym);
  }
  sprite.replaceChildren(defs);
}

function setBtn(el, iconName, label = '') {
  if (!el) return;
  const nodes = [icon(document, iconName)];
  if (label) {
    const s = document.createElement('span');
    s.textContent = label;
    nodes.push(s);
  }
  el.replaceChildren(...nodes);
}

function fmtTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

function parseRoomCode(input) {
  const s = String(input || '').trim();
  const m = /\/r\/([a-z0-9]{6,16})(?:[/?#]|$)/i.exec(s)
    || /^([a-z0-9]{6,16})$/i.exec(s);
  return m ? m[1].toLowerCase() : '';
}

mountIconSprite();
$('account-icon').replaceChildren(icon(document, 'user'));
setBtn($('signout-btn'), 'logout');
setBtn($('empty-browse'), 'clapperboard', 'Browse media');
setBtn($('empty-share'), 'share', 'Invite');
setBtn($('join-playback'), 'play');
setBtn($('player-play'), 'play');
setBtn($('previous'), 'start');
setBtn($('seek-back'), 'back');
setBtn($('seek-forward'), 'forward');
setBtn($('next'), 'end');
setBtn($('tracks-open'), 'settings');
setBtn($('player-mute'), 'volume');
setBtn($('pip'), 'pip');
setBtn($('theater'), 'theater');
setBtn($('fullscreen'), 'fullscreen');
setBtn($('tracks-close'), 'close');
$('media-symbol').replaceChildren(icon(document, 'clapperboard'));
$('room-symbol').replaceChildren(icon(document, 'armchair-2'));
setBtn($('library-top'), 'arrow-bar-to-up', 'Back to top');
setBtn($('room-copy'), 'copy');
setBtn($('room-share'), 'share', 'Share');
setBtn($('room-share-dismiss'), 'close');
setBtn($('room-share-copy'), 'copy', 'Copy');
setBtn($('room-share-personal'), 'share');
setBtn($('close-room'), 'logout', 'Leave room');
setBtn($('section-tab-room'), 'armchair-2', 'Room');
setBtn($('section-tab-queue'), 'queue-cards', 'Queue');
setBtn($('section-tab-media'), 'clapperboard', 'Media');
$('lobby-icon-direct').replaceChildren(icon(document, 'clapperboard'));
$('lobby-icon-libraries').replaceChildren(icon(document, 'users'));
$('lobby-icon-auth').replaceChildren(icon(document, 'lock'));
$('library-signed-out-icon').replaceChildren(icon(document, 'clapperboard'));

const prefs = loadPrefs();
let auth = getStoredAuth();
let servers = [];
let serversPromise = null;
const serverWaiters = new Set();
const roomReadyWaiters = new Set();
let pendingAutoRoom = null;
let roomClient = null;
let currentRoomId = null;
let pendingRoomId = parseRoomCode(location.pathname);
let activeSection = 'media';
let resolveSeq = 0;
let trackInfo = { audioTracks: [], subtitleTracks: [], selectedAudioId: null, selectedSubtitleId: null, format: 'ubuplayer', quality: 'direct' };
let localSubFile = null;
let mediaError = '';
let scrubbing = false;
let seekFeedbackTimer = null;

const plexAdapter = createPlexLibraryAdapter(() => servers);

let captions = null;
const watchPlayer = createWatchPlayer({
  video: $('video'),
  stage: $('stage'),
  getCaptions: () => captions,
  getPrefs: () => prefs,
  onTracks: info => {
    trackInfo = { ...trackInfo, ...info };
    renderTrackControls();
    playerUI.render();
  },
  onError: msg => {
    mediaError = msg || '';
    roomClient?.markMediaError(mediaError);
    $('ready-status').textContent = mediaError;
  },
  onReady: () => {
    mediaError = '';
    $('ready-status').textContent = '';
    showRoomStatus('');
    const st = roomClient?.getState();
    if (st?.mediaVersion) roomClient.markMediaLoaded(st.mediaVersion);
    renderTransport();
    playerUI.render();
  },
  onEnded: () => roomClient?.notifyEnded(),
});
watchPlayer.setVolume(prefs.volume / 100, prefs.muted);

captions = new uburoomSubtitles(
  watchPlayer.surface,
  value => {
    $('track-status').textContent = value?.message || '';
    const cc = $('captions-toggle');
    if (cc) {
      cc.dataset.loading = value?.loading ? 'true' : 'false';
      if (value?.loading) cc.setAttribute('aria-busy', 'true');
      else cc.removeAttribute('aria-busy');
    }
  },
  mediaTime => (Number.isFinite(mediaTime) ? mediaTime : watchPlayer.surface.currentTime()),
);

function buildPlayerUIState() {
  const st = roomClient?.getState();
  const audio = trackInfo.audioTracks || [];
  const subtitles = [
    ...(localSubFile ? [{ id: 'local', title: localSubFile.name, language: 'Local', available: true }] : []),
    ...(trackInfo.subtitleTracks || []),
  ];
  return {
    id: currentRoomId || '',
    epoch: st?.epoch,
    mediaId: st?.media?.id || '',
    mediaVersion: st?.mediaVersion || '',
    mediaUrl: st?.media ? 'plex' : '',
    canPlayback: Boolean(st?.you?.canPlayback),
    capabilities: { seek: Boolean(st?.you?.canPlayback), chooseMedia: Boolean(st?.you?.canChooseMedia) },
    quality: watchPlayer.getQuality(),
    format: watchPlayer.getLocalFile() ? 'local' : watchPlayer.getMode(),
    chapters: [],
    state: { paused: st?.state?.paused !== false, muted: prefs.muted, volume: prefs.volume },
    tracks: {
      audio,
      subtitles,
      audioId: trackInfo.selectedAudioId || '',
      subtitleId: localSubFile ? 'local' : (trackInfo.selectedSubtitleId || ''),
      subtitleDelivery: trackInfo.subtitleDelivery || 'auto',
      subtitleOffset: captions.offset || 0,
    },
  };
}

const playerUI = uburoomPlayerUI.mount({
  getState: buildPlayerUIState,
  execute: (actionOrCmd, args) => {
    const action = typeof actionOrCmd === 'object' ? actionOrCmd?.action : actionOrCmd;
    const cmdArgs = typeof actionOrCmd === 'object' ? actionOrCmd?.args : args;
    if (!action) return Promise.resolve();
    if (action === 'media.toggle') watchPlayer.unlockAudio();
    roomClient?.sendCommand(action, cmdArgs || {});
    return Promise.resolve();
  },
  fail: msg => showRoomStatus(msg),
  beforeSettings: () => {
    renderMediaInfo();
    renderTrackControls();
  },
  afterSettings: () => {},
  changeTrack: async patch => {
    const getTarget = () => roomClient?.expectedPosition() ?? watchPlayer.surface.currentTime();
    if ('quality' in patch) watchPlayer.setQuality(patch.quality, getTarget);
    if ('audioId' in patch) watchPlayer.setAudioTrack(patch.audioId, getTarget);
    if ('subtitleId' in patch) {
      const subId = !patch.subtitleId || patch.subtitleId === 'off' ? null : patch.subtitleId;
      if (!subId && localSubFile) {
        localSubFile = null;
        $('local-subtitle-clear').hidden = true;
      }
      watchPlayer.setSubtitleTrack(subId, getTarget);
      trackInfo.selectedSubtitleId = subId;
    }
    if ('subtitleMode' in patch) {
      prefs.subtitleMode = patch.subtitleMode;
      savePrefs();
      watchPlayer.setSubtitleMode(patch.subtitleMode, getTarget);
    }
    renderTrackControls();
    playerUI.render();
  },
  captions,
});

function syncRoomLocation() {
  const target = currentRoomId ? `/r/${currentRoomId}` : '/';
  if (location.pathname !== target) history.replaceState(history.state, '', target);
}

function handlePopstate() {
  const code = parseRoomCode(location.pathname);
  if (code && code !== currentRoomId) {
    if (auth.token && auth.user) enterRoom(code, { push: false });
    else { pendingRoomId = code; updateAuthUI(); }
  } else if (!code && currentRoomId) {
    leaveRoom({ push: false });
  } else if (!code && pendingRoomId) {
    pendingRoomId = '';
    updateAuthUI();
  }
}
window.addEventListener('popstate', handlePopstate);

const library = mountLibrary($('library-content'), {
  request: plexAdapter.request,
  artwork: plexAdapter.artwork,
  syncRoomLocation,
  load: async (item, options) => {
    await enqueueLibraryItem(item, true, options);
    return { status: 'applied' };
  },
  close: () => {},
  addToQueue: async item => { await enqueueLibraryItem(item, false); },
  getPlayer: () => {
    const st = roomClient?.getState();
    const signedIn = Boolean(auth.token && auth.user);
    return {
      id: currentRoomId,
      durable: Boolean(currentRoomId || signedIn),
      mediaId: st?.media?.ratingKey || '',
      mediaVersion: st?.mediaVersion || '',
      canPlayback: currentRoomId ? Boolean(st?.you?.canPlayback) : signedIn,
      canManage: currentRoomId ? Boolean(st?.you?.canQueue) : signedIn,
      capabilities: {
        addQueue: currentRoomId ? Boolean(st?.you?.canQueue) : signedIn,
        chooseMedia: currentRoomId ? Boolean(st?.you?.canChooseMedia) : signedIn,
      },
    };
  },
});

const shareDialog = uburoomShare.mount({
  request: async action => {
    if (action === 'room.share') {
      const url = currentRoomId ? `${location.origin}/r/${currentRoomId}` : location.href;
      return {
        invite: { url, guestsAllowed: true, signInRequired: true },
        preview: { name: 'WatchNight' },
        configured: false,
      };
    }
    return {};
  },
  share: async (invite, title = 'WatchNight', { copy = false } = {}) => {
    const url = typeof invite === 'string' ? invite : invite?.url || '';
    if (!url) return;
    if (!copy && navigator.share) {
      await navigator.share({ title, url });
      return;
    }
    await navigator.clipboard?.writeText(url);
  },
  openLink: url => window.open(url, '_blank', 'noopener,noreferrer'),
  canNativeShare: Boolean(navigator.share),
});

function buildQueueUIState() {
  const st = roomClient?.getState();
  if (!currentRoomId || !st) return null;
  const dur = st.media?.duration || watchPlayer.surface.duration?.() || 0;
  const pos = st.media
    ? (watchPlayer.surface.currentTime() || st.state?.position || 0)
    : 0;
  return {
    id: currentRoomId,
    durable: true,
    epoch: st.epoch,
    mediaId: st.media?.ratingKey || '',
    mediaVersion: st.mediaVersion || '',
    title: st.media?.title || '',
    canBrowse: true,
    hasNext: Boolean(st.hasNext),
    autoplay: { enabled: st.autoplay?.enabled !== false },
    state: {
      paused: st.state?.paused !== false,
      position: pos,
      duration: dur,
    },
    queueSummary: st.queueSummary,
    capabilities: {
      playPause: Boolean(st.you?.canPlayback),
      addQueue: Boolean(st.you?.canQueue),
      editQueue: Boolean(st.you?.canEditQueue),
      chooseMedia: Boolean(st.you?.canChooseMedia),
      autoplay: Boolean(st.you?.canAutoplay),
    },
  };
}

async function queueArtwork(url, signal) {
  const parsed = new URL(url, location.origin);
  const serverId = parsed.searchParams.get('server') || '';
  if (serverId) await waitForServer(serverId);
  return plexAdapter.artwork(url, signal);
}

const queueUI = uburoomQueueUI.mount($('queue-content'), {
  request: async (name, params = {}, opts = {}) => {
    const st = roomClient?.getState();
    if (!st) throw new Error('Not connected to room.');
    if (name === 'room.queue') {
      const offset = Math.max(0, Number(params.args?.offset) || 0);
      const limit = Math.max(1, Number(params.args?.limit) || 100);
      const list = st.queue || [];
      return {
        items: list.slice(offset, offset + limit),
        total: list.length,
        queueRevision: st.queueSummary?.queueRevision ?? 0,
      };
    }
    if (name === 'room.history') {
      const offset = Math.max(0, Number(params.args?.offset) || 0);
      const limit = Math.max(1, Number(params.args?.limit) || 100);
      const list = st.history || [];
      return {
        items: list.slice(offset, offset + limit),
        total: list.length,
        queueRevision: st.queueSummary?.queueRevision ?? 0,
      };
    }
    if (name === 'room.queue.command') {
      const sub = params.args?.action;
      if (!sub) throw new Error('Missing queue action.');
      return roomClient.requestCommand(`queue.${sub}`, params.args, opts);
    }
    if (name === 'room.history.command') {
      const sub = params.args?.action;
      if (!sub) throw new Error('Missing history action.');
      return roomClient.requestCommand(`queue.history.${sub}`, params.args, opts);
    }
    throw new Error(`Unsupported queue request: ${name}`);
  },
  getState: buildQueueUIState,
  getMe: () => (auth.token && auth.user ? { account: auth.user } : null),
  canCreateRooms: () => true,
  fail: msg => showRoomStatus(msg),
  changed: async () => {},
  execute: async (actionOrCmd, args) => {
    const action = typeof actionOrCmd === 'object' ? actionOrCmd?.action : actionOrCmd;
    const cmdArgs = typeof actionOrCmd === 'object' ? actionOrCmd?.args : args;
    if (!action) return;
    if (action === 'media.play' || action === 'media.toggle') watchPlayer.unlockAudio();
    return roomClient?.requestCommand(action, cmdArgs || {});
  },
  browseMedia: focusLibrary,
  openLibraryItem: item => {
    focusLibrary();
    return library.openItem(item, { outside: true });
  },
  artwork: queueArtwork,
});

mountSidebar();

function syncLayoutMode() {
  document.body.dataset.layout = PHONE_MQ.matches ? 'phone' : 'desktop';
  document.body.dataset.tabs = SINGLE_COL_MQ.matches ? 'on' : 'off';
  applySectionTab(activeSection);
}
function applySectionTab(section) {
  activeSection = section;
  const tabbed = PHONE_MQ.matches || SINGLE_COL_MQ.matches;
  const map = { room: $('options-panel'), queue: $('queue-panel'), media: $('library-panel') };
  for (const [key, panel] of Object.entries(map)) {
    panel.classList.toggle('section-tab-inactive', tabbed && key !== section);
    const btn = $(`section-tab-${key}`);
    btn.setAttribute('aria-selected', String(key === section));
    btn.tabIndex = key === section ? 0 : -1;
  }
}
PHONE_MQ.addEventListener('change', syncLayoutMode);
SINGLE_COL_MQ.addEventListener('change', syncLayoutMode);
for (const btn of document.querySelectorAll('#section-tabs [role="tab"]')) {
  btn.onclick = () => applySectionTab(btn.dataset.section);
}
syncLayoutMode();

function showRoomStatus(text) {
  const el = $('room-status');
  el.textContent = text || '';
  el.hidden = !text;
}

function showSeekFeedback(text, side = '') {
  const el = $('seek-feedback');
  clearTimeout(seekFeedbackTimer);
  el.textContent = text;
  if (side) el.dataset.side = side;
  else delete el.dataset.side;
  el.hidden = !text;
  if (text) seekFeedbackTimer = setTimeout(() => { el.hidden = true; delete el.dataset.side; }, 900);
}

function applySubtitleAppearance() {
  const stage = $('stage');
  const preview = $('subtitle-preview');
  const color = /^#[0-9a-f]{6}$/i.test(prefs.subtitleColor) ? prefs.subtitleColor : '#ffffff';
  const bright = Math.max(20, Math.min(100, Number(prefs.subtitleBrightness) || 100));
  stage.style.setProperty('--subtitle-color', color);
  stage.style.setProperty('--subtitle-brightness', String(bright / 100));
  stage.dataset.subtitleBg = prefs.subtitleBg || 'shadow';
  stage.dataset.subtitleSize = prefs.subtitleSize || 'medium';
  preview.style.setProperty('--subtitle-color', color);
  preview.style.setProperty('--subtitle-brightness', String(bright / 100));
  preview.dataset.subtitleBg = prefs.subtitleBg || 'shadow';
  preview.dataset.subtitleSize = prefs.subtitleSize || 'medium';
  captions.appearance({ position: prefs.subtitlePosition || 'video', size: prefs.subtitleSize || 'medium' });
  $('subtitle-brightness').value = String(bright);
  $('subtitle-brightness-value').textContent = `${bright}%`;
  $('subtitle-color-hex').value = color;
  $('subtitle-color-picker').value = color;
  const preset = $('subtitle-color-preset');
  preset.value = [...preset.options].some(o => o.value.toLowerCase() === color.toLowerCase()) ? color.toLowerCase() : 'custom';
}

function bindSegmented(selectId, groupId, prefKey, onChange) {
  const sel = $(selectId);
  const group = $(groupId);
  const sync = val => {
    sel.value = val;
    for (const b of group.querySelectorAll('button')) {
      b.setAttribute('aria-pressed', String(b.dataset.value === val));
    }
  };
  sync(prefs[prefKey]);
  group.addEventListener('click', e => {
    const b = e.target.closest('button[data-value]');
    if (!b || b.disabled) return;
    prefs[prefKey] = b.dataset.value;
    savePrefs();
    sync(prefs[prefKey]);
    onChange?.(prefs[prefKey]);
  });
  sel.addEventListener('change', () => {
    prefs[prefKey] = sel.value;
    savePrefs();
    sync(prefs[prefKey]);
    onChange?.(prefs[prefKey]);
  });
  return sync;
}

const getTargetPos = () => roomClient?.expectedPosition() ?? watchPlayer.surface.currentTime();
bindSegmented('hdr-mode', 'hdr-mode-group', 'hdrMode', () => watchPlayer.applyPrefs(prefs, getTargetPos));
bindSegmented('video-tonemap', 'video-tonemap-group', 'tonemap', () => watchPlayer.applyPrefs(prefs, getTargetPos));
bindSegmented('video-deband', 'video-deband-group', 'deband', () => watchPlayer.applyPrefs(prefs, getTargetPos));
bindSegmented('video-scaling', 'video-scaling-group', 'scaling', () => watchPlayer.applyPrefs(prefs, getTargetPos));
bindSegmented('ubuplayer-buffer', 'ubuplayer-buffer-group', 'bufferPreset', () => watchPlayer.applyPrefs(prefs, getTargetPos));
bindSegmented('audio-mode', 'audio-mode-group', 'audioMode', val => {
  const hints = { normal: 'Original mix.', dialogue: 'Boosts speech clarity.', night: 'Levels peaks for quiet listening.' };
  $('audio-mode-hint').textContent = hints[val] || '';
  watchPlayer.applyPrefs(prefs, getTargetPos);
  playerUI.render();
});
bindSegmented('audio-output', 'audio-output-group', 'audioOutput', () => watchPlayer.applyPrefs(prefs, getTargetPos));
bindSegmented('subtitle-size', 'subtitle-size-group', 'subtitleSize', applySubtitleAppearance);
bindSegmented('subtitle-position', 'subtitle-position-group', 'subtitlePosition', applySubtitleAppearance);
bindSegmented('subtitle-bg', 'subtitle-bg-group', 'subtitleBg', applySubtitleAppearance);

$('sync-correction').value = prefs.syncCorrection;
$('sync-correction').onchange = e => { prefs.syncCorrection = e.target.value; savePrefs(); };
$('ubuplayer-enabled').checked = Boolean(prefs.useUbuPlayer && SUPPORTS_WEBCODECS);
$('ubuplayer-enabled').disabled = !SUPPORTS_WEBCODECS;
$('ubuplayer-enabled').onchange = e => {
  prefs.useUbuPlayer = e.target.checked;
  savePrefs();
  if (roomClient?.getState()?.media) {
    watchPlayer.setQuality(prefs.useUbuPlayer ? 'direct' : '720p4', getTargetPos);
  }
};
$('subtitle-mode').value = prefs.subtitleMode;
$('subtitle-mode').onchange = e => {
  prefs.subtitleMode = e.target.value;
  savePrefs();
  watchPlayer.setSubtitleMode(prefs.subtitleMode, getTargetPos);
};

$('subtitle-color-preset').onchange = e => {
  if (e.target.value !== 'custom') { prefs.subtitleColor = e.target.value; savePrefs(); applySubtitleAppearance(); }
};
$('subtitle-color-picker').oninput = e => { prefs.subtitleColor = e.target.value; savePrefs(); applySubtitleAppearance(); };
$('subtitle-color-hex').onchange = e => {
  const v = e.target.value.trim();
  if (/^#[0-9a-f]{6}$/i.test(v)) { prefs.subtitleColor = v; savePrefs(); applySubtitleAppearance(); }
};
$('subtitle-brightness').oninput = e => { prefs.subtitleBrightness = Number(e.target.value); savePrefs(); applySubtitleAppearance(); };
applySubtitleAppearance();

function setSubtitleOffset(val) {
  const next = captions.setOffset(normalizeSubtitleOffset(val));
  $('subtitle-offset').value = String(next);
  $('subtitle-delay-hint').textContent = next ? `Showing ${formatSubtitleOffset(next)}.` : 'No subtitle delay.';
  playerUI.render();
}
$('subtitle-offset-back').onclick = () => setSubtitleOffset((captions.offset || 0) - 0.5);
$('subtitle-offset-forward').onclick = () => setSubtitleOffset((captions.offset || 0) + 0.5);
$('subtitle-offset-reset').onclick = () => setSubtitleOffset(0);
$('subtitle-offset').onchange = e => setSubtitleOffset(Number(e.target.value));

$('local-file-choose').onclick = () => $('local-file-input').click();
$('local-file-input').onchange = e => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  $('local-file-status').textContent = `Local file: ${file.name}`;
  $('local-file-clear').hidden = false;
  watchPlayer.openLocalFile(file, getTargetPos);
  playerUI.render();
};
$('local-file-clear').onclick = () => {
  $('local-file-status').textContent = 'Streaming from Plex.';
  $('local-file-clear').hidden = true;
  watchPlayer.clearLocalFile(getTargetPos);
  playerUI.render();
};

$('local-subtitle-choose').onclick = () => $('local-subtitle-input').click();
$('local-subtitle-input').onchange = async e => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  if (trackInfo.selectedSubtitleId) {
    trackInfo.selectedSubtitleId = null;
    watchPlayer.setSubtitleTrack(null, getTargetPos);
  }
  localSubFile = file;
  $('local-subtitle-clear').hidden = false;
  const ext = file.name.split('.').pop()?.toLowerCase() || '';
  if (ext === 'ass' || ext === 'ssa' || ext === 'sup') {
    const data = new Uint8Array(await file.arrayBuffer());
    await captions.setLocalSubtitle({ key: `file:${file.name}:${file.size}`, format: ext === 'sup' ? 'pgs' : 'ass', data, fileName: file.name });
  } else {
    const cues = parseSubtitleText(await file.text());
    await captions.setLocalSubtitle({ key: `file:${file.name}:${file.size}`, format: 'cues', cues });
  }
  renderTrackControls();
  playerUI.render();
};
$('local-subtitle-clear').onclick = () => {
  localSubFile = null;
  $('local-subtitle-clear').hidden = true;
  captions.setLocalSubtitle(null);
  renderTrackControls();
  playerUI.render();
};

function renderTrackControls() {
  const qSel = $('quality');
  const isLocal = Boolean(watchPlayer.getLocalFile());
  qSel.replaceChildren(...QUALITIES.map(q => new Option(q.label, q.id, false, !isLocal && q.id === watchPlayer.getQuality())));
  if (isLocal) qSel.selectedIndex = -1;
  qSel.disabled = !roomClient?.getState()?.media;
  const aSel = $('audio-track');
  const aList = trackInfo.audioTracks || [];
  aSel.replaceChildren(...aList.map(t => new Option(t.title || t.language || `Audio ${t.id}`, t.id, false, t.id === trackInfo.selectedAudioId)));
  aSel.disabled = !aList.length;
  const sSel = $('subtitle-track');
  const sList = trackInfo.subtitleTracks || [];
  sSel.replaceChildren(
    new Option('Off', '', false, !trackInfo.selectedSubtitleId && !localSubFile),
    ...(localSubFile ? [new Option(localSubFile.name, 'local', false, true)] : []),
    ...sList.map(t => new Option(t.title || t.language || `Sub ${t.id}`, t.id, false, !localSubFile && t.id === trackInfo.selectedSubtitleId)),
  );
  sSel.disabled = !sList.length && !localSubFile;
}

$('quality').onchange = e => watchPlayer.setQuality(e.target.value, getTargetPos);
$('audio-track').onchange = e => {
  trackInfo.selectedAudioId = e.target.value;
  watchPlayer.setAudioTrack(e.target.value, getTargetPos);
  playerUI.render();
};
$('subtitle-track').onchange = e => {
  const val = e.target.value;
  if (val !== 'local' && localSubFile) { localSubFile = null; $('local-subtitle-clear').hidden = true; }
  trackInfo.selectedSubtitleId = val === 'local' ? null : (val || null);
  watchPlayer.setSubtitleTrack(trackInfo.selectedSubtitleId, getTargetPos);
  playerUI.render();
};

function renderMediaInfo() {
  const st = roomClient?.getState();
  const m = st?.media;
  if (!m) {
    $('media-information').textContent = 'Nothing playing.';
    $('delivery-information').textContent = '';
    return;
  }
  const bits = [
    m.width && m.height ? `${m.width}×${m.height}` : '',
    m.videoCodec?.toUpperCase(),
    m.audioCodec?.toUpperCase(),
    m.container?.toUpperCase(),
    m.bitrateKbps ? `${(m.bitrateKbps / 1000).toFixed(1)} Mbps` : '',
  ].filter(Boolean);
  $('media-information').textContent = bits.join(' · ') || m.title;
  const modeLabel = watchPlayer.getLocalFile()
    ? `Local file · UbuPlayer (${watchPlayer.getLocalFile().name})`
    : watchPlayer.getMode() === 'ubuplayer'
      ? 'UbuPlayer · Direct Plex stream (Original)'
      : `HLS · Plex transcode (${watchPlayer.getQuality()})`;
  $('delivery-information').textContent = modeLabel;
}

function renderTransport() {
  const st = roomClient?.getState();
  const hasMedia = Boolean(st?.media);
  const canPlay = Boolean(st?.you?.canPlayback && hasMedia);
  const paused = !hasMedia || st.state?.paused !== false;
  document.body.classList.toggle('idle-player', !hasMedia);
  $('empty-stage').hidden = hasMedia;
  $('stage').classList.toggle('paused', paused);
  setBtn($('player-play'), paused ? 'play' : 'pause');
  $('player-play').title = $('player-play').ariaLabel = paused ? 'Play' : 'Pause';
  const blocked = $('stage').classList.contains('blocked');
  $('player-play').disabled = !blocked && !canPlay;
  $('previous').disabled = !canPlay;
  $('seek-back').disabled = !canPlay;
  $('seek-forward').disabled = !canPlay;
  $('next').disabled = !Boolean(st?.you?.canChooseMedia && st?.hasNext);
  $('timeline').disabled = !canPlay;
  $('player-mute').disabled = !hasMedia;
  $('player-volume').disabled = !hasMedia;
  const canPiP = Boolean(window.documentPictureInPicture?.requestWindow || (document.pictureInPictureEnabled && !watchPlayer.surface.isUbuPlayer()));
  $('pip').disabled = !hasMedia || !canPiP;
  $('pip').setAttribute('aria-pressed', String(Boolean(pipWindow || document.pictureInPictureElement)));
  $('join-playback').hidden = !hasMedia || (!blocked && !canPlay);
  $('join-playback').disabled = !blocked && (!canPlay || Boolean(st?.waitingForReady));
  setBtn($('join-playback'), blocked || paused ? 'play' : 'pause');
  $('join-playback').title = $('join-playback').ariaLabel = blocked ? 'Join playback' : paused ? 'Play' : 'Pause';
  $('player-volume').value = String(prefs.volume);
  setBtn($('player-mute'), volumeName(prefs.volume, prefs.muted));
  $('player-mute').setAttribute('aria-pressed', String(prefs.muted));
  if (hasMedia) {
    $('title').textContent = st.media.title || 'Watch together';
    $('details').textContent = st.media.subtitle || '';
    const count = st.viewers?.length || 0;
    $('viewers').textContent = count === 1 ? '1 watching' : `${count} watching`;
    if (mediaError) $('ready-status').textContent = mediaError;
    else if (st.readiness?.timedOut) $('ready-status').textContent = 'Press Play to start';
    else if (st.waitingForReady) $('ready-status').textContent = 'Syncing viewers…';
    else if (blocked) $('ready-status').textContent = 'Press Play to join playback';
    else $('ready-status').textContent = '';
  } else {
    $('title').textContent = 'Watch together';
    $('details').textContent = '';
    $('viewers').textContent = '';
    $('ready-status').textContent = '';
  }
}

function seedQueueArtwork(st) {
  const all = [st?.media, ...(st?.queue || []), ...(st?.history || [])];
  for (const item of all) {
    if (item?.originMachineId && item?.ratingKey && item?.thumb) {
      plexAdapter.seedArt(item.originMachineId, item.ratingKey, item.thumb);
    }
  }
}

function notifyRoomReady(st) {
  if (!st?.you) return;
  for (const waiter of [...roomReadyWaiters]) {
    roomReadyWaiters.delete(waiter);
    waiter.resolve(st);
  }
}

function rejectRoomReady(err) {
  for (const waiter of [...roomReadyWaiters]) {
    roomReadyWaiters.delete(waiter);
    waiter.reject(err);
  }
}

function syncQueueEmptyActions(signedIn, inRoom) {
  const actions = document.querySelector('#queue-empty-screen .queue-empty-actions');
  if (!actions) return;
  let signinBtn = $('queue-signin-btn');
  if (!signinBtn) {
    signinBtn = document.createElement('button');
    signinBtn.id = 'queue-signin-btn';
    signinBtn.className = 'quiet';
    signinBtn.type = 'button';
    signinBtn.textContent = 'Sign in with Plex';
    signinBtn.onclick = () => {
      const target = $('plex-signin-btn');
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        target.focus();
        target.click();
      }
    };
    actions.prepend(signinBtn);
  }
  const allOtherBtns = [...actions.querySelectorAll('button')].filter(b => b !== signinBtn);
  const browseBtn = allOtherBtns.find(b => b.getAttribute('aria-label') === 'Browse media' || b.textContent?.trim() === 'Browse media');
  if (inRoom) {
    signinBtn.hidden = true;
    if (browseBtn) browseBtn.hidden = false;
    return;
  }
  const titleEl = document.querySelector('#queue-empty-screen .queue-empty-title');
  if (titleEl) titleEl.textContent = 'Queue is empty';
  signinBtn.hidden = signedIn;
  if (browseBtn) {
    browseBtn.hidden = !signedIn;
    browseBtn.disabled = !signedIn;
  }
}

function renderOutsideRoomPanels() {
  if (currentRoomId) return;
  const signedIn = Boolean(auth.token && auth.user);
  $('room-people-open').textContent = 'Not in a room';
  $('room-copy').disabled = true;
  $('room-share').disabled = true;
  $('room-bar').hidden = true;
  const roster = $('room-participants');
  roster.classList.remove('has-sync', 'can-kick');
  roster.style.removeProperty('--roster-rows');
  roster.style.gridTemplateColumns = 'minmax(0, 1fr)';
  const empty = document.createElement('p');
  empty.className = 'wn-room-empty';
  empty.textContent = 'Start or join a room to watch with friends.';
  roster.replaceChildren(empty);
  queueUI.render();
  syncQueueEmptyActions(signedIn, false);
}

function renderRoomState(st) {
  if (!st) return;
  notifyRoomReady(st);
  seedQueueArtwork(st);
  renderTransport();
  renderTrackControls();
  playerUI.render();
  library.setBusy(false);

  $('room-copy').disabled = false;
  $('room-share').disabled = false;
  $('room-bar').hidden = false;
  const viewers = st.viewers || [];
  $('room-people-open').textContent = viewers.length === 1 ? '1 viewer' : `${viewers.length} viewers`;
  const allHostsRow = $('all-hosts-row');
  allHostsRow.hidden = !st.you?.isCreator;
  $('all-hosts-switch').checked = Boolean(st.allHosts);

  const roster = $('room-participants');
  const isCreator = Boolean(st.you?.isCreator);
  roster.classList.add('has-sync');
  roster.classList.toggle('can-kick', isCreator);
  roster.style.setProperty('--roster-rows', String(Math.max(1, viewers.length)));
  roster.style.gridTemplateColumns = viewers.length > 8 ? 'repeat(2, minmax(0, 1fr))' : 'minmax(0, 1fr)';

  const vNodes = viewers.map(v => {
    const row = document.createElement('div');
    const canKick = Boolean(isCreator && v.userId !== st.you.userId);
    row.className = `room-person${canKick ? ' has-kick' : ''}`;

    const roleCell = document.createElement('span');
    roleCell.className = 'room-roster-role';
    if (v.role !== 'viewer') {
      roleCell.setAttribute('aria-label', v.role === 'creator' ? 'Room Leader' : 'Host');
      roleCell.title = v.role === 'creator' ? 'Room Leader' : 'Host';
      roleCell.append(icon(document, v.role === 'creator' ? 'creator' : 'host'));
    }

    const nameCell = document.createElement('span');
    nameCell.className = 'room-roster-name-cell';
    const nameText = document.createElement('span');
    nameText.className = 'room-roster-name';
    nameText.textContent = v.userId === st.you?.userId ? `${v.name} (you)` : v.name;
    nameCell.append(nameText);

    const readyCell = document.createElement('span');
    readyCell.className = 'room-roster-sync-quality';
    const dot = document.createElement('span');
    dot.className = `wn-ready-dot${v.ready || !st.media ? ' is-ready' : ''}`;
    dot.title = v.ready || !st.media ? 'Ready' : 'Loading';
    readyCell.append(dot);

    row.append(roleCell, nameCell, readyCell);

    if (canKick) {
      const kick = document.createElement('button');
      kick.className = 'icon-button room-roster-action';
      kick.type = 'button';
      kick.title = `Kick ${v.name}`;
      kick.setAttribute('aria-label', `Kick ${v.name}`);
      setBtn(kick, 'karate');
      kick.onclick = () => roomClient?.sendCommand('room.kick', { userId: v.userId });
      row.append(kick);
    }
    return row;
  });
  roster.replaceChildren(...vNodes);

  queueUI.render(st.queueSummary);
  syncQueueEmptyActions(Boolean(auth.token && auth.user), true);
}

function focusLibrary() {
  if (PHONE_MQ.matches || SINGLE_COL_MQ.matches) applySectionTab('media');
  $('library-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function ensureActiveRoom() {
  if (currentRoomId && roomClient?.getState()?.you) return { created: false };
  if (pendingAutoRoom) return pendingAutoRoom;
  pendingAutoRoom = (async () => {
    let created = false;
    if (!currentRoomId) {
      const res = await fetch('/api/rooms', { method: 'POST' });
      if (!res.ok) throw new Error('Could not create room.');
      const { roomId } = await res.json();
      created = true;
      enterRoom(roomId);
    }
    if (!roomClient?.getState()?.you) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          roomReadyWaiters.delete(waiter);
          reject(new Error('Timed out joining room.'));
        }, 8000);
        const waiter = {
          resolve: st => { clearTimeout(timer); resolve(st); },
          reject: err => { clearTimeout(timer); reject(err); },
        };
        roomReadyWaiters.add(waiter);
      });
    }
    return { created };
  })();
  try {
    return await pendingAutoRoom;
  } finally {
    pendingAutoRoom = null;
  }
}

async function enqueueLibraryItem(item, playNow, options) {
  const server = plexAdapter.findServer(item.serverId);
  if (!server) return;
  const rawId = String(item.id).split(':')[0];
  const full = await getMetadata(server, rawId);
  const desc = buildMediaDescriptor(server, full || { ratingKey: rawId, title: item.title }, auth.user?.name || 'Viewer');
  const startPosition = Number(options?.position) > 0 ? Number(options.position) : 0;
  const { created } = await ensureActiveRoom();
  await roomClient.requestCommand(playNow ? 'queue.playNow' : 'queue.add', {
    item: desc,
    ...(playNow && startPosition > 0 ? { startPosition } : {}),
  });
  if (playNow && created) {
    $('stage').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

function resetLocalFileUI() {
  watchPlayer.resetLocalFile();
  $('local-file-status').textContent = 'Streaming from Plex.';
  $('local-file-clear').hidden = true;
}

function waitForServer(machineId) {
  if (!auth.token) return Promise.resolve();
  if (machineId && servers.some(s => s.machineId === machineId)) return Promise.resolve();
  const p = initPlexServers();
  if (!p) return Promise.resolve();
  return new Promise(resolve => {
    const check = () => {
      if (machineId && servers.some(s => s.machineId === machineId)) {
        serverWaiters.delete(check);
        resolve();
      }
    };
    serverWaiters.add(check);
    p.finally(() => {
      serverWaiters.delete(check);
      resolve();
    });
  });
}

async function handleMediaChange(media) {
  const seq = ++resolveSeq;
  mediaError = '';
  watchPlayer.stop();
  resetLocalFileUI();
  localSubFile = null;
  $('local-subtitle-clear').hidden = true;
  $('stage').classList.remove('blocked');
  renderTransport();
  if (!media) {
    showRoomStatus('');
    return;
  }
  showRoomStatus('Loading…');
  await waitForServer(media.originMachineId);
  if (seq !== resolveSeq) return;
  const resolved = await resolveMediaForViewer(servers, media);
  if (seq !== resolveSeq) return;
  if (!resolved) {
    showRoomStatus('');
    mediaError = "You don't have access to this title on Plex";
    $('ready-status').textContent = mediaError;
    roomClient?.markMediaError(mediaError);
    return;
  }
  await watchPlayer.open(resolved, {
    startAt: roomClient?.initialPosition() ?? 0,
    getTarget: () => roomClient?.expectedPosition() ?? roomClient?.initialPosition() ?? 0,
  });
}

function updateAuthUI() {
  const signedIn = Boolean(auth.token && auth.user);
  if (signedIn) document.documentElement.dataset.signedIn = 'true';
  else delete document.documentElement.dataset.signedIn;
  $('account-pill').hidden = !signedIn;
  $('account-name').textContent = auth.user?.name || '';
  $('lobby-signed-out').hidden = signedIn;
  $('lobby-signed-in').hidden = !signedIn;
  $('library-signed-out').hidden = signedIn;
  $('library-content').hidden = !signedIn;
  const isInvite = Boolean(pendingRoomId && !signedIn);
  $('lobby-heading').textContent = isInvite
    ? 'You\u2019re invited to a WatchNight.'
    : 'Watch Plex together, in sync.';
  $('lobby-pitch').textContent = isInvite
    ? 'Sign in with Plex to join this room. Media streams directly between your browser and Plex—WatchNight never sees your token or video.'
    : 'Start a watch party from your Plex library and drop a link in chat. Media streams straight between each browser and Plex—WatchNight only syncs the timeline and never sees your token or video.';
  if (!currentRoomId) renderOutsideRoomPanels();
}

function applyLibraryCatalog() {
  if (!servers.length || !auth.user?.id) return;
  void library.setCatalog(auth.user.id).then(() => {
    if (currentRoomId) library.setRoom(currentRoomId);
  });
}

function initPlexServers() {
  if (!auth.token) return Promise.resolve();
  if (serversPromise) return serversPromise;
  let catalogStarted = false;
  const notify = () => { for (const fn of [...serverWaiters]) fn(); };
  serversPromise = discoverServers(auth.token, (_srv, list) => {
    servers = list;
    notify();
    if (!catalogStarted) {
      catalogStarted = true;
      applyLibraryCatalog();
    }
  }).then(list => {
    servers = list;
    notify();
    if (!catalogStarted && servers.length) applyLibraryCatalog();
  }).catch(err => {
    $('lobby-error').textContent = err.message;
    $('lobby-error').hidden = false;
  }).finally(() => {
    serversPromise = null;
  });
  return serversPromise;
}

function teardownRoom({ renderOutside = true } = {}) {
  if (pipWindow) { try { pipWindow.close(); } catch {} pipWindow = null; }
  rejectRoomReady(new Error('Left room.'));
  playerUI.reset();
  const shareEl = $('room-share-dialog');
  if (shareEl?.open) try { shareEl.close(); } catch {}
  roomClient?.close();
  roomClient = null;
  currentRoomId = null;
  mediaError = '';
  watchPlayer.stop();
  resetLocalFileUI();
  localSubFile = null;
  $('local-subtitle-clear').hidden = true;
  library.setRoom(undefined);
  document.body.classList.remove('theater');
  document.body.classList.add('outside-room', 'idle-player');
  $('theater').setAttribute('aria-pressed', 'false');
  showRoomStatus('');
  $('room-reconnect').hidden = true;
  $('stage-lobby').hidden = false;
  $('empty-stage').hidden = true;
  if (renderOutside) renderOutsideRoomPanels();
}

function enterRoom(roomId, { push = true } = {}) {
  teardownRoom({ renderOutside: false });
  currentRoomId = roomId;
  pendingRoomId = '';
  $('lobby-error').hidden = true;
  if (push && location.pathname !== `/r/${roomId}`) history.pushState(null, '', `/r/${roomId}`);
  document.body.classList.remove('outside-room');
  $('stage-lobby').hidden = true;
  $('empty-stage').hidden = false;
  $('room-copy').disabled = false;
  $('room-share').disabled = false;
  $('room-bar').hidden = false;
  library.setRoom(roomId);
  applyLibraryCatalog();
  roomClient = createRoomClient({
    roomId,
    displayName: auth.user?.name || 'Viewer',
    watchPlayer,
    getSyncCorrectionMode: () => prefs.syncCorrection,
    onState: renderRoomState,
    onMediaChange: handleMediaChange,
    onAutoplayBlocked: blocked => {
      $('stage').classList.toggle('blocked', blocked);
      renderTransport();
    },
    onError: msg => showRoomStatus(msg),
    onKicked: msg => {
      leaveRoom();
      $('lobby-error').textContent = msg;
      $('lobby-error').hidden = false;
    },
    onConnection: s => {
      if (s === 'disconnected') {
        showRoomStatus('Reconnecting…');
        $('room-reconnect').hidden = false;
      } else if (s === 'connected') {
        showRoomStatus('');
        $('room-reconnect').hidden = true;
      }
    },
  });
}

function leaveRoom({ push = true } = {}) {
  teardownRoom();
  if (push && location.pathname !== '/') history.pushState(null, '', '/');
}

setInterval(() => {
  if (!roomClient) return;
  const st = roomClient.getState();
  const dur = st?.media?.duration || watchPlayer.surface.duration?.() || 0;
  const cur = scrubbing ? Number($('timeline').value) : watchPlayer.surface.currentTime();
  const tl = $('timeline');
  $('time').textContent = fmtTime(cur);
  $('duration').textContent = fmtTime(dur);
  if (dur > 0) {
    tl.max = String(dur);
    if (!scrubbing) tl.value = String(Math.min(dur, cur));
    tl.style.setProperty('--timeline-fill', uburoomPlayback.timeline(watchPlayer.surface.buffered(), dur, cur));
  } else {
    tl.style.removeProperty('--timeline-fill');
  }
  if (st?.queueSummary) queueUI.render(st.queueSummary);
}, 250);

// Timeline scrub & hover tooltip
const timeline = $('timeline');
const tooltip = $('timeline-tooltip');
timeline.addEventListener('pointerdown', () => { scrubbing = true; });
timeline.addEventListener('pointerup', () => { scrubbing = false; });
timeline.addEventListener('input', () => {
  const dur = Number(timeline.max) || 0;
  const val = Number(timeline.value) || 0;
  if (dur > 0) {
    $('time').textContent = fmtTime(val);
    timeline.style.setProperty('--timeline-fill', uburoomPlayback.timeline(watchPlayer.surface.buffered(), dur, val));
  }
});
timeline.addEventListener('change', () => {
  scrubbing = false;
  const sec = Number(timeline.value);
  if (Number.isFinite(sec)) roomClient?.sendCommand('media.seek.absolute', { seconds: sec });
});
timeline.addEventListener('pointermove', e => {
  const dur = Number(timeline.max) || 0;
  if (!dur || timeline.disabled) { tooltip.hidden = true; return; }
  const rect = timeline.getBoundingClientRect();
  const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  tooltip.textContent = fmtTime(ratio * dur);
  tooltip.style.left = `${rect.left - timeline.parentElement.getBoundingClientRect().left + ratio * rect.width}px`;
  tooltip.hidden = false;
});
timeline.addEventListener('pointerleave', () => { tooltip.hidden = true; });

// PiP
async function togglePiP() {
  if (pipWindow) { pipWindow.close(); return; }
  if (document.pictureInPictureElement) { await document.exitPictureInPicture(); return; }
  if (window.documentPictureInPicture?.requestWindow) {
    const stage = $('stage');
    const holder = $('viewing-section');
    const win = await window.documentPictureInPicture.requestWindow({ width: 560, height: 315 });
    for (const link of document.querySelectorAll('link[rel="stylesheet"]')) {
      win.document.head.append(link.cloneNode(true));
    }
    win.document.documentElement.dataset.theme = document.documentElement.dataset.theme;
    win.document.body.style.margin = '0';
    win.document.body.style.background = '#000';
    win.document.body.append($('icon-sprite').cloneNode(true));
    const ph = $('pip-placeholder');
    ph.hidden = false;
    holder.append(ph);
    win.document.body.append(stage);
    pipWindow = win;
    renderTransport();
    win.addEventListener('pagehide', () => {
      holder.prepend(stage);
      stage.append(ph);
      ph.hidden = true;
      pipWindow = null;
      renderTransport();
    }, { once: true });
  } else if (document.pictureInPictureEnabled && !watchPlayer.surface.isUbuPlayer()) {
    await $('video').requestPictureInPicture();
  }
}
$('pip').onclick = () => void togglePiP().catch(() => {});
$('pip-return').onclick = () => pipWindow?.close();

// Buttons & header actions
$('plex-signin-btn').onclick = async () => {
  $('lobby-error').hidden = true;
  try {
    auth = await signInWithPlex();
    updateAuthUI();
    await initPlexServers();
    if (pendingRoomId) enterRoom(pendingRoomId);
  } catch (err) {
    $('lobby-error').textContent = err.message;
    $('lobby-error').hidden = false;
  }
};
$('signout-btn').onclick = () => {
  signOutPlex();
  auth = { token: '', user: null };
  servers = [];
  void library.setCatalog(undefined);
  leaveRoom();
  updateAuthUI();
};
$('create-room-btn').onclick = async () => {
  const btn = $('create-room-btn');
  $('lobby-error').hidden = true;
  btn.disabled = true;
  try {
    const res = await fetch('/api/rooms', { method: 'POST' });
    if (!res.ok) throw new Error('Could not create room.');
    const { roomId } = await res.json();
    enterRoom(roomId);
  } catch (err) {
    $('lobby-error').textContent = err.message || 'Could not create room.';
    $('lobby-error').hidden = false;
  } finally {
    btn.disabled = false;
  }
};
$('join-form').onsubmit = e => {
  e.preventDefault();
  const code = parseRoomCode($('join-input').value);
  if (!code) {
    $('lobby-error').textContent = 'Enter a valid room code or link.';
    $('lobby-error').hidden = false;
    return;
  }
  $('lobby-error').hidden = true;
  enterRoom(code);
};
$('brand-btn').onclick = () => { if (currentRoomId) leaveRoom(); };
$('room-reconnect').onclick = () => roomClient?.reconnect();
$('close-room').onclick = () => leaveRoom();
$('empty-browse').onclick = focusLibrary;
$('library-top').onclick = () => window.scrollTo({ top: 0, behavior: 'smooth' });

async function copyInvite(btn) {
  if (!currentRoomId) return;
  await navigator.clipboard?.writeText(`${location.origin}/r/${currentRoomId}`).catch(() => {});
  setBtn(btn, 'check');
  setTimeout(() => setBtn(btn, 'copy'), 1800);
}
$('room-copy').onclick = () => void copyInvite($('room-copy'));
$('room-share').onclick = () => { if (currentRoomId) void shareDialog.open(currentRoomId, $('room-share')); };
$('empty-share').onclick = () => { if (currentRoomId) void shareDialog.open(currentRoomId, $('empty-share')); };
$('all-hosts-switch').onchange = e => roomClient?.sendCommand('room.allHosts', { enabled: e.target.checked });

function togglePlay() {
  if ($('stage').classList.contains('blocked')) {
    void roomClient?.resumeFromGesture();
    return;
  }
  watchPlayer.unlockAudio();
  roomClient?.sendCommand('media.toggle');
}
$('player-play').onclick = togglePlay;
$('join-playback').onclick = togglePlay;
$('previous').onclick = () => roomClient?.sendCommand('media.seek.absolute', { seconds: 0 });
$('seek-back').onclick = () => { roomClient?.sendCommand('media.seek.relative', { seconds: -15 }); showSeekFeedback('−15s', 'left'); };
$('seek-forward').onclick = () => { roomClient?.sendCommand('media.seek.relative', { seconds: 15 }); showSeekFeedback('+15s', 'right'); };
$('next').onclick = () => roomClient?.sendCommand('media.next');
$('player-mute').onclick = () => {
  prefs.muted = !prefs.muted;
  savePrefs();
  watchPlayer.setVolume(prefs.volume / 100, prefs.muted);
  renderTransport();
};
$('player-volume').oninput = e => {
  prefs.volume = Number(e.target.value);
  prefs.muted = prefs.volume === 0;
  savePrefs();
  watchPlayer.setVolume(prefs.volume / 100, prefs.muted);
  renderTransport();
};
$('theater').onclick = () => {
  const on = document.body.classList.toggle('theater');
  $('theater').setAttribute('aria-pressed', String(on));
};
$('fullscreen').onclick = () => {
  if (document.fullscreenElement) void document.exitFullscreen();
  else void $('stage').requestFullscreen?.();
};
document.addEventListener('fullscreenchange', () => setBtn($('fullscreen'), document.fullscreenElement ? 'fullscreenExit' : 'fullscreen'));

// Keyboard shortcuts matching uburoom
document.addEventListener('keydown', e => {
  if (!currentRoomId || e.metaKey || e.ctrlKey || e.altKey) return;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName) || e.target?.isContentEditable) return;
  if (document.querySelector('dialog[open], :popover-open') || pipWindow?.document?.querySelector('dialog[open], :popover-open')) return;
  if (e.key === ' ' && e.target?.closest?.('button, summary, a[href], [role="tab"], [role="switch"]')) return;
  if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && e.target?.closest?.('[role="tablist"], .watch-segmented')) return;
  if (e.key === ' ' || e.key === 'k' || e.key === 'K') { e.preventDefault(); togglePlay(); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); $('seek-back').click(); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); $('seek-forward').click(); }
  else if (e.key === 'j' || e.key === 'J') { e.preventDefault(); roomClient?.sendCommand('media.seek.relative', { seconds: -10 }); showSeekFeedback('−10s', 'left'); }
  else if (e.key === 'l' || e.key === 'L') { e.preventDefault(); roomClient?.sendCommand('media.seek.relative', { seconds: 10 }); showSeekFeedback('+10s', 'right'); }
  else if (e.key === 'm' || e.key === 'M') { e.preventDefault(); $('player-mute').click(); }
  else if (e.key === 'f' || e.key === 'F') { e.preventDefault(); $('fullscreen').click(); }
  else if (e.key === 't' || e.key === 'T') { e.preventDefault(); $('theater').click(); }
  else if (e.key === 'c' || e.key === 'C') { if (!$('captions-toggle').disabled) { e.preventDefault(); $('captions-toggle').click(); } }
});

// Touch/focus helpers for controls
uburoomControls.tabs?.($('section-tabs'), { onSelect: btn => applySectionTab(btn.dataset.section) });

updateAuthUI();
if (auth.token && auth.user) {
  void initPlexServers();
  if (pendingRoomId) enterRoom(pendingRoomId);
}
