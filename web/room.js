import * as Timing from '/shared/sync/timing.mjs';
import { createSync } from '/shared/sync/client-sync.mjs';
import { createUbuPlayerAdapter, createVideoElementAdapter } from '/shared/sync/player-adapter.mjs';

const SECRET_KEY = 'watchnight.viewerSecret';
const VIEWER_ID_KEY = 'watchnight.viewerId';

function getIdentity() {
  let viewerSecret = localStorage.getItem(SECRET_KEY);
  if (!viewerSecret) {
    viewerSecret = crypto.randomUUID() + crypto.randomUUID().replace(/-/g, '');
    localStorage.setItem(SECRET_KEY, viewerSecret);
  }
  let viewerId = sessionStorage.getItem(VIEWER_ID_KEY);
  if (!viewerId) {
    viewerId = crypto.randomUUID();
    sessionStorage.setItem(VIEWER_ID_KEY, viewerId);
  }
  return { viewerSecret, viewerId };
}

export function createRoomClient({ roomId, displayName, watchPlayer, getSyncCorrectionMode, onState, onMediaChange, onAutoplayBlocked, onError, onKicked, onConnection }) {
  const { viewerSecret, viewerId } = getIdentity();
  const clock = Timing.clock();
  const presentation = Timing.presentation();
  const { surface, videoElement: video } = { surface: watchPlayer.surface, videoElement: watchPlayer.surface.videoElement };

  let ws = null;
  let state = null;
  let receivedAt = 0;
  let mediaLoadedVersion = null;
  let readyVersion = null;
  let lastReadinessReported = '';
  let autoplayBlocked = false;
  let playerWaiting = false;
  let playbackError = '';
  let closed = false;
  let reconnectTimer = null;
  let clockTimer = null;
  const pendingPings = new Map();
  const pendingCommands = new Map();

  function rejectPendingCommands(message) {
    for (const entry of pendingCommands.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(message));
    }
    pendingCommands.clear();
  }

  const videoAdapter = createVideoElementAdapter(video);
  let cachedUbu = null;
  let cachedUbuAdapter = null;

  const playerAdapter = {
    hasFrameEvidence: true,
    bufferModel: 'ranges',
    supportsRateSync: true,
    _active() {
      const ubu = surface.ubuplayer();
      if (!ubu) return videoAdapter;
      if (ubu !== cachedUbu) {
        cachedUbu = ubu;
        cachedUbuAdapter = createUbuPlayerAdapter(ubu);
      }
      return cachedUbuAdapter;
    },
    readyState: () => playerAdapter._active().readyState(),
    currentTime: () => playerAdapter._active().currentTime(),
    seek: s => playerAdapter._active().seek(s),
    duration: () => playerAdapter._active().duration(),
    paused: () => playerAdapter._active().paused(),
    ended: () => playerAdapter._active().ended(),
    seeking: () => playerAdapter._active().seeking(),
    playbackRate: () => playerAdapter._active().playbackRate(),
    setPlaybackRate: r => playerAdapter._active().setPlaybackRate(r),
    setAudio: (v, m) => playerAdapter._active().setAudio(v, m),
    play: () => playerAdapter._active().play(),
    pause: () => playerAdapter._active().pause(),
    bufferedAhead: p => playerAdapter._active().bufferedAhead(p),
    isBufferedAt: (p, t) => playerAdapter._active().isBufferedAt(p, t),
    measureStart: () => playerAdapter._active().measureStart?.() ?? Promise.resolve(undefined),
  };

  function expectedPosition() {
    if (!state?.media) return undefined;
    const t = clock.read();
    return Timing.target(state, t.valid ? t.serverTime : undefined);
  }

  function send(msg) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  function reportReadiness() {
    if (!state?.media || !state.readinessVersion) return Promise.resolve();
    const key = `${state.mediaVersion}:${state.readinessVersion}`;
    if (lastReadinessReported === key) return Promise.resolve();
    if (playerAdapter.readyState() < 2 || playerAdapter.seeking()) return Promise.resolve();
    lastReadinessReported = key;
    readyVersion = state.mediaVersion;
    send({ type: 'ready', mediaVersion: state.mediaVersion, readinessVersion: state.readinessVersion, ready: true });
    return Promise.resolve();
  }

  const sync = createSync({
    player: playerAdapter,
    clock,
    presentation,
    read: () => ({
      state,
      selected: roomId,
      receivedAt,
      probing: false,
      playbackError,
      playerWaiting,
      autoplayBlocked,
      readyVersion,
      syncCorrectionMode: getSyncCorrectionMode?.() || 'speed',
    }),
    mediaReady: () => Boolean(state?.media && mediaLoadedVersion === state.mediaVersion && !playbackError),
    expected: expectedPosition,
    decodedFrames: () => surface.playbackQuality()?.totalVideoFrames || 0,
    unlockLocal: async () => { watchPlayer.unlockAudio(); },
    reportReadiness,
    render: () => { onState?.(state); },
    checkFrames: () => {},
    sample: () => {},
    error: msg => { playbackError = msg; onError?.(msg); },
    playing: (version, blocked) => {
      autoplayBlocked = Boolean(blocked);
      if (version) readyVersion = version;
      onAutoplayBlocked?.(autoplayBlocked);
    },
    visibility: () => document.visibilityState,
    online: () => navigator.onLine,
    repeat: (fn, ms) => setInterval(fn, ms),
    cancelRepeat: id => clearInterval(id),
  });

  for (const ev of ['playing', 'pause', 'waiting', 'seeking', 'seeked', 'canplay']) {
    surface.addEventListener(ev, () => {
      if (ev === 'waiting') playerWaiting = true;
      if (ev === 'playing' || ev === 'canplay') playerWaiting = false;
      sync.event(ev);
      if (ev === 'canplay' || ev === 'seeked') {
        void reportReadiness();
        void sync.synchronize();
      }
    });
  }

  function pingClock() {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const req = clock.begin();
    const id = Math.round(req.sent * 1000);
    pendingPings.set(id, req);
    send({ type: 'clock', clientSentAt: id });
  }

  function connect() {
    if (closed) return;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(`${proto}//${location.host}/api/rooms/${encodeURIComponent(roomId)}/ws`);
    ws = socket;
    onConnection?.('connecting');
    socket.addEventListener('open', () => {
      if (ws !== socket) return;
      onConnection?.('connected');
      send({ type: 'join', viewerSecret, viewerId, displayName });
      pingClock();
      setTimeout(pingClock, 250);
      setTimeout(pingClock, 500);
      clearInterval(clockTimer);
      clockTimer = setInterval(pingClock, 4000);
    });
    socket.addEventListener('message', ev => {
      if (ws !== socket) return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'ping') {
        send({ type: 'pong', t: msg.t });
        return;
      }
      if (msg.type === 'clock') {
        const req = pendingPings.get(msg.clientSentAt);
        pendingPings.delete(msg.clientSentAt);
        if (req) clock.add(req, msg);
        return;
      }
      if (msg.type === 'ack' && msg.reqId) {
        const entry = pendingCommands.get(msg.reqId);
        if (entry) {
          pendingCommands.delete(msg.reqId);
          clearTimeout(entry.timer);
          if (msg.ok) entry.resolve(msg);
          else entry.reject(Object.assign(new Error(msg.message || 'Command failed.'), { status: msg.status || 400 }));
        }
        return;
      }
      if (msg.type === 'error') { onError?.(msg.message); return; }
      if (msg.type === 'kicked') {
        closed = true;
        clearTimeout(reconnectTimer);
        clearInterval(clockTimer);
        document.removeEventListener('visibilitychange', onVisibilityChange);
        window.removeEventListener('online', onOnline);
        rejectPendingCommands('You were removed from the room.');
        watchPlayer.stop();
        sync.close();
        (onKicked || onError)?.('You were removed from the room.');
        return;
      }
      if (msg.type === 'state') {
        if (!msg.you) {
          try { socket.close(4002, 'Not in room'); } catch {}
          return;
        }
        const prevMediaVersion = state?.mediaVersion;
        const prevReadiness = state?.readinessVersion;
        sync.transition(msg);
        state = msg;
        receivedAt = performance.now();
        if (prevReadiness && prevReadiness !== msg.readinessVersion) {
          lastReadinessReported = '';
          sync.sharedSeek();
        }
        onState?.(state);
        if (prevMediaVersion !== msg.mediaVersion) {
          mediaLoadedVersion = null;
          readyVersion = null;
          lastReadinessReported = '';
          playbackError = '';
          sync.reset();
          onMediaChange?.(msg.media, msg.mediaVersion);
        } else {
          void sync.synchronize();
        }
      }
    });
    socket.addEventListener('close', () => {
      if (ws !== socket) return;
      ws = null;
      clearInterval(clockTimer);
      pendingPings.clear();
      rejectPendingCommands('Connection lost.');
      lastReadinessReported = '';
      if (!closed) {
        onConnection?.('disconnected');
        reconnectTimer = setTimeout(connect, 2000);
      }
    });
  }

  function reconnect() {
    if (closed) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    clearInterval(clockTimer);
    if (ws) {
      const stale = ws;
      ws = null;
      try { stale.close(4000, 'Reconnect'); } catch {}
    }
    connect();
  }

  function onVisibilityChange() {
    if (closed || document.visibilityState !== 'visible') return;
    if (ws && ws.readyState === WebSocket.OPEN) {
      pingClock();
    } else if (!ws || ws.readyState === WebSocket.CLOSED) {
      connect();
    }
  }

  function onOnline() {
    if (closed) return;
    if (!ws || ws.readyState === WebSocket.CLOSED) connect();
  }

  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('online', onOnline);
  connect();

  return {
    getState: () => state,
    serverNow: () => {
      const t = clock.read();
      return t.valid ? t.serverTime : undefined;
    },
    expectedPosition,
    initialPosition() {
      const exp = expectedPosition();
      if (Number.isFinite(exp)) return exp;
      if (!state?.media) return 0;
      const base = Number(state.state?.position) || 0;
      if (state.state?.paused) return base;
      const elapsed = Math.max(0, (performance.now() - receivedAt) / 1000);
      return Math.min(state.media.duration || base, base + elapsed);
    },
    markMediaLoaded(version) {
      if (mediaLoadedVersion === version) return;
      mediaLoadedVersion = version;
      playbackError = '';
      send({ type: 'stream', available: true });
      void reportReadiness();
      void sync.synchronize();
    },
    markMediaError(msg) {
      playbackError = msg;
      send({ type: 'stream', available: false });
      onError?.(msg);
    },
    notifyEnded(nextEpisode = null, mediaVersion = state?.mediaVersion) {
      if (mediaVersion) {
        send({
          type: 'ended',
          mediaVersion,
          ...(nextEpisode ? { nextEpisode } : {}),
        });
      }
    },
    async resumeFromGesture() {
      watchPlayer.unlockAudio();
      autoplayBlocked = false;
      onAutoplayBlocked?.(false);
      await sync.synchronize();
    },
    sendCommand(action, args = {}) {
      if (!state) return;
      const t = clock.read();
      const payload = { type: 'command', action, args, epoch: state.epoch };
      if (t.valid) payload.expiresAt = Math.round(t.serverTime + 2500);
      send(payload);
    },
    requestCommand(action, args = {}, { timeoutMs = 15000 } = {}) {
      if (!state || !ws || ws.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error('Not connected to room.'));
      }
      const reqId = crypto.randomUUID().slice(0, 12);
      const t = clock.read();
      const payload = { type: 'command', reqId, action, args, epoch: state.epoch };
      if (t.valid) payload.expiresAt = Math.round(t.serverTime + 2500);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingCommands.delete(reqId);
          reject(new Error('Command timed out.'));
        }, timeoutMs);
        pendingCommands.set(reqId, { resolve, reject, timer });
        send(payload);
      });
    },
    reconnect,
    close() {
      closed = true;
      clearTimeout(reconnectTimer);
      clearInterval(clockTimer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('online', onOnline);
      rejectPendingCommands('Left room.');
      sync.close();
      try { ws?.close(1000, 'Leave'); } catch {}
    },
  };
}
