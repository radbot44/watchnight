import { glyphs } from '/shared/icons-data.mjs';
import { ubunym } from '/shared/ubumfa.mjs';
import { icon, volumeName } from '/icons.js';
import * as uburoomControls from '/watch-controls.js';
import * as uburoomPlayback from '/playback-policy.js';
import * as uburoomPlayerUI from '/watch-player-ui.js';
import { shortcutHelp } from '/watch-shortcuts.js';
import * as uburoomPopover from '/watch-popover.js';
import * as uburoomQueueUI from '/watch-queue-ui.js';
import * as uburoomToasts from '/watch-toasts.js';
import { QUEUE_UNDO_RETENTION_MS } from '/shared/queue-rules.mjs';
import * as uburoomShare from '/watch-share.js';
import { formatSubtitleOffset, normalizeSubtitleOffset, parseSubtitleText, uburoomSubtitles } from '/watch-subtitles.js';
import { mount as mountLibrary } from '/watch-library.js';
import { mount as mountSidebar } from '/watch-sidebar.js';
import {
  buildMediaDescriptor, createPlexLibraryAdapter, getEpisodesForContainer, openServers,
  getMetadata, getNextEpisodeDescriptor, getStoredAuth, resolveMediaForViewer,
  signInWithPlex, signOutPlex,
} from './plex.js';
import { IS_MOBILE, QUALITIES, createWatchPlayer } from './player.js';
import { SUPPORTS_WEBCODECS, FILE_PLAYBACK_HINT, DIRECT_PLAYBACK_HINT } from './file-support.js';
import { probeLocalFile } from '/ubuplayer.js';
import { createRoomClient } from './room.js';
import { panelFor, appendAction } from '/watch-menu.js';
import { mountUploads, renderTransferSpeeds, renderFileStatus, receiverHint, codecMessage, showCodecError } from '/watch-direct-ui.js';
import { formatBytes, formatSpeed, formatUploadLimit, mountDirect } from './direct.js';
import {
  startup, showHome, rememberRoom, rememberDeparture, hideLastRoom, forgetRoom, guestNameField,
  suggestedTextField, helpSharePreference, rememberHelpShare, parseRoomCode, bindJoinForm, showJoinError,
} from './startup.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const PREFS_KEY = 'watchnight.playerPrefs';
const PHONE_MQ = matchMedia('(max-width: 700px), (pointer: coarse) and (max-height: 700px)');
const SINGLE_COL_MQ = matchMedia('(max-width: 1100px)');
let pipWindow = null;
let pipOpening = false;
const stageEl = document.getElementById('stage');
const $ = id => document.getElementById(id) || stageEl.ownerDocument.getElementById(id);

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

mountIconSprite();
$('account-icon').replaceChildren(icon(document, 'user'));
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
const inviteButton = $('room-invite');
const copyInvite = $('copy-invite');
const shareInvite = $('share-invite');
setBtn(shareInvite, 'share', 'Share invite');
function showInviteActions(solo) {
  const directShare = solo && PHONE_MQ.matches;
  if (copyInvite.hidden === !solo && inviteButton.hidden === directShare && inviteButton.hasChildNodes()) return;
  copyInvite.hidden = !solo;
  inviteButton.hidden = directShare;
  shareInvite.hidden = !directShare || !navigator.share;
  if (directShare) setBtn(copyInvite, 'copy', 'Copy link');
  else copyInvite.textContent = 'Copy invite link';
  inviteButton.classList.toggle('wn-more-invites', solo);
  inviteButton.setAttribute('aria-label', solo ? 'More invite options' : 'Invite');
  if (solo) inviteButton.replaceChildren(icon(document, 'chevron-down'));
  else inviteButton.replaceChildren('Invite', icon(document, 'external-link'));
}
showInviteActions(false);
setBtn($('room-menu-btn'), 'dots');
setBtn($('room-share-dismiss'), 'close');
setBtn($('room-share-copy'), 'copy', 'Copy');
setBtn($('room-share-personal'), 'share');
setBtn($('section-tab-room'), 'armchair-2', 'Room');
setBtn($('section-tab-queue'), 'queue-cards', 'Queue');
setBtn($('section-tab-media'), 'clapperboard', 'Media');

const prefs = loadPrefs();
let auth = getStoredAuth();
let servers = [];
let serversPromise = null;
let serversSettled = null;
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
let removedCopies;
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

// WatchNight supplies the room actions. uburoom owns placement, focus and dismissal.
function roomMenu(trigger, label, build) {
  const panel = panelFor(trigger, label, true);
  panel.classList.add('wn-menu');
  panel.onbeforetoggle = event => {
    if (event.newState !== 'open') return;
    panel.replaceChildren();
    build(panel);
  };
}

function fileSession(st) {
  const summary = st?.queueSummary;
  return Boolean((st?.media || summary?.next || st?.ending?.completed || summary?.lastHistory)?.fileId);
}
let trackInfo = { audioTracks: [], subtitleTracks: [], selectedAudioId: null, selectedSubtitleId: null, format: 'ubuplayer', quality: 'direct' };
const receivingFile = { label: 'Direct from viewer', badge: 'P2P' };
const cachedFile = { label: 'Cached copy', badge: 'CACHE' };
let directSource = receivingFile;
let localSubtitle = null;
let subtitleChoice = 0;
let mediaError = '';
let unsupportedDirectFile = null;
let scrubbing = false;
let seekFeedbackTimer = null;
let switchStatusTimer = null;

const plexAdapter = createPlexLibraryAdapter(() => servers);

