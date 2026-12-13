import { DurableObject } from 'cloudflare:workers';
import {
  Policy,
  beginReadiness,
  createRoomCoordinator,
  createRoomState,
  createServerClock,
  policyAuthorize,
  snapshotReadiness,
  timelinePosition,
  validateCommandEnvelope,
} from '../upstream/uburoom/shared/sync/index.mjs';

const EMPTY_TTL_MS = 6 * 3600_000;
const MEDIA_KEYS = [
  'id', 'guid', 'extraGuids', 'originMachineId', 'ratingKey', 'partKey', 'partSize',
  'container', 'videoCodec', 'audioCodec', 'width', 'height', 'bitrateKbps',
  'title', 'subtitle', 'type', 'thumb', 'year', 'durationMs', 'audioTracks', 'subtitleTracks', 'addedBy',
];
const SECRET_RE = /(https?:\/\/|x-plex-token|token=)/i;

function safeStr(v, max = 240) {
  if (typeof v !== 'string') return '';
  const s = v.trim().slice(0, max);
  return SECRET_RE.test(s) ? '' : s;
}

function sanitizeTracks(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 32).map(t => ({
    id: safeStr(String(t?.id ?? ''), 32),
    index: Number.isFinite(Number(t?.index)) ? Number(t.index) : undefined,
    codec: safeStr(String(t?.codec ?? ''), 24),
    lang: safeStr(String(t?.lang ?? ''), 24),
    title: safeStr(String(t?.title ?? ''), 80),
    channels: Number.isFinite(Number(t?.channels)) ? Number(t.channels) : undefined,
    selected: Boolean(t?.selected),
    forced: Boolean(t?.forced),
  })).filter(t => t.id);
}

