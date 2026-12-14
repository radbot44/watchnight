import { glyphs } from '/shared/icons-data.mjs';
import { icon, volumeName } from '/icons.js';
import * as uburoomControls from '/watch-controls.js';
import * as uburoomPlayback from '/playback-policy.js';
import * as uburoomPlayerUI from '/watch-player-ui.js';
import * as uburoomPopover from '/watch-popover.js';
import * as uburoomQueueUI from '/watch-queue-ui.js';
import * as uburoomShare from '/watch-share.js';
import { formatSubtitleOffset, normalizeSubtitleOffset, parseSubtitleText, uburoomSubtitles } from '/watch-subtitles.js';
import { mount as mountLibrary } from '/watch-library.js';
import { mount as mountSidebar } from '/watch-sidebar.js';
import {
  buildMediaDescriptor, createPlexLibraryAdapter, discoverServers, getEpisodesForContainer,
  getMetadata, getNextEpisodeDescriptor, getStoredAuth, resolveMediaForViewer,
  signInWithPlex, signOutPlex,
} from './plex.js';
import { IS_MOBILE, QUALITIES, SUPPORTS_WEBCODECS, createWatchPlayer } from './player.js';
import { createRoomClient } from './room.js';
import { startup } from './startup.js';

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
  scaling: IS_MOBILE ? 'standard' : 'high',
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
setBtn($('about-btn'), 'info-circle');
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
$('lobby-room-symbol').replaceChildren(icon(document, 'armchair-2'));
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
$('lobby-icon-stream').replaceChildren(icon(document, 'clapperboard'));
$('lobby-icon-friends').replaceChildren(icon(document, 'users'));
$('lobby-icon-privacy').replaceChildren(icon(document, 'lock'));

const prefs = loadPrefs();
let auth = getStoredAuth();
let servers = [];
let serversPromise = null;
let discovery = new AbortController();
let roomWork = new AbortController();
const roomReadyWaiters = new Set();
let pendingAutoRoom = null;
let roomClient = null;
let currentRoomId = null;
const initialRoomId = parseRoomCode(location.pathname);
let activeSection = 'media';
let mediaWork = new AbortController();
let activeResolved = null;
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
    roomClient?.markStreamUnavailable(mediaError);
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
  onEnded: () => {
    const st = roomClient?.getState();
    const endedVersion = st?.mediaVersion;
    if (!st?.media || !endedVersion) return;
    if (!st.hasNext && st.media.type === 'episode') {
      const originServer = servers.find(s => s.machineId === st.media.originMachineId);
      const server = originServer || activeResolved?.server;
      if (server) {
        const lookupMedia = originServer || !activeResolved?.meta?.ratingKey
          ? st.media
          : { ...st.media, originMachineId: server.machineId, ratingKey: String(activeResolved.meta.ratingKey) };
        const client = roomClient;
        const lookup = getNextEpisodeDescriptor(server, lookupMedia, auth.user?.name || 'Viewer', mediaWork.signal).catch(() => null);
        const timeout = new Promise(resolve => setTimeout(() => resolve(null), 1500));
        void Promise.race([lookup, timeout]).then(nextEp => {
          const cur = roomClient?.getState();
          if (client === roomClient && (!cur?.media || cur.mediaVersion === endedVersion)) {
            roomClient.notifyEnded(nextEp, endedVersion);
          }
        });
        return;
      }
    }
    roomClient?.notifyEnded(null, endedVersion);
  },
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
  if (code && code !== currentRoomId && auth.token && auth.user) enterRoom(code, { push: false });
  else if (!code && currentRoomId) leaveRoom({ push: false });
}
window.addEventListener('popstate', handlePopstate);

