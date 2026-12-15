import { glyphs } from '/shared/icons-data.mjs';
import { ubunym } from '/shared/ubumfa.mjs';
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
import { probeLocalFile } from '/ubuplayer.js';
import { createRoomClient } from './room.js';
import { UPLOAD_LIMIT_PRESETS, formatBytes, formatSpeed, formatUploadLimit, mountDirect } from './direct.js';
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
{
  const inv = $('room-invite');
  if (inv) {
    const lbl = document.createElement('span');
    lbl.textContent = 'Invite';
    inv.replaceChildren(lbl, icon(document, 'external-link'));
  }
}
setBtn($('room-menu-btn'), 'dots');
setBtn($('room-share-dismiss'), 'close');
setBtn($('room-share-copy'), 'copy', 'Copy');
setBtn($('room-share-personal'), 'share');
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
let guestName = '';
// A replay or restore gets a new queue entry ID but retains its fileId.
const localCopies = new Map();
const filePages = new Map();
const SHARE_PREF_KEY = 'watchnight.shareWithRoom';
let sessionSharePref = (() => {
  try {
    return sessionStorage.getItem(SHARE_PREF_KEY) !== 'false';
  } catch {
    return true;
  }
})();
function setSessionSharePref(val) {
  sessionSharePref = Boolean(val);
  try { sessionStorage.setItem(SHARE_PREF_KEY, sessionSharePref ? 'true' : 'false'); } catch {}
}

// Accessible anchored menu shared across Room Invite, Room Overflow, Viewer Actions, and Media Items.
let activeMenu = null;
function closeActionMenu({ restoreFocus = false } = {}) {
  if (!activeMenu) return;
  const { el, trigger, onPointerDown, onKeydown, onScroll } = activeMenu;
  activeMenu = null;
  el.hidden = true;
  el.replaceChildren();
  trigger?.setAttribute('aria-expanded', 'false');
  document.removeEventListener('pointerdown', onPointerDown, true);
  window.removeEventListener('keydown', onKeydown, true);
  window.removeEventListener('scroll', onScroll, true);
  window.removeEventListener('resize', onScroll, true);
  if (restoreFocus && trigger?.isConnected) trigger.focus({ preventScroll: true });
}

function openActionMenu(trigger, items, { label = 'Actions' } = {}) {
  const menu = $('wn-menu');
  if (!menu || !trigger) return;
  if (activeMenu?.trigger === trigger) {
    closeActionMenu({ restoreFocus: true });
    return;
  }
  closeActionMenu();
  const visible = (items || []).filter(Boolean);
  if (!visible.length) return;
  menu.setAttribute('aria-label', label);
  menu.replaceChildren();

  const focusables = [];
  for (const entry of visible) {
    if (entry.type === 'divider') {
      const hr = document.createElement('div');
      hr.className = 'wn-menu-divider';
      hr.setAttribute('role', 'separator');
      menu.append(hr);
      continue;
    }
    if (entry.type === 'switch') {
      const row = document.createElement('label');
      row.className = 'wn-menu-switch';
      row.setAttribute('role', 'menuitemcheckbox');
      row.setAttribute('aria-checked', String(Boolean(entry.checked)));
      const text = document.createElement('span');
      text.className = 'wn-menu-switch-label';
      text.textContent = entry.label;
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.className = 'watch-switch watch-switch-small';
      input.checked = Boolean(entry.checked);
      input.disabled = Boolean(entry.disabled);
      input.onchange = () => {
        row.setAttribute('aria-checked', String(input.checked));
        entry.onChange?.(input.checked);
      };
      row.append(text, input);
      menu.append(row);
      focusables.push(input);
      continue;
    }
    if (entry.type === 'select') {
      const row = document.createElement('label');
      row.className = 'wn-menu-select-row';
      const text = document.createElement('span');
      text.className = 'wn-menu-switch-label';
      text.textContent = entry.label;
      const select = document.createElement('select');
      select.className = 'wn-menu-select';
      select.setAttribute('aria-label', entry.label);
      for (const opt of entry.options || []) {
        const o = document.createElement('option');
        o.value = String(opt.value);
        o.textContent = opt.label;
        if (String(opt.value) === String(entry.value)) o.selected = true;
        select.append(o);
      }
      select.onchange = () => entry.onChange?.(select.value);
      row.append(text, select);
      menu.append(row);
      focusables.push(select);
      continue;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `wn-menu-item${entry.danger ? ' is-danger' : ''}`;
    btn.setAttribute('role', 'menuitem');
    btn.disabled = Boolean(entry.disabled);
    if (entry.icon) btn.append(icon(document, entry.icon));
    const span = document.createElement('span');
    span.textContent = entry.label;
    btn.append(span);
    btn.onclick = () => {
      closeActionMenu({ restoreFocus: false });
      entry.onSelect?.(trigger);
    };
    menu.append(btn);
    if (!btn.disabled) focusables.push(btn);
  }

  menu.hidden = false;
  trigger.setAttribute('aria-expanded', 'true');
  const rect = trigger.getBoundingClientRect();
  const mRect = menu.getBoundingClientRect();
  const margin = 8;
  let left = rect.right - mRect.width;
  if (left < margin) left = Math.min(rect.left, window.innerWidth - mRect.width - margin);
  left = Math.max(margin, Math.min(left, window.innerWidth - mRect.width - margin));
  let top = rect.bottom + 6;
  if (top + mRect.height > window.innerHeight - margin && rect.top - mRect.height - 6 >= margin) {
    top = rect.top - mRect.height - 6;
  }
  top = Math.max(margin, Math.min(top, window.innerHeight - mRect.height - margin));
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;

  const onPointerDown = ev => {
    if (menu.contains(ev.target) || trigger.contains(ev.target)) return;
    closeActionMenu();
  };
  const onScroll = () => closeActionMenu();
  const onKeydown = ev => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      closeActionMenu({ restoreFocus: true });
      return;
    }
    if (!focusables.length) return;
    const idx = focusables.indexOf(document.activeElement);
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      focusables[(idx + 1 + focusables.length) % focusables.length].focus();
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      focusables[(idx - 1 + focusables.length) % focusables.length].focus();
    } else if (ev.key === 'Home') {
      ev.preventDefault();
      focusables[0].focus();
    } else if (ev.key === 'End') {
      ev.preventDefault();
      focusables[focusables.length - 1].focus();
    } else if (ev.key === 'Tab') {
      closeActionMenu();
    }
  };
  activeMenu = { el: menu, trigger, onPointerDown, onKeydown, onScroll };
  document.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('keydown', onKeydown, true);
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', onScroll, true);
  if (focusables.length) focusables[0].focus({ preventScroll: true });
}

function fileSession(st) {
  const summary = st?.queueSummary;
  return Boolean((st?.media || summary?.next || st?.ending?.completed || summary?.lastHistory)?.fileId);
}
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
    const activeFileId = roomClient?.getState()?.media?.fileId;
    if (activeFileId) {
      const wasDirect = Boolean(watchPlayer.getLocalFile()?.reader);
      if (wasDirect) {
        // Preserve any partial cache for recovery if sender temporarily dropped.
        watchPlayer.stop();
        resetLocalFileUI();
        renderTransport();
        renderTransferSurfaces();
      } else {
        void direct.stopSharingFile(activeFileId);
        localCopies.delete(activeFileId);
        watchPlayer.stop();
        resetLocalFileUI();
        renderTransport();
        renderTransferSurfaces();
      }
    }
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
    mediaUrl: st?.media?.fileId ? 'local' : st?.media ? 'plex' : '',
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
  else if (code && code !== currentRoomId) location.reload();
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
        invite: { url, guestsAllowed: true, signInRequired: !fileSession(roomClient?.getState()) },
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
    mediaId: st.media?.ratingKey || st.media?.fileId || '',
    mediaVersion: st.mediaVersion || '',
    title: st.media?.title || '',
    canBrowse: Boolean(auth.token && auth.user && !fileSession(st)),
    canUploadFiles: Boolean(st.you?.canQueue && (fileSession(st) || (!auth.user && !st.media && !st.hasNext))),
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

