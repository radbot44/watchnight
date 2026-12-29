import * as Timing from '/shared/sync/timing.mjs';
import { createSync } from '/shared/sync/client-sync.mjs';
import { createUbuPlayerAdapter, createVideoElementAdapter } from '/shared/sync/player-adapter.mjs';

const SECRET_KEY = 'watchnight.viewerSecret';
const VIEWER_ID_KEY = 'watchnight.viewerId';
const MAX_PENDING_PINGS = 16;

function getIdentity(overrides) {
  if (overrides?.viewerSecret && overrides?.viewerId) {
    return { viewerSecret: overrides.viewerSecret, viewerId: overrides.viewerId };
  }
  let viewerSecret = globalThis.localStorage?.getItem?.(SECRET_KEY) || '';
  if (!viewerSecret) {
    viewerSecret = crypto.randomUUID() + crypto.randomUUID().replace(/-/g, '');
    globalThis.localStorage?.setItem?.(SECRET_KEY, viewerSecret);
  }
  let viewerId = globalThis.sessionStorage?.getItem?.(VIEWER_ID_KEY) || '';
  if (!viewerId) {
    viewerId = crypto.randomUUID();
    globalThis.sessionStorage?.setItem?.(VIEWER_ID_KEY, viewerId);
  }
  return { viewerSecret, viewerId };
}

