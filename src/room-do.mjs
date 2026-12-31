import {
  ENDING_COUNTDOWN_MS, endingState, historyReplayPlan, rememberQueueRemoval, findQueueRemoval,
  shuffleQueue, rememberQueueShuffle, findQueueShuffle, rememberQueueEdit, findQueueEdit,
} from '../upstream/uburoom/shared/queue-rules.mjs';
import { queueExtension, queueWrite, restoreQueue } from './queue.mjs';
import { DurableObject } from 'cloudflare:workers';
import { sanitizeDirectIceServers, validDirectSdp } from '../upstream/uburoom/shared/direct-file.mjs';
import { validOriginPublicKey } from '../upstream/uburoom/shared/direct-integrity.mjs';
import {
  Policy,
  beginReadiness,
  createRoomCoordinator,
  createRoomState,
  createServerClock,
  invalidateEpoch,
  policyAuthorize,
  snapshotReadiness,
  timelinePosition,
  validateCommandEnvelope,
} from '../upstream/uburoom/shared/sync/index.mjs';

const EMPTY_TTL_MS = 6 * 3600_000;
const HEARTBEAT_MS = 4_000;
const EOF_EARLY_MARGIN_SEC = 15;
const EOF_IMMEDIATE_MARGIN_SEC = 3;
const MAX_QUEUE = 100;
const MAX_HISTORY = 50;
const MEDIA_KEYS = [
  'guid', 'extraGuids', 'originMachineId', 'ratingKey',
  'title', 'subtitle', 'summary', 'grandparentTitle', 'parentTitle', 'index',
  'type', 'thumb', 'year', 'durationMs', 'addedBy',
];
const SECRET_RE = /(https?:\/\/|x-plex-token|token=)/i;
const ROOM_RE = /^[a-z0-9]{6,16}$/;

function safeStr(v, max = 240) {
  if (typeof v !== 'string' && typeof v !== 'number') return '';
  const s = String(v).trim().slice(0, max);
  return SECRET_RE.test(s) ? '' : s;
}

const MAX_FILE_SIZE = 64 * 1024 * 1024 * 1024;
function validFileSize(v) {
  return Number.isSafeInteger(v) && v > 0 && v <= MAX_FILE_SIZE;
}

// A file title has no provider identifiers. Only the public label and clock
// length cross the wire. Keep a stable title identity across replay.
function fileTitle(raw, addedBy) {
  const title = safeStr(raw.title, 180);
  const durationMs = raw.durationMs;
  if (!title || !Number.isInteger(durationMs) || durationMs < 1000 || durationMs > 86_400_000) return null;
  const id = crypto.randomUUID().slice(0, 12);
  return { id, fileId: id, title, durationMs, duration: durationMs / 1000, addedBy: safeStr(addedBy, 48) };
}

function sanitizeMedia(raw, addedBy) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const key of MEDIA_KEYS) {
    const v = raw[key];
    if (v == null) continue;
    if (key === 'extraGuids') out.extraGuids = Array.isArray(v) ? v.map(x => safeStr(x, 80)).filter(Boolean).slice(0, 4) : [];
    else if (['year', 'durationMs', 'index'].includes(key)) {
      const n = Number(v);
      if (Number.isFinite(n) && n >= 0) out[key] = key === 'index' ? Math.floor(n) : n;
    } else {
      const maxLen = key === 'summary' ? 240 : ['title', 'subtitle', 'grandparentTitle', 'parentTitle'].includes(key) ? 180 : 160;
      const s = safeStr(v, maxLen);
      if (s) out[key] = s;
    }
  }
  if (!out.ratingKey || !out.title || !out.durationMs || out.durationMs < 1000 || out.durationMs > 86_400_000) return null;
  out.id = crypto.randomUUID().slice(0, 12);
  out.addedBy = safeStr(addedBy || out.addedBy || 'Viewer', 48);
  out.duration = out.durationMs / 1000;
  return out;
}

function decorateQueueItem(item, extra = {}) {
  if (!item) return null;
  return {
    ...item,
    mediaId: item.ratingKey || item.fileId,
    serverId: item.originMachineId,
    ...(item.fileId ? { thumb: 'none' } : {}),
    ...extra,
  };
}

async function hashSecret(secret) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(secret)));
  return [...new Uint8Array(buf)].slice(0, 16).map(b => b.toString(16).padStart(2, '0')).join('');
}

function permissionsFor(allHosts) {
  return Policy.policy(allHosts ? { allHosts: true } : Policy.preset('host-control'));
}