// The pinned queue reads both complete pages at the same revision (100 upcoming,
// 50 history). Release removed copies only after both reads agree with the room.
function rememberFiles(name, page) {
  const st = roomClient?.getState();
  if (!st || page.queueRevision !== st.queueSummary.queueRevision || page.items.length !== page.total) return;
  filePages.set(name, page);
  const upcoming = filePages.get('room.queue');
  const history = filePages.get('room.history');
  if (upcoming?.queueRevision !== page.queueRevision || history?.queueRevision !== page.queueRevision) return;
  const keep = new Set([st.media, st.ending?.completed, ...upcoming.items, ...history.items].map(item => item?.fileId));
  for (const id of localCopies.keys()) if (!keep.has(id)) localCopies.delete(id);
  direct.syncQueue(st, upcoming.items, history.items);
  renderTransferSurfaces();
}

function fileById(id) {
  const current = roomClient?.getState()?.media;
  if (current?.fileId === id) return current;
  for (const page of filePages.values()) {
    const item = page.items.find(entry => entry.fileId === id);
    if (item) return item;
  }
}

const queueUI = uburoomQueueUI.mount($('queue-content'), {
  startup,
  request: async (name, params = {}, opts = {}) => {
    const st = roomClient?.getState();
    if (!st) throw new Error('Not connected to room.');
    if (name === 'room.queue') {
      const res = await roomClient.requestCommand('queue.list', params.args || {}, opts);
      rememberFiles(name, res);
      seedArtworkList(res.items);
      return {
        items: res.items || [],
        total: res.total ?? 0,
        queueRevision: res.queueRevision ?? st.queueSummary?.queueRevision ?? 0,
      };
    }
    if (name === 'room.history') {
      const res = await roomClient.requestCommand('queue.history.list', params.args || {}, opts);
      rememberFiles(name, res);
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
  openRoomUploads: () => openFileDialog({ inRoom: true }),
  browseMedia: focusLibrary,
  openLibraryItem: item => {
    const media = fileById(item.id);
    if (media) return openFileDialog({ media, inRoom: true });
    focusLibrary();
    return library.openItem(item, { outside: true });
  },
  artwork: queueArtwork,
});

// Reuse uburoom's add-file action, but no video is uploaded in WatchNight.
const addFile = $('queue-upload-open');
uburoomControls.content(addFile, { label: 'Add file', icon: 'plus', responsive: false });
addFile.title = addFile.ariaLabel = 'Add file to queue';

function buildMediaActionItems(item) {
  const st = roomClient?.getState();
  if (!st || !item?.fileId) return [];
  const fileId = item.fileId;
  const info = direct.getFileTransferInfo(fileId);
  const copy = localCopies.get(fileId);
  const items = [];
  const canShare = Boolean(direct.capable && st.you?.canChooseMedia && copy?.file instanceof File);

  if (info?.role === 'sender') {
    items.push({
      label: 'Stop sharing',
      icon: 'x',
      danger: true,
      onSelect: () => void direct.stopSharingFile(fileId),
    });
  } else if (canShare && !info?.shareAvailable) {
    items.push({
      label: 'Share file',
      icon: 'share',
      onSelect: () => void direct.shareFile(fileId, copy.file),
    });
  }

  if (info?.role === 'offered' && direct.capable && !copy) {
    items.push({
      label: `Watch from ${info.senderName || 'sender'}`,
      icon: 'download',
      onSelect: () => direct.watchFromSender(fileId),
    });
  }

  if (info?.role === 'receiver') {
    if (
      info.status === 'failed' ||
      info.status === 'reconnecting' ||
      (info.status === 'sender-unavailable' && info.shareAvailable)
    ) {
      items.push({
        label: 'Retry connection',
        icon: 'refresh',
        onSelect: () => direct.retryFile(fileId),
      });
    }
    if (!info.complete && info.status !== 'revoked') {
      items.push({
        label: 'Disconnect',
        icon: 'wifi-off',
        onSelect: () => direct.disconnectFile(fileId),
      });
    } else if (info.complete) {
      items.push({
        label: 'Clear cached copy',
        icon: 'trash',
        onSelect: () => void direct.clearFileCache(fileId),
      });
    }
  }

  items.push({
    label: copy ? 'Change local copy' : 'Use my own copy',
    icon: 'folder',
    onSelect: () => openFileDialog({ media: item, inRoom: true }),
  });

  return items;
}

function renderNowPlayingTransfer() {
  const st = roomClient?.getState();
  const box = $('queue-content')?.querySelector('.queue-now-playing');
  if (!box) return;
  const media = st?.media;
  let strip = box.querySelector('.wn-now-transfer');
  if (!media?.fileId) {
    strip?.remove();
    return;
  }
  const info = direct.getFileTransferInfo(media.fileId);
  const copy = localCopies.get(media.fileId);
  if (!strip) {
    strip = document.createElement('div');
    strip.className = 'wn-now-transfer';

    const bar = document.createElement('div');
    bar.className = 'wn-transfer-bar';
    bar.hidden = true;
    const fill = document.createElement('div');
    fill.className = 'wn-transfer-fill';
    bar.append(fill);

    const statusLine = document.createElement('div');
    statusLine.className = 'wn-transfer-status-row';
    const statusText = document.createElement('span');
    statusText.className = 'wn-transfer-status';
    const inlineAction = document.createElement('button');
    inlineAction.type = 'button';
    inlineAction.className = 'wn-inline-action';
    inlineAction.hidden = true;
    statusLine.append(statusText, inlineAction);

    const foot = document.createElement('div');
    foot.className = 'wn-transfer-foot';
    const sourceText = document.createElement('span');
    sourceText.className = 'wn-transfer-source';
    const menuBtn = document.createElement('button');
    menuBtn.type = 'button';
    menuBtn.className = 'icon-button wn-media-menu-btn';
    menuBtn.ariaLabel = 'File options';
    menuBtn.title = 'File options';
    menuBtn.setAttribute('aria-haspopup', 'menu');
    menuBtn.setAttribute('aria-expanded', 'false');
    setBtn(menuBtn, 'dots');
    foot.append(sourceText, menuBtn);

    strip.append(bar, statusLine, foot);
    const body = box.querySelector('.queue-now-playing-body');
    if (body) body.append(strip);
    else box.append(strip);
  }

  const bar = strip.querySelector('.wn-transfer-bar');
  const fill = strip.querySelector('.wn-transfer-fill');
  const statusText = strip.querySelector('.wn-transfer-status');
  const inlineAction = strip.querySelector('.wn-inline-action');
  const sourceText = strip.querySelector('.wn-transfer-source');
  const menuBtn = strip.querySelector('.wn-media-menu-btn');
  menuBtn.onclick = () => openActionMenu(menuBtn, buildMediaActionItems(media), { label: `${media.title} options` });

  inlineAction.hidden = true;
  inlineAction.onclick = null;
  bar.hidden = true;
  strip.dataset.state = info?.status || (copy ? 'local' : 'none');

  if (info?.role === 'sender') {
    const n = info.connectedViewers || 0;
    const speed = formatSpeed(info.uploadBps);
    const countLabel = n === 1 ? '1 viewer' : n > 1 ? `${n} viewers` : 'room';
    statusText.textContent = '';
    sourceText.textContent = speed ? `↑ Sharing with ${countLabel} · ${speed}` : `↑ Sharing with ${countLabel}`;
  } else if (info?.role === 'receiver') {
    const senderName = info.senderName || 'sender';
    const downSpeed = formatSpeed(info.downloadBps);
    const upSpeed = formatSpeed(info.uploadBps);
    const pct = Math.max(0, Math.min(100, Math.round(info.percent || 0)));
    const sourceCount = info.activeSourceCount || info.connectedSourceCount || 0;
    const sourceSummary =
      sourceCount >= 2
        ? `Receiving from ${sourceCount} viewers`
        : !info.originOnline && sourceCount === 1
          ? 'Receiving from 1 viewer'
          : `From ${senderName}`;
    if (info.complete) {
      bar.hidden = false;
      fill.style.width = '100%';
      statusText.textContent = upSpeed ? `✓ Available locally · ↑ ${upSpeed}` : '✓ Available locally';
      sourceText.textContent = info.contributing && upSpeed ? 'Helping share with room' : `From ${senderName}`;
    } else if (info.status === 'failed') {
      bar.hidden = info.cachedBytes === 0;
      fill.style.width = `${pct}%`;
      statusText.textContent = 'Connection failed ·';
      inlineAction.textContent = 'Retry';
      inlineAction.hidden = false;
      inlineAction.onclick = () => direct.retryFile(media.fileId);
      sourceText.textContent = `From ${senderName}`;
    } else if (info.status === 'reconnecting') {
      bar.hidden = info.cachedBytes === 0;
      fill.style.width = `${pct}%`;
      const retryNote =
        info.retryAttempt > 0 && info.maxRetries > 0
          ? `Reconnecting (${info.retryAttempt}/${info.maxRetries})…`
          : `Reconnecting to ${senderName}…`;
      statusText.textContent = retryNote;
      sourceText.textContent = `From ${senderName}`;
    } else if (info.status === 'waiting-missing') {
      bar.hidden = info.cachedBytes === 0;
      fill.style.width = `${pct}%`;
      statusText.textContent = 'Waiting for missing pieces…';
      sourceText.textContent = info.cachedBytes > 0 && info.totalBytes > 0
        ? `${formatBytes(info.cachedBytes)} / ${formatBytes(info.totalBytes)} cached`
        : `From ${senderName}`;
    } else if (info.status === 'waiting-source' || info.status === 'sender-unavailable') {
      bar.hidden = info.cachedBytes === 0;
      fill.style.width = `${pct}%`;
      statusText.textContent = info.originOnline ? `Waiting for ${senderName}…` : 'Waiting for a source…';
      sourceText.textContent = info.cachedBytes > 0 && info.totalBytes > 0
        ? `${formatBytes(info.cachedBytes)} / ${formatBytes(info.totalBytes)} cached`
        : `From ${senderName}`;
    } else if (info.status === 'connecting' && info.cachedBytes === 0) {
      statusText.textContent = `Connecting to ${senderName}…`;
      sourceText.textContent = `From ${senderName}`;
    } else {
      bar.hidden = false;
      fill.style.width = `${pct}%`;
      const sizePart = info.totalBytes > 0
        ? `${formatBytes(info.cachedBytes)} / ${formatBytes(info.totalBytes)}`
        : `${pct}%`;
      const downPart = downSpeed ? `↓ ${sizePart} · ${downSpeed}` : `↓ ${sizePart}`;
      statusText.textContent = upSpeed ? `${downPart} · ↑ ${upSpeed}` : downPart;
      sourceText.textContent = sourceSummary;
    }
  } else if (info?.role === 'offered' && !copy) {
    statusText.textContent = '';
    sourceText.textContent = `Shared by ${info.senderName || 'viewer'}`;
    if (direct.capable) {
      inlineAction.textContent = 'Watch';
      inlineAction.hidden = false;
      inlineAction.onclick = () => direct.watchFromSender(media.fileId);
    }
  } else if (copy) {
    statusText.textContent = '';
    sourceText.textContent = 'Local copy';
  } else {
    statusText.textContent = '';
    sourceText.textContent = 'No copy selected';
  }
}

function renderQueueFileRows() {
  const items = filePages.get('room.queue')?.items;
  if (!items?.length) return;
  for (const row of $('queue-content').querySelectorAll('.queue-entry[data-entry-id]')) {
    const item = items.find(entry => entry.id === row.dataset.entryId);
    if (!item?.fileId) continue;
    let fileRow = row.querySelector('.wn-queue-file-row');
    if (!fileRow) {
      fileRow = document.createElement('div');
      fileRow.className = 'wn-queue-file-row';
      const statusWrap = document.createElement('div');
      statusWrap.className = 'wn-queue-file-status-wrap';
      const statusLabel = document.createElement('span');
      statusLabel.className = 'wn-queue-file-status';
      const miniBar = document.createElement('div');
      miniBar.className = 'wn-transfer-bar wn-transfer-bar-mini';
      miniBar.hidden = true;
      const miniFill = document.createElement('div');
      miniFill.className = 'wn-transfer-fill';
      miniBar.append(miniFill);
      statusWrap.append(statusLabel, miniBar);

      const menuBtn = document.createElement('button');
      menuBtn.type = 'button';
      menuBtn.className = 'icon-button wn-media-menu-btn';
      menuBtn.ariaLabel = `Options for ${item.title}`;
      menuBtn.title = 'File options';
      menuBtn.setAttribute('aria-haspopup', 'menu');
      menuBtn.setAttribute('aria-expanded', 'false');
      setBtn(menuBtn, 'dots');
      fileRow.append(statusWrap, menuBtn);
      row.querySelector('.queue-entry-info')?.append(fileRow);
    }

    const statusLabel = fileRow.querySelector('.wn-queue-file-status');
    const miniBar = fileRow.querySelector('.wn-transfer-bar-mini');
    const miniFill = fileRow.querySelector('.wn-transfer-fill');
    const menuBtn = fileRow.querySelector('.wn-media-menu-btn');
    menuBtn.onclick = () => openActionMenu(menuBtn, buildMediaActionItems(item), { label: `${item.title} options` });

    const info = direct.getFileTransferInfo(item.fileId);
    const copy = localCopies.get(item.fileId);
    let text = '';
    let stateAttr = 'none';
    miniBar.hidden = true;

    if (info?.role === 'sender') {
      const speed = formatSpeed(info.uploadBps);
      text = speed ? `↑ ${speed}` : 'Sharing';
      stateAttr = 'sharing';
    } else if (copy) {
      text = 'Local copy';
      stateAttr = 'local';
    } else if (info?.role === 'receiver') {
      const pct = Math.max(0, Math.min(100, Math.round(info.percent || 0)));
      const speed = formatSpeed(info.downloadBps);
      if (info.complete) {
        text = '✓ Ready';
        stateAttr = 'complete';
      } else if (info.status === 'preloading' || info.status === 'downloading') {
        text = speed ? `↓ ${pct}% · ${speed}` : `↓ ${pct}%`;
        miniBar.hidden = false;
        miniFill.style.width = `${pct}%`;
        stateAttr = 'downloading';
      } else if (info.status === 'failed') {
        text = 'Failed';
        stateAttr = 'failed';
      } else if (info.status === 'reconnecting') {
        text = 'Reconnecting…';
        stateAttr = 'waiting';
      } else if (info.status === 'waiting-missing') {
        text = info.cachedBytes > 0 ? `${pct}% · Waiting for pieces` : 'Waiting for pieces';
        stateAttr = 'waiting';
      } else if (info.status === 'waiting-source' || info.status === 'sender-unavailable') {
        text = info.cachedBytes > 0 ? `${pct}% cached` : 'Waiting for source';
        stateAttr = 'waiting';
      } else {
        text = direct.getPreloadEnabled() ? 'Waiting' : `From ${info.senderName || 'sender'}`;
        stateAttr = 'waiting';
      }
    } else if (info?.role === 'offered') {
      text = `From ${info.senderName || 'sender'}`;
      stateAttr = 'offered';
    } else {
      text = 'Choose copy';
      stateAttr = 'missing';
    }
    fileRow.dataset.state = stateAttr;
    if (statusLabel.textContent !== text) statusLabel.textContent = text;
    if (stateAttr === 'missing') {
      statusLabel.role = 'button';
      statusLabel.tabIndex = 0;
      statusLabel.onclick = () => openFileDialog({ media: item, inRoom: true });
      statusLabel.onkeydown = ev => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          openFileDialog({ media: item, inRoom: true });
        }
      };
    } else {
      statusLabel.removeAttribute('role');
      statusLabel.removeAttribute('tabindex');
      statusLabel.onclick = null;
      statusLabel.onkeydown = null;
    }
  }
}

