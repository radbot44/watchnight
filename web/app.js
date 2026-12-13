import { glyphs } from '/shared/icons-data.mjs';
import { icon, volumeName } from '/icons.js';
import {
  buildMediaDescriptor, discoverServers, getChildren, getMetadata, getSectionItems,
  getSections, getStoredAuth, resolveMediaForViewer, signInWithPlex, signOutPlex, thumbUrl,
} from './plex.js';
import { QUALITIES, createWatchPlayer } from './player.js';
import { createRoomClient } from './room.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const $ = id => document.getElementById(id);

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
  const nodes = [icon(document, iconName)];
  if (label) { const s = document.createElement('span'); s.textContent = label; nodes.push(s); }
  el.replaceChildren(...nodes);
}

function fmtTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

function parseRoomCode(input) {
  const s = String(input || '').trim();
  const m = /\/r\/([a-z0-9]{6,16})/i.exec(s) || /^([a-z0-9]{6,16})$/i.exec(s);
  return m ? m[1].toLowerCase() : '';
}

mountIconSprite();
$('brand-mark').replaceChildren(icon(document, 'oomark'));
setBtn($('signout-btn'), 'logout');
setBtn($('copy-link-btn'), 'copy', 'Copy invite link');
setBtn($('drawer-toggle-btn'), 'drawer');
setBtn($('play-btn'), 'play');
setBtn($('back-btn'), 'back');
setBtn($('fwd-btn'), 'forward');
setBtn($('next-btn'), 'end');
setBtn($('mute-btn'), 'volume');
setBtn($('settings-btn'), 'settings');
setBtn($('fs-btn'), 'fullscreen');
for (const [tab, ic, text] of [['queue', 'queue', 'Queue'], ['library', 'media', 'Library'], ['viewers', 'users', 'Viewers']]) {
  setBtn(document.querySelector(`.tab-btn[data-tab="${tab}"]`), ic, text);
}

let auth = getStoredAuth();
let servers = [];
let selectedServer = null;
let sections = [];
let libPath = [];
let roomClient = null;
let currentRoomId = null;
let pendingRoomId = parseRoomCode(location.pathname);
let activeTab = 'queue';
let volume = 1;
let muted = false;
let resolveSeq = 0;

const watchPlayer = createWatchPlayer({
  video: $('video'),
  stage: $('stage'),
  cueBox: $('subtitle-cues'),
  onTracks: renderTrackSelectors,
  onError: msg => {
    roomClient?.markMediaError(msg);
    showStageStatus(msg);
  },
  onReady: () => {
    showStageStatus('');
    showRoomStatus('');
    const st = roomClient?.getState();
    if (st?.mediaVersion) roomClient.markMediaLoaded(st.mediaVersion);
  },
  onEnded: () => roomClient?.notifyEnded(),
});

function showStageStatus(text) {
  const el = $('stage-status');
  el.textContent = text || '';
  el.hidden = !text;
}

function showRoomStatus(text) {
  const el = $('room-status');
  el.textContent = text || '';
  el.hidden = !text;
}

function setActiveTab(tab) {
  activeTab = tab;
  for (const btn of document.querySelectorAll('.tab-btn')) {
    btn.setAttribute('aria-selected', String(btn.dataset.tab === tab));
  }
  for (const name of ['queue', 'library', 'viewers']) $(`tab-${name}`).hidden = name !== tab;
}

function renderTrackSelectors({ quality, audioTracks, subtitleTracks, selectedAudioId, selectedSubtitleId }) {
  const qSel = $('quality-select');
  qSel.replaceChildren(...QUALITIES.map(q => new Option(q.label, q.id, false, q.id === quality)));
  const aSel = $('audio-select');
  aSel.replaceChildren(...(audioTracks || []).map(t => new Option(t.title || t.lang || `Audio ${t.id}`, t.id, false, t.id === selectedAudioId)));
  const sSel = $('subtitle-select');
  sSel.replaceChildren(
    new Option('Off', '', false, !selectedSubtitleId),
    ...(subtitleTracks || []).map(t => new Option(t.title || t.lang || `Sub ${t.id}`, t.id, false, t.id === selectedSubtitleId)),
  );
}