const library = mountLibrary($('library-content'), {
  startup,
  request: plexAdapter.request,
  artwork: plexAdapter.artwork,
  syncRoomLocation,
  load: async (item, options) => {
    await enqueueLibraryItem(item, true, options);
    return { status: 'applied' };
  },
  close: () => {},
  addToQueue: async item => { await enqueueLibraryItem(item, false); },
  addBulkToQueue: async (item, btn) => { await enqueueBulkLibraryItem(item, btn); },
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

let shareCopyTimer = null;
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
    const btn = $('room-share-copy');
    if (btn) {
      clearTimeout(shareCopyTimer);
      setBtn(btn, 'check', 'Copied');
      shareCopyTimer = setTimeout(() => setBtn(btn, 'copy', 'Copy'), 1800);
    }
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
    canBrowse: Boolean(auth.token && auth.user),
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
  await initPlexServers();
  signal?.throwIfAborted();
  return plexAdapter.artwork(url, signal);
}

const queueUI = uburoomQueueUI.mount($('queue-content'), {
  startup,
  request: async (name, params = {}, opts = {}) => {
    const st = roomClient?.getState();
    if (!st) throw new Error('Not connected to room.');
    if (name === 'room.queue') {
      const res = await roomClient.requestCommand('queue.list', params.args || {}, opts);
      seedArtworkList(res.items);
      return {
        items: res.items || [],
        total: res.total ?? 0,
        queueRevision: res.queueRevision ?? st.queueSummary?.queueRevision ?? 0,
      };
    }
    if (name === 'room.history') {
      const res = await roomClient.requestCommand('queue.history.list', params.args || {}, opts);
      seedArtworkList(res.items);
      return {
        items: res.items || [],
        total: res.total ?? 0,
        queueRevision: res.queueRevision ?? st.queueSummary?.queueRevision ?? 0,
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
  const tabbed = Boolean(currentRoomId) && (PHONE_MQ.matches || SINGLE_COL_MQ.matches);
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
    if (localSubFile !== file) return;
    await captions.setLocalSubtitle({ key: `file:${file.name}:${file.size}`, format: ext === 'sup' ? 'pgs' : 'ass', data, fileName: file.name });
  } else {
    const cues = parseSubtitleText(await file.text());
    if (localSubFile !== file) return;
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
  const source = watchPlayer.getSourceFormat();
  const bits = [
    source?.width && source.height ? `${source.width}×${source.height}` : '',
    source?.videoCodec?.toUpperCase(),
    source?.audioCodec?.toUpperCase(),
    source?.container?.toUpperCase(),
    source?.bitrate ? `${(source.bitrate / 1000).toFixed(1)} Mbps` : '',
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
  const endingActive = Boolean(currentRoomId && !hasMedia && st?.ending);
  const canPlay = Boolean(st?.you?.canPlayback && hasMedia);
  const paused = !hasMedia || st.state?.paused !== false;
  document.body.classList.toggle('idle-player', !hasMedia && !endingActive);
  $('stage').classList.toggle('ending-active', endingActive);
  $('ending-stage').hidden = !endingActive;
  $('empty-stage').hidden = hasMedia || endingActive || !currentRoomId;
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
  $('theater').disabled = Boolean(pipWindow);
  $('fullscreen').disabled = Boolean(pipWindow);
  const timedOut = Boolean(st?.readiness?.timedOut);
  $('join-playback').hidden = !hasMedia || (!blocked && !canPlay);
  $('join-playback').disabled = !blocked && (!canPlay || (Boolean(st?.waitingForReady) && !timedOut));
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
    const blockers = (st.readiness?.blockers || []).filter(Boolean);
    const blockerNames = blockers.join(', ');
    if (mediaError) $('ready-status').textContent = mediaError;
    else if (timedOut) {
      $('ready-status').textContent = st.readiness?.canStart
        ? (blockerNames ? `Waiting on ${blockerNames} — press Play to start anyway` : 'Press Play to start')
        : (blockerNames ? `Still loading (${blockerNames}) — press Play to keep waiting` : 'Still loading — press Play to keep waiting');
    } else if (st.waitingForReady) {
      $('ready-status').textContent = blockerNames ? `Waiting for ${blockerNames}…` : 'Syncing viewers…';
    } else if (blocked) $('ready-status').textContent = 'Press Play to join playback';
    else $('ready-status').textContent = '';
  } else {
    $('title').textContent = 'Watch together';
    $('details').textContent = '';
    $('viewers').textContent = '';
    $('ready-status').textContent = '';
  }
}

function seedArtworkList(items) {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    if (item?.originMachineId && item?.ratingKey) {
      plexAdapter.seedArt(item.originMachineId, item.ratingKey, item.thumb, item);
    }
  }
}

function seedQueueArtwork(st) {
  seedArtworkList([
    st?.media,
    st?.queueSummary?.current,
    st?.queueSummary?.next,
    st?.queueSummary?.lastHistory,
    st?.ending?.next,
    st?.ending?.completed,
  ]);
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
  const browseBtn = [...actions.querySelectorAll('button')].find(
    b => b.getAttribute('aria-label') === 'Browse media' || b.textContent?.trim() === 'Browse media',
  );
  if (inRoom && signedIn) {
    actions.hidden = false;
    if (browseBtn) browseBtn.hidden = false;
    return;
  }
  const titleEl = document.querySelector('#queue-empty-screen .queue-empty-title');
  if (titleEl) titleEl.textContent = 'Queue is empty';
  actions.hidden = !signedIn;
  if (browseBtn) {
    browseBtn.hidden = !signedIn;
    browseBtn.disabled = !signedIn;
  }
}

function renderOutsideRoomPanels() {
  if (currentRoomId) return;
  const signedIn = Boolean(auth.token && auth.user);
  $('room-people-open').textContent = '';
  $('room-copy').disabled = true;
  $('room-share').disabled = true;
  $('room-bar').hidden = true;
  const roster = $('room-participants');
  roster.classList.remove('has-sync', 'can-kick');
  roster.style.removeProperty('--roster-rows');
  roster.style.gridTemplateColumns = 'minmax(0, 1fr)';
  roster.replaceChildren();
  queueUI.render();
  syncQueueEmptyActions(signedIn, false);
}

function renderRoomState(st) {
  if (!st) return;
  notifyRoomReady(st);
  seedQueueArtwork(st);
  renderTransport();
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

  renderRoster(st);
  queueUI.render(st.queueSummary);
  syncQueueEmptyActions(Boolean(auth.token && auth.user), true);
  if (auth.token && auth.user) renderEnding(st);
}

function renderRoster(st) {
  const viewers = st.viewers || [];
  const roster = $('room-participants');
  const isCreator = Boolean(st.you?.isCreator);
  roster.classList.add('has-sync');
  roster.classList.toggle('can-kick', isCreator);
  roster.style.setProperty('--roster-rows', String(Math.max(1, viewers.length)));
  roster.style.gridTemplateColumns = viewers.length > 8 ? 'repeat(2, minmax(0, 1fr))' : 'minmax(0, 1fr)';

  const existing = new Map([...roster.children].map(row => [row.dataset.viewer, row]));
  const vNodes = viewers.map(v => {
    const old = existing.get(v.viewerId);
    const ready = Boolean(v.ready || !st.media);
    const signature = JSON.stringify([v.name, v.role, v.userId, st.you.userId, isCreator]);
    if (old?.dataset.signature === signature) {
      existing.delete(v.viewerId);
      const dot = old.querySelector('.wn-ready-dot');
      dot.classList.toggle('is-ready', ready);
      dot.title = ready ? 'Ready' : 'Loading';
      return old;
    }
    const row = document.createElement('div');
    const canKick = Boolean(isCreator && v.userId !== st.you.userId);
    row.dataset.viewer = v.viewerId;
    row.dataset.signature = signature;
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
    dot.className = `wn-ready-dot${ready ? ' is-ready' : ''}`;
    dot.title = ready ? 'Ready' : 'Loading';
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
  for (const row of existing.values()) row.remove();
  vNodes.forEach((row, i) => {
    if (roster.children[i] !== row) roster.insertBefore(row, roster.children[i] || null);
  });
}

let endingTicker = null;
let endingArtController = null;
const endingArtUrls = new Map();

function stopEndingTicker() {
  if (endingTicker) {
    cancelAnimationFrame(endingTicker);
    endingTicker = null;
  }
}

function initEndingStage() {
  const container = $('ending-stage');
  if (!container) return;

  const backdrop = document.createElement('div');
  backdrop.id = 'ending-backdrop';
  backdrop.className = 'ending-backdrop';
  backdrop.setAttribute('aria-hidden', 'true');

  const header = document.createElement('div');
  header.id = 'ending-header';
  header.className = 'ending-header';

  const playWrap = document.createElement('div');
  playWrap.className = 'ending-play-wrap';
  const playBtn = document.createElement('button');
  playBtn.id = 'ending-play';
  playBtn.className = 'ending-center-play';
  playBtn.type = 'button';
  playBtn.setAttribute('aria-label', 'Play');

  const ring = document.createElementNS(SVG_NS, 'svg');
  ring.setAttribute('class', 'ending-ring');
  ring.setAttribute('viewBox', '0 0 72 72');
  ring.setAttribute('aria-hidden', 'true');
  const track = document.createElementNS(SVG_NS, 'circle');
  track.setAttribute('class', 'ending-ring-track');
  track.setAttribute('cx', '36');
  track.setAttribute('cy', '36');
  track.setAttribute('r', '34.25');
  const progress = document.createElementNS(SVG_NS, 'circle');
  progress.setAttribute('id', 'ending-ring-progress');
  progress.setAttribute('class', 'ending-ring-progress');
  progress.setAttribute('cx', '36');
  progress.setAttribute('cy', '36');
  progress.setAttribute('r', '34.25');
  ring.append(track, progress);

  const playIcon = icon(document, 'play');
  playIcon.setAttribute('class', 'ending-play-icon');
  playBtn.append(ring, playIcon);
  playWrap.append(playBtn);

  const status = document.createElement('p');
  status.id = 'ending-status';
  status.className = 'ending-status';
  status.setAttribute('role', 'status');

  const body = document.createElement('div');
  body.className = 'ending-body';

  const kicker = document.createElement('div');
  kicker.id = 'ending-kicker';
  kicker.className = 'ending-kicker';

  const title = document.createElement('h1');
  title.id = 'ending-title';
  title.className = 'ending-title';

  const subtitle = document.createElement('p');
  subtitle.id = 'ending-subtitle';
  subtitle.className = 'ending-subtitle';

  const summary = document.createElement('p');
  summary.id = 'ending-summary';
  summary.className = 'ending-summary';

  const actions = document.createElement('div');
  actions.className = 'ending-actions';

  const startNowBtn = document.createElement('button');
  startNowBtn.id = 'ending-start-now';
  startNowBtn.className = 'primary ending-secondary-primary';
  startNowBtn.type = 'button';
  startNowBtn.append(icon(document, 'play'), document.createTextNode('Start now'));

  const cancelBtn = document.createElement('button');
  cancelBtn.id = 'ending-cancel';
  cancelBtn.className = 'quiet';
  cancelBtn.type = 'button';
  cancelBtn.textContent = 'Cancel';

  const watchAgainBtn = document.createElement('button');
  watchAgainBtn.id = 'ending-watch-again';
  watchAgainBtn.className = 'quiet';
  watchAgainBtn.type = 'button';
  watchAgainBtn.append(icon(document, 'refresh'), document.createTextNode('Watch again'));

  const browseBtn = document.createElement('button');
  browseBtn.id = 'ending-browse';
  browseBtn.className = 'quiet';
  browseBtn.type = 'button';
  browseBtn.append(icon(document, 'clapperboard'), document.createTextNode('Browse media'));
  browseBtn.addEventListener('click', focusLibrary);

  actions.append(startNowBtn, cancelBtn, watchAgainBtn, browseBtn);
  body.append(kicker, title, subtitle, summary, actions);
  container.replaceChildren(backdrop, header, playWrap, status, body);

  playBtn.onclick = () => {
    const ending = roomClient?.getState()?.ending;
    if (!ending) return;
    watchPlayer.unlockAudio();
    const p =
      ending.state === 'countdown' || ending.state === 'upNext'
        ? roomClient.requestCommand('media.next')
        : ending.state === 'offer' && ending.next
          ? roomClient.requestCommand('queue.offer.start')
          : ending.state === 'finished' && ending.completed
            ? roomClient.requestCommand('queue.history.replay', { entryId: ending.completed.entryId, resume: false })
            : Promise.resolve();
    p.catch(err => showRoomStatus(err.message));
  };
  startNowBtn.onclick = () => {
    watchPlayer.unlockAudio();
    roomClient?.requestCommand('queue.offer.start').catch(err => showRoomStatus(err.message));
  };
  cancelBtn.onclick = () => {
    roomClient?.requestCommand('media.autoplay.cancel').catch(err => showRoomStatus(err.message));
  };
  watchAgainBtn.onclick = () => {
    const completed = roomClient?.getState()?.ending?.completed;
    if (!completed) return;
    watchPlayer.unlockAudio();
    roomClient?.requestCommand('queue.history.replay', { entryId: completed.entryId, resume: false })
      .catch(err => showRoomStatus(err.message));
  };
}

function renderEnding(st) {
  const ending = st?.ending;
  if (!ending || st?.media) {
    stopEndingTicker();
    return;
  }

  const artItem = ending.next || ending.completed;
  const artMediaId = artItem?.mediaId || artItem?.ratingKey;
  const artServerId = artItem?.serverId || artItem?.originMachineId || '';
  const artType = artItem?.type || 'movie';
  const artKey = artMediaId ? `${artServerId}:${artMediaId}:${artType}` : '';
  const backdrop = $('ending-backdrop');
  if (backdrop && backdrop.dataset.artKey !== artKey) {
    backdrop.dataset.artKey = artKey;
    if (!artKey) {
      backdrop.style.backgroundImage = '';
    } else if (endingArtUrls.has(artKey)) {
      backdrop.style.backgroundImage = `url(${endingArtUrls.get(artKey)})`;
    } else {
      backdrop.style.backgroundImage = '';
      endingArtController?.abort();
      const controller = new AbortController();
      endingArtController = controller;
      const params = new URLSearchParams({
        item: String(artMediaId),
        kind: 'poster',
        type: artType,
        ...(artServerId ? { server: artServerId } : {}),
      });
      queueArtwork(`/api/watch/library/art?${params}`, controller.signal)
        .then(blob => {
          if (controller.signal.aborted || !blob) return;
          const url = URL.createObjectURL(blob);
          endingArtUrls.set(artKey, url);
          while (endingArtUrls.size > 24) {
            const first = endingArtUrls.keys().next().value;
            URL.revokeObjectURL(endingArtUrls.get(first));
            endingArtUrls.delete(first);
          }
          if (backdrop.dataset.artKey === artKey) {
            backdrop.style.backgroundImage = `url(${url})`;
          }
        })
        .catch(() => {});
    }
  }

  const header = $('ending-header');
  if (header) {
    if (ending.completed && ending.next) {
      header.hidden = false;
      const sub = ending.completed.subtitle ? ` (${ending.completed.subtitle})` : '';
      header.textContent = `Last played: ${ending.completed.title}${sub}`;
    } else {
      header.hidden = true;
      header.textContent = '';
    }
  }

  const isSecondary = ending.next?.source === 'offer';
  const canPlay = ending.state === 'offer'
    ? Boolean(st.you?.canQueue && st.you?.canPlayback)
    : Boolean(st.you?.canPlayback || st.you?.canChooseMedia);
  const playBtn = $('ending-play');
  if (playBtn) {
    playBtn.hidden = false;
    playBtn.classList.toggle('is-secondary', isSecondary);
    playBtn.disabled = !canPlay;
  }

  const status = $('ending-status');
  if (status) {
    status.textContent = !canPlay
      ? (ending.state === 'offer'
          ? 'Starting continuation requires permission to add to queue and play.'
          : 'Playing next requires playback permission.')
      : '';
  }

  const displayItem = ending.next || ending.completed;
  $('ending-title').textContent = displayItem?.title || '';
  $('ending-subtitle').textContent = displayItem?.subtitle || '';
  const summary = $('ending-summary');
  summary.textContent = ending.next?.summary || '';
  summary.hidden = !ending.next?.summary;

  const kicker = $('ending-kicker');
  kicker.classList.toggle('is-secondary', isSecondary);
  if (ending.state === 'upNext') kicker.textContent = 'Up next';
  else if (ending.state === 'offer') kicker.textContent = 'Next episode';
  else if (ending.state === 'finished') kicker.textContent = 'Just ended';

  const ring = $('ending-stage')?.querySelector('.ending-ring');
  if (ring) ring.hidden = ending.state !== 'countdown';

  $('ending-start-now').hidden = ending.state !== 'offer' || !Boolean(st.you?.canQueue && st.you?.canPlayback);
  $('ending-cancel').hidden = ending.state !== 'countdown' || !Boolean(st.you?.canAutoplay);
  $('ending-watch-again').hidden = !ending.completed || !Boolean(st.you?.canPlayback || st.you?.canChooseMedia);
  $('ending-browse').hidden = false;

  if (ending.state === 'countdown' && ending.countdown) {
    const updateCountdown = () => {
      const liveEnding = roomClient?.getState()?.ending;
      if (!liveEnding || liveEnding.state !== 'countdown' || !liveEnding.countdown) {
        endingTicker = null;
        return;
      }
      const now = roomClient?.serverNow() ?? Date.now();
      const remaining = Math.max(0, liveEnding.countdown.endsAt - now);
      const fraction = Math.max(0, Math.min(1, remaining / (liveEnding.countdown.durationMs || 10000)));
      const seconds = Math.max(0, Math.ceil(remaining / 1000));
      const kickerEl = $('ending-kicker');
      if (kickerEl) kickerEl.textContent = `Up next in ${seconds}s`;
      const progressEl = $('ending-ring-progress');
      if (progressEl) {
        progressEl.style.strokeDashoffset = String(215.199 * (1 - fraction));
      }
      endingTicker = requestAnimationFrame(updateCountdown);
    };
    if (!endingTicker) endingTicker = requestAnimationFrame(updateCountdown);
  } else {
    stopEndingTicker();
  }
}

initEndingStage();

async function enqueueBulkLibraryItem(item, btn) {
  const server = plexAdapter.findServer(item.serverId);
  if (!server) return;
  const rawId = String(item.id).split(':')[0];
  if (btn) uburoomControls.busy(btn, true);
  if (btn) uburoomPopover.show(btn, { text: 'Adding…', state: 'loading' });
  try {
    const { signal } = roomWork;
    const { items, truncated } = await getEpisodesForContainer(server, rawId, item.type, auth.user?.name || 'Viewer', signal);
    if (signal.aborted) return;
    if (!items.length) throw new Error('No playable episodes found.');
    await ensureActiveRoom();
    const res = await roomClient.requestCommand('queue.addBulk', { items, truncated });
    const count = Number(res?.added) || items.length;
    const msg = res?.truncated
      ? `Added ${count} episodes (queue limit reached).`
      : `Added ${count} ${count === 1 ? 'episode' : 'episodes'} to queue.`;
    if (btn) uburoomPopover.show(btn, { text: msg, state: 'success' });
  } catch (err) {
    if (err.name === 'AbortError') return;
    const msg = err?.message || 'Could not add to queue.';
    if (btn) uburoomPopover.show(btn, { text: msg, state: 'error' });
    else showRoomStatus(msg);
  } finally {
    if (btn) uburoomControls.busy(btn, false);
  }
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
      const { signal } = roomWork;
      const res = await fetch('/api/rooms', { method: 'POST', signal });
      if (!res.ok) throw new Error('Could not create room.');
      const { roomId } = await res.json();
      signal.throwIfAborted();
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
  const { signal } = roomWork;
  const full = await getMetadata(server, rawId, signal);
  signal.throwIfAborted();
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

function resetMedia() {
  mediaWork.abort();
  mediaWork = new AbortController();
  activeResolved = null;
  mediaError = '';
  watchPlayer.stop();
  resetLocalFileUI();
  trackInfo = {};
  localSubFile = null;
  captions.setLocalSubtitle(null);
  $('local-subtitle-clear').hidden = true;
  renderTrackControls();
  playerUI.render();
}

async function handleMediaChange(media) {
  resetMedia();
  const { signal } = mediaWork;
  $('stage').classList.remove('blocked');
  renderTransport();
  if (!media) {
    showRoomStatus('');
    return;
  }
  if (!auth.token || !auth.user) {
    // A guest looking at the queue must not hold up viewers who can play.
    roomClient?.markStreamUnavailable();
    return;
  }
  showRoomStatus('Loading…');
  await initPlexServers();
  if (signal.aborted) return;
  const resolved = await resolveMediaForViewer(servers, media, signal);
  if (signal.aborted) return;
  if (!resolved) {
    showRoomStatus('');
    mediaError = "You don't have access to this title on Plex";
    $('ready-status').textContent = mediaError;
    roomClient?.markStreamUnavailable(mediaError);
    return;
  }
  activeResolved = resolved;
  plexAdapter.aliasItem(media.originMachineId, media.ratingKey, resolved);
  await watchPlayer.open(resolved, {
    startAt: roomClient?.initialPosition() ?? 0,
    getTarget: () => roomClient?.expectedPosition() ?? roomClient?.initialPosition() ?? 0,
  });
}

function updateAuthUI() {
  const signedIn = Boolean(auth.token && auth.user);
  if (signedIn) document.documentElement.dataset.signedIn = 'true';
  else delete document.documentElement.dataset.signedIn;
  const lobby = $('stage-lobby');
  if (signedIn && lobby.parentElement !== $('signed-in-lobby')) $('signed-in-lobby').append(lobby);
  if (!signedIn && lobby.parentElement !== $('stage')) $('ubuplayer-canvas').after(lobby);
  const about = $('about-popup');
  const details = $('lobby-details');
  if (!signedIn && about.matches(':popover-open')) about.hidePopover();
  const detailsParent = signedIn ? about : $('lobby-error').parentElement;
  if (details.parentElement !== detailsParent) detailsParent.append(details);
  $('about-btn').hidden = !signedIn;
  $('account-pill').hidden = !signedIn;
  $('account-name').textContent = auth.user?.name || '';
  $('plex-signin-btn').hidden = signedIn;
  $('create-room-btn').hidden = !signedIn;
  $('join-form').hidden = !signedIn;
  $('library-content').hidden = !signedIn;
  $('lobby-heading').textContent = 'Watch Plex together';
  $('lobby-pitch').textContent = signedIn
    ? 'Play something from Media to start a room.'
    : 'Pick a movie or show, drop a link in chat, and watch in sync.';
  if (!currentRoomId) {
    applySectionTab(activeSection);
    renderOutsideRoomPanels();
  }
}

function applyLibraryCatalog() {
  if (!servers.length || !auth.user?.id) return;
  void library.setCatalog(auth.user.id);
  library.setRoom(currentRoomId || undefined);
}

function initPlexServers(pending) {
  if (!auth.token) return Promise.resolve();
  if (serversPromise) return serversPromise;
  if (pending) discovery = pending.controller;
  const { signal } = discovery;
  // The shared library initializes once per account. Give it the complete catalog.
  const opening = startup.beginMedia($('library-content'));
  signal.addEventListener('abort', opening.cancel, { once: true });
  serversPromise = (pending?.promise || discoverServers(auth.token, signal)).then(list => {
    if (signal.aborted) return;
    servers = list;
    if (list.length) applyLibraryCatalog();
    else throw new Error('No Plex servers are reachable.');
  }).catch(err => {
    if (signal.aborted) return;
    serversPromise = null;
    opening.cancel();
    if (err?.status === 401) {
      signOutPlex();
      auth = { token: '', user: null };
      servers = [];
      void library.setCatalog(undefined);
      if (currentRoomId) leaveRoom({ push: false });
      else updateAuthUI();
    } else if (currentRoomId) {
      showRoomStatus(err.message);
    }
    $('lobby-error').textContent = err.message;
    $('lobby-error').hidden = false;
  });
  return serversPromise;
}

function teardownRoom({ renderOutside = true } = {}) {
  if (pipWindow) { try { pipWindow.close(); } catch {} pipWindow = null; }
  stopEndingTicker();
  endingArtController?.abort();
  const backdrop = $('ending-backdrop');
  delete backdrop.dataset.artKey;
  backdrop.style.backgroundImage = '';
  rejectRoomReady(new Error('Left room.'));
  playerUI.reset();
  const shareEl = $('room-share-dialog');
  if (shareEl?.open) try { shareEl.close(); } catch {}
  roomWork.abort();
  roomWork = new AbortController();
  roomClient?.close();
  roomClient = null;
  currentRoomId = null;
  startup.cancel('queue');
  resetMedia();
  library.setRoom(undefined);
  document.body.classList.remove('theater');
  document.body.classList.add('outside-room', 'idle-player');
  $('theater').setAttribute('aria-pressed', 'false');
  showRoomStatus('');
  $('room-reconnect').hidden = true;
  $('stage-lobby').hidden = false;
  $('stage').classList.remove('ending-active');
  $('ending-stage').hidden = true;
  $('empty-stage').hidden = true;
  if (renderOutside) updateAuthUI();
}

function enterRoom(roomId, { push = true } = {}) {
  teardownRoom({ renderOutside: false });
  currentRoomId = roomId;
  const entry = startup.enterRoom();
  roomWork.signal.addEventListener('abort', entry.cancel, { once: true });
  $('lobby-error').hidden = true;
  if (push && location.pathname !== `/r/${roomId}`) history.pushState(null, '', `/r/${roomId}`);
  document.body.classList.remove('outside-room');
  applySectionTab(activeSection);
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
    onState: state => {
      renderRoomState(state);
      entry.rendered();
    },
    onMediaChange: handleMediaChange,
    onAutoplayBlocked: blocked => {
      $('stage').classList.toggle('blocked', blocked);
      renderTransport();
    },
    onError: msg => {
      entry.cancel();
      showRoomStatus(msg);
    },
    onExit: msg => {
      leaveRoom({ push: false });
      history.replaceState(null, '', '/');
      $('lobby-error').textContent = msg;
      $('lobby-error').hidden = false;
    },
    onConnection: s => {
      if (s === 'disconnected') {
        entry.cancel();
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

let queueSecond;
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
  if (st?.media && st.queueSummary && queueSecond !== Math.floor(cur)) {
    queueSecond = Math.floor(cur);
    queueUI.render(st.queueSummary);
  }
}, 250);

// Timeline scrub & hover tooltip
const timeline = $('timeline');
const tooltip = $('timeline-tooltip');
function endScrub() {
  scrubbing = false;
}
timeline.addEventListener('pointerdown', () => {
  scrubbing = true;
  window.addEventListener('pointerup', endScrub, { once: true });
  window.addEventListener('pointercancel', endScrub, { once: true });
});
timeline.addEventListener('pointerup', endScrub);
timeline.addEventListener('pointercancel', endScrub);
timeline.addEventListener('blur', endScrub);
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

// Desktop video surface click-to-toggle, double-click fullscreen, and idle mouse chrome auto-hide
const stageEl = $('stage');
let lastStagePointer = 'mouse';
let stageClickTimer = null;
let desktopIdleTimer = null;

function isVideoSurfaceTarget(target) {
  return target === $('video') || target === $('ubuplayer-canvas') || target === stageEl;
}
function syncDesktopCaptionOffset() {
  const transport = stageEl.querySelector('.transport');
  const win = stageEl.ownerDocument.defaultView || window;
  captions.layout(transport && win.getComputedStyle(transport).pointerEvents !== 'none' ? transport.offsetHeight : 0);
}
function wakeDesktopMouse() {
  clearTimeout(desktopIdleTimer);
  if (stageEl.ownerDocument.fullscreenElement === stageEl) return;
  if (stageEl.classList.contains('mouse-idle')) {
    stageEl.classList.remove('mouse-idle');
    syncDesktopCaptionOffset();
  }
  desktopIdleTimer = setTimeout(() => {
    if (
      stageEl.ownerDocument.fullscreenElement === stageEl ||
      stageEl.classList.contains('paused') ||
      playerUI.settingsOpen?.() ||
      stageEl.querySelector('.player-chrome:hover')
    ) return;
    stageEl.classList.add('mouse-idle');
    syncDesktopCaptionOffset();
  }, 2500);
}
stageEl.addEventListener('pointermove', e => {
  if (e.pointerType === 'mouse') wakeDesktopMouse();
});
stageEl.addEventListener('pointerleave', e => {
  if (e.pointerType === 'mouse') {
    clearTimeout(desktopIdleTimer);
    if (stageEl.classList.contains('mouse-idle')) {
      stageEl.classList.remove('mouse-idle');
      syncDesktopCaptionOffset();
    }
  }
});
stageEl.addEventListener('pointerdown', e => {
  lastStagePointer = e.pointerType || 'mouse';
  if (e.pointerType === 'mouse') wakeDesktopMouse();
});
stageEl.addEventListener('click', e => {
  if (lastStagePointer !== 'mouse' || e.button !== 0 || !isVideoSurfaceTarget(e.target)) return;
  if (!roomClient?.getState()?.media) return;
  clearTimeout(stageClickTimer);
  stageClickTimer = setTimeout(() => {
    if ($('stage').classList.contains('blocked') && !$('join-playback').disabled) {
      $('join-playback').click();
    } else if (!$('player-play').disabled) {
      $('player-play').click();
    } else {
      playerUI.showChrome?.();
    }
  }, 220);
});
stageEl.addEventListener('dblclick', e => {
  if (lastStagePointer !== 'mouse' || !isVideoSurfaceTarget(e.target)) return;
  if (!roomClient?.getState()?.media) return;
  e.preventDefault();
  clearTimeout(stageClickTimer);
  if (!$('fullscreen').disabled && !$('fullscreen').hidden) $('fullscreen').click();
});

// PiP
window.addEventListener('uburoom-theme', () => {
  if (pipWindow) pipWindow.document.documentElement.dataset.theme = document.documentElement.dataset.theme;
});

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
    win.document.addEventListener('keydown', handleStageKeydown);
    pipWindow = win;
    renderTransport();
    playerUI.render();
    win.addEventListener('pagehide', () => {
      win.document.removeEventListener('keydown', handleStageKeydown);
      holder.prepend(stage);
      stage.append(ph);
      ph.hidden = true;
      pipWindow = null;
      renderTransport();
      playerUI.render();
    }, { once: true });
  } else if (document.pictureInPictureEnabled && !watchPlayer.surface.isUbuPlayer()) {
    await $('video').requestPictureInPicture();
  }
}
$('pip').onclick = () => void togglePiP().catch(() => {});
$('pip-return').onclick = () => pipWindow?.close();

// Buttons & header actions
export async function startSignIn(preOpenedPopup) {
  $('lobby-error').hidden = true;
  const popup = preOpenedPopup !== undefined
    ? preOpenedPopup
    : window.open('about:blank', 'watchnight-plex-auth', 'width=520,height=680');
  $('plex-signin-btn').disabled = true;
  try {
    auth = await signInWithPlex({ popup });
    updateAuthUI();
    void initPlexServers();
    const inviteCode = parseRoomCode(location.pathname);
    if (inviteCode) enterRoom(inviteCode, { push: false });
  } catch (err) {
    try { popup?.close(); } catch {}
    $('lobby-error').textContent = err.message;
    $('lobby-error').hidden = false;
  } finally {
    $('plex-signin-btn').disabled = false;
  }
}
$('plex-signin-btn').onclick = () => void startSignIn();
$('signout-btn').onclick = () => {
  discovery.abort();
  discovery = new AbortController();
  serversPromise = null;
  for (const url of endingArtUrls.values()) URL.revokeObjectURL(url);
  endingArtUrls.clear();
  signOutPlex();
  auth = { token: '', user: null };
  servers = [];
  void library.setCatalog(undefined);
  leaveRoom();
};
$('create-room-btn').onclick = async () => {
  const btn = $('create-room-btn');
  $('lobby-error').hidden = true;
  btn.disabled = true;
  try {
    const { signal } = roomWork;
    const res = await fetch('/api/rooms', { method: 'POST', signal });
    if (!res.ok) throw new Error('Could not create room.');
    const { roomId } = await res.json();
    if (!signal.aborted) enterRoom(roomId);
  } catch (err) {
    if (err.name === 'AbortError') return;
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
  if (pipWindow) return;
  if (document.fullscreenElement) void document.exitFullscreen();
  else void $('stage').requestFullscreen?.();
};
document.addEventListener('fullscreenchange', () => setBtn($('fullscreen'), document.fullscreenElement ? 'fullscreenExit' : 'fullscreen'));

// Keyboard shortcuts matching uburoom (active in both main document and Document PiP)
function handleStageKeydown(e) {
  if (!currentRoomId || !auth.user || e.metaKey || e.ctrlKey || e.altKey) return;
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
  else if (e.key === 'f' || e.key === 'F') { if (!pipWindow) { e.preventDefault(); $('fullscreen').click(); } }
  else if (e.key === 't' || e.key === 'T') { if (!pipWindow) { e.preventDefault(); $('theater').click(); } }
  else if (e.key === 'c' || e.key === 'C') { if (!$('captions-toggle').disabled) { e.preventDefault(); $('captions-toggle').click(); } }
}
document.addEventListener('keydown', handleStageKeydown);

// Touch/focus helpers for controls
uburoomControls.tabs?.($('section-tabs'), { onSelect: btn => applySectionTab(btn.dataset.section) });

export function startWatch(pending) {
  updateAuthUI();
  if (pending.token !== auth.token || !auth.user) {
    pending.controller.abort();
    pending = undefined;
  }
  if (!auth.token || !auth.user) {
    startup.cancel('media');
    startup.cancelEntry();
    document.body.classList.add('outside-room');
    return;
  }
  if (initialRoomId) enterRoom(initialRoomId, { push: false });
  else if (location.pathname.startsWith('/r/')) {
    $('lobby-error').textContent = 'Enter a valid room code or link.';
    $('lobby-error').hidden = false;
  }
  void initPlexServers(pending);
}

export { enterRoom };