function renderEndingTransfer() {
  const st = roomClient?.getState();
  const completed = st?.ending?.completed;
  const bar = $('ending-transfer-bar');
  if (!bar) return;
  if (!completed?.fileId || st?.media) {
    bar.hidden = true;
    return;
  }
  const info = direct.getFileTransferInfo(completed.fileId);
  const copy = localCopies.get(completed.fileId);
  if (!info && !copy) {
    bar.hidden = true;
    return;
  }
  bar.hidden = false;
  const textEl = $('ending-transfer-text');
  const menuBtn = $('ending-transfer-menu');
  if (info?.role === 'sender') {
    textEl.textContent = '↑ Sharing for replay';
  } else if (info?.role === 'receiver') {
    textEl.textContent = info.complete ? '✓ Available locally' : `From ${info.senderName || 'sender'}`;
  } else if (info?.role === 'offered') {
    textEl.textContent = `Shared by ${info.senderName || 'sender'}`;
  } else {
    textEl.textContent = 'Local copy';
  }
  menuBtn.onclick = () => openActionMenu(menuBtn, buildMediaActionItems(completed), { label: `${completed.title} options` });
}

function renderTransferSurfaces() {
  const st = roomClient?.getState();
  renderNowPlayingTransfer();
  renderQueueFileRows();
  renderEndingTransfer();
  if (st) renderRosterSpeeds(st);
}