function updateAuthUI() {
  const signedIn = Boolean(auth.token && auth.user);
  $('account-pill').hidden = !signedIn;
  $('account-name').textContent = auth.user?.name || '';
  $('lobby-signed-out').hidden = signedIn;
  $('lobby-signed-in').hidden = !signedIn;
  $('lobby-pitch').textContent = pendingRoomId && !signedIn
    ? 'Sign in with Plex to join this Watch Night.'
    : 'Watch your Plex library in sync with friends.';
}

async function initPlexServers() {
  if (!auth.token) return;
  try {
    servers = await discoverServers(auth.token);
    selectedServer = servers.find(s => s.owned) || servers[0] || null;
    const srvSel = $('server-select');
    srvSel.hidden = servers.length <= 1;
    srvSel.replaceChildren(...servers.map(s => new Option(s.name, s.machineId, false, s === selectedServer)));
    if (selectedServer) await loadSections();
  } catch (err) {
    $('lobby-error').textContent = err.message;
    $('lobby-error').hidden = false;
  }
}

async function loadSections() {
  if (!selectedServer) return;
  sections = await getSections(selectedServer);
  const secSel = $('section-select');
  secSel.replaceChildren(...sections.map(s => new Option(s.title, s.key)));
  libPath = [];
  if (sections[0]) await loadLibraryItems();
}

async function loadLibraryItems() {
  if (!selectedServer || !sections.length) return;
  const listEl = $('lib-list');
  const crumb = $('lib-crumb');
  const top = libPath.at(-1);
  if (top) {
    crumb.hidden = false;
    const back = document.createElement('button');
    back.className = 'icon-btn';
    back.type = 'button';
    setBtn(back, 'left');
    back.onclick = () => { libPath.pop(); void loadLibraryItems(); };
    const title = document.createElement('span');
    title.textContent = top.title;
    crumb.replaceChildren(back, title);
  } else {
    crumb.hidden = true;
    crumb.replaceChildren();
  }
  const items = top
    ? await getChildren(selectedServer, top.ratingKey)
    : await getSectionItems(selectedServer, $('section-select').value, $('search-input').value);
  const canQueue = Boolean(roomClient?.getState()?.you?.canQueue);
  const rows = items.map(item => {
    const row = document.createElement('div');
    row.className = 'media-row';
    const img = document.createElement('img');
    img.className = 'poster';
    img.alt = '';
    img.loading = 'lazy';
    const src = thumbUrl(selectedServer, item.thumb || item.parentThumb || item.grandparentThumb);
    if (src) img.src = src;
    const meta = document.createElement('div');
    meta.className = 'media-meta';
    const t = document.createElement('div');
    t.className = 'media-title';
    t.textContent = item.title || 'Untitled';
    const sub = document.createElement('div');
    sub.className = 'media-sub';
    sub.textContent = item.type === 'episode' ? `Episode ${item.index || ''}` : item.year ? String(item.year) : item.type || '';
    meta.append(t, sub);
    const acts = document.createElement('div');
    acts.className = 'row-actions';
    if (item.type === 'show' || item.type === 'season') {
      const openBtn = document.createElement('button');
      openBtn.className = 'quiet compact-btn';
      openBtn.type = 'button';
      openBtn.textContent = 'Open';
      openBtn.onclick = () => { libPath.push({ ratingKey: item.ratingKey, title: item.title }); void loadLibraryItems(); };
      acts.append(openBtn);
    } else {
      const qBtn = document.createElement('button');
      qBtn.className = 'icon-btn';
      qBtn.type = 'button';
      qBtn.title = 'Add to queue';
      qBtn.disabled = !canQueue;
      setBtn(qBtn, 'plus');
      qBtn.onclick = () => void enqueueItem(item, false);
      const pBtn = document.createElement('button');
      pBtn.className = 'icon-btn';
      pBtn.type = 'button';
      pBtn.title = 'Play now';
      pBtn.disabled = !canQueue;
      setBtn(pBtn, 'play');
      pBtn.onclick = () => void enqueueItem(item, true);
      acts.append(qBtn, pBtn);
    }
    row.append(img, meta, acts);
    return row;
  });
  listEl.replaceChildren(...(rows.length ? rows : [Object.assign(document.createElement('div'), { className: 'empty-state', textContent: 'No titles found.' })]));
}

