import { DurableObject } from 'cloudflare:workers';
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
const ENDING_COUNTDOWN_MS = 10_000;
const MAX_QUEUE = 100;
const MAX_HISTORY = 50;
const MEDIA_KEYS = [
  'guid', 'extraGuids', 'originMachineId', 'ratingKey', 'partKey', 'partSize',
  'container', 'videoCodec', 'audioCodec', 'width', 'height', 'bitrateKbps',
  'title', 'subtitle', 'summary', 'grandparentTitle', 'parentTitle', 'index',
  'type', 'thumb', 'year', 'durationMs', 'addedBy',
];
const SECRET_RE = /(https?:\/\/|x-plex-token|token=)/i;

function safeStr(v, max = 240) {
  if (typeof v !== 'string' && typeof v !== 'number') return '';
  const s = String(v).trim().slice(0, max);
  return SECRET_RE.test(s) ? '' : s;
}

function sanitizeMedia(raw, addedBy) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const key of MEDIA_KEYS) {
    const v = raw[key];
    if (v == null) continue;
    if (key === 'extraGuids') out.extraGuids = Array.isArray(v) ? v.map(x => safeStr(x, 80)).filter(Boolean).slice(0, 4) : [];
    else if (['partSize', 'width', 'height', 'bitrateKbps', 'year', 'durationMs', 'index'].includes(key)) {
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
    mediaId: item.ratingKey,
    serverId: item.originMachineId,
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
    this.heartbeatTimer = null;
    this.ending = null;
    this.endingTimer = null;
    this.lastEndedVersion = null;
    this.roomId = null;
    this.room = null;
    this.creatorName = 'Host';
    this.queue = [];
    this.history = [];
    this.autoplay = true;
    this.queueRevision = 0;
    this.kickedUsers = new Set();
    this.allHosts = true;
    this.loaded = false;
    this.coordinator = createRoomCoordinator({
      authorize: policyAuthorize,
      now: () => this.clock.now(),
      checkpointMs: 30_000,
      extensions: { viewerKeys: ['connected'] },
      onPersist: async draft => this.save(draft),
      onChange: () => {
        this.broadcast();
        void this.checkExpiry();
      },
      onEffect: (_room, effect) => {
        if (effect.type === 'started' || effect.type === 'save' || effect.type === 'checkpoint') {
          void this.save();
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

  async ensureLoaded() {
    if (this.loaded) return;
    const entries = await this.ctx.storage.get(['room', 'queue', 'history']);
    const saved = entries.get('room');
    const savedQueue = entries.get('queue');
    const savedHistory = entries.get('history');
    this.roomId = saved?.roomId || null;
    this.creatorName = saved?.creatorName || 'Host';
    this.queue = Array.isArray(savedQueue) ? savedQueue : (Array.isArray(saved?.queue) ? saved.queue : []);
    this.history = Array.isArray(savedHistory) ? savedHistory : (Array.isArray(saved?.history) ? saved.history : []);
    this.autoplay = saved?.autoplay ?? true;
    this.queueRevision = Number.isInteger(saved?.queueRevision) ? saved.queueRevision : 0;
    this.kickedUsers = new Set(Array.isArray(saved?.kickedUsers) ? saved.kickedUsers : []);
    this.allHosts = saved?.allHosts ?? true;
    if (saved?.creatorId) this.mountRoom(saved);
    this.loaded = true;
  }

  mountRoom(saved) {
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
      autoplay: this.autoplay,
      queueRevision: this.queueRevision,
    };
    await this.ctx.storage.put({ room: metaDoc, queue: this.queue, history: this.history });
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
        const payload = JSON.stringify({ type: 'ping', t: Date.now() });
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
    }
  }

  clearEnding() {
    if (this.endingTimer) {
      clearTimeout(this.endingTimer);
      this.endingTimer = null;
    }
    this.ending = null;
  }

  syncEndingWithQueue() {
    if (!this.ending || (this.ending.state !== 'countdown' && this.ending.state !== 'upNext')) return;
    const nextQueued = this.queue[0] ? decorateQueueItem(this.queue[0], { source: 'queue' }) : null;
    if (!nextQueued) {
      if (this.endingTimer) { clearTimeout(this.endingTimer); this.endingTimer = null; }
      this.ending = { state: 'finished', completed: this.ending.completed, next: null };
    } else if (this.ending.next?.id !== nextQueued.id) {
      this.ending = { ...this.ending, next: nextQueued };
    }
  }

  scheduleEndingCountdown(durationMs = ENDING_COUNTDOWN_MS) {
    if (this.endingTimer) clearTimeout(this.endingTimer);
    this.endingTimer = setTimeout(async () => {
      this.endingTimer = null;
      if (!this.room || this.room.closed || this.ending?.state !== 'countdown') return;
      let started = false;
      await this.coordinator.step(this.room, room => {
        if (this.ending?.state !== 'countdown') return;
        const next = this.queue.shift() || null;
        this.clearEnding();
        if (next) {
          this.queueRevision++;
          this.loadMediaInStep(room, next, next.position || 0);
          started = true;
        } else {
          room.revision++;
        }
      });
      if (started) await this.save();
    }, durationMs);
  }

  async alarm() {
    if (this.sockets.size === 0) {
      this.syncHeartbeat();
      this.clearEnding();
      this.lastEndedVersion = null;
      if (this.room) this.coordinator.delete(this.room.roomId);
      this.room = null;
      this.roomId = null;
      this.queue = [];
      this.history = [];
      this.autoplay = true;
      this.queueRevision = 0;
      this.kickedUsers.clear();
      this.loaded = false;
      await this.ctx.storage.deleteAll();
    }
  }

  pushHistory(item, outcome, position = 0) {
    if (!item) return;
    const duration = Number(item.duration) || 0;
    const clamped = outcome === 'completed'
      ? duration
      : Math.max(0, Math.min(duration || Infinity, Number(position) || 0));
    this.history.unshift({
      ...item,
      summary: undefined,
      position: clamped,
      outcome,
      endedAt: Date.now(),
    });
    if (this.history.length > MAX_HISTORY) this.history.length = MAX_HISTORY;
  }

  checkQueueRevision(expectedRevision) {
    if (
      expectedRevision !== undefined &&
      (!Number.isSafeInteger(expectedRevision) || expectedRevision !== this.queueRevision)
    ) {
      return 'Queue changed; refresh before editing';
    }
    return null;
  }

  loadMediaInStep(room, media, startPosition = 0) {
    if (media) {
      this.clearEnding();
      this.lastEndedVersion = null;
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
    room.manualPaused = false;
    room.bufferingViewerId = undefined;
    room.initialGate = Boolean(media);
    room.initialViewers = new Set(room.viewers.keys());
    for (const v of room.viewers.values()) v.ready = false;
    if (media) beginReadiness(room, now);
    room.lastActivity = now;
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
    const currentDecorated = room.media ? decorateQueueItem(room.media, { position }) : null;
    const nextDecorated = this.queue[0] ? decorateQueueItem(this.queue[0], { rank: 0, position: this.queue[0].position || 0 }) : null;
    const lastHistoryDecorated = this.history[0] ? decorateQueueItem(this.history[0]) : null;
    return {
      type: 'state',
      roomId: room.roomId,
      epoch: room.epoch,
      revision: room.revision,
      serverNow: now,
      clockEpoch: this.clockEpoch,
      media: room.media,
      mediaVersion: room.mediaVersion,
      readinessVersion: room.readinessVersion,
      startAt: room.startAt,
      pauseAt: room.pauseAt,
      waitingForReady,
      readiness,
      allHosts: this.allHosts,
      autoplay: { enabled: this.autoplay },
      hasNext: this.queue.length > 0,
      ending: this.ending
        ? {
            state: this.ending.state,
            completed: this.ending.completed || null,
            next: this.ending.next || null,
            ...(this.ending.countdown ? { countdown: this.ending.countdown } : {}),
          }
        : null,
      queueSummary: {
        queueLength: this.queue.length,
        historyLength: this.history.length,
        pendingCount: this.queue.length,
        historyCount: this.history.length,
        queueRevision: this.queueRevision,
        autoplay: this.autoplay,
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
        userId: uid,
        role,
        canPlayback: Policy.allowed(room, uid, 'playPause'),
        canQueue: Policy.allowed(room, uid, 'addQueue'),
        canEditQueue: Policy.allowed(room, uid, 'editQueue'),
        canChooseMedia: Policy.allowed(room, uid, 'chooseMedia'),
        canAutoplay: Policy.allowed(room, uid, 'autoplay'),
        isCreator: uid === room.creatorId,
      } : null,
      viewers: [...room.viewers.values()].map(v => ({
        viewerId: v.viewerId,
        userId: v.userId,
        name: v.name,
        role: Policy.role(room, v.userId),
        ready: Boolean(v.ready && v.version === room.mediaVersion),
        connected: v.connected !== false,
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
    const roomId = url.searchParams.get('roomId');
    await this.ensureLoaded();
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    let session = null;
    let dropped = false;
    let joining = false;
    const joinTimer = setTimeout(() => {
      if (!session && !dropped) try { server.close(4001, 'Join timeout'); } catch {}
    }, 10_000);

    server.addEventListener('message', async event => {
      try {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (!msg || typeof msg !== 'object') return;

      if (session && this.sockets.get(session.viewerId) !== server) return;
      if (msg.type === 'pong') {
        if (session && this.room) {
          if (!this.room.viewers.has(session.viewerId)) {
            try { server.close(4002, 'Presence timed out'); } catch {}
            return;
          }
          this.coordinator.run(this.room, { type: 'touch', viewerId: session.viewerId });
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
          this.coordinator.run(this.room, { type: 'touch', viewerId: session.viewerId });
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
          this.mountRoom({
            roomId: this.roomId,
            creatorId: this.room?.creatorId || userId,
            creatorName: name,
            media: this.room?.media || null,
            paused: this.room ? Boolean(this.room.state?.paused) : true,
            position: this.room ? timelinePosition(this.room, this.clock.now()) : 0,
          });
        }
        const actor = { userId, name };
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
        if (msg.ready && this.room.initialGate && this.room.readinessTimedOut && !this.room.manualPaused) {
          await this.coordinator.step(this.room, r => { r.readinessTimedOut = false; }, { quiet: true });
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

      if (msg.type === 'ended') {
        let ended = false;
        let shouldCountdown = false;
        await this.coordinator.step(this.room, room => {
          if (
            !room.media &&
            !this.queue.length &&
            this.ending?.state === 'finished' &&
            msg.mediaVersion &&
            msg.mediaVersion === this.lastEndedVersion &&
            msg.nextEpisode
          ) {
            const offered = sanitizeMedia(msg.nextEpisode, actor.name);
            if (offered) {
              this.ending = {
                state: 'offer',
                completed: this.ending.completed,
                next: decorateQueueItem(offered, { source: 'offer' }),
                offerItem: offered,
              };
              room.revision++;
              ended = true;
            }
            return;
          }
          if (!room.media || room.mediaVersion !== msg.mediaVersion || room.state.paused) return;
          const pos = timelinePosition(room, this.clock.now());
          if (pos < (room.media.duration || 0) - 3) return;
          this.pushHistory(room.media, 'completed', room.media.duration);
          const completed = decorateQueueItem(this.history[0], { entryId: this.history[0].id });
          const nextQueued = this.queue[0] ? decorateQueueItem(this.queue[0], { source: 'queue' }) : null;
          const offered = !nextQueued && msg.nextEpisode ? sanitizeMedia(msg.nextEpisode, actor.name) : null;
          this.lastEndedVersion = room.mediaVersion;
          this.queueRevision++;
          this.clearEnding();
          this.loadMediaInStep(room, null);
          const now = this.clock.now();
          if (nextQueued && this.autoplay) {
            this.ending = {
              state: 'countdown',
              completed,
              next: nextQueued,
              countdown: { endsAt: now + ENDING_COUNTDOWN_MS, durationMs: ENDING_COUNTDOWN_MS },
            };
            shouldCountdown = true;
          } else if (nextQueued) {
            this.ending = { state: 'upNext', completed, next: nextQueued };
          } else if (offered) {
            this.ending = {
              state: 'offer',
              completed,
              next: decorateQueueItem(offered, { source: 'offer' }),
              offerItem: offered,
            };
          } else {
            this.ending = { state: 'finished', completed, next: null };
          }
          ended = true;
        });
        if (shouldCountdown) this.scheduleEndingCountdown(ENDING_COUNTDOWN_MS);
        if (ended) await this.save();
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
        if (action === 'media.autoplay.set') {
          if (!Policy.allowed(this.room, actor.userId, 'autoplay')) {
            replyErr('Auto-play is unavailable for your role.', 403);
            return;
          }
          this.autoplay = Boolean(args.enabled);
          await this.coordinator.step(this.room, room => {
            if (!this.autoplay && this.ending?.state === 'countdown') {
              if (this.endingTimer) { clearTimeout(this.endingTimer); this.endingTimer = null; }
              this.ending = { state: 'upNext', completed: this.ending.completed, next: this.ending.next };
            }
            room.revision++;
          });
          await this.save();
          replyOk({ autoplay: this.autoplay });
          return;
        }
        if (action === 'media.autoplay.cancel') {
          if (!Policy.allowed(this.room, actor.userId, 'autoplay')) {
            replyErr('Auto-play is unavailable for your role.', 403);
            return;
          }
          if (this.ending?.state === 'countdown') {
            await this.coordinator.step(this.room, room => {
              if (this.endingTimer) { clearTimeout(this.endingTimer); this.endingTimer = null; }
              this.ending = { state: 'upNext', completed: this.ending.completed, next: this.ending.next };
              room.revision++;
            });
          }
          replyOk();
          return;
        }
        if (action === 'queue.list') {
          const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
          const limit = Math.max(1, Math.min(MAX_QUEUE, Math.floor(Number(args.limit) || 100)));
          const items = this.queue
            .slice(offset, offset + limit)
            .map((item, i) => decorateQueueItem(item, { rank: offset + i, position: item.position || 0 }));
          replyOk({ items, total: this.queue.length, queueRevision: this.queueRevision });
          return;
        }
        if (action === 'queue.history.list') {
          const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
          const limit = Math.max(1, Math.min(MAX_QUEUE, Math.floor(Number(args.limit) || 100)));
          const items = this.history
            .slice(offset, offset + limit)
            .map(item => decorateQueueItem(item));
          replyOk({ items, total: this.history.length, queueRevision: this.queueRevision });
          return;
        }
        if (action === 'queue.offer.start') {
          if (!Policy.allowed(this.room, actor.userId, 'addQueue') || !Policy.allowed(this.room, actor.userId, 'playPause')) {
            replyErr('Starting continuation requires queue and playback permissions.', 403);
            return;
          }
          if (this.ending?.state !== 'offer' || !this.ending.offerItem) {
            replyErr('No next episode is available.', 404);
            return;
          }
          const nextItem = this.ending.offerItem;
          await this.coordinator.step(this.room, room => {
            this.queueRevision++;
            this.loadMediaInStep(room, nextItem, 0);
          });
          await this.save();
          replyOk({ queueRevision: this.queueRevision });
          return;
        }
        if (action === 'queue.addBulk') {
          if (!Policy.allowed(this.room, actor.userId, 'addQueue')) {
            replyErr('Room queue permission required.', 403);
            return;
          }
          const rawItems = Array.isArray(args.items) ? args.items : [];
          const valid = [];
          for (const raw of rawItems) {
            if (valid.length >= MAX_QUEUE + 1) break;
            const item = sanitizeMedia(raw, actor.name);
            if (item) valid.push(item);
          }
          if (!valid.length) { replyErr('No playable items found.', 400); return; }
          let added = 0;
          let truncated = false;
          let err = '';
          await this.coordinator.step(this.room, room => {
            const list = [...valid];
            if (!room.media && this.queue.length === 0 && list.length) {
              const first = list.shift();
              this.loadMediaInStep(room, first, 0);
              added++;
            }
            const space = Math.max(0, MAX_QUEUE - this.queue.length);
            if (list.length > 0 && space === 0 && added === 0) {
              err = `Queue limit reached (maximum ${MAX_QUEUE} upcoming items).`;
              return;
            }
            const toPush = list.slice(0, space);
            if (toPush.length < list.length) truncated = true;
            if (toPush.length) {
              this.queue.push(...toPush);
              this.syncEndingWithQueue();
              added += toPush.length;
            }
            if (added > 0) {
              this.queueRevision++;
              room.revision++;
            }
          });
          if (err) { replyErr(err, 400); return; }
          await this.save();
          replyOk({ added, truncated, queueRevision: this.queueRevision });
          return;
        }
        if (action === 'queue.add' || action === 'queue.playNow') {
          const isInitial = !this.room.media && !this.queue.length;
          const cap = action === 'queue.playNow' && !isInitial ? 'chooseMedia' : 'addQueue';
          if (!Policy.allowed(this.room, actor.userId, cap)) {
            replyErr('Room queue permission required.', 403);
            return;
          }
          const item = sanitizeMedia(args.item, actor.name);
          if (!item) { replyErr('Invalid queue item.', 400); return; }
          const startPos = action === 'queue.playNow' ? Number(args.startPosition) || 0 : 0;
          let err = '';
          await this.coordinator.step(this.room, room => {
            if (action === 'queue.playNow' || (!room.media && this.queue.length === 0)) {
              if (room.media) this.pushHistory(room.media, 'interrupted', timelinePosition(room, this.clock.now()));
              this.queueRevision++;
              this.loadMediaInStep(room, item, startPos);
            } else if (this.queue.length >= MAX_QUEUE) {
              err = `Queue limit reached (maximum ${MAX_QUEUE} upcoming items).`;
            } else {
              this.queue.push(item);
              this.syncEndingWithQueue();
              this.queueRevision++;
              room.revision++;
            }
          });
          if (err) { replyErr(err, 400); return; }
          await this.save();
          replyOk({ queueRevision: this.queueRevision });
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
          await this.coordinator.step(this.room, room => {
            const fromIndex = this.queue.findIndex(x => x.id === id);
            if (fromIndex < 0) { err = 'Queue item unavailable.'; errStatus = 404; return; }
            if (!Number.isInteger(targetRank) || targetRank < 0 || targetRank >= this.queue.length) {
              err = 'Invalid target rank.';
              return;
            }
            if (fromIndex === targetRank) return;
            const [item] = this.queue.splice(fromIndex, 1);
            this.queue.splice(targetRank, 0, item);
            this.syncEndingWithQueue();
            this.queueRevision++;
            room.revision++;
          });
          if (err) { replyErr(err, errStatus); return; }
          await this.save();
          replyOk({ queueRevision: this.queueRevision });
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
          await this.coordinator.step(this.room, room => {
            const idx = this.queue.findIndex(x => x.id === id);
            if (idx < 0) { err = 'Queue entry unavailable.'; return; }
            if (room.media) {
              this.pushHistory(room.media, 'interrupted', timelinePosition(room, this.clock.now()));
            }
            if (skipPrevious && idx > 0) {
              const skipped = this.queue.splice(0, idx);
              for (const s of skipped) this.pushHistory(s, 'skipped', 0);
            }
            const targetIdx = skipPrevious ? 0 : idx;
            const [item] = this.queue.splice(targetIdx, 1);
            this.queueRevision++;
            this.loadMediaInStep(room, item, item.position || 0);
          });
          if (err) { replyErr(err, 404); return; }
          await this.save();
          replyOk({ queueRevision: this.queueRevision });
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
          let err = '';
          let errStatus = 404;
          await this.coordinator.step(this.room, room => {
            if (id && room.media?.id === id && role !== 'upcoming' && role !== 'history') {
              if (!Policy.allowed(room, actor.userId, 'chooseMedia')) {
                err = 'Room queue permission required.';
                errStatus = 403;
                return;
              }
              this.queueRevision++;
              this.loadMediaInStep(room, null);
              return;
            }
            if (role !== 'history') {
              const qIdx = this.queue.findIndex(x => x.id === id);
              if (qIdx >= 0) {
                this.queue.splice(qIdx, 1);
                this.syncEndingWithQueue();
                this.queueRevision++;
                room.revision++;
                return;
              }
            }
            if (role !== 'upcoming') {
              const hIdx = this.history.findIndex(x => x.id === id);
              if (hIdx >= 0) {
                this.history.splice(hIdx, 1);
                this.queueRevision++;
                room.revision++;
                return;
              }
            }
            err = 'Queue item unavailable.';
          });
          if (err) { replyErr(err, errStatus); return; }
          await this.save();
          replyOk({ queueRevision: this.queueRevision });
          return;
        }
        if (action === 'queue.clear') {
          if (!Policy.allowed(this.room, actor.userId, 'editQueue')) {
            replyErr('Room queue permission required.', 403);
            return;
          }
          const revErr = this.checkQueueRevision(args.expectedRevision);
          if (revErr) { replyErr(revErr, 409); return; }
          await this.coordinator.step(this.room, room => {
            this.queue = [];
            this.syncEndingWithQueue();
            this.queueRevision++;
            room.revision++;
          });
          await this.save();
          replyOk({ queueRevision: this.queueRevision });
          return;
        }
        if (action === 'queue.shuffle') {
          if (!Policy.allowed(this.room, actor.userId, 'editQueue')) {
            replyErr('Room queue permission required.', 403);
            return;
          }
          const revErr = this.checkQueueRevision(args.expectedRevision);
          if (revErr) { replyErr(revErr, 409); return; }
          if (this.queue.length >= 2) {
            await this.coordinator.step(this.room, room => {
              for (let i = this.queue.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [this.queue[i], this.queue[j]] = [this.queue[j], this.queue[i]];
              }
              this.syncEndingWithQueue();
              this.queueRevision++;
              room.revision++;
            });
            await this.save();
          }
          replyOk({ queueRevision: this.queueRevision });
          return;
        }
        if (action === 'queue.next' || action === 'media.next') {
          if (!Policy.allowed(this.room, actor.userId, 'chooseMedia')) {
            replyErr('Room queue permission required.', 403);
            return;
          }
          if (!this.queue.length) { replyOk({ queueRevision: this.queueRevision }); return; }
          await this.coordinator.step(this.room, room => {
            if (room.media) {
              this.pushHistory(room.media, 'skipped', timelinePosition(room, this.clock.now()));
            }
            const next = this.queue.shift() || null;
            this.queueRevision++;
            this.loadMediaInStep(room, next, next?.position || 0);
          });
          await this.save();
          replyOk({ queueRevision: this.queueRevision });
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
          await this.coordinator.step(this.room, room => {
            const hIdx = this.history.findIndex(x => x.id === id);
            if (hIdx < 0) { err = 'History entry unavailable.'; return; }
            const target = this.history[hIdx];
            if (isRestore) {
              const newerHistory = this.history.slice(0, hIdx).reverse();
              const restored = [...newerHistory, ...(room.media ? [room.media] : [])];
              if (this.queue.length + restored.length > MAX_QUEUE) {
                err = `Going back would exceed the queue limit (maximum ${MAX_QUEUE} upcoming items).`;
                errStatus = 400;
                return;
              }
              this.history.splice(0, hIdx + 1);
              const freshRestored = restored.map(item => ({
                ...item,
                id: crypto.randomUUID().slice(0, 12),
                position: 0,
                outcome: undefined,
                endedAt: undefined,
              }));
              this.queue.unshift(...freshRestored);
            } else {
              this.history.splice(hIdx, 1);
              if (room.media) {
                this.pushHistory(room.media, 'interrupted', timelinePosition(room, this.clock.now()));
              }
            }
            const shouldResume = isRestore ? target.outcome !== 'completed' : Boolean(args.resume);
            const targetPos = shouldResume
              ? Math.max(0, Math.min(target.duration || 0, Number(target.position) || 0))
              : 0;
            const fresh = {
              ...target,
              id: crypto.randomUUID().slice(0, 12),
              position: targetPos,
              outcome: undefined,
              endedAt: undefined,
            };
            this.queueRevision++;
            this.loadMediaInStep(room, fresh, targetPos);
          });
          if (err) { replyErr(err, errStatus); return; }
          await this.save();
          replyOk({ queueRevision: this.queueRevision });
          return;
        }
        if (action === 'queue.history.clear') {
          if (!Policy.allowed(this.room, actor.userId, 'editQueue')) {
            replyErr('Room queue permission required.', 403);
            return;
          }
          const revErr = this.checkQueueRevision(args.expectedRevision);
          if (revErr) { replyErr(revErr, 409); return; }
          await this.coordinator.step(this.room, room => {
            this.history = [];
            this.queueRevision++;
            room.revision++;
          });
          await this.save();
          replyOk({ queueRevision: this.queueRevision });
          return;
        }
        if (this.room.readinessTimedOut && (action === 'media.play' || action === 'media.toggle')) {
          await this.coordinator.dispatch(this.room, {
            type: 'command',
            actor,
            command: { action: 'media.ready.start', args: { readinessId: this.room.readinessId } },
          });
          replyOk();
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
      } catch { return; }
    });

    const onDrop = ev => {
      if (dropped) return;
      dropped = true;
      clearTimeout(joinTimer);
      if (!session) return;
      const { viewerId, actor } = session;
      if (this.sockets.get(viewerId) !== server) return;
      this.sockets.delete(viewerId);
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