new MutationObserver(records => {
  if (records.some(record => [...record.addedNodes].some(node => node.matches?.('.queue-entry, .queue-now-playing, .queue-now-playing-body')))) {
    renderTransferSurfaces();
  }
}).observe($('queue-content'), { childList: true, subtree: true });

mountSidebar();

function syncLayoutMode() {
  document.body.dataset.layout = PHONE_MQ.matches ? 'phone' : 'desktop';
  document.body.dataset.tabs = SINGLE_COL_MQ.matches ? 'on' : 'off';
  applySectionTab(activeSection);
}
function applySectionTab(section) {
  const state = roomClient?.getState();
  const local = fileSession(state);
  if (currentRoomId && (local || !auth.user) && section === 'media') section = 'room';
  document.body.classList.toggle('file-view', local);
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

// Only the File object in this tab is used for playback. Never serialize it.
async function checkCopy(file, media, signal) {
  if (!SUPPORTS_WEBCODECS) throw new Error('Local playback requires a browser with WebCodecs.');
  const probe = await probeLocalFile(file, { signal });
  if (!probe.webCodecsSupported) throw new Error('This browser cannot decode that video. Choose another copy.');
  const durationMs = Math.round(probe.duration * 1000);
  if (!Number.isInteger(durationMs) || durationMs < 1000 || durationMs > 86_400_000) {
    throw new Error('Choose a video with a readable runtime between one second and 24 hours.');
  }
  if (media && Math.abs(durationMs / 1000 - media.duration) > 30) {
    const warning = `Your copy runs ${fmtTime(probe.duration)}. The room runs ${fmtTime(media.duration)}. Different cuts may drift out of sync. Use this copy anyway?`;
    if (!window.confirm(warning)) return null;
  }
  return { file, durationMs, fileId: media?.fileId };
}

let transferRenderQueued = false;
function scheduleTransferRender() {
  if (transferRenderQueued) return;
  transferRenderQueued = true;
  requestAnimationFrame(() => {
    transferRenderQueued = false;
    renderTransport();
    renderTransferSurfaces();
  });
}

const direct = mountDirect({
  client: () => roomClient,
  player: watchPlayer,
  supported: SUPPORTS_WEBCODECS,
  getRoomId: () => currentRoomId,
  getLocalCopy: fileId => localCopies.get(fileId),
  status: showRoomStatus,
  onPlayDirect(reader) {
    mediaError = '';
    $('local-file-status').textContent = 'Playing directly from another viewer.';
    $('local-file-clear').hidden = true;
    void watchPlayer.openDirect(reader, () => roomClient?.initialPosition() ?? 0)
      .catch(() => {
        mediaError = 'Could not open the shared file.';
        roomClient?.markStreamUnavailable(mediaError);
        renderTransport();
        renderTransferSurfaces();
      });
    renderTransport();
    renderTransferSurfaces();
    playerUI.render();
  },
  onLostDirect(reason) {
    if (watchPlayer.getLocalFile()?.reader) resetMedia();
    mediaError = reason || '';
    roomClient?.markStreamUnavailable();
    renderTransport();
    renderTransferSurfaces();
    showRoomStatus('');
  },
  onUpdate: scheduleTransferRender,
});
globalThis.window && (globalThis.window.watchNightDiagnostics = () => direct.getDiagnostics());

function useCopy(copy) {
  direct.beforeCopy(copy.fileId, copy.file);
  localCopies.set(copy.fileId, copy);
  mediaError = '';
  $('local-file-status').textContent = 'Local file: ' + copy.file.name;
  $('local-file-clear').hidden = true;
  watchPlayer.openLocalFile(copy.file, () => roomClient?.initialPosition() ?? 0);
  renderTransport();
  renderTransferSurfaces();
  playerUI.render();
}

$('direct-watch').onclick = () => {
  const fileId = roomClient?.getState()?.media?.fileId;
  const contribRow = $('empty-contribute-row');
  const contribToggle = $('empty-contribute-toggle');
  const contribute = contribRow && !contribRow.hidden && contribToggle ? Boolean(contribToggle.checked) : undefined;
  if (fileId) direct.watchFromSender(fileId, contribute !== undefined ? { contribute } : {});
};
$('direct-retry').onclick = () => {
  const fileId = roomClient?.getState()?.media?.fileId;
  if (fileId) direct.retryFile(fileId);
};
$('file-copy').onclick = () => $('local-file-input').click();
$('local-file-choose').onclick = () => $('local-file-input').click();
$('local-file-input').onchange = async e => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  const media = roomClient?.getState()?.media;
  if (media?.fileId) {
    const { signal } = mediaWork;
    try {
      const copy = await checkCopy(file, media, signal);
      if (!copy || signal.aborted) return;
      roomClient.markStreamUnavailable();
      useCopy(copy);
    } catch (err) {
      if (signal.aborted) return;
      mediaError = err.message;
      $('local-file-status').textContent = mediaError;
      renderTransport();
    }
    return;
  }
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
  qSel.disabled = !roomClient?.getState()?.media || Boolean(roomClient.getState().media.fileId);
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
    ? watchPlayer.getLocalFile().reader ? 'Direct from viewer · UbuPlayer' : `Local file · UbuPlayer (${watchPlayer.getLocalFile().name})`
    : watchPlayer.getMode() === 'ubuplayer'
      ? 'UbuPlayer · Direct Plex stream (Original)'
      : `HLS · Plex transcode (${watchPlayer.getQuality()})`;
  $('delivery-information').textContent = modeLabel;
  const diagDetails = $('direct-diagnostics-details');
  if (diagDetails) {
    const showDiag = Boolean(fileSession(st) && direct.capable);
    diagDetails.hidden = !showDiag;
    if (showDiag && diagDetails.open) void renderDirectDiagnostics();
  }
}