async function enqueueItem(item, playNow) {
  if (!selectedServer || !roomClient) return;
  const full = await getMetadata(selectedServer, item.ratingKey);
  const desc = buildMediaDescriptor(selectedServer, full || item, auth.user?.name || 'Viewer');
  roomClient.sendCommand(playNow ? 'queue.playNow' : 'queue.add', { item: desc });
}

function renderRoomState(st) {
  if (!st) return;
  const canPlay = Boolean(st.you?.canPlayback);
  $('now-playing-bar').textContent = st.media ? `${st.media.title}${st.media.subtitle ? ` — ${st.media.subtitle}` : ''}` : 'Nothing playing';
  setBtn($('play-btn'), st.state.paused ? 'play' : 'pause');
  $('play-btn').disabled = !canPlay || !st.media;
  $('back-btn').disabled = !canPlay || !st.media;
  $('fwd-btn').disabled = !canPlay || !st.media;
  $('next-btn').disabled = !canPlay || !st.queue?.length;
  $('scrub-input').disabled = !canPlay || !st.media;
  if (!st.media) {
    showStageStatus('Pick something from Library to start watching.');
    showRoomStatus('');
  } else {
    showRoomStatus(st.waitingForReady ? 'Syncing viewers…' : '');
  }

  const qPane = $('tab-queue');
  const qNodes = [];
  if (st.media) {
    const row = document.createElement('div');
    row.className = 'media-row is-playing';
    const m = document.createElement('div');
    m.className = 'media-meta';
    m.append(
      Object.assign(document.createElement('div'), { className: 'media-title', textContent: st.media.title }),
      Object.assign(document.createElement('div'), { className: 'media-sub', textContent: `Now playing · ${st.media.addedBy || ''}` }),
    );
    row.append(m);
    qNodes.push(row);
  }
  for (const item of st.queue || []) {
    const row = document.createElement('div');
    row.className = 'media-row';
    const m = document.createElement('div');
    m.className = 'media-meta';
    m.append(
      Object.assign(document.createElement('div'), { className: 'media-title', textContent: item.title }),
      Object.assign(document.createElement('div'), { className: 'media-sub', textContent: item.subtitle || item.addedBy || '' }),
    );
    row.append(m);
    if (st.you?.canQueue) {
      const rm = document.createElement('button');
      rm.className = 'icon-btn';
      rm.type = 'button';
      setBtn(rm, 'close');
      rm.onclick = () => roomClient.sendCommand('queue.remove', { id: item.id });
      row.append(rm);
    }
    qNodes.push(row);
  }
  if (!qNodes.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const p = document.createElement('span');
    p.textContent = 'Queue is empty.';
    const btn = document.createElement('button');
    btn.className = 'primary compact-btn';
    btn.type = 'button';
    btn.textContent = 'Browse Plex';
    btn.onclick = () => setActiveTab('library');
    empty.append(p, btn);
    qNodes.push(empty);
  }
  qPane.replaceChildren(...qNodes);

  const vTab = document.querySelector('.tab-btn[data-tab="viewers"]');
  setBtn(vTab, 'users', `Viewers (${st.viewers?.length || 0})`);
  const vPane = $('tab-viewers');
  const vNodes = [];
  if (st.you?.isCreator) {
    const sw = document.createElement('label');
    sw.className = 'switch-row';
    const lbl = document.createElement('span');
    lbl.textContent = 'Everyone can control';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = Boolean(st.allHosts);
    cb.onchange = () => roomClient.sendCommand('room.allHosts', { enabled: cb.checked });
    sw.append(lbl, cb);
    vNodes.push(sw);
  }
  for (const v of st.viewers || []) {
    const row = document.createElement('div');
    row.className = 'viewer-row';
    const dot = document.createElement('span');
    dot.className = `status-dot${v.ready ? ' ready' : ''}`;
    const name = document.createElement('span');
    name.className = 'media-meta';
    name.textContent = v.name;
    row.append(dot, name);
    if (v.role !== 'viewer') {
      const b = document.createElement('span');
      b.className = 'role-badge';
      b.textContent = 'Host';
      row.append(b);
    }
    vNodes.push(row);
  }
  vPane.replaceChildren(...vNodes);
}