export function createRoomClient({
  roomId, displayName, guest = false, watchPlayer, getSyncCorrectionMode, getContributing, lookupNextEpisode,
  onState, onMediaChange, onAutoplayBlocked, onError, onExit, onConnection, onDirect, onHeartbeat,
  origin, identity, WebSocketImpl = globalThis.WebSocket,
}) {
  const { viewerSecret, viewerId } = getIdentity(identity);
  const clock = Timing.clock();
  const presentation = Timing.presentation();
  const { surface } = watchPlayer;

  let ws = null;
  let joined = false;
  let state = null;
  let receivedAt = 0;
  let mediaLoadedVersion = null;
  let unavailableVersion = null;
  let endReport = null;
  let readyVersion = null;
  let lastReadinessReported = '';
  let autoplayBlocked = false;
  let playerWaiting = false;
  let playbackError = '';
  let closed = false;
  let reconnectTimer = null;
  let reconnectAttempts = 0;
  let clockTimer = null;
  let lastPingId = 0;
  let refreshAfterClock = false;
  let frameHandle;
  const pendingPings = new Map();
  const pendingCommands = new Map();

  function rejectPendingCommands(message) {
    for (const entry of pendingCommands.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(message));
    }
    pendingCommands.clear();
  }

  let video = surface.videoElement;
  let videoAdapter = createVideoElementAdapter(video);
  let cachedUbu = null;
  let cachedUbuAdapter = null;

  const playerAdapter = {
    hasFrameEvidence: true,
    bufferModel: 'ranges',
    supportsRateSync: true,
    _active() {
      const ubu = surface.ubuplayer();
      if (!ubu) {
        cachedUbu = cachedUbuAdapter = null;
        if (video !== surface.videoElement) {
          video = surface.videoElement;
          videoAdapter = createVideoElementAdapter(video);
        }
        return videoAdapter;
      }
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

  let playerDocument;
  let playerVisible = true;
  function visibilityState() {
    return playerDocument?.visibilityState || 'visible';
  }

  // Keep sampling visible PiP playback when the room tab is in the background.
  function observePlayerVisibility() {
    if (closed) return;
    const doc = surface.stageElement?.()?.ownerDocument || globalThis.document;
    if (doc === playerDocument) return;
    playerDocument?.removeEventListener?.('visibilitychange', onVisibilityChange);
    playerDocument = doc;
    playerDocument?.addEventListener?.('visibilitychange', onVisibilityChange);
    onVisibilityChange();
  }

  function contextKey(value = state) {
    return value && [
      roomId,
      value.mediaVersion,
      value.streamVersion,
      value.epoch,
      value.revision,
      value.startAt,
      value.pauseAt,
    ].join(':');
  }

  function stopFrameSampling(reason) {
    if (frameHandle !== undefined) {
      surface.cancelFrame?.(frameHandle);
      frameHandle = undefined;
    }
    if (reason === 'reset') presentation.reset();
    else if (reason) presentation.interrupt(reason);
  }

  function scheduleFrameSample() {
    if (
      closed ||
      frameHandle !== undefined ||
      !state?.media ||
      state.state?.paused ||
      playerAdapter.paused() ||
      visibilityState() !== 'visible' ||
      !surface.supportsFrameCallback?.()
    ) return;
    frameHandle = surface.requestFrame((at, metadata) => {
      frameHandle = undefined;
      if (closed || !state?.media) return;
      // A compositor sample has a real media time but no display deadline.
      // Use position-based sync until native presentation timing returns.
      if (metadata?.sampled) {
        presentation.interrupt('display-time-unavailable');
        scheduleFrameSample();
        return;
      }
      const displayAt = Number.isFinite(metadata?.expectedDisplayTime) ? metadata.expectedDisplayTime : at;
      const t = clock.read(displayAt);
      const target = t.valid ? Timing.target(state, t.serverTime) : undefined;
      presentation.frame(at, metadata, {
        target,
        context: contextKey(),
        clockRevision: t.clockRevision,
      });
      scheduleFrameSample();
    });
  }

  function expectedPosition() {
    if (!state?.media) return undefined;
    const t = clock.read();
    return Timing.target(state, t.valid ? t.serverTime : undefined);
  }

  function send(msg) {
    if (ws?.readyState === WebSocketImpl.OPEN) ws.send(JSON.stringify(msg));
  }

  function isAlignedForReady() {
    if (playerAdapter.readyState() < 2 || playerAdapter.seeking()) return false;
    // A moving room's last snapshot is not a target until our clock is usable.
    // Timing.target still returns the exact position for a paused room.
    const target = expectedPosition();
    if (!Number.isFinite(target)) return false;
    const { ceiling } = Timing.nearEndBounds(Number(state?.state?.duration) || 0, playerAdapter.duration());
    const readyTarget = Math.max(0, Math.min(target, ceiling));
    const band = readyTarget === 0 ? 0.35 : 0.65;
    return Math.abs(playerAdapter.currentTime() - readyTarget) <= band;
  }

  const connected = () => joined && ws?.readyState === WebSocketImpl.OPEN;
  const mediaReady = () => Boolean(state?.media && mediaLoadedVersion === state.mediaVersion && !playbackError);

  function reportAvailability() {
    if (!connected() || !state?.media) return;
    const { mediaVersion } = state;
    // A new source still preparing has no verdict. A confirmed spectator
    // stays unavailable even when the denial arrived between connections.
    if (unavailableVersion === mediaVersion || mediaReady()) {
      send({ type: 'stream', mediaVersion, available: unavailableVersion !== mediaVersion });
    }
  }

  function clearEndReport() {
    endReport?.lookup?.abort();
    endReport = null;
  }

  function notifyEnded() {
    if (!connected() || endReport || !mediaReady() || state.state.paused || !playerAdapter.ended()) return;
    const { media, mediaVersion, readinessVersion, queueSummary } = state;
    endReport = { mediaVersion, readinessVersion, queueRevision: queueSummary?.queueRevision };
    send({ type: 'ended', mediaVersion, readinessVersion });
    if (lookupNextEpisode && !state.hasNext && media.type === 'episode') void offerNextEpisode(endReport, media);
  }

  async function offerNextEpisode(report, media) {
    // Completion unloads the decoder immediately. Let this lookup outlive
    // that reset, but never a replay, another queue edit or leaving the room.
    report.lookup = new AbortController();
    const timeout = setTimeout(() => report.lookup.abort(), 1500);
    try {
      const nextEpisode = await lookupNextEpisode(media, report.lookup.signal);
      if (!nextEpisode || endReport !== report || report.lookup.signal.aborted || !connected()) return;
      send({ type: 'nextEpisode', mediaVersion: report.mediaVersion, queueRevision: report.queueRevision, nextEpisode });
    } catch {
      // An optional suggestion cannot block completion.
    } finally {
      clearTimeout(timeout);
    }
  }

  function reportReadiness() {
    if (!connected() || !mediaReady() || !state.readinessVersion) return Promise.resolve();
    const key = `${state.mediaVersion}:${state.readinessVersion}`;
    if (lastReadinessReported === key) return Promise.resolve();
    if (!isAlignedForReady()) return Promise.resolve();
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
    // Reconnecting keeps the decoder warm, but its previous room snapshot
    // must not drive a seek or play before the new socket has joined.
    mediaReady: () => connected() && mediaReady(),
    expected: expectedPosition,
    decodedFrames: () => surface.playbackQuality?.()?.totalVideoFrames || 0,
    streamKind: () => watchPlayer.getMode?.() || (surface.isUbuPlayer?.() ? 'ubuplayer' : 'default'),
    unlockLocal: async () => { watchPlayer.unlockAudio?.(); },
    reportReadiness,
    // The app already updates the timeline on its own timer and controls on state changes.
    render: () => {},
    checkFrames: scheduleFrameSample,
    sample: () => {},
    error: msg => {
      if (closed) return;
      playbackError = msg;
      onError?.(msg);
    },
    playing: (version, blocked) => {
      if (closed) return;
      autoplayBlocked = Boolean(blocked);
      if (version) readyVersion = version;
      if (!autoplayBlocked) scheduleFrameSample();
      onAutoplayBlocked?.(autoplayBlocked);
    },
    visibility: visibilityState,
    online: () => globalThis.navigator?.onLine !== false,
    repeat: (fn, ms) => setInterval(fn, ms),
    cancelRepeat: id => clearInterval(id),
  });

  const events = ['playing', 'pause', 'waiting', 'seeking', 'seeked', 'canplay', 'timeupdate'];
  const cleanups = events.map(ev => {
    const listener = () => {
      if (ev === 'timeupdate') {
        if (state?.media && mediaLoadedVersion === state.mediaVersion && !lastReadinessReported) {
          void reportReadiness();
        }
        return;
      }
      if (ev === 'waiting') { playerWaiting = true; stopFrameSampling('waiting'); }
      if (ev === 'pause') stopFrameSampling('pause');
      if (ev === 'seeking') stopFrameSampling('seek');
      if (ev === 'playing' || ev === 'canplay' || ev === 'seeked') playerWaiting = false;
      if (ev === 'playing') scheduleFrameSample();
      sync.event(ev);
      if (ev === 'canplay' || ev === 'seeked' || ev === 'playing') {
        void sync.synchronize().then(() => reportReadiness());
      }
    };
    surface.addEventListener?.(ev, listener);
    return () => surface.removeEventListener?.(ev, listener);
  });

  function close(reason = 'Left room.') {
    if (closed) return;
    closed = true;
    clearEndReport();
    clearTimeout(reconnectTimer);
    clearInterval(clockTimer);
    stopFrameSampling('reset');
    playerDocument?.removeEventListener?.('visibilitychange', onVisibilityChange);
    globalThis.window?.removeEventListener?.('online', onOnline);
    for (const remove of cleanups) remove();
    rejectPendingCommands(reason);
    sync.close();
    const socket = ws;
    ws = null;
    state = null;
    try { socket?.close(1000, 'Leave'); } catch {}
  }

  function command(action, args) {
    const t = clock.read();
    const now = t.valid ? t.serverTime : state.serverNow + performance.now() - receivedAt;
    return { type: 'command', action, args, epoch: state.epoch, mediaVersion: state.mediaVersion, expiresAt: Math.round(now + 2500) };
  }

  function latestRttMs() {
    const rtt = clock.read().networkRttMs;
    return Number.isFinite(rtt) && rtt >= 0 ? Math.round(rtt) : undefined;
  }

  function pingClock() {
    if (!ws || ws.readyState !== WebSocketImpl.OPEN) return;
    const req = clock.begin();
    const id = Math.max(lastPingId + 1, Math.round(req.sent * 1000));
    lastPingId = id;
    while (pendingPings.size >= MAX_PENDING_PINGS) {
      pendingPings.delete(pendingPings.keys().next().value);
    }
    pendingPings.set(id, req);
    const rttMs = latestRttMs();
    send({ type: 'clock', clientSentAt: id, ...(rttMs !== undefined ? { rttMs } : {}) });
  }

  function wsEndpoint() {
    if (origin) {
      const u = new URL(origin);
      const proto = u.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${proto}//${u.host}/api/rooms/${encodeURIComponent(roomId)}/ws`;
    }
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${location.host}/api/rooms/${encodeURIComponent(roomId)}/ws`;
  }

  function connect() {
    if (closed) return;
    if (ws && (ws.readyState === WebSocketImpl.OPEN || ws.readyState === WebSocketImpl.CONNECTING)) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    const socket = new WebSocketImpl(wsEndpoint());
    joined = false;
    refreshAfterClock = true;
    ws = socket;
    onConnection?.('connecting');
    socket.addEventListener('open', () => {
      if (ws !== socket) return;
      reconnectAttempts = 0;
      onConnection?.('connected');
      send({
        type: 'join',
        viewerSecret,
        viewerId,
        displayName,
        guest,
        ...(getContributing?.() ? { contributing: true } : {}),
      });
      pingClock();
      for (const delay of [250, 500]) setTimeout(() => { if (ws === socket) pingClock(); }, delay);
      clearInterval(clockTimer);
      clockTimer = setInterval(pingClock, 4000);
    });
    socket.addEventListener('message', ev => {
      if (ws !== socket) return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'file.signal' || msg.type === 'file.revoked') { onDirect?.(msg); return; }
      if (msg.type === 'ping') {
        onHeartbeat?.();
        const rttMs = latestRttMs();
        send({ type: 'pong', t: msg.t, ...(rttMs !== undefined ? { rttMs } : {}) });
        return;
      }
      if (msg.type === 'clock') {
        const req = pendingPings.get(msg.clientSentAt);
        pendingPings.delete(msg.clientSentAt);
        if (!req || !clock.add(req, msg)) return;
        if (refreshAfterClock && clock.read().valid) {
          refreshAfterClock = false;
          if (playerVisible && connected()) void sync.synchronize().then(reportReadiness);
        }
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
      if (msg.type === 'kicked' || msg.type === 'unavailable') {
        const reason = msg.type === 'kicked' ? 'You were removed from the room.' : 'Room not found or expired. Check the code or ask for a new link.';
        close(reason);
        (onExit || onError)?.(reason, msg.type);
        return;
      }
      if (msg.type === 'state') {
        if (!msg.you) {
          try { socket.close(4002, 'Not in room'); } catch {}
          return;
        }
        const prevMediaVersion = state?.mediaVersion;
        const prevReadiness = state?.readinessVersion;
        const rejoined = !joined && prevMediaVersion === msg.mediaVersion;
        const resumed = state?.state?.paused && !msg.state.paused;
        // Joining clears the server's Ready flag even if this tab kept its
        // decoder running. Wait for this socket's snapshot to check alignment.
        joined = true;
        sync.transition(msg);
        state = msg;
        receivedAt = performance.now();
        if (endReport) {
          const same = msg.mediaVersion === endReport.mediaVersion && msg.readinessVersion === endReport.readinessVersion &&
            !msg.state.paused;
          const completed = !msg.media && msg.ending?.state === 'finished' &&
            msg.queueSummary?.queueRevision === endReport.queueRevision + 1;
          if (!same && !completed) clearEndReport();
          else if (same && msg.queueSummary?.queueRevision !== endReport.queueRevision) endReport.lookup?.abort();
        }
        if (prevReadiness && prevReadiness !== msg.readinessVersion) {
          lastReadinessReported = '';
          readyVersion = null;
          sync.sharedSeek();
        }
        onState?.(state);
        if (prevMediaVersion !== msg.mediaVersion) {
          mediaLoadedVersion = unavailableVersion = null;
          readyVersion = null;
          lastReadinessReported = '';
          playbackError = '';
          playerWaiting = autoplayBlocked = false;
          stopFrameSampling('reset');
          sync.reset();
          onMediaChange?.(msg.media, msg.mediaVersion);
        } else {
          if (rejoined) reportAvailability();
          // An end event during a disconnect or pause can still be current.
          // Never replay one from before a shared seek or on a new title.
          if ((rejoined || resumed) && prevReadiness === msg.readinessVersion &&
              mediaReady() && playerAdapter.ended()) {
            // Match the shared sync hold when the container ends just before the catalog duration.
            const { duration } = Timing.nearEndBounds(msg.state.duration, playerAdapter.duration());
            if (duration > 0 && playerAdapter.currentTime() >= duration - 0.5 &&
                msg.state.position >= duration - 0.5) notifyEnded();
          }
          void sync.synchronize().then(reportReadiness);
        }
      }
    });
    socket.addEventListener('close', () => {
      if (ws !== socket) return;
      ws = null;
      disconnected('Connection lost.');
      if (!closed) {
        const baseDelay = Math.min(15_000, 1000 * (2 ** Math.min(4, reconnectAttempts++)));
        const jitter = Math.round(Math.random() * 400);
        reconnectTimer = setTimeout(connect, baseDelay + jitter);
      }
    });
  }

  function disconnected(reason) {
    joined = false;
    clearEndReport();
    clearInterval(clockTimer);
    pendingPings.clear();
    rejectPendingCommands(reason);
    lastReadinessReported = '';
    readyVersion = null;
    sync.event('offline');
    onConnection?.('disconnected');
  }

  function reconnect() {
    if (closed) return;
    reconnectAttempts = 0;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (ws) {
      const stale = ws;
      ws = null;
      disconnected('Reconnecting.');
      try { stale.close(4000, 'Reconnect'); } catch {}
    }
    connect();
  }

  function onVisibilityChange() {
    const visible = visibilityState() === 'visible';
    if (closed || visible === playerVisible) return;
    playerVisible = visible;
    sync.event('visibilitychange');
    if (!visible) {
      stopFrameSampling();
      return;
    }
    scheduleFrameSample();
    if (ws?.readyState === WebSocketImpl.OPEN) {
      // Discard replies queued while suspended. Catch up now if possible,
      // then recheck once with the first accepted foreground measurement.
      pendingPings.clear();
      refreshAfterClock = true;
      pingClock();
      if (connected() && Number.isFinite(expectedPosition())) void sync.synchronize().then(reportReadiness);
    } else onOnline();
  }

  function onOnline() {
    if (!ws || ws.readyState === WebSocketImpl.CLOSED) reconnect();
  }

  observePlayerVisibility();
  globalThis.window?.addEventListener?.('online', onOnline);
  connect();

  return {
    getState: () => state,
    observePlayerVisibility,
    mediaReady,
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
      if (!state || state.mediaVersion !== version) return;
      if (mediaLoadedVersion === version) {
        // A prepared decoder replaced the previous one without a room reload.
        stopFrameSampling('reset');
        playerWaiting = false;
        scheduleFrameSample();
        void sync.synchronize().then(() => reportReadiness());
        return;
      }
      mediaLoadedVersion = version;
      unavailableVersion = null;
      playbackError = '';
      reportAvailability();
      void sync.synchronize().then(() => reportReadiness());
    },
    markStreamUnavailable(msg = '') {
      if (!state?.media) return;
      clearEndReport();
      playbackError = msg;
      if (connected() && mediaLoadedVersion === state.mediaVersion) {
        send({ type: 'ready', mediaVersion: state.mediaVersion, readinessVersion: state.readinessVersion, ready: false });
      }
      mediaLoadedVersion = readyVersion = null;
      unavailableVersion = state.mediaVersion;
      lastReadinessReported = '';
      reportAvailability();
      if (msg) onError?.(msg);
    },
    notifyEnded,
    async resumeFromGesture() {
      watchPlayer.unlockAudio?.();
      autoplayBlocked = false;
      onAutoplayBlocked?.(false);
      await sync.synchronize();
    },
    sendCommand(action, args = {}) {
      if (!state) return;
      send(command(action, args));
    },
    requestCommand(action, args = {}, { timeoutMs = 15000 } = {}) {
      if (!state || !ws || ws.readyState !== WebSocketImpl.OPEN) {
        return Promise.reject(new Error('Not connected to room.'));
      }
      const reqId = crypto.randomUUID().slice(0, 12);
      const payload = { ...command(action, args), reqId };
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
    close,
  };
}