export class RoomDurableObject extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.clock = createServerClock();
    this.clockEpoch = crypto.randomUUID();
    this.sockets = new Map();
    // These capabilities belong to a live socket, never to a saved viewer ID.
    this.peerIds = new WeakMap();
    this.contributing = new WeakMap();
    this.shares = new Map();
    // Optional STUN-only ICE config (disabled by default unless DIRECT_STUN_URLS is explicitly set).
    // sanitizeDirectIceServers strictly rejects TURN/relay servers and credentials.
    this.directIceServers = sanitizeDirectIceServers(env?.DIRECT_STUN_URLS);
    this.allowServerReflexive = this.directIceServers.length > 0;
    this.heartbeatTimer = null;
    this.endingTimer = null;
    this.eofTimer = null;
    this.pendingEof = null;
    this.lastPing = null;
    this.roomId = null;
    this.room = null;
    this.creatorName = 'Host';
    this.kickedUsers = new Set();
    this.allHosts = true;
    this.loaded = false;
    this.coordinator = createRoomCoordinator({
      authorize: (actor, room, action) => {
        // A handoff queues behind the election. Recheck it when the command
        // actually runs so a new host, title or intervening pause wins.
        const handoff = actor?.handoff;
        if (handoff && (room !== this.room || room.closed || room.epoch !== handoff.epoch ||
            room.revision !== handoff.revision || room.mediaVersion !== handoff.mediaVersion ||
            room.hostViewerId !== handoff.viewerId || this.livePeer(handoff.viewerId) !== actor.peerId)) {
          return { ok: false };
        }
        return policyAuthorize(actor, room, action);
      },
      now: () => this.clock.now(),
      checkpointMs: 30_000,
      extensions: queueExtension,
      onPersist: async draft => this.save(draft),
      onChange: () => {
        this.syncCountdown();
        this.broadcast();
        void this.checkExpiry();
      },
      onEffect: (room, effect) => {
        if (effect.type === 'host-elected' && effect.replay && room.media) {
          const { viewerId } = effect;
          const viewer = room.viewers.get(viewerId);
          if (!viewer || !this.livePeer(viewerId)) return;
          const { epoch, revision, mediaVersion } = room;
          // The shared authority freezes playback before changing hosts.
          // Only its explicit replay instruction can restart a playing room.
          void this.coordinator.dispatch(room, {
            type: 'command',
            actor: { ...viewer.actor, handoff: { viewerId, epoch, revision, mediaVersion } },
            command: { action: 'media.play', args: {} },
          }).then(result => {
            if (result.error?.status >= 500) this.reportSaveFailure();
          }).catch(() => this.reportSaveFailure());
        }
        if (effect.type === 'cancel-autoplay') {
          this.downgradeCountdown(room);
          this.syncCountdown();
        }
        if (effect.type === 'remove') {
          this.freezeClosedRoom(room);
          this.clearPendingEof();
          this.syncCountdown();
          if (effect.save !== false) void this.save(room);
        }
        if (effect.type === 'started' || effect.type === 'save' || effect.type === 'checkpoint') {
          void this.save(room);
        }
        if (effect.type === 'kicked') {
          for (const vid of effect.viewerIds || []) {
            const ws = this.sockets.get(vid);
            if (ws) {
              try { ws.send(JSON.stringify({ type: 'kicked' })); ws.close(4003, 'Removed'); } catch {}
              this.sockets.delete(vid);
            }
          }
          this.syncHeartbeat();
        }
        if (effect.type === 'viewer-removed' && effect.viewerId) {
          const ws = this.sockets.get(effect.viewerId);
          if (ws) {
            this.sockets.delete(effect.viewerId);
            try { ws.close(4002, 'Presence timed out'); } catch {}
            this.syncHeartbeat();
          }
        }
      },
    });
  }

  downgradeCountdown(room) {
    if (!room?.ending?.countdown) return;
    room.ending = {
      state: endingState({ next: room.ending.next }),
      completed: room.ending.completed,
      next: room.ending.next,
    };
  }

  freezeClosedRoom(room) {
    if (!room) return;
    const now = this.clock.now();
    room.position = timelinePosition(room, now);
    room.changedAt = now;
    room.startAt = undefined;
    room.pauseAt = undefined;
    if (room.state) room.state.paused = true;
    room.manualPaused = true;
    this.downgradeCountdown(room);
  }

  clearPendingEof() {
    if (this.eofTimer) {
      clearTimeout(this.eofTimer);
      this.eofTimer = null;
    }
    this.pendingEof = null;
  }

  async ensureLoaded() {
    if (this.loaded) return;
    const entries = await this.ctx.storage.get(['room', 'queue', 'history']);
    const saved = entries.get('room');
    const savedQueue = entries.get('queue');
    const savedHistory = entries.get('history');
    this.roomId = saved?.roomId || null;
    this.creatorName = saved?.creatorName || 'Host';
    this.kickedUsers = new Set(Array.isArray(saved?.kickedUsers) ? saved.kickedUsers : []);
    this.allHosts = saved?.allHosts ?? true;
    if (saved?.creatorId) {
      const restored = restoreQueue(saved, savedQueue, savedHistory);
      this.mountRoom(saved, restored);
      // Preserve legacy inline lists when the next checkpoint replaces the room document.
      if (saved.queue || saved.history) await this.ctx.storage.put({ queue: restored.queue, history: restored.history });
    }
    this.loaded = true;
  }

  mountRoom(saved, lists = restoreQueue(this.room || saved)) {
    this.creatorName = saved.creatorName || this.creatorName || 'Host';
    const now = this.clock.now();
    const room = createRoomState({
      roomId: saved.roomId,
      creatorId: saved.creatorId,
      creatorName: this.creatorName,
      permissions: permissionsFor(this.allHosts),
      now,
      media: saved.media || null,
    });
    Object.assign(room, lists);
    room.readinessVersion = crypto.randomUUID();
    if (saved.media && Number.isFinite(saved.position)) {
      const elapsed = !saved.paused && saved.savedAt ? Math.max(0, (Date.now() - saved.savedAt) / 1000) : 0;
      room.position = Math.max(0, Math.min(saved.media.duration || 0, saved.position + elapsed));
      if (!saved.paused) {
        room.state.paused = false;
        room.changedAt = now;
      }
    }
    if (this.room) this.coordinator.delete(this.room.roomId);
    this.room = this.coordinator.add(room);
  }

  async save(room = this.room) {
    if (!room) return;
    const metaDoc = {
      roomId: room.roomId,
      creatorId: room.creatorId,
      creatorName: this.creatorName || 'Host',
      allHosts: this.allHosts,
      kickedUsers: [...this.kickedUsers],
      media: room.media,
      paused: Boolean(room.state?.paused),
      position: timelinePosition(room, this.clock.now()),
      savedAt: Date.now(),
      autoplay: room.autoplay,
      queueRevision: room.queueRevision,
      ending: room.ending,
    };
    await this.ctx.storage.put({ room: metaDoc, ...queueWrite(room, this.room) });
  }

  async checkExpiry() {
    if (!this.room) return;
    if (this.sockets.size === 0) {
      await this.ctx.storage.setAlarm(Date.now() + EMPTY_TTL_MS);
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }

  syncHeartbeat() {
    if (this.sockets.size > 0 && !this.heartbeatTimer) {
      this.heartbeatTimer = setInterval(() => {
        if (this.sockets.size === 0) {
          this.syncHeartbeat();
          return;
        }
        const wall = Date.now();
        this.lastPing = { wall, mono: performance.now() };
        const payload = JSON.stringify({ type: 'ping', t: wall });
        for (const [viewerId, ws] of this.sockets) {
          try {
            ws.send(payload);
          } catch {
            this.sockets.delete(viewerId);
          }
        }
        if (this.sockets.size === 0) this.syncHeartbeat();
      }, HEARTBEAT_MS);
    } else if (this.sockets.size === 0 && this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
      this.lastPing = null;
    }
  }

  async changeQueue(edit) {
    const result = await this.coordinator.dispatch(this.room, { type: 'queueChange', edit });
    if (result.error) throw result.error;
  }

  syncEndingWithQueue(room) {
    const { ending } = room;
    if (!ending || !['countdown', 'upNext'].includes(ending.state)) return;
    const next = decorateQueueItem(room.queue[0], { source: 'queue' });
    if (!next) room.ending = { state: 'finished', completed: ending.completed, next: null };
    else if (ending.next?.id !== next.id) room.ending = { ...ending, next };
  }

  syncCountdown() {
    const countdown = this.room?.ending?.countdown;
    if (this.countdown === countdown) return;
    this.countdown = countdown;
    clearTimeout(this.endingTimer);
    if (!countdown) return;
    this.endingTimer = setTimeout(async () => {
      if (this.room?.closed || this.countdown !== countdown) return;
      try {
        await this.changeQueue(room => {
          if (room.ending?.countdown !== countdown) return;
          const next = room.queue.shift();
          room.queueRevision++;
          this.loadMediaInStep(room, next, next.position || 0);
        });
      } catch {
        this.reportSaveFailure();
      }
    }, Math.max(0, countdown.endsAt - this.clock.now()));
  }

  completeMediaInStep(room, endedVersion, offeredMedia) {
    if (!room.media || room.mediaVersion !== endedVersion || room.state.paused) return false;
    const pos = timelinePosition(room, this.clock.now());
    if (pos < (room.media.duration || 0) - (EOF_IMMEDIATE_MARGIN_SEC + 0.05)) return false;
    this.clearPendingEof();
    this.pushHistory(room, room.media, 'completed', room.media.duration);
    const completed = decorateQueueItem(room.history[0], { entryId: room.history[0].id });
    const nextQueued = room.queue[0] ? decorateQueueItem(room.queue[0], { source: 'queue' }) : null;
    const offered = !nextQueued ? offeredMedia : null;
    room.lastEndedVersion = room.mediaVersion;
    room.queueRevision++;
    room.ending = null;
    this.loadMediaInStep(room, null);
    const now = this.clock.now();
    const countdown = nextQueued && room.autoplay
      ? { endsAt: now + ENDING_COUNTDOWN_MS, durationMs: ENDING_COUNTDOWN_MS }
      : null;
    room.ending = {
      state: endingState({ countdown, next: nextQueued, offer: offered }),
      completed,
      next: nextQueued || decorateQueueItem(offered, { source: 'offer' }),
      ...(countdown ? { countdown } : {}),
      ...(offered ? { offerItem: offered } : {}),
    };
    return true;
  }

  armPendingEof(endedVersion, remainingUntilGateSec, offeredMedia) {
    const { readinessVersion, queueRevision } = this.room;
    if (this.pendingEof?.version === endedVersion && this.pendingEof.readinessVersion === readinessVersion) {
      if (offeredMedia && !this.pendingEof.offered) this.pendingEof.offered = offeredMedia;
      return;
    }
    this.clearPendingEof();
    const entry = { version: endedVersion, readinessVersion, queueRevision, offered: offeredMedia || null };
    this.pendingEof = entry;
    const delayMs = Math.max(25, Math.ceil(remainingUntilGateSec * 1000) + 25);
    this.eofTimer = setTimeout(() => {
      if (this.pendingEof !== entry || !this.room || this.room.closed) return;
      this.eofTimer = null;
      this.pendingEof = null;
      void this.changeQueue(room => {
        if (room.readinessVersion !== readinessVersion) return;
        this.completeMediaInStep(room, endedVersion, room.queueRevision === queueRevision ? entry.offered : null);
      }).catch(() => this.reportSaveFailure());
    }, delayMs);
  }

  reportSaveFailure() {
    for (const ws of this.sockets.values()) {
      try { ws.send(JSON.stringify({ type: 'error', message: 'Could not save the queue. Try again.' })); } catch {}
    }
  }

  async alarm() {
    if (this.sockets.size === 0) {
      this.syncHeartbeat();
      clearTimeout(this.endingTimer);
      this.clearPendingEof();
      this.countdown = undefined;
      if (this.room) this.coordinator.delete(this.room.roomId);
      this.room = null;
      this.roomId = null;
      this.kickedUsers.clear();
      this.loaded = false;
      await this.ctx.storage.deleteAll();
    }
  }

  pushHistory(room, item, outcome, position = 0) {
    if (!item) return;
    const duration = Number(item.duration) || 0;
    const clamped = outcome === 'completed'
      ? duration
      : Math.max(0, Math.min(duration || Infinity, Number(position) || 0));
    room.history.unshift({
      ...item,
      summary: undefined,
      position: clamped,
      outcome,
      endedAt: Date.now(),
    });
    if (room.history.length > MAX_HISTORY) room.history.length = MAX_HISTORY;
  }

  checkQueueRevision(expectedRevision) {
    if (
      expectedRevision !== undefined &&
      (!Number.isSafeInteger(expectedRevision) || expectedRevision !== this.room.queueRevision)
    ) {
      return 'Queue changed; refresh before editing';
    }
    return null;
  }

  loadMediaInStep(room, media, startPosition = 0, startPaused = false) {
    this.clearPendingEof();
    if (media) {
      room.ending = null;
      room.lastEndedVersion = null;
    }
    const now = this.clock.now();
    invalidateEpoch(room);
    room.media = media;
    room.mediaVersion = crypto.randomUUID();
    room.readinessVersion = crypto.randomUUID();
    const pos = Number(startPosition);
    room.position = media && Number.isFinite(pos) && pos > 0
      ? Math.max(0, Math.min(media.duration || 0, pos))
      : 0;
    room.changedAt = now;
    room.startAt = undefined;
    room.pauseAt = undefined;
    room.state.paused = true;
    room.state.seekable = Boolean(media);
    room.manualPaused = startPaused;
    room.bufferingViewerId = undefined;
    room.initialGate = Boolean(media);
    room.initialViewers = new Set(room.viewers.keys());
    for (const v of room.viewers.values()) v.ready = false;
    if (media) beginReadiness(room, now);
    room.lastActivity = now;
  }

  livePeer(viewerId) {
    const socket = this.sockets.get(viewerId);
    const viewer = this.room?.viewers.get(viewerId);
    if (!socket || !viewer || viewer.connected === false || socket.readyState !== 1) return;
    const id = this.peerIds.get(socket);
    if (viewer.actor?.peerId === id) return id;
  }

  isContributing(viewerId) {
    const socket = this.sockets.get(viewerId);
    if (!socket || !this.livePeer(viewerId)) return false;
    return Boolean(this.contributing.get(socket));
  }

  livePeerCount() {
    let n = 0;
    for (const viewerId of this.sockets.keys()) {
      if (this.livePeer(viewerId)) n++;
    }
    return n;
  }

  eligibleShareFileIds() {
    const ids = new Set();
    if (!this.room || this.room.closed) return ids;
    if (this.room.media?.fileId) ids.add(this.room.media.fileId);
    if (this.room.ending?.completed?.fileId) ids.add(this.room.ending.completed.fileId);
    for (const item of this.room.queue || []) {
      if (item?.fileId) ids.add(item.fileId);
    }
    return ids;
  }

  pruneShares() {
    if (!this.room || this.room.closed) {
      this.shares.clear();
      return;
    }
    const eligible = this.eligibleShareFileIds();
    const hasLiveViewers = this.livePeerCount() > 0;
    for (const [fileId, share] of [...this.shares.entries()]) {
      if (!eligible.has(fileId)) {
        this.shares.delete(fileId);
        continue;
      }
      const owner = this.room.viewers.get(share.viewerId);
      const originUserId = share.originUserId || owner?.userId || '';
      if (
        (originUserId && this.kickedUsers.has(originUserId)) ||
        (originUserId && !Policy.allowed(this.room, originUserId, 'chooseMedia'))
      ) {
        this.shares.delete(fileId);
        continue;
      }
      const ownerLive = Boolean(owner && share.source && this.livePeer(share.viewerId) === share.source);
      if (ownerLive) {
        if (owner.name) share.originName = owner.name;
        continue;
      }
      // Original sender disconnected: never retain a stale socket peerId.
      share.source = '';
      // Verified room-scoped swarm grants (with originKey) survive unexpected origin
      // departure while authorized viewers remain in the room. Unverified direct-only
      // shares cannot redistribute and end immediately when the origin departs.
      if (!share.originKey || !hasLiveViewers) {
        this.shares.delete(fileId);
      }
    }
  }

  shareDescriptor(share) {
    if (!share) return null;
    const owner = share.source ? this.room?.viewers.get(share.viewerId) : null;
    return {
      id: share.id,
      fileId: share.fileId,
      source: share.source || '',
      sourceName: owner?.name || share.originName || 'Viewer',
      originOnline: Boolean(share.source),
      ...(share.originKey ? { originKey: share.originKey, swarm: true } : {}),
      ...(share.size ? { size: share.size } : {}),
    };
  }

  activeShare() {
    this.pruneShares();
    // End and replay both change mediaVersion. Only the same file keeps consent.
    const item = this.room?.media ?? this.room?.ending?.completed;
    return item?.fileId ? this.shares.get(item.fileId) || null : null;
  }

  shareById(shareId) {
    if (typeof shareId !== 'string' || !shareId) return null;
    this.pruneShares();
    for (const share of this.shares.values()) {
      if (share.id === shareId) return share;
    }
    return null;
  }

  broadcastRevoked(share) {
    const payload = JSON.stringify({ type: 'file.revoked', shareId: share.id, fileId: share.fileId });
    for (const ws of this.sockets.values()) {
      try { ws.send(payload); } catch {}
    }
  }

  forwardSignal(from, args) {
    const share = this.shareById(args.shareId);
    if (!share || !from || from === args.to ||
        typeof args.pair !== 'string' || !/^[a-f0-9-]{36}$/.test(args.pair)) return false;
    if (share.originKey) {
      // Verified swarm share: any two live authorized peers in THIS room may signal.
      if (args.kind !== 'close' &&
          (!['offer', 'answer'].includes(args.kind) ||
            !validDirectSdp(args.sdp, { allowServerReflexive: this.allowServerReflexive }))) {
        return false;
      }
    } else {
      // Legacy unverified direct-only share: signaling is strictly between origin and a receiver.
      const sending = from === share.source;
      if (!sending && args.to !== share.source) return false;
      if (args.kind !== 'close' &&
          (args.kind !== (sending ? 'answer' : 'offer') ||
            !validDirectSdp(args.sdp, { allowServerReflexive: this.allowServerReflexive }))) {
        return false;
      }
    }
    for (const [viewerId, socket] of this.sockets) {
      if (!args.to || this.livePeer(viewerId) !== args.to) continue;
      // Never forward an arbitrary payload or a caller-supplied sender identity.
      socket.send(JSON.stringify({
        type: 'file.signal', from, shareId: share.id, pair: args.pair, kind: args.kind,
        ...(args.kind !== 'close' ? { sdp: args.sdp } : {}),
      }));
      return true;
    }
    return false;
  }

  snapshotFor(viewerId) {
    const room = this.room;
    if (!room) return null;
    const now = this.clock.now();
    const viewer = room.viewers.get(viewerId);
    const uid = viewer?.userId;
    const role = uid ? Policy.role(room, uid) : 'viewer';
    const { waitingForReady, readiness } = snapshotReadiness(room);
    const position = timelinePosition(room, now);
    const share = this.activeShare();
    const directShares = [...this.shares.values()].map(s => this.shareDescriptor(s));
    const currentDecorated = room.media ? decorateQueueItem(room.media, { position }) : null;
    const nextDecorated = room.queue[0] ? decorateQueueItem(room.queue[0], { rank: 0, position: room.queue[0].position || 0 }) : null;
    const lastHistoryDecorated = room.history[0] ? decorateQueueItem(room.history[0]) : null;
    return {
      type: 'state',
      roomId: room.roomId,
      epoch: room.epoch,
      revision: room.revision,
      serverNow: now,
      clockEpoch: this.clockEpoch,
      media: room.media,
      mediaVersion: room.mediaVersion,
      direct: share ? this.shareDescriptor(share) : null,
      directShares,
      directIce: {
        mode: this.allowServerReflexive ? 'stun' : 'host-only',
        iceServers: this.directIceServers,
      },
      readinessVersion: room.readinessVersion,
      startAt: room.startAt,
      pauseAt: room.pauseAt,
      beforeStart: Boolean(room.initialGate && room.manualPaused && position === 0 && !room.bufferingViewerId),
      waitingForReady,
      readiness,
      allHosts: this.allHosts,
      autoplay: { enabled: room.autoplay },
      hasNext: room.queue.length > 0,
      ending: room.ending
        ? {
            state: room.ending.state,
            completed: room.ending.completed || null,
            next: room.ending.next || null,
            ...(room.ending.countdown ? { countdown: room.ending.countdown } : {}),
          }
        : null,
      queueSummary: {
        queueLength: room.queue.length,
        historyLength: room.history.length,
        pendingCount: room.queue.length,
        historyCount: room.history.length,
        queueRevision: room.queueRevision,
        autoplay: room.autoplay,
        current: currentDecorated,
        next: nextDecorated,
        lastHistory: lastHistoryDecorated,
      },
      state: {
        paused: room.state.paused,
        position,
        duration: room.media?.duration || 0,
      },
      you: uid ? {
        viewerId,
        peerId: this.livePeer(viewerId),
        userId: uid,
        role,
        canPlayback: Policy.allowed(room, uid, 'playPause'),
        canQueue: Policy.allowed(room, uid, 'addQueue'),
        canEditQueue: Policy.allowed(room, uid, 'editQueue'),
        canChooseMedia: Policy.allowed(room, uid, 'chooseMedia'),
        canAutoplay: Policy.allowed(room, uid, 'autoplay'),
        isCreator: uid === room.creatorId,
        contributing: this.isContributing(viewerId),
      } : null,
      viewers: [...room.viewers.values()].map(v => ({
        viewerId: v.viewerId,
        peerId: this.livePeer(v.viewerId),
        userId: v.userId,
        name: v.name,
        guest: Boolean(v.actor?.guest),
        role: Policy.role(room, v.userId),
        ready: Boolean(v.ready && v.version === room.mediaVersion),
        spectating: Boolean(room.media && (v.readinessBypassedVersion === room.mediaVersion ||
          (!room.media.fileId && v.actor?.guest))),
        connected: v.connected !== false,
        contributing: this.isContributing(v.viewerId),
      })),
    };
  }

  broadcast() {
    if (!this.room) return;
    for (const [viewerId, ws] of this.sockets) {
      if (!this.room.viewers.has(viewerId)) continue;
      const snap = this.snapshotFor(viewerId);
      if (!snap) continue;
      try { ws.send(JSON.stringify(snap)); } catch {}
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/init') {
      const { roomId } = await request.json();
      await this.ensureLoaded();
      const existing = await this.ctx.storage.get('room');
      if (this.room || existing?.creatorId || existing?.reservedAt || this.sockets.size > 0) {
        return new Response('Room exists', { status: 409 });
      }
      await this.ctx.storage.put('room', {
        roomId,
        reservedAt: Date.now(),
        allHosts: this.allHosts,
        kickedUsers: [...this.kickedUsers],
      });
      this.roomId = roomId;
      await this.ctx.storage.setAlarm(Date.now() + EMPTY_TTL_MS);
      return Response.json({ ok: true });
    }
    if (request.method === 'GET' && url.pathname === '/preview') {
      const roomId = (url.searchParams.get('roomId') || '').toLowerCase();
      await this.ensureLoaded();
      if (!ROOM_RE.test(roomId) || !this.roomId || this.roomId !== roomId) {
        return Response.json({ exists: false }, { status: 404 });
      }
      const media = this.room?.media || null;
      const title = media
        ? (media.grandparentTitle ? `${media.grandparentTitle} · ${media.title}` : media.title)
        : null;
      // A disconnected viewer can remain on the roster during the reconnect grace period.
      const viewerCount = this.livePeerCount();
      const share = media?.fileId ? this.activeShare() : null;
      const owner = share?.source ? this.room?.viewers.get(share.viewerId) : null;
      const shared = share
        ? {
            ...(share.size ? { size: share.size } : {}),
            by: owner?.name || share.originName || 'Viewer',
            ...(share.originKey ? { swarm: true } : {}),
          }
        : undefined;
      const file = media?.fileId ? { fileId: media.fileId, duration: media.duration, ...(shared ? { shared } : {}) } : undefined;
      return Response.json({ exists: true, title, viewerCount, file });
    }
    const roomId = url.searchParams.get('roomId');
    await this.ensureLoaded();
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    let session = null;
    let dropped = false;
    let joining = false;
    let signalWindow = 0, signals = 0;
    const rtts = [];
    const recordRtt = ms => {
      if (!Number.isFinite(ms) || ms < 0 || ms > 3000) return undefined;
      const mono = performance.now();
      while (rtts.length && mono - rtts[0].at > 30_000) rtts.shift();
      rtts.push({ at: mono, ms });
      if (rtts.length > 8) rtts.shift();
      return rtts;
    };
    const joinTimer = setTimeout(() => {
      if (!session && !dropped) try { server.close(4001, 'Join timeout'); } catch {}
    }, 10_000);

    server.addEventListener('message', async event => {
      let msg;
      try {
      try { msg = JSON.parse(event.data); } catch { return; }
      if (!msg || typeof msg !== 'object') return;

      if (session && this.sockets.get(session.viewerId) !== server) return;
      if (msg.type === 'pong') {
        if (session && this.room) {
          if (!this.room.viewers.has(session.viewerId)) {
            try { server.close(4002, 'Presence timed out'); } catch {}
            return;
          }
          const observedMs = this.lastPing && msg.t === this.lastPing.wall
            ? Math.max(0, performance.now() - this.lastPing.mono)
            : Number(msg.rttMs);
          const samples = recordRtt(observedMs);
          this.coordinator.run(this.room, {
            type: 'touch',
            viewerId: session.viewerId,
            ...(samples ? { rtts: samples } : {}),
          });
        }
        return;
      }

      if (msg.type === 'clock') {
        const serverReceivedAt = this.clock.now();
        if (session && this.room) {
          if (!this.room.viewers.has(session.viewerId)) {
            try { server.close(4002, 'Presence timed out'); } catch {}
            return;
          }
          const samples = recordRtt(Number(msg.rttMs));
          this.coordinator.run(this.room, {
            type: 'touch',
            viewerId: session.viewerId,
            ...(samples ? { rtts: samples } : {}),
          });
        }
        const serverSentAt = this.clock.now();
        try {
          server.send(JSON.stringify({
            type: 'clock',
            clientSentAt: msg.clientSentAt,
            serverReceivedAt,
            serverSentAt,
            serverProcessingMs: Math.max(0, serverSentAt - serverReceivedAt),
            clockEpoch: this.clockEpoch,
          }));
        } catch {}
        return;
      }

      if (msg.type === 'join') {
        const secret = safeStr(msg.viewerSecret, 128);
        if (!secret || secret.length < 8) {
          server.send(JSON.stringify({ type: 'error', message: 'Invalid viewer identity.' }));
          return;
        }
        if (joining || session) return;
        joining = true;
        const userId = await hashSecret(secret);
        if (dropped) return;
        // Only /init reserves a code. An old link must never create a new room.
        if (!this.roomId || this.roomId !== roomId) {
          clearTimeout(joinTimer);
          server.send(JSON.stringify({ type: 'unavailable' }));
          server.close(4004, 'Room unavailable');
          return;
        }
        if (this.kickedUsers.has(userId)) {
          try { server.send(JSON.stringify({ type: 'kicked' })); server.close(4003, 'Removed'); } catch {}
          return;
        }
        const name = safeStr(msg.displayName, 40) || 'Viewer';
        const viewerId = safeStr(msg.viewerId, 64) || crypto.randomUUID();
        if (!this.room || this.room.closed) {
          const hasCreator = Boolean(this.room?.creatorId);
          this.mountRoom({
            roomId: this.roomId,
            creatorId: hasCreator ? this.room.creatorId : userId,
            creatorName: hasCreator ? (this.creatorName || 'Host') : name,
            media: this.room?.media || null,
            paused: true,
            position: this.room ? timelinePosition(this.room, this.clock.now()) : 0,
          });
        }
        // Guest styling is self-reported. Room permissions still use the viewer identity.
        const peerId = crypto.randomUUID();
        this.peerIds.set(server, peerId);
        // Contribution consent is bound strictly to this live socket and never carried
        // silently from an earlier connection without explicit opt-in.
        this.contributing.set(server, msg.contributing === true);
        const actor = { userId, name, guest: msg.guest === true, peerId };
        const res = await this.coordinator.dispatch(this.room, { type: 'join', viewerId, actor });
        if (res?.error) {
          joining = false;
          server.send(JSON.stringify({ type: 'error', message: res.error.message }));
          return;
        }
        const prev = this.sockets.get(viewerId);
        if (dropped) {
          if (!prev) void this.coordinator.dispatch(this.room, { type: 'disconnect', viewerId, planned: false });
          return;
        }
        clearTimeout(joinTimer);
        session = { viewerId, actor };
        this.sockets.set(viewerId, server);
        if (prev) try { prev.close(4000, 'Replaced'); } catch {}
        this.syncHeartbeat();
        await this.coordinator.step(this.room, r => {
          const v = r.viewers.get(viewerId);
          if (v) v.ready = false;
        }, { quiet: true });
        await this.save();
        if (dropped) return;
        await this.ctx.storage.deleteAlarm();
        this.broadcast();
        return;
      }

      if (!session || !this.room) return;
      const { viewerId, actor } = session;
      if (!this.room.viewers.has(viewerId)) {
        if (msg.type === 'command' && msg.reqId) {
          const reqId = safeStr(msg.reqId, 64);
          if (reqId) {
            try { server.send(JSON.stringify({ type: 'ack', reqId, ok: false, status: 409, message: 'Reconnecting to room…' })); } catch {}
          }
        }
        try { server.close(4002, 'Presence timed out'); } catch {}
        return;
      }
      const touch = { type: 'touch', viewerId };
      if (msg.type !== 'command') {
        await this.coordinator.dispatch(this.room, touch);
        if (this.sockets.get(viewerId) !== server || !this.room) return;
      }

      if (msg.type === 'ready') {
        if (msg.mediaVersion !== this.room.mediaVersion || msg.readinessVersion !== this.room.readinessVersion) return;
        // A slow seek can finish after the wait expired. Clearing the flag alone is
        // undone by the passed deadline, so reopen the wait once nobody else is loading.
        if (msg.ready && this.room.initialGate && this.room.readinessTimedOut && !this.room.manualPaused &&
            [...this.room.initialViewers].every(id => {
              const viewer = this.room.viewers.get(id);
              return id === viewerId || !viewer || (viewer.ready && viewer.version === this.room.mediaVersion);
            })) {
          await this.coordinator.step(this.room, r => { beginReadiness(r); }, { quiet: true });
        }
        await this.coordinator.dispatch(this.room, {
          type: 'ready',
          actor,
          viewerId,
          mediaVersion: msg.mediaVersion,
          readinessVersion: msg.readinessVersion,
          ready: Boolean(msg.ready),
          blocker: msg.blocker,
        });
        return;
      }

      if (msg.type === 'stream') {
        if (msg.mediaVersion !== this.room.mediaVersion) return;
        await this.coordinator.dispatch(this.room, { type: 'stream', viewerId, available: Boolean(msg.available) });
        return;
      }

      if (msg.type === 'ended' || msg.type === 'nextEpisode') {
        const lateOffer = msg.type === 'nextEpisode';
        const offered = msg.nextEpisode ? sanitizeMedia(msg.nextEpisode, actor.name) : null;
        if (lateOffer && (!offered || !Number.isSafeInteger(msg.queueRevision))) return;
        await this.changeQueue(room => {
          if (
            !room.media &&
            !room.queue.length &&
            room.ending?.state === 'finished' &&
            msg.mediaVersion &&
            msg.mediaVersion === room.lastEndedVersion &&
            (!lateOffer || room.queueRevision === msg.queueRevision + 1) &&
            offered
          ) {
            room.ending = {
              state: 'offer',
              completed: room.ending.completed,
              next: decorateQueueItem(offered, { source: 'offer' }),
              offerItem: offered,
            };
            room.revision++;
            return;
          }
          if (!room.media || room.mediaVersion !== msg.mediaVersion || room.state.paused) return;
          if (lateOffer) {
            // A lookup can finish before the early-EOF timer. It can enrich
            // the pending result, but can never initiate a completion.
            const pending = this.pendingEof;
            if (pending?.version === msg.mediaVersion && pending.queueRevision === msg.queueRevision &&
                pending.readinessVersion === room.readinessVersion && !pending.offered) pending.offered = offered;
            return;
          }
          if (msg.readinessVersion && msg.readinessVersion !== room.readinessVersion) return;
          const dur = room.media.duration || 0;
          const pos = timelinePosition(room, this.clock.now());
          if (pos >= dur - EOF_IMMEDIATE_MARGIN_SEC) {
            this.completeMediaInStep(room, msg.mediaVersion, offered);
            return;
          }
          if (pos >= dur - EOF_EARLY_MARGIN_SEC) {
            this.armPendingEof(msg.mediaVersion, (dur - EOF_IMMEDIATE_MARGIN_SEC) - pos, offered);
          }
        }).catch(() => this.reportSaveFailure());
        return;
      }

      if (msg.type === 'command') {
        const action = safeStr(msg.action, 64);
        const reqId = safeStr(msg.reqId, 64);
        const replyOk = (extra = {}) => {
          if (!reqId) return;
          try { server.send(JSON.stringify({ type: 'ack', reqId, ok: true, ...extra })); } catch {}
        };
        const replyErr = (message, status = 400) => {
          if (reqId) {
            try { server.send(JSON.stringify({ type: 'ack', reqId, ok: false, status, message })); } catch {}
          } else {
            try { server.send(JSON.stringify({ type: 'error', message })); } catch {}
          }
        };
        if (!action) return;
        const args = msg.args && typeof msg.args === 'object' ? msg.args : {};
        // A busy mailbox would defer the mutation past these checks. Never replay
        // an old click across a pending commit or a change of title.
        const admission = this.coordinator.runSync(this.room, touch);
        const check = validateCommandEnvelope(msg, {
          expectedEpoch: this.room.epoch, now: this.clock.now(), maxTtlMs: 5000,
        });
        if (admission.error || !check.ok || msg.mediaVersion !== this.room.mediaVersion) {
          replyErr(admission.error?.message || 'Stale command.', 409);
          return;
        }
        if (['file.share', 'file.stop', 'file.signal', 'file.contribute'].includes(action)) {
          const from = this.livePeer(viewerId);
          if (!from || from !== actor.peerId) {
            replyErr('Direct sharing requires a live connection.', 409);
            return;
          }
          if (action === 'file.contribute') {
            this.contributing.set(server, Boolean(args.enabled));
            this.broadcast();
            replyOk({ contributing: Boolean(args.enabled) });
            return;
          }
          if (action === 'file.signal') {
            const now = Date.now();
            if (now - signalWindow > 10000) { signals = 0; signalWindow = now; }
            if (++signals > 96 || !this.forwardSignal(from, args)) replyErr('Direct connection unavailable.', 409);
            else replyOk();
            return;
          }
          if (action === 'file.share') {
            const explicitId = safeStr(args.fileId, 32);
            const targetFileId = explicitId || this.room.media?.fileId || '';
            const eligible = Boolean(
              targetFileId &&
              (this.room.media?.fileId === targetFileId ||
                (explicitId && (
                  this.room.ending?.completed?.fileId === targetFileId ||
                  (this.room.queue || []).some(q => q?.fileId === targetFileId)
                ))),
            );
            if (!eligible) {
              replyErr('Direct sharing requires an active or queued file.', 409);
              return;
            }
            if (!Policy.allowed(this.room, actor.userId, 'chooseMedia')) {
              replyErr('Media permission required.', 403);
              return;
            }
            const rawOriginKey = typeof args.originKey === 'string' ? args.originKey.trim() : '';
            if (rawOriginKey && !validOriginPublicKey(rawOriginKey)) {
              replyErr('Invalid share verification key.', 400);
              return;
            }
            this.pruneShares();
            const existing = this.shares.get(targetFileId);
            const size = validFileSize(args.size) ? args.size : undefined;
            // Reconnecting a sender cannot resurrect a revoked grant or
            // replace another viewer's share during a concurrent Stop.
            if (args.shareId && (existing?.id !== args.shareId || !rawOriginKey ||
                existing.originKey !== rawOriginKey || existing.size !== size)) {
              replyErr('Share unavailable.', 409);
              return;
            }
            if (existing) {
              // If the original sender unexpectedly dropped and is reclaiming the same verified
              // share session (matching originKey + size), restore originOnline without breaking
              // peers' cached verified pieces! Otherwise reject while someone else is actively sharing.
              if (existing.source) {
                replyErr('Someone is already sharing.', 409);
                return;
              }
              if (existing.originUserId !== actor.userId && actor.userId !== this.room.creatorId) {
                replyErr('Another participant already shared this file.', 409);
                return;
              }
              if (rawOriginKey && existing.originKey && rawOriginKey === existing.originKey && (!size || !existing.size || size === existing.size)) {
                existing.source = from;
                existing.viewerId = viewerId;
                existing.originName = actor.name || existing.originName || 'Viewer';
                if (size && !existing.size) existing.size = size;
                this.broadcast();
                replyOk({ shareId: existing.id, fileId: targetFileId, resumed: true });
                return;
              }
            }
            const created = {
              id: crypto.randomUUID(),
              fileId: targetFileId,
              source: from,
              viewerId,
              originUserId: actor.userId,
              originName: actor.name || 'Viewer',
              originKey: rawOriginKey,
              ...(size ? { size } : {}),
            };
            this.shares.set(targetFileId, created);
            this.broadcast();
            replyOk({ shareId: created.id, fileId: targetFileId });
            return;
          }
          // file.stop
          this.pruneShares();
          const share = args.shareId
            ? this.shareById(args.shareId)
            : (args.fileId ? this.shares.get(safeStr(args.fileId, 32)) : this.activeShare());
          if (!share) { replyErr('Share unavailable.', 409); return; }
          const canStop =
            share.source === from ||
            (share.originUserId && share.originUserId === actor.userId) ||
            actor.userId === this.room.creatorId;
          if (!canStop) { replyErr('Only the sender can stop sharing.', 403); return; }
          this.shares.delete(share.fileId);
          this.broadcastRevoked(share);
          this.broadcast();
          replyOk();
          return;
        }
        if (action === 'room.allHosts') {
          if (actor.userId !== this.room.creatorId) { replyErr('Room creator permission required.', 403); return; }
          this.allHosts = Boolean(args.enabled);
          await this.coordinator.step(this.room, room => {
            room.permissions = permissionsFor(this.allHosts);
            room.revision++;
          }, { quiet: true });
          await this.coordinator.dispatch(this.room, { type: 'roles', invalidate: true });
          await this.save();
          replyOk();
          return;
        }
        if (action === 'room.kick') {
          const targetId = safeStr(args.userId, 64);
          if (!targetId || !Policy.canKickParticipant(this.room, actor.userId, targetId)) {
            replyErr('Kick permission required.', 403);
            return;
          }
          this.kickedUsers.add(targetId);
          await this.coordinator.dispatch(this.room, { type: 'kick', userId: targetId });
          await this.save();
          replyOk();
          return;
        }
        const room = this.room;
        if (action === 'media.autoplay.set') {
          if (!Policy.allowed(this.room, actor.userId, 'autoplay')) {
            replyErr('Auto-play is unavailable for your role.', 403);
            return;
          }
          await this.changeQueue(room => {
            room.autoplay = Boolean(args.enabled);
            if (!room.autoplay && room.ending?.state === 'countdown') {
              room.ending = { state: 'upNext', completed: room.ending.completed, next: room.ending.next };
            }
            room.revision++;
          });
          replyOk({ autoplay: room.autoplay });
          return;
        }
        if (action === 'media.autoplay.cancel') {
          if (!Policy.allowed(this.room, actor.userId, 'autoplay')) {
            replyErr('Auto-play is unavailable for your role.', 403);
            return;
          }
          if (room.ending?.state === 'countdown') {
            await this.changeQueue(room => {
              room.ending = { state: 'upNext', completed: room.ending.completed, next: room.ending.next };
              room.revision++;
            });
          }
          replyOk();
          return;
        }
        if (action === 'queue.list') {
          const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
          const limit = Math.max(1, Math.min(MAX_QUEUE, Math.floor(Number(args.limit) || 100)));
          const items = room.queue
            .slice(offset, offset + limit)
            .map((item, i) => decorateQueueItem(item, { rank: offset + i, position: item.position || 0 }));
          replyOk({ items, total: room.queue.length, queueRevision: room.queueRevision });
          return;
        }
        if (action === 'queue.history.list') {
          const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
          const limit = Math.max(1, Math.min(MAX_QUEUE, Math.floor(Number(args.limit) || 100)));
          const items = room.history
            .slice(offset, offset + limit)
            .map(item => decorateQueueItem(item));
          replyOk({ items, total: room.history.length, queueRevision: room.queueRevision });
          return;
        }
        if (action === 'queue.offer.start') {
          if (!Policy.allowed(this.room, actor.userId, 'addQueue') || !Policy.allowed(this.room, actor.userId, 'playPause')) {
            replyErr('Starting continuation requires queue and playback permissions.', 403);
            return;
          }
          if (room.ending?.state !== 'offer' || !room.ending.offerItem) {
            replyErr('No next episode is available.', 404);
            return;
          }
          const nextItem = room.ending.offerItem;
          await this.changeQueue(room => {
            room.queueRevision++;
            this.loadMediaInStep(room, nextItem, 0);
          });
          replyOk({ queueRevision: room.queueRevision });
          return;
        }
        if (action === 'queue.addBulk') {
          if (!Policy.allowed(this.room, actor.userId, 'addQueue')) {
            replyErr('Room queue permission required.', 403);
            return;
          }
          const rawItems = Array.isArray(args.items) ? args.items : [];
          const valid = [];
          let truncated = Boolean(args.truncated);
          for (const raw of rawItems) {
            const item = sanitizeMedia(raw, actor.name);
            if (!item) continue;
            if (valid.length === MAX_QUEUE + 1) { truncated = true; break; }
            valid.push(item);
          }
          if (!valid.length) { replyErr('No playable items found.', 400); return; }
          let added = 0;
          let batch;
          let err = '';
          await this.changeQueue(room => {
            const list = valid;
            if (!room.media && room.queue.length === 0 && list.length) {
              const first = list.shift();
              this.loadMediaInStep(room, first, 0);
              added++;
            }
            const space = Math.max(0, MAX_QUEUE - room.queue.length);
            if (list.length > 0 && space === 0 && added === 0) {
              err = `Queue limit reached (maximum ${MAX_QUEUE} upcoming items).`;
              return;
            }
            const toPush = list.slice(0, space);
            if (toPush.length < list.length) truncated = true;
            if (toPush.length) {
              batch = toPush.map(item => item.id);
              room.queue.push(...toPush);
              this.syncEndingWithQueue(room);
              added += toPush.length;
            }
            if (added > 0) {
              room.queueRevision++;
              room.revision++;
            }
          });
          if (err) { replyErr(err, 400); return; }
          if (batch) rememberQueueEdit(room, actor.userId, { kind: 'bulk', ids: batch }, room.queueRevision);
          replyOk({ added, truncated, undoable: Boolean(batch), queueRevision: room.queueRevision });
          return;
        }
        if (action === 'queue.add' || action === 'queue.playNow') {
          const playNext = action === 'queue.add' && args.playNext === true;
          const isInitial = !this.room.media && !room.queue.length;
          const cap = action === 'queue.playNow' && !isInitial ? 'chooseMedia' : 'addQueue';
          if (!Policy.allowed(this.room, actor.userId, cap) || (playNext && !Policy.allowed(room, actor.userId, 'editQueue'))) {
            replyErr('Room queue permission required.', 403);
            return;
          }
          if (playNext && (!room.queue.length || args.expectedRevision !== room.queueRevision)) {
            replyErr('Queue changed; refresh before editing', 409);
            return;
          }
          const file = args.item?.file;
          const current = room.media || room.queue[0] || room.ending?.completed;
          if (file && ((!isInitial && action === 'queue.playNow') || (current && !current.fileId))) {
            replyErr('Add files to a local file session.', 400);
            return;
          }
          const item = file ? fileTitle(file, actor.name) : sanitizeMedia(args.item, actor.name);
          if (!item) { replyErr('Invalid queue item.', 400); return; }
          const startPos = action === 'queue.playNow' ? Number(args.startPosition) || 0 : 0;
          const wantShare = Boolean(file && file.share === true && Policy.allowed(this.room, actor.userId, 'chooseMedia'));
          const shareSize = wantShare && validFileSize(file.size) ? file.size : undefined;
          const shareOriginKey = wantShare && typeof file.originKey === 'string' && validOriginPublicKey(file.originKey.trim())
            ? file.originKey.trim()
            : '';
          const shareSource = wantShare ? this.livePeer(viewerId) : undefined;
          let createdShareId = '';
          let err = '';
          await this.changeQueue(room => {
            if (action === 'queue.playNow' || (!room.media && room.queue.length === 0)) {
              if (room.media) this.pushHistory(room, room.media, 'interrupted', timelinePosition(room, this.clock.now()));
              room.queueRevision++;
              this.loadMediaInStep(room, item, startPos, Boolean(item.fileId));
            } else if (room.queue.length >= MAX_QUEUE) {
              err = `Queue limit reached (maximum ${MAX_QUEUE} upcoming items).`;
              return;
            } else {
              if (playNext) room.queue.unshift(item);
              else room.queue.push(item);
              this.syncEndingWithQueue(room);
              room.queueRevision++;
              room.revision++;
            }
            if (wantShare && shareSource && shareSource === actor.peerId && item.fileId) {
              createdShareId = crypto.randomUUID();
              this.shares.set(item.fileId, {
                id: createdShareId,
                fileId: item.fileId,
                source: shareSource,
                viewerId,
                originUserId: actor.userId,
                originName: actor.name || 'Viewer',
                originKey: shareOriginKey,
                ...(shareSize ? { size: shareSize } : {}),
              });
            }
          });
          if (err) { replyErr(err, 400); return; }
          replyOk({
            queueRevision: room.queueRevision,
            ...(action === 'queue.add' && room.media?.id !== item.id ? { added: { id: item.id } } : {}),
            ...(item.fileId ? { fileId: item.fileId } : {}),
            ...(createdShareId ? { shareId: createdShareId } : {}),
          });
          return;
        }
        if (action === 'queue.move') {
          if (!Policy.allowed(this.room, actor.userId, 'editQueue')) {
            replyErr('Room queue permission required.', 403);
            return;
          }
          const revErr = this.checkQueueRevision(args.expectedRevision);
          if (revErr) { replyErr(revErr, 409); return; }
          const id = safeStr(args.entryId || args.id, 32);
          const targetRank = Number(args.targetRank);
          let err = '';
          let errStatus = 400;
          await this.changeQueue(room => {
            const fromIndex = room.queue.findIndex(x => x.id === id);
            if (fromIndex < 0) { err = 'Queue item unavailable.'; errStatus = 404; return; }
            if (!Number.isInteger(targetRank) || targetRank < 0 || targetRank >= room.queue.length) {
              err = 'Invalid target rank.';
              return;
            }
            if (fromIndex === targetRank) return;
            const [item] = room.queue.splice(fromIndex, 1);
            room.queue.splice(targetRank, 0, item);
            this.syncEndingWithQueue(room);
            room.queueRevision++;
            room.revision++;
          });
          if (err) { replyErr(err, errStatus); return; }
          replyOk({ queueRevision: room.queueRevision });
          return;
        }
        if (action === 'queue.playEntry' || action === 'queue.skipTo' || action === 'queue.promote') {
          if (!Policy.allowed(this.room, actor.userId, 'chooseMedia')) {
            replyErr('Room queue permission required.', 403);
            return;
          }
          const revErr = this.checkQueueRevision(args.expectedRevision);
          if (revErr) { replyErr(revErr, 409); return; }
          const id = safeStr(args.entryId || args.id, 32);
          const skipPrevious = action === 'queue.skipTo' || Boolean(args.skipPrevious);
          let err = '';
          await this.changeQueue(room => {
            const idx = room.queue.findIndex(x => x.id === id);
            if (idx < 0) { err = 'Queue entry unavailable.'; return; }
            if (room.media) {
              this.pushHistory(room, room.media, 'interrupted', timelinePosition(room, this.clock.now()));
            }
            if (skipPrevious && idx > 0) {
              const skipped = room.queue.splice(0, idx);
              for (const s of skipped) this.pushHistory(room, s, 'skipped', 0);
            }
            const targetIdx = skipPrevious ? 0 : idx;
            const [item] = room.queue.splice(targetIdx, 1);
            room.queueRevision++;
            this.loadMediaInStep(room, item, item.position || 0);
          });
          if (err) { replyErr(err, 404); return; }
          replyOk({ queueRevision: room.queueRevision });
          return;
        }
        if (action === 'queue.undoRemove') {
          if (!Policy.allowed(room, actor.userId, 'editQueue')) {
            replyErr('Room queue permission required.', 403);
            return;
          }
          let restored = false;
          await this.changeQueue(draft => {
            if (draft.queueRevision !== args.expectedRevision || draft.queue.length >= MAX_QUEUE) return;
            const saved = findQueueRemoval(room, actor.userId, args.entryId, draft.queueRevision);
            if (!saved) return;
            // Restore the occurrence only. Removed sharing grants stay revoked.
            draft.queue.splice(saved.rank, 0, saved.item);
            // Removing the final upcoming entry cancels any countdown. Put the
            // end card back in manual Up next without restarting playback.
            if (draft.ending?.state === 'finished') draft.ending = { ...draft.ending, state: 'upNext' };
            this.syncEndingWithQueue(draft);
            draft.queueRevision++;
            draft.revision++;
            restored = true;
          });
          if (!restored) { replyErr('This removal can no longer be undone.', 409); return; }
          replyOk({ queueRevision: room.queueRevision });
          return;
        }
        if (action === 'queue.remove') {
          if (!Policy.allowed(this.room, actor.userId, 'editQueue')) {
            replyErr('Room queue permission required.', 403);
            return;
          }
          const revErr = this.checkQueueRevision(args.expectedRevision);
          if (revErr) { replyErr(revErr, 409); return; }
          const id = safeStr(args.entryId || args.id, 32);
          const role = safeStr(args.role, 24);
          let removed;
          let err = '';
          let errStatus = 404;
          await this.changeQueue(room => {
            if (id && room.media?.id === id && role !== 'upcoming' && role !== 'history') {
              if (!Policy.allowed(room, actor.userId, 'chooseMedia')) {
                err = 'Room queue permission required.';
                errStatus = 403;
                return;
              }
              removed = { current: true, item: room.media, position: timelinePosition(room, this.clock.now()), revision: room.queueRevision + 1 };
              room.queueRevision++;
              this.loadMediaInStep(room, null);
              return;
            }
            if (role === 'current') { err = 'Current video changed.'; return; }
            if (role !== 'history') {
              const qIdx = room.queue.findIndex(x => x.id === id);
              if (qIdx >= 0) {
                const [item] = room.queue.splice(qIdx, 1);
                if (role === 'upcoming') removed = { item, rank: qIdx, revision: room.queueRevision + 1 };
                this.syncEndingWithQueue(room);
                room.queueRevision++;
                room.revision++;
                return;
              }
            }
            if (role !== 'upcoming') {
              const hIdx = room.history.findIndex(x => x.id === id);
              if (hIdx >= 0) {
                const [item] = room.history.splice(hIdx, 1);
                if (role === 'history') removed = { history: true, item, rank: hIdx, revision: room.queueRevision + 1 };
                room.queueRevision++;
                room.revision++;
                return;
              }
            }
            err = 'Queue item unavailable.';
          });
          if (err) { replyErr(err, errStatus); return; }
          if (removed) {
            this.pruneShares();
            if (removed.current) {
              rememberQueueEdit(room, actor.userId, {
                kind: 'current', item: removed.item, position: removed.position,
              }, removed.revision);
            } else if (removed.history) {
              rememberQueueEdit(room, actor.userId, {
                kind: 'history', items: [removed.item], index: removed.rank,
              }, removed.revision);
            } else rememberQueueRemoval(room, actor.userId, removed.item, removed.rank, removed.revision);
          }
          replyOk({ queueRevision: room.queueRevision, undoable: Boolean(removed) });
          return;
        }
        if (action === 'queue.undoEdit') {
          if (!Policy.allowed(room, actor.userId, 'editQueue')) {
            replyErr('Room queue permission required.', 403);
            return;
          }
          let restored = false;
          await this.changeQueue(draft => {
            if (draft.queueRevision !== args.expectedRevision) return;
            const edit = findQueueEdit(room, actor.userId, draft.queueRevision);
            if (!edit) return;
            if (edit.kind === 'current') {
              if (draft.media || !Policy.allowed(room, actor.userId, 'chooseMedia')) return;
              this.loadMediaInStep(draft, edit.item, edit.position, true);
            } else if (edit.kind === 'bulk') {
              const start = draft.queue.length - edit.ids.length;
              if (start < 0 || edit.ids.some((id, i) => draft.queue[start + i].id !== id)) return;
              draft.queue.splice(start);
            } else if (edit.kind === 'history') {
              draft.history.splice(edit.index ?? 0, 0, ...edit.items);
            } else {
              if (draft.queue.length) return;
              draft.queue = edit.items;
              if (draft.ending?.state === 'finished') draft.ending = { ...draft.ending, state: 'upNext' };
            }
            this.syncEndingWithQueue(draft);
            draft.queueRevision++;
            draft.revision++;
            restored = true;
          });
          if (!restored) { replyErr('This edit can no longer be undone.', 409); return; }
          replyOk({ queueRevision: room.queueRevision });
          return;
        }
        if (action === 'queue.clear' || action === 'queue.history.clear') {
          if (!Policy.allowed(this.room, actor.userId, 'editQueue')) {
            replyErr('Room queue permission required.', 403);
            return;
          }
          const revErr = this.checkQueueRevision(args.expectedRevision);
          if (revErr) { replyErr(revErr, 409); return; }
          const kind = action === 'queue.clear' ? 'queue' : 'history';
          let items;
          await this.changeQueue(draft => {
            if (args.expectedRevision != null && draft.queueRevision !== args.expectedRevision) return;
            items = draft[kind];
            draft[kind] = [];
            if (kind === 'queue') this.syncEndingWithQueue(draft);
            draft.queueRevision++;
            draft.revision++;
          });
          if (!items) { replyErr('Queue changed. Try again.', 409); return; }
          this.pruneShares();
          if (items.length) rememberQueueEdit(room, actor.userId, { kind, items }, room.queueRevision);
          replyOk({ queueRevision: room.queueRevision, undoable: Boolean(items.length) });
          return;
        }
        if (action === 'queue.shuffle' || action === 'queue.undoShuffle') {
          if (!Policy.allowed(this.room, actor.userId, 'editQueue')) {
            replyErr('Room queue permission required.', 403);
            return;
          }
          const revErr = this.checkQueueRevision(args.expectedRevision);
          if (revErr) { replyErr(revErr, 409); return; }
          const undo = action === 'queue.undoShuffle';
          let order, restored = false;
          await this.changeQueue(draft => {
            if (undo) {
              if (draft.queueRevision !== args.expectedRevision) return;
              const items = findQueueShuffle(room, actor.userId, draft.queue, draft.queueRevision);
              if (!items) return;
              draft.queue = items;
              restored = true;
            } else {
              if (draft.queue.length < 2) return;
              order = shuffleQueue(draft.queue, max => Math.floor(Math.random() * max));
            }
            this.syncEndingWithQueue(draft);
            draft.queueRevision++;
            draft.revision++;
          });
          if (undo && !restored) { replyErr('This shuffle can no longer be undone.', 409); return; }
          if (order) rememberQueueShuffle(room, actor.userId, order, room.queueRevision);
          replyOk({ queueRevision: room.queueRevision, undoable: Boolean(order) });
          return;
        }
        if (action === 'queue.next' || action === 'media.next') {
          if (!Policy.allowed(this.room, actor.userId, 'chooseMedia')) {
            replyErr('Room queue permission required.', 403);
            return;
          }
          if (!room.queue.length) { replyOk({ queueRevision: room.queueRevision }); return; }
          await this.changeQueue(room => {
            if (room.media) {
              this.pushHistory(room, room.media, 'skipped', timelinePosition(room, this.clock.now()));
            }
            const next = room.queue.shift() || null;
            room.queueRevision++;
            this.loadMediaInStep(room, next, next?.position || 0);
          });
          replyOk({ queueRevision: room.queueRevision });
          return;
        }
        if (action === 'queue.history.replay' || action === 'queue.history.goBack') {
          const isRestore = action === 'queue.history.goBack' || Boolean(args.restore);
          const canReplay = Policy.allowed(this.room, actor.userId, 'chooseMedia')
            || (!isRestore && !this.room.media && Policy.allowed(this.room, actor.userId, 'playPause'));
          if (!canReplay) {
            replyErr('Room queue permission required.', 403);
            return;
          }
          const revErr = this.checkQueueRevision(args.expectedRevision);
          if (revErr) { replyErr(revErr, 409); return; }
          const id = safeStr(args.entryId || args.id, 32);
          let err = '';
          let errStatus = 404;
          await this.changeQueue(room => {
            const hIdx = room.history.findIndex(x => x.id === id);
            if (hIdx < 0) { err = 'History entry unavailable.'; return; }
            const target = room.history[hIdx];
            const plan = historyReplayPlan(target, {
              history: room.history, current: room.media, restore: isRestore,
              resume: Boolean(args.resume), space: MAX_QUEUE - room.queue.length,
            });
            if (!plan) {
              err = `Going back would exceed the queue limit (maximum ${MAX_QUEUE} upcoming items).`;
              errStatus = 400;
              return;
            }
            const { restored, position: targetPos } = plan;
            if (isRestore) {
              room.history.splice(0, hIdx + 1);
              const freshRestored = restored.map(item => ({
                ...item,
                id: crypto.randomUUID().slice(0, 12),
                position: 0,
                outcome: undefined,
                endedAt: undefined,
              }));
              room.queue.unshift(...freshRestored);
            } else {
              room.history.splice(hIdx, 1);
              if (room.media) {
                this.pushHistory(room, room.media, 'interrupted', timelinePosition(room, this.clock.now()));
              }
            }
            const fresh = {
              ...target,
              id: crypto.randomUUID().slice(0, 12),
              position: targetPos,
              outcome: undefined,
              endedAt: undefined,
            };
            room.queueRevision++;
            this.loadMediaInStep(room, fresh, targetPos);
          });
          if (err) { replyErr(err, errStatus); return; }
          replyOk({ queueRevision: room.queueRevision });
          return;
        }
        if (this.room.readinessTimedOut && (action === 'media.play' || action === 'media.toggle')) {
          const { readiness } = snapshotReadiness(this.room);
          const decision = readiness?.canStart ? 'media.ready.start' : 'media.ready.wait';
          const res = await this.coordinator.dispatch(this.room, {
            type: 'command',
            actor,
            command: { action: decision, args: { readinessId: this.room.readinessId } },
          });
          if (res?.error) replyErr(res.error.message, res.error.status || 409);
          else replyOk();
          return;
        }
        const res = await this.coordinator.dispatch(this.room, {
          type: 'command',
          actor,
          command: { action, args },
        });
        if (res?.error) replyErr(res.error.message, res.error.status || 400);
        else replyOk();
      }
      } catch {
        const reqId = safeStr(msg?.reqId, 64);
        const message = 'Could not save room changes. Try again.';
        try {
          server.send(JSON.stringify(reqId ? { type: 'ack', reqId, ok: false, status: 503, message } : { type: 'error', message }));
        } catch {}
      }
    });

    const onDrop = ev => {
      if (dropped) return;
      dropped = true;
      clearTimeout(joinTimer);
      if (!session) return;
      const { viewerId, actor } = session;
      if (this.sockets.get(viewerId) !== server) return;
      this.sockets.delete(viewerId);
      if (this.shares.size) this.broadcast();
      this.syncHeartbeat();
      if (this.room && !this.room.closed) {
        const isLeave = ev?.code === 1000 && ev?.reason === 'Leave';
        void this.coordinator.dispatch(
          this.room,
          isLeave ? { type: 'leave', viewerId, actor } : { type: 'disconnect', viewerId, planned: false },
        );
      }
      void this.checkExpiry();
    };
    server.addEventListener('close', onDrop);
    server.addEventListener('error', onDrop);
    return new Response(null, { status: 101, webSocket: client });
  }
}