async function renderDirectDiagnostics() {
  const list = $('direct-diagnostics-list');
  if (!list) return;
  const report = await direct.getDiagnostics();
  const nodes = [];

  const summary = document.createElement('div');
  summary.className = 'wn-diag-row';
  const sTitle = document.createElement('div');
  sTitle.className = 'wn-diag-row-title';
  sTitle.textContent = `Direct mode: ${report.iceMode === 'stun' ? 'STUN direct' : 'Host-only'} · Relay disabled`;
  const sMeta = document.createElement('div');
  const cachePart = report.cache
    ? ` · Cache ${formatBytes(report.cache.ramBytes)} RAM / ${formatBytes(report.cache.diskBytes)} disk`
    : '';
  sMeta.textContent = `${report.summary.connectedCount}/${report.summary.peerCount} connected${cachePart}`;
  summary.append(sTitle, sMeta);
  if (report.swarm) {
    const swarmLine = document.createElement('div');
    const limitLabel = formatUploadLimit(report.swarm.uploadLimitBps);
    const af = report.swarm.activeFile;
    const afBits = af
      ? ` · Origin ${formatBytes(af.originBytesReceived)} · Peers ${formatBytes(af.peerBytesReceived)} · Up ${formatBytes(af.bytesUploaded)} · Verified ${af.verifiedPieces}`
      : '';
    swarmLine.textContent = `Swarm upload: ${report.swarm.contributing ? 'On' : 'Off'} (limit ${limitLabel})${afBits}`;
    summary.append(swarmLine);
  }
  nodes.push(summary);

  for (const p of report.peers) {
    const row = document.createElement('div');
    row.className = 'wn-diag-row';
    const title = document.createElement('div');
    title.className = 'wn-diag-row-title';
    title.textContent = `${p.peerLabel} (${p.role}) · ${p.status}`;
    const line1 = document.createElement('div');
    const cand = p.selectedCandidate;
    const pathText = cand
      ? `${p.isDirect ? 'Direct' : 'Non-direct'} · ${cand.localType || '?'} ↔ ${cand.remoteType || '?'} · ${(p.transportProtocol || '?').toUpperCase()}`
      : `ICE ${p.iceGatheringState} / ${p.iceConnectionState}`;
    const rttText = p.rttMs !== null ? ` · RTT ${p.rttMs} ms` : '';
    const connectText = p.timings.connectMs !== null ? ` · Setup ${p.timings.connectMs} ms` : '';
    line1.textContent = `${pathText}${rttText}${connectText}`;
    const line2 = document.createElement('div');
    const up = formatSpeed(p.throughput.uploadBps);
    const dn = formatSpeed(p.throughput.downloadBps);
    const rateBits = [dn ? `↓ ${dn}` : '', up ? `↑ ${up}` : ''].filter(Boolean).join(' · ');
    const bytesBits = `Sent ${formatBytes(p.bytes.appSent)} · Received ${formatBytes(p.bytes.appReceived)}`;
    line2.textContent = rateBits ? `${bytesBits} · ${rateBits}` : bytesBits;
    row.append(title, line1, line2);
    if (p.failure) {
      const failLine = document.createElement('div');
      failLine.textContent = `Failure (${p.failure.stage}/${p.failure.code}): ${p.failure.reason}`;
      row.append(failLine);
    }
    nodes.push(row);
  }
  if (!report.peers.length) {
    const empty = document.createElement('div');
    empty.className = 'wn-diag-row';
    empty.textContent = 'No active peer connections.';
    nodes.push(empty);
  }
  list.replaceChildren(...nodes);
}

$('direct-diagnostics-details')?.addEventListener('toggle', () => {
  if ($('direct-diagnostics-details')?.open) void renderDirectDiagnostics();
});
$('direct-diagnostics-refresh')?.addEventListener('click', () => {
  void renderDirectDiagnostics();
});
$('direct-diagnostics-copy')?.addEventListener('click', async () => {
  const report = await direct.getDiagnostics();
  const btn = $('direct-diagnostics-copy');
  try {
    await navigator.clipboard?.writeText(JSON.stringify(report, null, 2));
    if (btn) {
      btn.textContent = 'Copied';
      setTimeout(() => { btn.textContent = 'Copy diagnostics'; }, 1500);
    }
  } catch {}
});