function sanitizeMedia(raw, addedBy) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const key of MEDIA_KEYS) {
    const v = raw[key];
    if (v == null) continue;
    if (key === 'extraGuids') out.extraGuids = Array.isArray(v) ? v.map(x => safeStr(String(x), 160)).filter(Boolean).slice(0, 8) : [];
    else if (key === 'audioTracks' || key === 'subtitleTracks') out[key] = sanitizeTracks(v);
    else if (['partSize', 'width', 'height', 'bitrateKbps', 'year', 'durationMs'].includes(key)) {
      const n = Number(v);
      if (Number.isFinite(n) && n >= 0) out[key] = n;
    } else {
      const s = safeStr(String(v), key === 'title' || key === 'subtitle' ? 180 : 160);
      if (s) out[key] = s;
    }
  }
  if (!out.ratingKey || !out.title || !out.durationMs) return null;
  out.id ||= `${out.originMachineId || 'plex'}:${out.ratingKey}:${crypto.randomUUID().slice(0, 8)}`;
  out.addedBy = safeStr(addedBy || out.addedBy || 'Viewer', 48);
  out.duration = out.durationMs / 1000;
  return out;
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
    this.roomId = null;
    this.room = null;
    this.creatorName = 'Host';
    this.queue = [];
    this.allHosts = true;
    this.loaded = false;
    this.coordinator = createRoomCoordinator({
      authorize: policyAuthorize,
      now: () => this.clock.now(),
      onPersist: async () => this.save(),
      onChange: () => {
        this.broadcast();
        void this.checkExpiry();
      },
      onEffect: (_room, effect) => {
        if (effect.type === 'kicked') {
          for (const vid of effect.viewerIds || []) {
            const ws = this.sockets.get(vid);
            if (ws) {
              try { ws.send(JSON.stringify({ type: 'kicked' })); ws.close(4003, 'Removed'); } catch {}
              this.sockets.delete(vid);
            }
          }
        }
      },
    });
  }

  async ensureLoaded(roomId) {
    if (this.loaded) return;
    const saved = await this.ctx.storage.get('room');
    this.roomId = saved?.roomId || roomId;
    this.creatorName = saved?.creatorName || 'Host';
    this.queue = Array.isArray(saved?.queue) ? saved.queue : [];
    this.allHosts = saved?.allHosts ?? true;
    if (saved?.creatorId) this.mountRoom(saved);
    this.loaded = true;
  }

  mountRoom(saved) {
    this.creatorName = saved.creatorName || this.creatorName || 'Host';
    const room = createRoomState({
      roomId: saved.roomId,
      creatorId: saved.creatorId,
      creatorName: this.creatorName,
      permissions: permissionsFor(this.allHosts),
      now: this.clock.now(),
      media: saved.media || null,
    });
    if (saved.media && Number.isFinite(saved.position)) {
      room.position = Math.max(0, Math.min(saved.media.duration || 0, saved.position));
    }
    if (this.room) this.coordinator.delete(this.room.roomId);
    this.room = this.coordinator.add(room);
  }

  async save() {
    if (!this.room) return;
    await this.ctx.storage.put('room', {
      roomId: this.room.roomId,
      creatorId: this.room.creatorId,
      creatorName: this.creatorName || 'Host',
      allHosts: this.allHosts,
      media: this.room.media,
      position: timelinePosition(this.room, this.clock.now()),
      queue: this.queue,
    });
  }

  async checkExpiry() {
    if (!this.room) return;
    if (this.room.hadViewers && this.sockets.size === 0 && this.room.disconnectedViewers.size === 0) {
      await this.ctx.storage.setAlarm(Date.now() + EMPTY_TTL_MS);
    } else if (this.sockets.size > 0) {
      await this.ctx.storage.deleteAlarm();
    }
  }

  async alarm() {
    if (this.sockets.size === 0 && (!this.room || this.room.disconnectedViewers.size === 0)) {
      if (this.room) this.coordinator.delete(this.room.roomId);
      this.room = null;
      this.queue = [];
      this.loaded = false;
      await this.ctx.storage.deleteAll();
    }
  }

  loadMediaInStep(room, media, startPosition = 0) {
    const now = this.clock.now();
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
    room.revision++;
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
      queue: this.queue,
      state: {
        paused: room.state.paused,
        position: timelinePosition(room, now),
        duration: room.media?.duration || 0,
      },
      you: uid ? {
        viewerId,
        userId: uid,
        role,
        canPlayback: Policy.allowed(room, uid, 'playPause'),
        canQueue: Policy.allowed(room, uid, 'addQueue'),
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
    for (const [viewerId, ws] of this.sockets) {
      const snap = this.snapshotFor(viewerId);
      if (!snap) continue;
      try { ws.send(JSON.stringify(snap)); } catch {}
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/init') {
      const { roomId } = await request.json();
      await this.ensureLoaded(roomId);
      this.roomId = roomId;
      await this.ctx.storage.put('room', { roomId, queue: this.queue, allHosts: this.allHosts });
      return Response.json({ ok: true });
    }
    const roomId = url.searchParams.get('roomId');
    await this.ensureLoaded(roomId);
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    let session = null;

    server.addEventListener('message', async event => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'clock') {
        const serverReceivedAt = this.clock.now();
        if (session && this.room) {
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
        const secret = safeStr(String(msg.viewerSecret || ''), 128);
        if (!secret || secret.length < 8) {
          server.send(JSON.stringify({ type: 'error', message: 'Invalid viewer identity.' }));
          return;
        }
        const userId = await hashSecret(secret);
        const name = safeStr(String(msg.displayName || 'Viewer'), 40) || 'Viewer';
        const viewerId = safeStr(String(msg.viewerId || ''), 64) || crypto.randomUUID();
        if (!this.room || this.room.closed) {
          this.mountRoom({
            roomId: this.roomId || roomId,
            creatorId: this.room?.creatorId || userId,
            creatorName: name,
            media: this.room?.media || null,
            position: this.room ? timelinePosition(this.room, this.clock.now()) : 0,
          });
        }
        const prev = this.sockets.get(viewerId);
        if (prev && prev !== server) try { prev.close(4000, 'Replaced'); } catch {}
        this.sockets.set(viewerId, server);
        const actor = { userId, name };
        const res = await this.coordinator.dispatch(this.room, { type: 'join', viewerId, actor });
        if (res?.error) {
          this.sockets.delete(viewerId);
          server.send(JSON.stringify({ type: 'error', message: res.error.message }));
          return;
        }
        session = { viewerId, actor };
        await this.save();
        await this.ctx.storage.deleteAlarm();
        this.broadcast();
        return;
      }

      if (!session || !this.room) return;
      const { viewerId, actor } = session;

      if (msg.type === 'ready') {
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
        await this.coordinator.dispatch(this.room, {
          type: 'stream',
          viewerId,
          available: Boolean(msg.available),
        });
        return;
      }

      if (msg.type === 'ended') {
        let advanced = false;
        await this.coordinator.step(this.room, room => {
          if (!room.media || room.mediaVersion !== msg.mediaVersion || room.state.paused) return;
          const pos = timelinePosition(room, this.clock.now());
          if (pos < (room.media.duration || 0) - 3) return;
          const next = this.queue.shift() || null;
          this.loadMediaInStep(room, next);
          advanced = true;
        });
        if (advanced) await this.save();
        return;
      }

      if (msg.type === 'command') {
        const action = String(msg.action || '');
        const args = msg.args && typeof msg.args === 'object' ? msg.args : {};
        if (msg.epoch !== undefined || msg.expiresAt !== undefined) {
          const envCheck = validateCommandEnvelope(
            { epoch: msg.epoch, expiresAt: msg.expiresAt ?? this.clock.now() + 2500 },
            { expectedEpoch: this.room.epoch, now: this.clock.now() },
          );
          if (!envCheck.ok) {
            server.send(JSON.stringify({ type: 'error', message: 'Stale command.' }));
            return;
          }
        }
        if (action === 'room.allHosts') {
          if (actor.userId !== this.room.creatorId) return;
          this.allHosts = Boolean(args.enabled);
          await this.coordinator.step(this.room, room => {
            room.permissions = permissionsFor(this.allHosts);
            room.revision++;
          });
          await this.save();
          return;
        }
        if (action === 'room.kick') {
          if (!Policy.canKickParticipant(this.room, actor.userId, String(args.userId || ''))) return;
          await this.coordinator.dispatch(this.room, { type: 'kick', userId: String(args.userId) });
          await this.save();
          return;
        }
        if (action === 'queue.add' || action === 'queue.playNow') {
          if (!Policy.allowed(this.room, actor.userId, action === 'queue.playNow' ? 'chooseMedia' : 'addQueue')) return;
          const item = sanitizeMedia(args.item, actor.name);
          if (!item) return;
          const startPos = action === 'queue.playNow' ? Number(args.startPosition) || 0 : 0;
          await this.coordinator.step(this.room, room => {
            if (action === 'queue.playNow' || !room.media) {
              this.loadMediaInStep(room, item, startPos);
            } else {
              this.queue.push(item);
              room.revision++;
            }
          });
          await this.save();
          return;
        }
        if (action === 'queue.remove') {
          if (!Policy.allowed(this.room, actor.userId, 'editQueue')) return;
          await this.coordinator.step(this.room, room => {
            const idx = this.queue.findIndex(x => x.id === args.id);
            if (idx >= 0) { this.queue.splice(idx, 1); room.revision++; }
          });
          await this.save();
          return;
        }
        if (action === 'queue.next') {
          if (!Policy.allowed(this.room, actor.userId, 'chooseMedia')) return;
          await this.coordinator.step(this.room, room => {
            const next = this.queue.shift() || null;
            this.loadMediaInStep(room, next);
          });
          await this.save();
          return;
        }
        if (this.room.readinessTimedOut && (action === 'media.play' || action === 'media.toggle')) {
          const readyRes = await this.coordinator.dispatch(this.room, {
            type: 'command',
            actor,
            command: { action: 'media.ready.start', args: { readinessId: this.room.readinessId } },
          });
          if (!readyRes?.error) return;
        }
        const res = await this.coordinator.dispatch(this.room, {
          type: 'command',
          actor,
          command: { action, args },
        });
        if (res?.error) server.send(JSON.stringify({ type: 'error', message: res.error.message }));
      }
    });

    const onDrop = () => {
      if (!session) return;
      const { viewerId } = session;
      if (this.sockets.get(viewerId) === server) this.sockets.delete(viewerId);
      if (this.room && !this.room.closed) {
        void this.coordinator.dispatch(this.room, { type: 'disconnect', viewerId, planned: false });
      }
      void this.checkExpiry();
    };
    server.addEventListener('close', onDrop);
    server.addEventListener('error', onDrop);
    return new Response(null, { status: 101, webSocket: client });
  }
}