let captions = null;
const watchPlayer = createWatchPlayer({
  video: $('video'),
  stage: $('stage'),
  getCaptions: () => captions,
  getPrefs: () => prefs,
  onTracks: info => {
    if (info.selectedLocalSpec) {
      const spec = info.selectedLocalSpec;
      localSubtitle = { name: spec.fileName, spec };
      $('local-subtitle-clear').hidden = false;
    }
    trackInfo = { ...trackInfo, ...info };
    renderTrackControls();
    if ($('tracks-dialog').open) renderMediaInfo();
    playerUI.render();
  },
  onSwitch: (message, { failed } = {}) => {
    showSwitchStatus(message, failed);
    if (!watchPlayer.getLocalFile() && !$('local-file-clear').hidden) resetLocalFileUI();
    renderTrackControls();
    playerUI.render();
  },
  onError: (msg, error) => {
    showSwitchStatus('');
    const activeFileId = roomClient?.getState()?.media?.fileId;
    const wasDirect = Boolean(watchPlayer.getLocalFile()?.reader);
    const unsupported = activeFileId && wasDirect && error?.kind === 'codec-unsupported';
    mediaError = unsupported ? codecMessage(msg) : msg || '';
    roomClient?.markStreamUnavailable(unsupported ? '' : mediaError);
    $('ready-status').textContent = unsupported ? '' : mediaError;
    if (!activeFileId) {
      showRoomStatus('');
      renderTransport();
      return;
    }
    if (unsupported) unsupportedDirectFile = { fileId: activeFileId, message: mediaError };
    // Only this decoder failed. Keep the sender's consented File available
    // to other viewers and keep verified receiver bytes for local recovery.
    if (!wasDirect && direct.getFileTransferInfo(activeFileId)?.role !== 'sender') localCopies.delete(activeFileId);
    watchPlayer.stop();
    resetLocalFileUI();
    renderTransport();
    renderTransferSurfaces();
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

// Room authority alone doesn't make a blank or failed player a transport.
function canControlPlayer() {
  return Boolean(roomClient?.getState()?.you?.canPlayback && roomClient.mediaReady());
}

function buildPlayerUIState() {
  const st = roomClient?.getState();
  const audio = trackInfo.audioTracks || [];
  const subtitles = [
    ...(localSubtitle ? [{ id: 'local', title: localSubtitle.name, language: 'Local', available: true }] : []),
    ...(trackInfo.subtitleTracks || []),
  ];
  return {
    id: currentRoomId || '',
    epoch: st?.epoch,
    mediaId: st?.media?.id || '',
    mediaVersion: st?.mediaVersion || '',
    mediaUrl: st?.media?.fileId ? 'local' : st?.media ? 'plex' : '',
    canPlayback: canControlPlayer(),
    capabilities: { seek: canControlPlayer(), chooseMedia: Boolean(st?.you?.canChooseMedia) },
    quality: watchPlayer.getQuality(),
    format: watchPlayer.getLocalFile() ? 'local' : watchPlayer.getMode(),
    localFileSource: watchPlayer.getLocalFile()?.reader ? directSource : undefined,
    chapters: [],
    state: { paused: st?.state?.paused !== false, muted: prefs.muted, volume: prefs.volume },
    tracks: {
      audio,
      subtitles,
      audioId: trackInfo.selectedAudioId || '',
      subtitleId: trackInfo.selectedSubtitleId || '',
      subtitleDelivery: trackInfo.subtitleDelivery || 'auto',
      subtitleOffset: captions.offset || 0,
    },
  };
}

const playerUI = uburoomPlayerUI.mount({
  getState: buildPlayerUIState,
  shortcuts: { pip: 'P' },
  getAudioChange: () => {
    const next = watchPlayer.pendingAudioId();
    if (!next || next === trackInfo.selectedAudioId) return null;
    const from = trackInfo.audioTracks?.find(t => t.id === trackInfo.selectedAudioId);
    const to = trackInfo.audioTracks?.find(t => t.id === next);
    return from && to ? uburoomPlayerUI.audioChangeLabel(from, to) : null;
  },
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
    if ('subtitleId' in patch) selectSubtitle(patch.subtitleId);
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
  getQueuePage: () => queueUI.upcomingPage(),
  showQueueEntry: (page, index) => queueUI.showQueueEntry(page, index, () => applySectionTab('queue')),
  moveQueueEntryNext: (page, index) => queueUI.moveQueueEntryNext(page, index),
  startup,
  request: plexAdapter.request,
  artwork: plexAdapter.artwork,
  syncRoomLocation,
  load: async (item, options) => {
    await enqueueLibraryItem(item, true, options);
    return { status: 'applied' };
  },
  close: () => {
    $('stage').scrollIntoView({ block: 'start' });
    $('stage').focus({ preventScroll: true });
  },
  addToQueue: (item, trigger, options) => enqueueLibraryItem(item, false, { ...options, trigger }),
  addBulkToQueue: async (item, btn) => { await enqueueBulkLibraryItem(item, btn); },
  getPlayer: () => {
    const st = roomClient?.getState();
    const signedIn = Boolean(auth.token && auth.user);
    return {
      id: currentRoomId,
      durable: Boolean(currentRoomId || signedIn),
      hasNext: Boolean(st?.hasNext),
      mediaId: st?.media?.ratingKey || '',
      mediaServerId: st?.media?.originMachineId || '',
      mediaVersion: st?.mediaVersion || '',
      canPlayback: currentRoomId ? Boolean(st?.you?.canPlayback) : signedIn,
      canManage: currentRoomId ? Boolean(st?.you?.canQueue) : signedIn,
      capabilities: {
        addQueue: currentRoomId ? Boolean(st?.you?.canQueue) : signedIn,
        editQueue: Boolean(currentRoomId && st?.you?.canEditQueue),
        chooseMedia: currentRoomId ? Boolean(st?.you?.canChooseMedia) : signedIn,
      },
    };
  },
});

let shareCopyTimer = null;
const shareDialog = uburoomShare.mount({
  request: async (action, { roomId }) => {
    if (action === 'room.share') {
      const url = `${location.origin}/r/${roomId}`;
      let inviteQr;
      try {
        // The room code admits guests. Keep both generation and rendering on this device.
        const { qrcode } = await import('/vendor/qrcode.mjs');
        const code = qrcode(0, 'M');
        code.addData(url, 'Byte');
        code.make();
        inviteQr = code.createDataURL(6);
      } catch {
        // Copy and native sharing still work if the optional QR module failed to load.
      }
      return {
        invite: { url, guestsAllowed: true, signInRequired: false },
        inviteQr,
        error: inviteQr ? '' : 'Could not display the QR code. Copy the invite link instead.',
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
    canUploadFiles: Boolean(SUPPORTS_WEBCODECS && st.you?.canQueue && (fileSession(st) || (!auth.user && !st.media && !st.hasNext))),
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
  onQueuePage: () => library.refreshQueuePosition(),
  toasts: uburoomToasts.create($('watch-toasts'), { stage: $('stage') }),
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
    if (name === 'room.queue.command' || name === 'room.history.command') {
      const sub = params.args?.action;
      if (!sub) throw new Error('Missing queue action.');
      const history = name === 'room.history.command';
      const command = history ? `queue.history.${sub}` : `queue.${sub}`;
      if (!['remove', 'clear', 'undoRemove', 'undoEdit'].includes(sub)) {
        return roomClient.requestCommand(command, params.args, opts);
      }
      const client = roomClient;
      const page = history || params.args.role === 'history' ? 'room.history' : 'room.queue';
      const entries = params.args.role === 'current' ? [st.queueSummary.current].filter(Boolean) : filePages.get(page)?.items || [];
      const copies = entries
        .filter(item => sub === 'clear' || (sub === 'remove' && item.id === params.args.entryId))
        .map(item => localCopies.get(item.fileId)).filter(Boolean);
      const saved = removedCopies;
      const result = await client.requestCommand(command, params.args, opts);
      if (client !== roomClient) return result;
      // Hold only this browser's own copy for Undo. Sharing always requires fresh consent.
      if (result.undoable && copies.length) {
        const held = { revision: result.queueRevision, copies: copies.map(copy => ({ ...copy, shareConsent: false })) };
        removedCopies = held;
        setTimeout(() => { if (removedCopies === held) removedCopies = undefined; }, QUEUE_UNDO_RETENTION_MS);
      } else if ((sub === 'undoRemove' || sub === 'undoEdit') && saved && saved.revision === params.args.expectedRevision) {
        removedCopies = undefined;
        for (const copy of saved.copies) bindCopy(copy);
      }
      return result;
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
  fileDrop: {
    accept: $('movie-file').accept,
    allowed: state => state.canUploadFiles,
    openDraft: droppedFile => openFileDialog({ inRoom: true, droppedFile }),
  },
  browseMedia: focusLibrary,
  itemAction: item => {
    if (!item.fileId && !(item.mediaId && item.mediaId === roomClient?.getState()?.media?.fileId)) return;
    return SUPPORTS_WEBCODECS ? 'Choose your copy' : '';
  },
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

function renderSharedFile(row, item, current) {
  if (!SUPPORTS_WEBCODECS) return;
  const copy = localCopies.get(item.fileId)?.file;
  renderFileStatus(row, {
    direct,
    fileId: item.fileId,
    copy,
    current,
    canShare: direct.capable && roomClient?.getState()?.you?.canChooseMedia && copy instanceof File,
    choose: () => openFileDialog({ media: item, inRoom: true }),
  });
}

function renderNowPlayingTransfer() {
  const box = $('queue-content')?.querySelector('.queue-now-playing');
  if (!box) return;
  const media = roomClient?.getState()?.media;
  if (media?.fileId) renderSharedFile(box, media, true);
  else box.querySelector('.direct-transfer')?.remove();
}

function renderQueueFileRows() {
  const items = filePages.get('room.queue')?.items;
  if (!items?.length) return;
  for (const row of $('queue-content').querySelectorAll('.queue-entry[data-entry-id]')) {
    const item = items.find(entry => entry.id === row.dataset.entryId);
    if (item?.fileId) renderSharedFile(row, item, false);
  }
}

function renderTransferSurfaces() {
  const st = roomClient?.getState();
  renderNowPlayingTransfer();
  renderQueueFileRows();
  if (st) renderRosterSpeeds(st);
  renderUploads(fileSession(st) && direct.capable, st?.media?.fileId);
}

new MutationObserver(records => {
  if (records.some(record => [...record.addedNodes].some(node => node.matches?.('.queue-entry, .queue-now-playing, .queue-now-playing-body')))) {
    renderTransferSurfaces();
  }
}).observe($('queue-content'), { childList: true, subtree: true });

mountSidebar();

function syncLayoutMode() {
  document.body.dataset.layout = PHONE_MQ.matches ? 'phone' : 'desktop';
  showInviteActions(!copyInvite.hidden);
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

function showRoomStatus(text, { loading = false } = {}) {
  // The signed-in lobby has no visible player.
  if (text && document.body.classList.contains('outside-room')) {
    $('lobby-error').textContent = text;
    $('lobby-error').hidden = false;
    return;
  }
  // Loading and ready callbacks may fire while the socket is down.
  const reconnecting = !$('room-reconnect').hidden;
  const el = $('room-status');
  el.textContent = reconnecting ? 'Reconnecting…' : text || '';
  el.hidden = !el.textContent;
  $('room-dismiss').hidden = reconnecting || loading || !text;
}

// The fullscreen stage excludes the room header, and the modal makes the stage inert.
function showSwitchStatus(text, failed = false) {
  clearTimeout(switchStatusTimer);
  for (const el of [$('switch-status'), $('settings-switch-status')]) {
    el.textContent = text;
    el.hidden = !text;
  }
  if (failed) switchStatusTimer = setTimeout(() => showSwitchStatus(''), 6000);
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
bindSegmented('hdr-mode', 'hdr-mode-group', 'hdrMode', () => watchPlayer.applyPrefs(prefs));
bindSegmented('video-tonemap', 'video-tonemap-group', 'tonemap', () => watchPlayer.applyPrefs(prefs));
bindSegmented('video-deband', 'video-deband-group', 'deband', () => watchPlayer.applyPrefs(prefs));
bindSegmented('video-scaling', 'video-scaling-group', 'scaling', () => watchPlayer.applyPrefs(prefs));
bindSegmented('ubuplayer-buffer', 'ubuplayer-buffer-group', 'bufferPreset', () => watchPlayer.applyPrefs(prefs));
bindSegmented('audio-mode', 'audio-mode-group', 'audioMode', val => {
  const hints = { normal: 'Original mix.', dialogue: 'Boosts speech clarity.', night: 'Levels peaks for quiet listening.' };
  $('audio-mode-hint').textContent = hints[val] || '';
  watchPlayer.applyPrefs(prefs);
  playerUI.render();
});
bindSegmented('audio-output', 'audio-output-group', 'audioOutput', () => watchPlayer.applyPrefs(prefs));
bindSegmented('subtitle-size', 'subtitle-size-group', 'subtitleSize', applySubtitleAppearance);
bindSegmented('subtitle-position', 'subtitle-position-group', 'subtitlePosition', applySubtitleAppearance);
bindSegmented('subtitle-bg', 'subtitle-bg-group', 'subtitleBg', applySubtitleAppearance);

$('sync-correction').value = prefs.syncCorrection;
$('sync-correction').onchange = e => { prefs.syncCorrection = e.target.value; savePrefs(); };
$('ubuplayer-enabled').checked = Boolean(prefs.useUbuPlayer && SUPPORTS_WEBCODECS);
$('ubuplayer-enabled').disabled = !SUPPORTS_WEBCODECS;
if (!SUPPORTS_WEBCODECS) {
  $('ubuplayer-hint').textContent = FILE_PLAYBACK_HINT;
  $('settings-playback-source').hidden = true;
  $('playback-source-field').hidden = true;
}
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
export async function checkCopy(file, media, signal) {
  if (!SUPPORTS_WEBCODECS) throw new Error(FILE_PLAYBACK_HINT);
  const probe = await probeLocalFile(file, { signal }).catch(error => {
    if (signal?.aborted) throw error;
    throw new Error('Can’t read this video.');
  });
  if (!probe.webCodecsSupported) throw new Error('Unsupported video format.');
  const durationMs = Math.round(probe.duration * 1000);
  if (!Number.isInteger(durationMs) || durationMs < 1000 || durationMs > 86_400_000) {
    throw new Error('Length must be 1s to 24h.');
  }
  if (media && Math.abs(durationMs / 1000 - media.duration) > 30) {
    const warning = `Your copy runs ${fmtTime(probe.duration)}. The room runs ${fmtTime(media.duration)}. Different cuts may drift out of sync. Use this copy anyway?`;
    if (!window.confirm(warning)) return null;
  }
  return { file, durationMs, fileId: media?.fileId };
}

let transferFrame;
function scheduleTransferRender() {
  if (transferFrame !== undefined) return;
  transferFrame = stageEl.ownerDocument.defaultView.requestAnimationFrame(() => {
    transferFrame = undefined;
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
    // Room updates reoffer readable bytes after the player stops. A new
    // connection cannot change this browser's codec support for the file.
    if (unsupportedDirectFile?.fileId === reader.fileId) return;
    mediaError = '';
    directSource = direct.isActiveFileCompleteLocally() ? cachedFile : receivingFile;
    $('local-file-status').textContent = directSource.label;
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
const renderUploads = mountUploads(direct, $('upload-settings'), $('peer-stop'), enabled => {
  rememberHelpShare(enabled);
  $('empty-contribute-toggle').checked = enabled;
});
uburoomControls.content($('upload-settings'), { label: 'Transfers', icon: 'adjustments-horizontal', responsive: false });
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
  if (fileId && contribute !== undefined) rememberHelpShare(contribute);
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
  showSwitchStatus('');
  $('local-file-clear').hidden = false;
  watchPlayer.openLocalFile(file, getTargetPos);
  playerUI.render();
};
$('local-file-clear').onclick = () => {
  watchPlayer.clearLocalFile(getTargetPos);
  playerUI.render();
};

// Off hides the cues but keeps the file available to the captions toggle.
// Only Clear or a media change should discard the viewer's chosen file.
function selectSubtitle(id) {
  subtitleChoice++;
  if (id === 'local' && !localSubtitle?.spec) return;
  return watchPlayer.setSubtitleTrack(id === 'off' ? null : id || null, getTargetPos,
    id === 'local' ? localSubtitle.spec : null);
}

$('local-subtitle-choose').onclick = () => $('local-subtitle-input').click();
$('local-subtitle-input').onchange = async e => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file) return;
  const choice = ++subtitleChoice;
  const ext = file.name.split('.').pop()?.toLowerCase() || '';
  const key = `file:${choice}`;
  try {
    let spec;
    if (ext === 'ass' || ext === 'ssa' || ext === 'sup') {
      const data = new Uint8Array(await file.arrayBuffer());
      spec = { key, format: ext === 'sup' ? 'pgs' : 'ass', data, fileName: file.name };
    } else {
      const cues = parseSubtitleText(await file.text());
      if (!cues.length) throw new Error('Empty subtitle file');
      spec = { key, format: 'cues', cues, fileName: file.name };
    }
    if (choice !== subtitleChoice) return;
    // onTracks publishes the new file only when its renderer has accepted it.
    await watchPlayer.setSubtitleTrack('local', getTargetPos, spec);
  } catch {
    if (choice === subtitleChoice) showSwitchStatus('Could not read this subtitle file.', true);
  }
};
$('local-subtitle-clear').onclick = () => {
  subtitleChoice++;
  watchPlayer.clearLocalSubtitle(getTargetPos);
  localSubtitle = null;
  $('local-subtitle-clear').hidden = true;
  renderTrackControls();
  playerUI.render();
};

function renderTrackControls() {
  const qSel = $('quality');
  const isLocal = Boolean(watchPlayer.getLocalFile());
  const media = roomClient?.getState()?.media;
  const quality = isLocal ? 'direct' : watchPlayer.getQuality();
  qSel.replaceChildren(...QUALITIES.map(q => new Option(q.label, q.id, false, q.id === quality)));
  qSel.disabled = !media || Boolean(media.fileId);
  const aSel = $('audio-track');
  const aList = trackInfo.audioTracks || [];
  aSel.replaceChildren(...aList.map(t => {
    const label = uburoomPlayerUI.trackLabel(t);
    return new Option(t.title ? `${label} · ${t.title}` : label, t.id, false, t.id === trackInfo.selectedAudioId);
  }));
  aSel.disabled = !aList.length;
  const sSel = $('subtitle-track');
  const sList = trackInfo.subtitleTracks || [];
  sSel.replaceChildren(
    new Option('Off', '', false, !trackInfo.selectedSubtitleId),
    ...(localSubtitle ? [new Option(localSubtitle.name, 'local', false, trackInfo.selectedSubtitleId === 'local')] : []),
    ...sList.map(t => new Option(t.title || t.language || `Sub ${t.id}`, t.id, false, t.id === trackInfo.selectedSubtitleId)),
  );
  sSel.disabled = !sList.length && !localSubtitle;
}

$('quality').onchange = e => watchPlayer.setQuality(e.target.value, getTargetPos);
$('audio-track').onchange = e => {
  watchPlayer.setAudioTrack(e.target.value, getTargetPos);
  trackInfo.selectedAudioId = watchPlayer.getAudioId() || trackInfo.selectedAudioId;
  renderTrackControls();
  playerUI.render();
};
$('subtitle-track').onchange = e => {
  selectSubtitle(e.target.value);
  renderTrackControls();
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
    ? watchPlayer.getLocalFile().reader ? `${directSource.label} · UbuPlayer` : `Local file · UbuPlayer (${watchPlayer.getLocalFile().name})`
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
    line2.textContent = `Sent ${formatBytes(p.bytes.appSent)} · Received ${formatBytes(p.bytes.appReceived)}`;
    for (const [direction, rate] of [['down', dn], ['up', up]]) {
      if (rate) line2.append(' · ', icon(document, 'arrow-' + direction), ' ' + rate);
    }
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
  const plexUnavailable = Boolean(hasMedia && !st.media.fileId && auth.user && mediaError);
  const waiting = needsCopy || spectator || plexUnavailable;
  const canPlay = canControlPlayer();
  const paused = !hasMedia || st.state?.paused !== false;
  if (!canPlay && !$('seek-feedback').hidden) showSeekFeedback('');
  $('stage').classList.toggle('ending-active', endingActive);
  $('ending-stage').hidden = !endingActive;
  $('empty-stage').hidden = (hasMedia && !waiting) || endingActive || !currentRoomId;
  const unsupported = needsCopy && (!SUPPORTS_WEBCODECS || unsupportedDirectFile?.fileId === st.media.fileId);
  showCodecError($('stage'), unsupported && (unsupportedDirectFile?.message || FILE_PLAYBACK_HINT));
  if (!unsupported) $('empty-title').textContent = waiting ? st.media.title : 'Nothing playing yet';
  const activeInfo = st?.media?.fileId ? direct.getFileTransferInfo(st.media.fileId) : null;
  // A shared reader stays attached while its verified cache fills. Update the
  // open menu and dialog only on a source transition, preserving focused inputs.
  if (watchPlayer.getLocalFile()?.reader && activeInfo?.role === 'receiver') {
    const source = activeInfo.complete ? cachedFile : receivingFile;
    if (directSource !== source) {
      directSource = source;
      $('local-file-status').textContent = source.label;
      if ($('tracks-dialog').open) renderMediaInfo();
      playerUI.render();
    }
  }
  const watchBtn = $('direct-watch');
  const retryBtn = $('direct-retry');
  const copyBtn = $('file-copy');
  const discEl = $('empty-disclosure');
  const contribRow = $('empty-contribute-row');
  watchBtn.hidden = true;
  retryBtn.hidden = true;
  discEl.hidden = true;
  if (contribRow) contribRow.hidden = true;
  copyBtn.hidden = !needsCopy || !SUPPORTS_WEBCODECS;
  copyBtn.className = 'primary';
  $('spectator-signin').hidden = !spectator;
  $('plex-retry').hidden = !plexUnavailable;
  $('room-playback').hidden = !plexUnavailable || !st.you?.canPlayback;
  $('room-playback').textContent = paused ? 'Play room' : 'Pause room';
  $('empty-share').hidden = spectator || plexUnavailable || Boolean(needsCopy && (activeInfo?.role === 'offered' || activeInfo?.role === 'receiver'));

  if (unsupported) {
    $('empty-share').hidden = true;
  } else if (plexUnavailable) {
    $('empty-hint').textContent = mediaError + ' You’re spectating.';
  } else if (needsCopy) {
    if (activeInfo?.role === 'receiver') {
      $('empty-hint').textContent = receiverHint(activeInfo, mediaError);
      retryBtn.hidden = activeInfo.status !== 'failed';
      copyBtn.className = 'quiet';
    } else if (activeInfo?.role === 'offered' && !direct.capable) {
      $('empty-hint').textContent = mediaError || DIRECT_PLAYBACK_HINT;
    } else if (activeInfo?.role === 'offered') {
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
      ? 'You’ll need access to this title on Plex to play it.'
      : auth.user ? 'Pick a movie or episode from Media below to start watching together.' : 'Waiting for a movie.';
  }
  document.body.classList.toggle('idle-player', spectator || plexUnavailable || !watchBtn.hidden || (!hasMedia && !endingActive));
  $('empty-browse').hidden = waiting || !auth.user;
  $('stage').classList.toggle('paused', paused);
  setBtn($('player-play'), paused ? 'play' : 'pause');
  $('player-play').ariaLabel = paused ? 'Play' : 'Pause';
  const blocked = $('stage').classList.contains('blocked');
  $('player-play').disabled = !blocked && !canPlay;
  $('previous').disabled = !canPlay;
  $('seek-back').disabled = !canPlay;
  $('seek-forward').disabled = !canPlay;
  $('next').disabled = !Boolean(st?.you?.canChooseMedia && st?.hasNext);
  $('timeline').disabled = !canPlay;
  $('player-mute').disabled = !hasMedia;
  $('player-volume').disabled = !hasMedia;
  const inPiP = Boolean(pipWindow || document.pictureInPictureElement);
  const canPiP = Boolean(window.documentPictureInPicture?.requestWindow ||
    (document.pictureInPictureEnabled && watchPlayer.surface.canRequestVideoPiP()));
  $('pip').hidden = !canPiP && !inPiP;
  $('pip').disabled = !inPiP && (!hasMedia || !canPiP);
  $('pip').setAttribute('aria-pressed', String(inPiP));
  $('pip').ariaLabel = inPiP ? 'Exit Picture-in-Picture' : 'Picture-in-Picture';
  $('theater').disabled = Boolean(pipWindow);
  $('fullscreen').disabled = Boolean(pipWindow);
  const timedOut = Boolean(st?.readiness?.timedOut);
  $('join-playback').hidden = !hasMedia || (!blocked && !canPlay);
  $('join-playback').disabled = !blocked && (!canPlay || (Boolean(st?.waitingForReady) && !timedOut));
  const beforePlay = Boolean(hasMedia && paused && st.beforeStart && !waiting && !blocked && !mediaError);
  const firstPlay = beforePlay && canPlay;
  $('join-playback').classList.toggle('wn-first-play', firstPlay);
  setBtn($('join-playback'), blocked || paused ? 'play' : 'pause', firstPlay ? 'Play' : '');
  $('join-playback').title = $('join-playback').ariaLabel = blocked ? 'Join playback' : paused ? 'Play' : 'Pause';
  $('player-volume').value = String(prefs.volume);
  setBtn($('player-mute'), volumeName(prefs.volume, prefs.muted));
  $('player-mute').setAttribute('aria-pressed', String(prefs.muted));
  if (hasMedia) {
    $('title').textContent = st.media.title || 'Watch together';
    $('details').textContent = st.media.subtitle || '';
    const watching = st.viewers.filter(v => v.connected && !v.spectating);
    const loading = beforePlay ? watching.filter(v => !v.ready) : [];
    let status = `${watching.length} watching`;
    if (beforePlay) {
      status = `${watching.length - loading.length} of ${watching.length} ready`;
      if (!watching.length) status = 'Preparing video…';
      else if (!loading.length && st.viewers.length === 1) status = 'Just you so far';
    }
    // Keep the rule in the player's existing status line, ahead of long viewer names.
    if (!st.you?.canPlayback) status += ' · Host controls playback';
    if (loading.length) status += ' · Waiting for ' + loading.map(v => v.name).join(', ');
    if ($('viewers').textContent !== status) $('viewers').textContent = status;
    const blockers = (st.readiness?.blockers || []).filter(Boolean);
    const blockerNames = blockers.join(', ');
    if (unsupported || plexUnavailable) $('ready-status').textContent = '';
    else if (mediaError) $('ready-status').textContent = mediaError;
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
  showInviteActions(false);
  $('room-invite').disabled = true;
  $('room-menu-btn').disabled = true;
  const roster = $('room-participants');
  roster.classList.remove('has-sync', 'can-kick', 'wn-compact-roster');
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
  showInviteActions(st.you.isCreator && viewers.length === 1);
  $('room-people-open').textContent = viewers.length === 1 ? '1 viewer' : `${viewers.length} viewers`;

  renderRoster(st);
  queueUI.render(st.queueSummary);
  syncQueueEmptyActions(Boolean(auth.token && auth.user && !fileSession(st)), true);
  renderEnding(st);
  renderTransferSurfaces();
}

function renderRosterSpeeds(st) {
  renderTransferSpeeds(direct, st, $('room-participants'), 'viewerId');
}

function updateReadyDot(dot, viewer, media) {
  const ready = !viewer.spectating && (viewer.ready || !media);
  const status = viewer.spectating ? 'Not watching' : ready ? 'Ready' : 'Loading';
  if (dot.title === status) return;
  dot.title = status;
  dot.setAttribute('aria-label', status);
  dot.nextElementSibling.textContent = status;
  dot.classList.toggle('is-ready', ready);
  dot.classList.toggle('is-spectator', viewer.spectating);
}

function renderRoster(st) {
  const viewers = st.viewers || [];
  const roster = $('room-participants');
  const isCreator = Boolean(st.you?.isCreator);
  const hasAnyKick = Boolean(isCreator && viewers.some(v => v.userId !== st.you.userId));
  roster.classList.add('has-sync');
  roster.classList.toggle('can-kick', hasAnyKick);
  roster.classList.toggle('wn-compact-roster', viewers.length > 8);

  const existing = new Map([...roster.children].map(row => [row.dataset.viewer, row]));
  const vNodes = viewers.map(v => {
    const old = existing.get(v.viewerId);
    const canKick = Boolean(isCreator && v.userId !== st.you.userId);
    const signature = JSON.stringify([v.name, v.guest, v.role, v.userId, st.you.userId, canKick]);
    if (old?.dataset.signature === signature) {
      existing.delete(v.viewerId);
      updateReadyDot(old.querySelector('.wn-ready-dot'), v, st.media);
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
    const identity = document.createElement('span');
    identity.className = 'wn-viewer-name';
    const nameText = document.createElement('span');
    nameText.className = 'room-roster-name';
    nameText.title = v.name;
    identity.append(nameText);
    uburoomControls.setRosterName(nameText, v.name, { guest: v.guest, self: v.userId === st.you?.userId });

    const readyCell = document.createElement('span');
    readyCell.className = 'room-roster-sync-quality';
    const dot = document.createElement('span');
    dot.className = 'wn-ready-dot';
    dot.setAttribute('role', 'img');
    const label = document.createElement('span');
    label.className = 'wn-ready-label';
    label.setAttribute('aria-hidden', 'true');
    readyCell.append(dot, label);
    updateReadyDot(dot, v, st.media);

    // Transfer rates also live in nameCell. Keep them beside the status,
    // leaving the full first line for identification before an action.
    nameCell.append(identity, readyCell);
    row.append(roleCell, nameCell);

    if (canKick) {
      const more = document.createElement('button');
      more.className = 'icon-button room-roster-action wn-viewer-menu-btn';
      more.type = 'button';
      more.title = `Actions for ${v.name}`;
      more.setAttribute('aria-label', `Actions for ${v.name}`);
      more.setAttribute('aria-haspopup', 'menu');
      more.setAttribute('aria-expanded', 'false');
      setBtn(more, 'dots');
      row.append(more);
      roomMenu(more, `${v.name} actions`, panel => {
        appendAction(panel, `Kick ${v.name}`, 'karate', () =>
          roomClient?.sendCommand('room.kick', { userId: v.userId }),
        ).classList.add('is-danger');
      });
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
    stageEl.ownerDocument.defaultView.cancelAnimationFrame(endingTicker);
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
  $('ending-add-file').hidden = !SUPPORTS_WEBCODECS || !fileSession(st) || !st.you?.canQueue;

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
      endingTicker = stageEl.ownerDocument.defaultView.requestAnimationFrame(updateCountdown);
    };
    if (!endingTicker) updateCountdown();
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
    const added = queueUI.trackAddition();
    const res = await roomClient.requestCommand('queue.addBulk', { items, truncated });
    const count = Number(res?.added) || items.length;
    const msg = res?.truncated
      ? `Added ${count} episodes (queue limit reached).`
      : `Added ${count} ${count === 1 ? 'episode' : 'episodes'} to queue.`;
    if (!added(res, msg) && btn) uburoomPopover.show(btn, { text: msg, state: 'success' });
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
  const revision = roomClient?.getState()?.queueSummary?.queueRevision;
  const rawId = String(item.id).split(':')[0];
  const { signal } = roomWork;
  const full = await getMetadata(server, rawId, signal);
  signal.throwIfAborted();
  const desc = buildMediaDescriptor(server, full || { ratingKey: rawId, title: item.title }, auth.user?.name || 'Viewer');
  if (options?.playNext) {
    if (roomClient?.getState()?.queueSummary?.queueRevision !== revision) throw new Error('Queue changed. Try again.');
    return queueUI.add(desc, options.trigger, { playNext: true });
  }
  const startPosition = Number(options?.position) > 0 ? Number(options.position) : 0;
  const { created } = await ensureActiveRoom();
  if (!playNow) return queueUI.add(desc, options?.trigger);
  await roomClient.requestCommand('queue.playNow', {
    item: desc,
    ...(startPosition > 0 ? { startPosition } : {}),
  });
  if (created) {
    $('stage').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

function resetLocalFileUI() {
  watchPlayer.resetLocalFile();
  $('local-file-status').textContent = roomClient?.getState()?.media?.fileId ? 'Choose your copy.' : 'Streaming from Plex.';
  $('local-file-clear').hidden = true;
}

function resetMedia() {
  showSwitchStatus('');
  unsupportedDirectFile = null;
  mediaWork.abort();
  mediaWork = new AbortController();
  activeResolved = null;
  mediaError = '';
  direct.onMediaReset();
  watchPlayer.stop();
  resetLocalFileUI();
  trackInfo = {};
  subtitleChoice++;
  localSubtitle = null;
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
  showRoomStatus('Loading…', { loading: true });
  let failure = await initPlexServers();
  if (signal.aborted) return;
  // A remembered relay limits quality, and a missing server may still answer.
  const origin = servers.find(s => s.machineId === media.originMachineId);
  if (!origin || origin.conn.relay) await serversSettled;
  if (signal.aborted) return;
  const resolved = await resolveMediaForViewer(servers, media, signal, reason => { failure = reason; });
  if (signal.aborted) return;
  if (!resolved) {
    showRoomStatus('');
    mediaError = failure;
    roomClient?.markStreamUnavailable();
    renderTransport();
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
  $('account-pill').hidden = !signedIn;
  $('account-name').textContent = auth.user?.name || '';
  $('account-btn').ariaLabel = 'Account: ' + (auth.user?.name || '');
  $('plex-signin-btn').hidden = signedIn;
  $('create-room-btn').hidden = !signedIn;
  showHome(signedIn);
  $('library-content').hidden = !signedIn;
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
  $('library-unavailable').hidden = true;
  $('lobby-error').hidden = true;
  if (pending) discovery = pending.controller;
  const { signal } = discovery;
  // The shared library initializes once per account. Give it the complete catalog.
  const opening = startup.beginMedia($('library-content'));
  signal.addEventListener('abort', opening.cancel, { once: true });
  function expired(err) {
    serversPromise = null;
    forgetRoom();
    signOutPlex();
    auth = { token: '', user: null };
    servers = [];
    void library.setCatalog(undefined);
    if (currentRoomId) leaveRoom({ push: false });
    else updateAuthUI();
    $('lobby-error').textContent = err.message;
    $('lobby-error').hidden = false;
  }
  serversPromise = (pending?.promise || openServers(auth.token, signal)).then(opened => {
    if (signal.aborted) return;
    servers = opened.servers;
    if (!servers.length) throw new Error('No Plex servers are reachable.');
    // Later requests use the current connections. The open library page stays put.
    serversSettled = opened.settled.then(list => {
      if (!signal.aborted && list.length) servers = list;
    }, err => {
      if (!signal.aborted && err?.status === 401) expired(err);
    });
    applyLibraryCatalog();
  }).catch(err => {
    if (signal.aborted) return;
    serversPromise = null;
    opening.cancel();
    if (err?.status === 401) {
      expired(err);
    } else {
      $('library-error').textContent = 'Check your connection and make sure your Plex server is running.';
      $('library-unavailable').hidden = false;
    }
    $('lobby-error').textContent = err.message;
    $('lobby-error').hidden = false;
    return err.message;
  });
  return serversPromise;
}

$('library-retry').onclick = $('plex-retry').onclick = () => {
  const media = roomClient?.getState()?.media;
  if (media && !media.fileId && mediaError) {
    // A server may have come online since the first lookup. Leave the viewer
    // spectating until the new stream is ready, without reconnecting the room.
    if (servers.length) {
      serversPromise = null;
      servers = [];
      void library.setCatalog(undefined);
    }
    void handleMediaChange(media);
  } else {
    void initPlexServers();
  }
};
$('room-playback').onclick = () => {
  const st = roomClient?.getState();
  if (!st?.you?.canPlayback || !st.media || st.media.fileId || !mediaError) return;
  roomClient.sendCommand(st.state?.paused === false ? 'media.pause' : 'media.play');
};

function teardownRoom({ renderOutside = true } = {}) {
  document.querySelectorAll('.room-tools-menu:popover-open').forEach(panel => panel.hidePopover());
  if (pipWindow) closeDocumentPiP();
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
  removedCopies = undefined;
  filePages.clear();
  startup.cancel('queue');
  resetMedia();
  library.setRoom(undefined);
  document.body.classList.remove('theater');
  document.body.classList.add('outside-room', 'idle-player');
  $('theater').setAttribute('aria-pressed', 'false');
  $('theater').ariaLabel = 'Theater mode';
  $('room-reconnect').hidden = true;
  showRoomStatus('');
  $('stage-lobby').hidden = false;
  $('stage').classList.remove('ending-active');
  $('ending-stage').hidden = true;
  $('empty-stage').hidden = true;
  if (renderOutside) updateAuthUI();
}

function enterRoom(roomId, { push = true, copy = null, autoReceive = false, contribute = false } = {}) {
  hideLastRoom();
  teardownRoom({ renderOutside: false });
  currentRoomId = roomId;
  if (copy?.fileId) localCopies.set(copy.fileId, copy);
  $('empty-contribute-toggle').checked = autoReceive ? contribute : helpSharePreference();
  if (autoReceive) direct.setReceiveConsent(true, { connectNow: false, contribute: Boolean(contribute) });
  const entry = startup.enterRoom();
  roomWork.signal.addEventListener('abort', entry.cancel, { once: true });
  showJoinError();
  $('lobby-error').hidden = true;
  if (push && location.pathname !== `/r/${roomId}`) history.pushState(null, '', `/r/${roomId}`);
  document.body.classList.remove('outside-room');
  applySectionTab(activeSection);
  $('stage-lobby').hidden = true;
  // The invite may have been scrolled to Join on a short screen. Reset
  // once on entry, never on snapshots or reconnects within this room.
  window.scrollTo({ top: 0, behavior: 'instant' });
  showInviteActions(false);
  $('empty-stage').hidden = false;
  $('room-invite').disabled = false;
  $('room-menu-btn').disabled = false;
  library.setRoom(roomId);
  applyLibraryCatalog();
  let admitted = false;
  roomClient = createRoomClient({
    roomId,
    displayName: auth.user?.name || guestName || ubunym().fullName,
    guest: !auth.user,
    watchPlayer,
    getSyncCorrectionMode: () => prefs.syncCorrection,
    getContributing: () => direct.getContributeConsent(),
    lookupNextEpisode: (media, signal) => {
      const originServer = servers.find(s => s.machineId === media.originMachineId);
      const server = originServer || activeResolved?.server;
      if (!server) return null;
      const lookupMedia = originServer || !activeResolved?.meta?.ratingKey
        ? media
        : { ...media, originMachineId: server.machineId, ratingKey: String(activeResolved.meta.ratingKey) };
      return getNextEpisodeDescriptor(server, lookupMedia, auth.user?.name || 'Viewer', signal);
    },
    onDirect: direct.receive,
    onHeartbeat: direct.heartbeat,
    onState: state => {
      if (!admitted) {
        admitted = true;
        rememberRoom(roomId);
      }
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
    onExit: (msg, reason) => {
      forgetRoom(roomId);
      leaveRoom({ push: false });
      history.replaceState(null, '', '/');
      if (reason === 'unavailable') return showJoinError(msg);
      $('lobby-error').textContent = msg;
      $('lobby-error').hidden = false;
    },
    onConnection: s => {
      if (s === 'disconnected') {
        direct.onConnectionLost();
        entry.cancel();
        $('room-reconnect').hidden = false;
        showRoomStatus('');
      } else if (s === 'connected') {
        $('room-reconnect').hidden = true;
        showRoomStatus('');
      }
    },
  });
}

function leaveRoom({ push = true } = {}) {
  rememberDeparture(roomClient?.getState());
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
  const win = timeline.ownerDocument.defaultView;
  win.removeEventListener('pointerup', endScrub);
  win.removeEventListener('pointercancel', endScrub);
}
timeline.addEventListener('pointerdown', () => {
  scrubbing = true;
  const win = timeline.ownerDocument.defaultView;
  win.addEventListener('pointerup', endScrub);
  win.addEventListener('pointercancel', endScrub);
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
  if (canControlPlayer() && Number.isFinite(sec)) roomClient.sendCommand('media.seek.absolute', { seconds: sec });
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
  if (!roomClient?.mediaReady()) return;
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

// Move the live stage synchronously. A delayed pagehide must never move a new
// room's stage or leave teardown trying to find the controls in a closed window.
function moveStage(win) {
  const previous = pipWindow;
  previous?.document.removeEventListener('keydown', handleStageKeydown);
  playerUI.reset();
  endScrub();
  tooltip.hidden = true;
  clearTimeout(stageClickTimer);
  clearTimeout(desktopIdleTimer);
  stageEl.classList.remove('mouse-idle');
  stopEndingTicker();
  if (transferFrame !== undefined) {
    stageEl.ownerDocument.defaultView.cancelAnimationFrame(transferFrame);
    transferFrame = undefined;
  }

  const placeholder = $('pip-placeholder');
  pipWindow = win;
  placeholder.hidden = !win;
  watchPlayer.surface.beforeStageMove(win || window);
  if (win) {
    win.document.body.append(stageEl);
    win.document.addEventListener('keydown', handleStageKeydown);
  } else {
    placeholder.before(stageEl);
  }
  roomClient?.observePlayerVisibility();
  renderTransport();
  renderEnding(roomClient?.getState());
  renderTransferSurfaces();
  playerUI.render();
  if (win || document.activeElement === document.body || document.activeElement === $('pip-return')) {
    stageEl.focus({ preventScroll: true });
  }
}

function closeDocumentPiP() {
  const win = pipWindow;
  if (!win) return;
  moveStage(null);
  uburoomPlayerUI.closePictureInPicture(win);
}

async function togglePiP() {
  if (pipWindow) return closeDocumentPiP();
  if (pipOpening) return;
  const { signal } = roomWork;
  pipOpening = true;
  try {
    if (document.pictureInPictureElement) return await document.exitPictureInPicture();
    if (!window.documentPictureInPicture?.requestWindow) return await $('video').requestPictureInPicture();
    const win = await window.documentPictureInPicture.requestWindow({ width: 560, height: 315 });
    if (win.closed || signal.aborted || !roomClient?.getState()?.media) {
      win.close();
      return;
    }
    win.addEventListener('pagehide', () => {
      if (pipWindow === win) moveStage(null);
    }, { once: true });
    for (const link of document.querySelectorAll('link[rel="stylesheet"]')) {
      win.document.head.append(link.cloneNode(true));
    }
    win.document.title = document.title;
    win.document.documentElement.dataset.theme = document.documentElement.dataset.theme;
    win.document.body.className = 'pip-window';
    win.document.body.append($('icon-sprite').cloneNode(true));
    moveStage(win);
  } catch {
    if (!signal.aborted) showRoomStatus('Could not change Picture-in-Picture. Check your browser settings and try again.');
  } finally {
    pipOpening = false;
  }
}
$('pip').onclick = () => void togglePiP();
$('pip-return').onclick = closeDocumentPiP;
watchPlayer.surface.addEventListener('enterpictureinpicture', renderTransport);
watchPlayer.surface.addEventListener('leavepictureinpicture', renderTransport);

// Buttons & header actions
export async function startSignIn(preOpenedPopup) {
  $('lobby-error').hidden = true;
  const popup = preOpenedPopup !== undefined
    ? preOpenedPopup
    : window.open('about:blank', 'watchnight-plex-auth', 'width=520,height=680');
  const fromRoom = currentRoomId;
  $('plex-signin-btn').disabled = $('spectator-signin').disabled = true;
  try {
    auth = await signInWithPlex({ popup });
    updateAuthUI();
    void initPlexServers();
    const inviteCode = parseRoomCode(location.pathname);
    if (inviteCode && (!fromRoom || currentRoomId === fromRoom)) enterRoom(inviteCode, { push: false });
  } catch (err) {
    try { popup?.close(); } catch {}
    if (currentRoomId) showRoomStatus(err.message);
    else {
      $('lobby-error').textContent = err.message;
      $('lobby-error').hidden = false;
    }
  } finally {
    $('plex-signin-btn').disabled = $('spectator-signin').disabled = false;
  }
}
$('plex-signin-btn').onclick = $('spectator-signin').onclick = () => void startSignIn();
function signOut() {
  forgetRoom();
  discovery.abort();
  discovery = new AbortController();
  serversPromise = null;
  for (const url of endingArtUrls.values()) URL.revokeObjectURL(url);
  endingArtUrls.clear();
  signOutPlex();
  auth = { token: '', user: null };
  servers = [];
  $('library-unavailable').hidden = true;
  void library.setCatalog(undefined);
  leaveRoom();
}
roomMenu($('account-btn'), 'Account', panel => {
  const light = document.documentElement.dataset.theme === 'light';
  appendAction(panel, 'About WatchNight', 'info-circle', () => $('about-popup').showPopover());
  appendAction(panel, light ? 'Dark theme' : 'Light theme', light ? 'moon' : 'sun', () => $('theme-toggle').click());
  appendAction(panel, 'Sign out', 'logout', signOut).id = 'signout-btn';
});
const rollName = $('guest-name-roll');
uburoomControls.content(rollName, { label: 'New random name', icon: 'arrows-shuffle', iconOnly: true });
const dialogName = guestNameField($('guest-name'), rollName);
const movieTitle = $('movie-title');
const titleField = suggestedTextField(movieTitle);

$('file-pick-btn').onclick = () => $('movie-file').click();
$('file-selected-summary').onclick = () => $('movie-file').click();
$('movie-file').onchange = updateSelectedFile;
function updateSelectedFile() {
  const file = $('movie-file').files[0];
  const name = file?.name || '';
  $('file-selected-summary').hidden = !file;
  $('file-selected-name').textContent = name;
  $('file-selected-size').textContent = file ? formatBytes(file.size) : '';
  $('file-pick-btn').hidden = Boolean(file);
  $('file-submit').hidden = !file && fileDialogMode !== 'join';
  $('file-submit').disabled = false;
  $('file-form-error').hidden = true;
  $('file-error').hidden = true;
  $('movie-label').hidden = !file || fileDialogMode === 'copy';
  if (!$('movie-label').hidden && (!movieTitle.value.trim() || titleField.isSuggested())) {
    titleField.set(name.replace(/\.[^.]+$/, '').slice(0, movieTitle.maxLength));
  }
}

let fileDialogMode = 'create';
function updateFileShareHint() {
  const on = !$('file-share-row').hidden && $('file-share-toggle').checked;
  if (fileDialogMode === 'create') $('file-submit').textContent = on ? 'Create & share' : 'Create room';
  else if (fileDialogMode === 'add') $('file-submit').textContent = on ? 'Add & share' : 'Add file';
}
$('file-share-toggle').onchange = () => {
  setSessionSharePref($('file-share-toggle').checked);
  updateFileShareHint();
};

async function addLocalFile(copy, title, client, { share = false } = {}) {
  const signer = share ? await direct.prepareOriginSigner() : null;
  const added = queueUI.trackAddition();
  const result = await client.requestCommand('queue.add', {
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
  const { fileId, shareId } = result;
  const bound = { ...copy, fileId, shareConsent: Boolean(share) };
  bindCopy(bound);
  if (share) {
    await direct.registerConsentedFile(fileId, copy.file, { shareId, signer });
  }
  added(result, 'Added · ' + title);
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

export function joinAsGuest({ code, name, copy = null, autoReceive = false, contribute = false } = {}) {
  if (!code) return;
  guestName = (name || '').trim() || ubunym().fullName;
  watchPlayer.unlockAudio();
  enterRoom(code, { copy, autoReceive: Boolean(autoReceive), contribute: Boolean(contribute) });
}

export function openFileDialog({ code = '', media = null, inRoom = false, droppedFile = null } = {}) {
  if (!SUPPORTS_WEBCODECS && !code) return showRoomStatus(FILE_PLAYBACK_HINT);
  const dialog = $('file-dialog');
  const form = $('file-form');
  form.reset();
  const client = roomClient;
  const st = client?.getState();
  const isAddingNew = !code && !media;
  const canShareInDialog = Boolean(
    isAddingNew && direct.capable && (!inRoom || st?.you?.canChooseMedia),
  );
  $('file-heading').textContent = media?.title || (inRoom ? 'Add file' : code ? 'Join as guest' : 'Watch a video file');
  $('guest-label').hidden = inRoom || Boolean(auth.user);
  if (!$('guest-label').hidden) dialogName.reset();
  $('file-fields').hidden = !SUPPORTS_WEBCODECS || Boolean(code);
  $('file-label').textContent = media ? 'Choose your copy' : 'Choose video file';
  $('movie-file').required = !code;
  fileDialogMode = inRoom ? (media ? 'copy' : 'add') : code ? 'join' : 'create';
  $('file-share-row').hidden = !canShareInDialog;
  $('file-copy-hint').hidden = canShareInDialog || $('file-fields').hidden;
  $('file-copy-hint').textContent = isAddingNew
    ? 'This browser can’t share the video. Each viewer will need their own copy.'
    : 'Use the same cut. Your copy stays on this device unless you choose to share it.';
  if (canShareInDialog) $('file-share-toggle').checked = sessionSharePref;
  if (fileDialogMode === 'copy') $('file-submit').textContent = 'Use this copy';
  else if (fileDialogMode === 'join') $('file-submit').textContent = 'Join room';
  else updateFileShareHint();
  if (droppedFile && isAddingNew) {
    const transfer = new DataTransfer();
    transfer.items.add(droppedFile);
    $('movie-file').files = transfer.files;
  }
  updateSelectedFile();
  const controller = new AbortController();
  dialog.onclose = () => {
    controller.abort();
    $('file-selected-summary').disabled = false;
    form.reset();
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if ($('file-submit').disabled) return;
    const { signal } = controller;
    $('file-submit').disabled = true;
    $('file-selected-summary').disabled = true;
    $('file-error').hidden = true;
    $('file-form-error').hidden = true;
    const file = $('movie-file').files[0];
    let validating = Boolean(file);
    try {
      const copy = file ? await checkCopy(file, media, signal) : null;
      validating = false;
      if (signal.aborted || (file && !copy)) return;
      if (!inRoom && !auth.user) guestName = dialogName.save();
      if (inRoom && client !== roomClient) throw new Error('Room changed. Reopen the queue.');
      if (code) {
        watchPlayer.unlockAudio();
        enterRoom(code, { copy, autoReceive: false });
      } else if (media) {
        if (!fileById(media.fileId)) throw new Error('This title is no longer in the room.');
        bindCopy(copy);
      } else {
        const title = movieTitle.value.trim() || 'Movie';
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
      const notice = $(validating ? 'file-error' : 'file-form-error');
      notice.textContent = err.message || 'Could not open this file.';
      notice.hidden = false;
    } finally {
      if (!signal.aborted) {
        $('file-selected-summary').disabled = false;
        $('file-submit').disabled = !$('file-error').hidden;
        if ($('file-submit').disabled) $('file-selected-summary').focus();
        $('file-cancel').disabled = false;
      }
    }
  };
  dialog.showModal();
}
$('file-dialog').oncancel = event => { if ($('file-cancel').disabled) event.preventDefault(); };
$('file-cancel').onclick = () => $('file-dialog').close();
$('file-start').onclick ??= () => {
  $('file-start-error').hidden = true;
  openFileDialog();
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
bindJoinForm(code => {
  if (auth.user) enterRoom(code);
  else location.assign('/r/' + code);
});
$('brand-btn').onclick = () => { if (currentRoomId) leaveRoom(); };
$('room-reconnect').onclick = () => roomClient?.reconnect();
$('room-dismiss').onclick = () => {
  showRoomStatus('');
  $('stage').focus({ preventScroll: true });
};
$('empty-browse').onclick = focusLibrary;
$('library-top').onclick = () => window.scrollTo({ top: 0, behavior: 'smooth' });

async function copyRoomLink(trigger) {
  const roomId = currentRoomId;
  if (!roomId) return;
  try {
    await navigator.clipboard.writeText(`${location.origin}/r/${roomId}`);
    if (currentRoomId === roomId) uburoomPopover.show(trigger, { text: 'Invite link copied.', state: 'success' });
  } catch {
    if (currentRoomId === roomId) void shareDialog.open(roomId, trigger);
  }
}
copyInvite.onclick = () => void copyRoomLink(copyInvite);
async function shareRoomLink(trigger) {
  const roomId = currentRoomId;
  if (!roomId) return;
  try {
    await navigator.share({ title: 'WatchNight', url: location.origin + '/r/' + roomId });
  } catch (error) {
    if (error?.name !== 'AbortError' && currentRoomId === roomId) void shareDialog.open(roomId, trigger);
  }
}
shareInvite.onclick = () => void shareRoomLink(shareInvite);

async function showInviteCode() {
  await shareDialog.open(currentRoomId);
  if ($('room-share-dialog').open && !$('room-share-qr').hidden) $('room-share-qr').open = true;
}

for (const trigger of [inviteButton, $('empty-share')]) {
  roomMenu(trigger, 'Invite to room', panel => {
    if (trigger !== inviteButton || copyInvite.hidden) {
      appendAction(panel, 'Copy invite link', 'copy', () => copyRoomLink(trigger));
    }
    if (navigator.share) appendAction(panel, 'Share…', 'share', () => shareRoomLink(trigger));
    appendAction(panel, 'Link & QR code…', 'external-link', showInviteCode);
  });
}

roomMenu($('room-menu-btn'), 'Room options', panel => {
  const st = roomClient?.getState();
  if (inviteButton.hidden) {
    appendAction(panel, 'Link & QR code…', 'external-link', showInviteCode);
  }
  if (st?.you?.isCreator) {
    const row = document.createElement('label');
    row.className = 'direct-setting';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.role = 'menuitemcheckbox';
    input.className = 'watch-switch watch-switch-small';
    input.checked = Boolean(st.allHosts);
    input.onchange = () => roomClient?.sendCommand('room.allHosts', { enabled: input.checked });
    row.append('Everyone can control', input);
    panel.append(row);
  }
  appendAction(panel, 'Leave room', 'logout', () => leaveRoom()).classList.add('is-danger');
});

function togglePlay() {
  if ($('stage').classList.contains('blocked')) {
    void roomClient?.resumeFromGesture();
    return;
  }
  if (!canControlPlayer()) return;
  watchPlayer.unlockAudio();
  roomClient.sendCommand('media.toggle');
}
function seekRelative(seconds) {
  if (!canControlPlayer()) return;
  roomClient.sendCommand('media.seek.relative', { seconds });
  showSeekFeedback((seconds < 0 ? '−' : '+') + Math.abs(seconds) + 's', seconds < 0 ? 'left' : 'right');
}
$('player-play').onclick = togglePlay;
$('join-playback').onclick = togglePlay;
$('previous').onclick = () => roomClient?.sendCommand('media.seek.absolute', { seconds: 0 });
$('seek-back').onclick = () => seekRelative(-15);
$('seek-forward').onclick = () => seekRelative(15);
$('next').onclick = () => roomClient?.sendCommand('media.next');
function toggleMute() {
  prefs.muted = !prefs.muted;
  savePrefs();
  watchPlayer.setVolume(prefs.volume / 100, prefs.muted);
  renderTransport();
}
$('player-mute').onclick = toggleMute;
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
  $('theater').ariaLabel = on ? 'Exit theater mode' : 'Theater mode';
};
$('fullscreen').onclick = () => {
  if (pipWindow) return;
  if (document.fullscreenElement) void document.exitFullscreen();
  else void $('stage').requestFullscreen?.();
};
document.addEventListener('fullscreenchange', () => {
  setBtn($('fullscreen'), document.fullscreenElement ? 'fullscreenExit' : 'fullscreen');
  $('fullscreen').ariaLabel = document.fullscreenElement ? 'Exit fullscreen' : 'Fullscreen';
});

// Keyboard shortcuts matching uburoom (active in both main document and Document PiP)
function handleStageKeydown(e) {
  if (!currentRoomId || e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === '?' && shortcutHelp(e, {
    playback: canControlPlayer(), alternatePlayback: true,
    pip: !$('pip').disabled,
    search: Boolean(auth.user && !fileSession(roomClient?.getState())),
  })) return;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName) || e.target?.isContentEditable) return;
  if (e.currentTarget.querySelector('dialog[open], :popover-open')) return;
  if ((e.key === 'p' || e.key === 'P') && !e.repeat && !$('pip').disabled) {
    e.preventDefault();
    $('pip').click();
    return;
  }
  if ((!auth.user || roomClient?.getState()?.media?.fileId) && !watchPlayer.getLocalFile()) return;
  if (e.key === ' ' && e.target?.closest?.('button, summary, a[href], [role="tab"], [role="switch"]')) return;
  if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && e.target?.closest?.('[role="tablist"], .watch-segmented')) return;
  if (e.key === ' ' || e.key === 'k' || e.key === 'K') { e.preventDefault(); togglePlay(); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); $('seek-back').click(); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); $('seek-forward').click(); }
  else if (e.key === 'j' || e.key === 'J') { e.preventDefault(); seekRelative(-10); }
  else if (e.key === 'l' || e.key === 'L') { e.preventDefault(); seekRelative(10); }
  else if (e.key === 'm' || e.key === 'M') { e.preventDefault(); if (!$('player-mute').disabled) toggleMute(); }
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
    showJoinError('Enter the full room code or invite link.');
  }
  void initPlexServers(pending);
}

export { enterRoom };