function renderTransport() {
  const st = roomClient?.getState();
  const hasMedia = Boolean(st?.media);
  const endingActive = Boolean(currentRoomId && !hasMedia && st?.ending);
  const needsCopy = Boolean(st?.media?.fileId && !watchPlayer.getLocalFile());
  const spectator = Boolean(hasMedia && !auth.user && !st.media.fileId);
  const waiting = needsCopy || spectator;
  const canPlay = Boolean(st?.you?.canPlayback && hasMedia && !waiting);
  const paused = !hasMedia || st.state?.paused !== false;
  document.body.classList.toggle('idle-player', waiting || (!hasMedia && !endingActive));
  $('stage').classList.toggle('ending-active', endingActive);
  $('ending-stage').hidden = !endingActive;
  $('empty-stage').hidden = (hasMedia && !waiting) || endingActive || !currentRoomId;
  $('empty-title').textContent = waiting ? st.media.title : 'Nothing playing yet';
  const activeInfo = st?.media?.fileId ? direct.getFileTransferInfo(st.media.fileId) : null;
  const watchBtn = $('direct-watch');
  const retryBtn = $('direct-retry');
  const copyBtn = $('file-copy');
  const discEl = $('empty-disclosure');
  const contribRow = $('empty-contribute-row');
  watchBtn.hidden = true;
  retryBtn.hidden = true;
  discEl.hidden = true;
  if (contribRow) contribRow.hidden = true;
  copyBtn.hidden = !needsCopy;
  copyBtn.className = 'primary';
  $('empty-share').hidden = Boolean(needsCopy && (activeInfo?.role === 'offered' || activeInfo?.role === 'receiver'));

  if (needsCopy) {
    if (activeInfo?.role === 'receiver') {
      const sender = activeInfo.senderName || 'sender';
      const sourceCount = activeInfo.activeSourceCount || activeInfo.connectedSourceCount || 0;
      const fromText = sourceCount >= 2 ? `${sourceCount} viewers` : (!activeInfo.originOnline && sourceCount === 1 ? '1 viewer' : sender);
      if (activeInfo.status === 'failed') {
        $('empty-hint').textContent = activeInfo.error || mediaError || `Couldn’t connect to ${sender}.`;
        retryBtn.hidden = false;
        copyBtn.className = 'quiet';
      } else if (activeInfo.status === 'reconnecting') {
        $('empty-hint').textContent =
          activeInfo.retryAttempt > 0 && activeInfo.maxRetries > 0
            ? `Reconnecting to ${sender} (${activeInfo.retryAttempt}/${activeInfo.maxRetries})…`
            : `Reconnecting to ${sender}…`;
        copyBtn.className = 'quiet';
      } else if (activeInfo.status === 'waiting-missing') {
        $('empty-hint').textContent = activeInfo.cachedBytes > 0
          ? `Waiting for missing pieces… (${formatBytes(activeInfo.cachedBytes)} cached)`
          : 'Waiting for missing pieces…';
        copyBtn.className = 'primary';
      } else if (activeInfo.status === 'waiting-source' || activeInfo.status === 'sender-unavailable') {
        $('empty-hint').textContent = activeInfo.cachedBytes > 0
          ? `${activeInfo.originOnline ? `Waiting for ${sender}…` : 'Waiting for a source…'} (${formatBytes(activeInfo.cachedBytes)} cached)`
          : (activeInfo.originOnline ? `Waiting for ${sender}…` : 'Waiting for a source…');
        copyBtn.className = 'primary';
      } else {
        const pct = Math.round(activeInfo.percent || 0);
        const speed = formatSpeed(activeInfo.downloadBps);
        $('empty-hint').textContent = activeInfo.cachedBytes > 0
          ? `Loading from ${fromText}… ↓ ${pct}%${speed ? ' · ' + speed : ''}`
          : `Connecting to ${fromText}…`;
        copyBtn.className = 'quiet';
      }
    } else if (activeInfo?.role === 'offered' && direct.capable) {
      const sender = activeInfo.senderName || 'A viewer';
      const sizeBit = activeInfo.totalBytes ? ` · ${formatBytes(activeInfo.totalBytes)}` : '';
      $('empty-hint').textContent = `${fmtTime(st.media.duration)}${sizeBit} · Shared by ${sender}`;
      watchBtn.textContent = activeInfo.originOnline === false ? 'Watch from room' : `Watch from ${sender}`;
      watchBtn.hidden = false;
      copyBtn.className = 'quiet';
      if (contribRow && activeInfo.swarm) contribRow.hidden = false;
      discEl.textContent = activeInfo.swarm
        ? 'Direct peer-to-peer transfer within this room. Direct connections can reveal your IP address.'
        : `Direct transfer from ${sender}’s browser. Direct connections can reveal your IP address.`;
      discEl.hidden = false;
    } else {
      $('empty-hint').textContent = mediaError || `${fmtTime(st.media.duration)} · Choose your copy of the same cut. Your file stays on this device.`;
    }
  } else {
    $('empty-hint').textContent = spectator
      ? 'This title requires Plex. Leave the room and sign in to watch.'
      : auth.user ? 'Pick a movie or episode from Media below to start watching together.' : 'Waiting for a movie.';
  }
  $('empty-browse').hidden = waiting || !auth.user;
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
  $('room-invite').disabled = true;
  $('room-menu-btn').disabled = true;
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
  applySectionTab(activeSection);
  seedQueueArtwork(st);
  renderTransport();
  playerUI.render();
  library.setBusy(false);

  $('room-invite').disabled = false;
  $('room-menu-btn').disabled = false;
  const viewers = st.viewers || [];
  $('room-people-open').textContent = viewers.length === 1 ? '1 viewer' : `${viewers.length} viewers`;

  renderRoster(st);
  queueUI.render(st.queueSummary);
  syncQueueEmptyActions(Boolean(auth.token && auth.user && !fileSession(st)), true);
  renderEnding(st);
  renderTransferSurfaces();
}

function renderRosterSpeeds(st) {
  const roster = $('room-participants');
  if (!roster || !st?.viewers?.length) return;
  for (const v of st.viewers) {
    const row = roster.querySelector(`.room-person[data-viewer="${CSS.escape(v.viewerId)}"]`);
    if (!row) continue;
    const speedEl = row.querySelector('.wn-viewer-speed');
    if (!speedEl) continue;
    const badge = direct.getViewerTransferBadge(v, st);
    let label = '';
    if (badge) {
      if (badge.dir === 'both') label = `↓ ${formatSpeed(badge.downBps)} · ↑ ${formatSpeed(badge.upBps)}`;
      else if (badge.dir === 'complete') label = '✓';
      else label = `${badge.dir === 'up' ? '↑' : '↓'} ${formatSpeed(badge.bps)}`;
    }
    if (speedEl.textContent !== label) speedEl.textContent = label;
    speedEl.hidden = !label;
  }
}

function renderRoster(st) {
  const viewers = st.viewers || [];
  const roster = $('room-participants');
  const isCreator = Boolean(st.you?.isCreator);
  const hasAnyKick = Boolean(isCreator && viewers.some(v => v.userId !== st.you.userId));
  roster.classList.add('has-sync');
  roster.classList.toggle('can-kick', hasAnyKick);
  roster.style.setProperty('--roster-rows', String(Math.max(1, viewers.length)));
  roster.style.gridTemplateColumns = viewers.length > 8 ? 'repeat(2, minmax(0, 1fr))' : 'minmax(0, 1fr)';

  const existing = new Map([...roster.children].map(row => [row.dataset.viewer, row]));
  const vNodes = viewers.map(v => {
    const old = existing.get(v.viewerId);
    const ready = Boolean(v.ready || !st.media);
    const canKick = Boolean(isCreator && v.userId !== st.you.userId);
    const signature = JSON.stringify([v.name, v.guest, v.role, v.userId, st.you.userId, canKick]);
    if (old?.dataset.signature === signature) {
      existing.delete(v.viewerId);
      const dot = old.querySelector('.wn-ready-dot');
      dot.classList.toggle('is-ready', ready);
      dot.title = ready ? 'Ready' : 'Loading';
      return old;
    }
    const row = document.createElement('div');
    row.dataset.viewer = v.viewerId;
    row.dataset.signature = signature;
    row.className = `room-person wn-room-person${canKick ? ' has-kick' : ''}`;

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
    nameText.classList.toggle('guest-name', Boolean(v.guest));
    nameText.textContent = v.userId === st.you?.userId ? `${v.name} (you)` : v.name;
    nameCell.append(nameText);

    const speedCell = document.createElement('span');
    speedCell.className = 'wn-viewer-speed';
    speedCell.hidden = true;

    const readyCell = document.createElement('span');
    readyCell.className = 'room-roster-sync-quality';
    const dot = document.createElement('span');
    dot.className = `wn-ready-dot${ready ? ' is-ready' : ''}`;
    dot.title = ready ? 'Ready' : 'Loading';
    readyCell.append(dot);

    row.append(roleCell, nameCell, speedCell, readyCell);

    if (canKick) {
      const more = document.createElement('button');
      more.className = 'icon-button room-roster-action wn-viewer-menu-btn';
      more.type = 'button';
      more.title = `Actions for ${v.name}`;
      more.setAttribute('aria-label', `Actions for ${v.name}`);
      more.setAttribute('aria-haspopup', 'menu');
      more.setAttribute('aria-expanded', 'false');
      setBtn(more, 'dots');
      more.onclick = () => openActionMenu(more, [
        {
          label: `Kick ${v.name}`,
          icon: 'karate',
          danger: true,
          onSelect: () => roomClient?.sendCommand('room.kick', { userId: v.userId }),
        },
      ], { label: `${v.name} actions` });
      row.append(more);
    }
    return row;
  });
  for (const row of existing.values()) row.remove();
  vNodes.forEach((row, i) => {
    if (roster.children[i] !== row) roster.insertBefore(row, roster.children[i] || null);
  });
  renderRosterSpeeds(st);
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

  const add = document.createElement('button');
  add.id = 'ending-add-file';
  add.className = 'quiet';
  add.type = 'button';
  add.append(icon(document, 'plus'), document.createTextNode('Add file'));
  add.onclick = () => openFileDialog({ inRoom: true });
  actions.append(startNowBtn, cancelBtn, watchAgainBtn, browseBtn, add);

  const transferBar = document.createElement('div');
  transferBar.id = 'ending-transfer-bar';
  transferBar.className = 'wn-ending-transfer';
  transferBar.hidden = true;
  const transferText = document.createElement('span');
  transferText.id = 'ending-transfer-text';
  transferText.className = 'wn-ending-transfer-text';
  const transferMenu = document.createElement('button');
  transferMenu.id = 'ending-transfer-menu';
  transferMenu.type = 'button';
  transferMenu.className = 'icon-button wn-media-menu-btn';
  transferMenu.ariaLabel = 'File options';
  transferMenu.title = 'File options';
  transferMenu.setAttribute('aria-haspopup', 'menu');
  transferMenu.setAttribute('aria-expanded', 'false');
  setBtn(transferMenu, 'dots');
  transferBar.append(transferText, transferMenu);

  body.append(kicker, title, subtitle, summary, actions, transferBar);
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
  const artMediaId = artItem?.fileId ? null : artItem?.mediaId || artItem?.ratingKey;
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
  $('ending-browse').hidden = !auth.user || fileSession(st);
  $('ending-add-file').hidden = !fileSession(st) || !st.you?.canQueue;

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
  $('local-file-status').textContent = roomClient?.getState()?.media?.fileId ? 'Choose your copy.' : 'Streaming from Plex.';
  $('local-file-clear').hidden = true;
}