async function handleMediaChange(media, _mediaVersion) {
  const seq = ++resolveSeq;
  watchPlayer.stop();
  $('autoplay-pill').hidden = true;
  if (!media) {
    showStageStatus('Pick something from Library to start watching.');
    showRoomStatus('');
    return;
  }
  showStageStatus('');
  showRoomStatus('Loading…');
  if (!servers.length && auth.token) await initPlexServers();
  const resolved = await resolveMediaForViewer(servers, media);
  if (seq !== resolveSeq) return;
  if (!resolved) {
    showRoomStatus('');
    showStageStatus("You don't have access to this title on Plex");
    roomClient?.markMediaError("You don't have access to this title on Plex");
    return;
  }
  await watchPlayer.open(resolved, {
    startAt: roomClient?.initialPosition() ?? 0,
    getTarget: () => roomClient?.expectedPosition() ?? roomClient?.initialPosition() ?? 0,
  });
}

function enterRoom(roomId) {
  leaveRoom();
  currentRoomId = roomId;
  pendingRoomId = '';
  if (location.pathname !== `/r/${roomId}`) history.pushState(null, '', `/r/${roomId}`);
  $('lobby-view').hidden = true;
  $('room-view').hidden = false;
  $('now-playing-bar').hidden = false;
  $('copy-link-btn').hidden = false;
  $('drawer-toggle-btn').hidden = false;
  roomClient = createRoomClient({
    roomId,
    displayName: auth.user?.name || 'Viewer',
    watchPlayer,
    onState: renderRoomState,
    onMediaChange: handleMediaChange,
    onAutoplayBlocked: blocked => { $('autoplay-pill').hidden = !blocked; },
    onError: msg => showRoomStatus(msg),
    onConnection: s => {
      if (s === 'disconnected') showRoomStatus('Reconnecting…');
      else if (s === 'connected') showRoomStatus('');
    },
  });
}

function leaveRoom() {
  roomClient?.close();
  roomClient = null;
  currentRoomId = null;
  watchPlayer.stop();
  showRoomStatus('');
  showStageStatus('');
  $('room-view').hidden = true;
  $('lobby-view').hidden = false;
  $('now-playing-bar').hidden = true;
  $('copy-link-btn').hidden = true;
  $('drawer-toggle-btn').hidden = true;
  if (location.pathname !== '/') history.pushState(null, '', '/');
}

setInterval(() => {
  if (!roomClient) return;
  const st = roomClient.getState();
  const dur = st?.media?.duration || watchPlayer.surface.duration?.() || 0;
  const cur = watchPlayer.surface.currentTime();
  $('time-label').textContent = `${fmtTime(cur)} / ${fmtTime(dur)}`;
  if (dur > 0) {
    $('scrub-played').style.width = `${Math.min(100, (cur / dur) * 100)}%`;
    $('scrub-input').value = String(Math.round((cur / dur) * 1000));
    const buf = watchPlayer.surface.buffered();
    const end = buf?.length ? buf.end(buf.length - 1) : 0;
    $('scrub-buffered').style.width = `${Math.min(100, (end / dur) * 100)}%`;
  }
}, 250);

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
  leaveRoom();
  updateAuthUI();
};