function resetMedia() {
  mediaWork.abort();
  mediaWork = new AbortController();
  activeResolved = null;
  mediaError = '';
  direct.onMediaReset();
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
  if (media.fileId) {
    const copy = localCopies.get(media.fileId);
    if (copy) {
      useCopy(copy);
    } else if (!direct.resume()) {
      roomClient.markStreamUnavailable();
    }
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
  const invitePanel = $('invite-join-panel');
  if (invitePanel) invitePanel.hidden = true;
  const pitch = $('lobby-pitch');
  if (pitch) pitch.hidden = false;
  lobby.classList.remove('file-invite');
  $('file-start').hidden = false;
  $('file-start').className = 'quiet';
  $('file-start').textContent = 'Watch a file together';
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
  closeActionMenu();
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
  direct.stop('', true, { clearCache: true });
  roomClient?.close();
  roomClient = null;
  currentRoomId = null;
  localCopies.clear();
  filePages.clear();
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

function enterRoom(roomId, { push = true, copy = null, autoReceive = false, contribute = false } = {}) {
  teardownRoom({ renderOutside: false });
  currentRoomId = roomId;
  if (copy?.fileId) localCopies.set(copy.fileId, copy);
  if (autoReceive) direct.setReceiveConsent(true, { connectNow: false, contribute: Boolean(contribute) });
  const entry = startup.enterRoom();
  roomWork.signal.addEventListener('abort', entry.cancel, { once: true });
  $('lobby-error').hidden = true;
  if (push && location.pathname !== `/r/${roomId}`) history.pushState(null, '', `/r/${roomId}`);
  document.body.classList.remove('outside-room');
  applySectionTab(activeSection);
  $('stage-lobby').hidden = true;
  $('empty-stage').hidden = false;
  $('room-invite').disabled = false;
  $('room-menu-btn').disabled = false;
  library.setRoom(roomId);
  applyLibraryCatalog();
  roomClient = createRoomClient({
    roomId,
    displayName: auth.user?.name || guestName || ubunym().fullName,
    guest: !auth.user,
    watchPlayer,
    getSyncCorrectionMode: () => prefs.syncCorrection,
    getContributing: () => direct.getContributeConsent(),
    onDirect: direct.receive,
    onHeartbeat: direct.heartbeat,
    onState: state => {
      direct.update(state);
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
        direct.onConnectionLost();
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

function effectiveTimelineBuffered(dur) {
  if (dur > 0 && direct.isActiveFileCompleteLocally()) {
    return { length: 1, start: () => 0, end: () => dur };
  }
  return watchPlayer.surface.buffered();
}

let queueSecond;
let transferTick = 0;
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
    tl.style.setProperty('--timeline-fill', uburoomPlayback.timeline(effectiveTimelineBuffered(dur), dur, cur));
  } else {
    tl.style.removeProperty('--timeline-fill');
  }
  const ubu = watchPlayer.surface.ubuplayer();
  if (ubu && typeof ubu.bufferedAhead === 'function') {
    direct.setBufferedAhead(ubu.bufferedAhead(cur));
  }
  if (++transferTick % 2 === 0 && fileSession(st)) {
    renderTransferSurfaces();
  }
  if (st?.media && st.queueSummary && queueSecond !== Math.floor(cur)) {
    queueSecond = Math.floor(cur);
    queueUI.render(st.queueSummary);
    renderNowPlayingTransfer();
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
    timeline.style.setProperty('--timeline-fill', uburoomPlayback.timeline(effectiveTimelineBuffered(dur), dur, val));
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
const guestInput = $('guest-name');
const rollName = $('guest-name-roll');
uburoomControls.content(rollName, { label: 'New random name', icon: 'arrows-shuffle', iconOnly: true });
rollName.onclick = () => { guestInput.value = ubunym().fullName; };

$('file-pick-btn').onclick = () => $('movie-file').click();
$('file-change-btn').onclick = () => $('movie-file').click();
$('movie-file').onchange = () => {
  const file = $('movie-file').files[0];
  const name = file?.name || '';
  const summary = $('file-selected-summary');
  const pickBtn = $('file-pick-btn');
  if (summary) {
    summary.hidden = !file;
    $('file-selected-name').textContent = name;
    $('file-selected-size').textContent = file ? formatBytes(file.size) : '';
  }
  if (pickBtn) pickBtn.hidden = Boolean(file);
  if (name && !$('movie-label').hidden) {
    $('movie-title').value = name.replace(/\.[^.]+$/, '').slice(0, 180);
  }
};

function updateFileShareHint() {
  const on = $('file-share-toggle').checked;
  $('file-share-hint').textContent = on
    ? 'People in this room can download and share pieces of this file with each other.'
    : 'Stays on this device. Others will need their own copy.';
}
$('file-share-toggle').onchange = () => {
  setSessionSharePref($('file-share-toggle').checked);
  updateFileShareHint();
};

async function addLocalFile(copy, title, client, { share = false } = {}) {
  const signer = share ? await direct.prepareOriginSigner() : null;
  const { fileId, shareId } = await client.requestCommand('queue.add', {
    item: {
      file: {
        title,
        durationMs: copy.durationMs,
        ...(share
          ? {
              share: true,
              size: copy.file.size,
              ...(signer?.originKey ? { originKey: signer.originKey } : {}),
            }
          : {}),
      },
    },
  });
  if (client !== roomClient) return;
  const bound = { ...copy, fileId, shareConsent: Boolean(share) };
  bindCopy(bound);
  if (share) {
    await direct.registerConsentedFile(fileId, copy.file, { shareId, signer });
  }
}

function bindCopy(copy) {
  const media = roomClient.getState().media;
  if (media?.fileId === copy.fileId) {
    if (watchPlayer.getLocalFile()) roomClient.markStreamUnavailable();
    useCopy(copy);
  } else {
    localCopies.set(copy.fileId, copy);
    renderTransferSurfaces();
  }
}

export function joinAsGuest({ code, name, autoReceive = false, contribute = false } = {}) {
  if (!code) return;
  guestName = (name || '').trim() || ubunym().fullName;
  try { localStorage.setItem('watchnight.guest.name', guestName); } catch {}
  watchPlayer.unlockAudio();
  enterRoom(code, { autoReceive: Boolean(autoReceive), contribute: Boolean(contribute) });
}

export function openFileDialog({ code = '', media = null, inRoom = false, presetName = '' } = {}) {
  const dialog = $('file-dialog');
  const form = $('file-form');
  form.reset();
  const client = roomClient;
  const st = client?.getState();
  const isAddingNew = !code && !media;
  const canShareInDialog = Boolean(
    isAddingNew && direct.capable && (!inRoom || st?.you?.canChooseMedia),
  );
  $('file-heading').textContent = media?.title || (inRoom ? 'Add file' : code ? 'Use your own copy' : 'Watch a file together');
  $('guest-label').hidden = inRoom || Boolean(auth.user);
  if (!$('guest-label').hidden) {
    let saved = presetName.trim();
    if (!saved) {
      try { saved = localStorage.getItem('watchnight.guest.name')?.trim() || ''; } catch {}
    }
    // Earlier clients saved the placeholder even when no name was chosen.
    guestInput.value = saved && saved !== 'Guest' ? saved : ubunym().fullName;
  }
  $('file-fields').hidden = Boolean(code && !media);
  $('file-label').textContent = code ? 'Your copy (optional)' : media ? 'Your copy' : 'Video file';
  $('file-pick-btn').textContent = code ? 'Choose your copy…' : media ? 'Choose your copy…' : 'Choose video file…';
  $('file-pick-btn').hidden = false;
  $('movie-file').required = !code;
  $('movie-label').hidden = Boolean(code || media);
  $('file-selected-summary').hidden = true;
  $('file-share-row').hidden = !canShareInDialog;
  $('file-copy-hint').hidden = canShareInDialog || Boolean(code && !media);
  if (canShareInDialog) {
    $('file-share-toggle').checked = sessionSharePref;
    updateFileShareHint();
  }
  $('file-submit').textContent = inRoom ? (media ? 'Use this copy' : 'Add file') : code ? 'Join room' : 'Create room';
  $('file-error').hidden = true;
  const controller = new AbortController();
  dialog.onclose = () => {
    controller.abort();
    form.reset();
    $('file-selected-summary').hidden = true;
    $('file-pick-btn').hidden = false;
  };
  form.onsubmit = async event => {
    event.preventDefault();
    const { signal } = controller;
    $('file-submit').disabled = true;
    $('file-error').hidden = true;
    try {
      const file = $('movie-file').files[0];
      const copy = file ? await checkCopy(file, media, signal) : null;
      if (signal.aborted || (file && !copy)) return;
      if (!inRoom && !auth.user) {
        guestName = guestInput.value.trim() || ubunym().fullName;
        try { localStorage.setItem('watchnight.guest.name', guestName); } catch {}
      }
      if (inRoom && client !== roomClient) throw new Error('Room changed. Reopen the queue.');
      if (code) {
        watchPlayer.unlockAudio();
        enterRoom(code, { copy, autoReceive: false });
      } else if (media) {
        if (!fileById(media.fileId)) throw new Error('This title is no longer in the room.');
        bindCopy(copy);
      } else {
        const title = $('movie-title').value.trim() || 'Movie';
        const wantShare = Boolean(canShareInDialog && $('file-share-toggle').checked);
        $('file-cancel').disabled = true;
        watchPlayer.unlockAudio();
        if (!inRoom) await ensureActiveRoom();
        await addLocalFile(copy, title, roomClient, { share: wantShare });
      }
      dialog.close();
    } catch (err) {
      if (signal.aborted) return;
      if (!inRoom && !code && currentRoomId) leaveRoom();
      $('file-error').textContent = err.message || 'Could not open this file.';
      $('file-error').hidden = false;
    } finally {
      $('file-submit').disabled = false;
      $('file-cancel').disabled = false;
    }
  };
  dialog.showModal();
}
$('file-dialog').oncancel = event => { if ($('file-cancel').disabled) event.preventDefault(); };
$('file-cancel').onclick = () => $('file-dialog').close();
$('file-start').onclick ??= () => openFileDialog();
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
  if (auth.user) enterRoom(code);
  else location.assign('/r/' + code);
};
$('brand-btn').onclick = () => { if (currentRoomId) leaveRoom(); };
$('room-reconnect').onclick = () => roomClient?.reconnect();
$('empty-browse').onclick = focusLibrary;
$('library-top').onclick = () => window.scrollTo({ top: 0, behavior: 'smooth' });

function openInviteMenu(trigger) {
  if (!currentRoomId) return;
  const url = `${location.origin}/r/${currentRoomId}`;
  const items = [
    {
      label: 'Copy invite link',
      icon: 'copy',
      onSelect: async () => {
        try {
          await navigator.clipboard?.writeText(url);
          uburoomPopover.show(trigger, { text: 'Invite link copied.', state: 'success' });
        } catch {
          void shareDialog.open(currentRoomId, trigger);
        }
      },
    },
    ...(navigator.share
      ? [{
          label: 'Share…',
          icon: 'share',
          onSelect: () => { void navigator.share({ title: 'WatchNight', url }).catch(() => {}); },
        }]
      : []),
    {
      label: 'Link & QR code…',
      icon: 'external-link',
      onSelect: () => { void shareDialog.open(currentRoomId, trigger); },
    },
  ];
  openActionMenu(trigger, items, { label: 'Invite to room' });
}

function openRoomMenu(trigger) {
  const st = roomClient?.getState();
  if (!currentRoomId || !st) return;
  const items = [];
  if (st.you?.isCreator) {
    items.push({
      type: 'switch',
      label: 'Everyone can control',
      checked: Boolean(st.allHosts),
      onChange: enabled => roomClient?.sendCommand('room.allHosts', { enabled }),
    });
  }
  if (fileSession(st) && direct.capable) {
    if (direct.hasReceiveConsent() || direct.getContributeConsent()) {
      items.push({
        type: 'switch',
        label: 'Help share with this room',
        checked: direct.getContributeConsent(),
        onChange: enabled => direct.setContributeConsent(enabled),
      });
    }
    const curLimit = direct.getUploadLimitBps();
    const limitOptions = UPLOAD_LIMIT_PRESETS.map(p => ({ label: p.label, value: p.bps }));
    if (curLimit > 0 && !limitOptions.some(o => o.value === curLimit)) {
      limitOptions.push({ label: formatUploadLimit(curLimit), value: curLimit });
    }
    items.push({
      type: 'select',
      label: 'Upload limit',
      value: curLimit,
      options: limitOptions,
      onChange: val => direct.setUploadLimitBps(Number(val) || 0),
    });
    items.push({
      type: 'switch',
      label: 'Preload upcoming files',
      checked: direct.getPreloadEnabled(),
      onChange: enabled => direct.setPreloadEnabled(enabled),
    });
    if (direct.hasReceiveConsent()) {
      items.push({
        label: 'Stop receiving shared files',
        icon: 'wifi-off',
        onSelect: () => direct.setReceiveConsent(false),
      });
    } else if (direct.hasAnyRemoteShare()) {
      items.push({
        label: 'Receive shared files',
        icon: 'download',
        onSelect: () => direct.setReceiveConsent(true),
      });
    }
  }
  if (items.length) items.push({ type: 'divider' });
  items.push({
    label: 'Leave room',
    icon: 'logout',
    danger: true,
    onSelect: () => leaveRoom(),
  });
  openActionMenu(trigger, items, { label: 'Room options' });
}

$('room-invite').onclick = () => openInviteMenu($('room-invite'));
$('room-menu-btn').onclick = () => openRoomMenu($('room-menu-btn'));
$('empty-share').onclick = () => openInviteMenu($('empty-share'));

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
  if (!currentRoomId || e.metaKey || e.ctrlKey || e.altKey) return;
  if ((!auth.user || roomClient?.getState()?.media?.fileId) && !watchPlayer.getLocalFile()) return;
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