$('create-room-btn').onclick = async () => {
  const res = await fetch('/api/rooms', { method: 'POST' });
  if (!res.ok) return;
  const { roomId } = await res.json();
  enterRoom(roomId);
};

$('join-form').onsubmit = e => {
  e.preventDefault();
  const code = parseRoomCode($('join-input').value);
  if (code) enterRoom(code);
};

$('brand-btn').onclick = () => { if (currentRoomId) leaveRoom(); };
$('copy-link-btn').onclick = async () => {
  if (!currentRoomId) return;
  await navigator.clipboard?.writeText(`${location.origin}/r/${currentRoomId}`).catch(() => {});
  setBtn($('copy-link-btn'), 'check', 'Copied');
  setTimeout(() => setBtn($('copy-link-btn'), 'copy', 'Copy invite link'), 1800);
};
$('drawer-toggle-btn').onclick = () => {
  const closed = $('room-view').dataset.drawer === 'closed';
  $('room-view').dataset.drawer = closed ? 'open' : 'closed';
  $('drawer-toggle-btn').setAttribute('aria-pressed', String(closed));
};
for (const btn of document.querySelectorAll('.tab-btn')) btn.onclick = () => setActiveTab(btn.dataset.tab);

$('play-btn').onclick = () => { watchPlayer.unlockAudio(); roomClient?.sendCommand('media.toggle'); };
$('back-btn').onclick = () => roomClient?.sendCommand('media.seek.relative', { seconds: -15 });
$('fwd-btn').onclick = () => roomClient?.sendCommand('media.seek.relative', { seconds: 15 });
$('next-btn').onclick = () => roomClient?.sendCommand('queue.next');
$('autoplay-pill').onclick = () => void roomClient?.resumeFromGesture();
$('scrub-input').onchange = e => {
  const dur = roomClient?.getState()?.media?.duration || 0;
  if (dur > 0) roomClient?.sendCommand('media.seek.absolute', { seconds: (Number(e.target.value) / 1000) * dur });
};
$('mute-btn').onclick = () => {
  muted = !muted;
  watchPlayer.setVolume(volume, muted);
  setBtn($('mute-btn'), volumeName(volume * 100, muted));
};
$('vol-input').oninput = e => {
  volume = Number(e.target.value);
  muted = volume === 0;
  watchPlayer.setVolume(volume, muted);
  setBtn($('mute-btn'), volumeName(volume * 100, muted));
};
$('settings-btn').onclick = () => { $('settings-popover').hidden = !$('settings-popover').hidden; };
$('quality-select').onchange = e => watchPlayer.setQuality(e.target.value, () => roomClient?.expectedPosition());
$('audio-select').onchange = e => watchPlayer.setAudioTrack(e.target.value, () => roomClient?.expectedPosition());
$('subtitle-select').onchange = e => watchPlayer.setSubtitleTrack(e.target.value, () => roomClient?.expectedPosition());
$('fs-btn').onclick = () => {
  if (document.fullscreenElement) void document.exitFullscreen();
  else void $('stage').parentElement.requestFullscreen?.();
};
document.addEventListener('fullscreenchange', () => setBtn($('fs-btn'), document.fullscreenElement ? 'fullscreenExit' : 'fullscreen'));
$('server-select').onchange = e => { selectedServer = servers.find(s => s.machineId === e.target.value) || null; void loadSections(); };
$('section-select').onchange = () => { libPath = []; void loadLibraryItems(); };
let searchTimer;
$('search-input').oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => void loadLibraryItems(), 250); };

updateAuthUI();
if (auth.token && auth.user) {
  void initPlexServers();
  if (pendingRoomId) enterRoom(pendingRoomId);
}
