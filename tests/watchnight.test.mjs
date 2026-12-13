import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { after, before, test } from 'node:test';
import { unstable_dev } from 'wrangler';
import { verifyStagedAssets } from '../scripts/stage-assets.mjs';
import { queueExtension, queueWrite, restoreQueue } from '../src/queue.mjs';
import { createRoomCoordinator, createRoomState } from '../upstream/uburoom/shared/sync/index.mjs';
import { createPlexLibraryAdapter, getEpisodesForContainer } from '../web/plex.js';

let worker, base;
before(async () => {
  worker = await unstable_dev('src/worker.mjs', {
    local: true, persist: false, port: 0, inspectorPort: 0, envFiles: [], logLevel: 'error',
    experimental: { watch: false, disableDevRegistry: true, disableExperimentalWarning: true },
  });
  base = 'http://127.0.0.1:' + worker.port;
});
after(() => worker?.stop());

async function createRoom(origin = base) {
  const res = await fetch(origin + '/api/rooms', { method: 'POST' });
  assert.equal(res.status, 201);
  return (await res.json()).roomId;
}

const item = key => ({ ratingKey: String(key), title: 'Film ' + key, durationMs: 20000, originMachineId: 'one' });

async function join(t, id, identity = { viewerSecret: crypto.randomUUID(), viewerId: crypto.randomUUID() }, origin = base) {
  const ws = new WebSocket(origin.replace('http:', 'ws:') + '/api/rooms/' + id + '/ws');
  t.after(() => ws.close(1000, 'Leave'));
  const send = packet => ws.send(JSON.stringify(packet));
  let state;
  ws.onopen = () => send({ type: 'join', displayName: 'Guest', ...identity });
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.type === 'state') state = m;
    if (m.type === 'ping') send({ type: 'pong' });
  };
  function receive(matches) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Missing room response')), 5000);
      function read(e) {
        const msg = JSON.parse(e.data);
        if (!matches(msg)) return;
        ws.removeEventListener('message', read);
        clearTimeout(timer);
        resolve(msg);
      }
      ws.addEventListener('message', read);
    });
  }
  const first = await receive(m => m.type === 'state' || m.type === 'error');
  if (first.type === 'error') throw new Error(first.message);
  return {
    identity, send, get state() { return state; },
    command(action, args = {}, seen = state) {
      const reqId = crypto.randomUUID();
      const ack = receive(m => m.reqId === reqId);
      send({ type: 'command', reqId, action, args, epoch: seen.epoch,
        mediaVersion: seen.mediaVersion, expiresAt: Date.now() + 2500 });
      return ack;
    },
  };
}

test('two viewers advancing the same title only advance once', async t => {
  const id = await createRoom();
  const a = await join(t, id);
  const b = await join(t, id);
  assert.ok((await a.command('queue.addBulk', { items: [1, 2, 3].map(item) })).ok);
  const first = a.state;
  const results = await Promise.all([a, b].map(peer => peer.command('media.next', {}, first)));
  assert.deepEqual(results.map(x => x.status || 200).sort(), [200, 409]);
  assert.equal(a.state.media.ratingKey, '2');
  assert.equal((await b.command('media.seek.absolute', { seconds: 10 }, first)).status, 409);
  assert.equal(a.state.state.position, 0);
  assert.ok((await a.command('media.next')).ok);
  assert.equal(a.state.media.ratingKey, '3');
});

test('a superseded socket closing cannot disconnect its replacement', async t => {
  const id = await createRoom();
  const first = await join(t, id);
  await assert.rejects(join(t, id, { ...first.identity, viewerSecret: crypto.randomUUID() }), /identity mismatch/i);
  assert.ok((await first.command('queue.list')).ok);
  const next = await join(t, id, first.identity);
  assert.ok((await next.command('queue.add', { item: item(1) })).ok);
  assert.equal(next.state.viewers.length, 1);
  assert.equal(next.state.viewers[0].connected, true);
});

test('an explicit Plex server cannot fall back to the same numeric key on another server', () => {
  const one = { machineId: 'one', owned: true };
  const adapter = createPlexLibraryAdapter(() => [one]);
  assert.equal(adapter.findServer(), one);
  assert.ok(!adapter.findServer('two'));
});

test('failed save leaves live queue unchanged and skips unchanged list writes', async () => {
  let failSave = true;
  let changes = 0;
  const writes = [];
  const room = createRoomState({ roomId: 'test', creatorId: 'u1', creatorName: 'Host', now: 1000 });
  Object.assign(room, restoreQueue({}));
  const coordinator = createRoomCoordinator({
    authorize: () => true,
    now: () => 1000,
    extensions: queueExtension,
    onPersist: async draft => {
      if (failSave) throw new Error('storage write failed');
      writes.push(queueWrite(draft, room));
    },
    onChange: () => { changes++; },
  });
  coordinator.add(room);

  const failed = await coordinator.dispatch(room, {
    type: 'queueChange',
    edit(draft) {
      draft.queue.push({ id: 'q1', title: 'Film 1' });
      draft.queueRevision++;
      draft.revision++;
    },
  });
  assert.match(failed.error?.message || '', /storage write failed/);
  assert.deepEqual(room.queue, []);
  assert.equal(room.queueRevision, 0);
  assert.equal(changes, 0);

  failSave = false;
  const saved = await coordinator.dispatch(room, {
    type: 'queueChange',
    edit(draft) {
      draft.queue.push({ id: 'q1', title: 'Film 1' });
      draft.queueRevision++;
      draft.revision++;
    },
  });
  assert.ok(!saved.error);
  assert.equal(room.queue.length, 1);
  assert.equal(room.queueRevision, 1);
  assert.equal(changes, 1);
  assert.deepEqual(Object.keys(writes[0]), ['queue']);
  // Timeline checkpoints save the live room without touching queue/history.
  assert.deepEqual(queueWrite(room, room), {});

  // Countdown intermissions downgrade to manual upNext/finished after a restart.
  const withNext = restoreQueue({
    ending: { state: 'countdown', completed: { id: 'c1' }, next: { id: 'q1' }, countdown: { endsAt: 5000 } },
    queueRevision: 4,
    autoplay: false,
  }, [{ id: 'q1' }], [{ id: 'c1' }]);
  assert.equal(withNext.ending.state, 'upNext');
  assert.equal(withNext.ending.countdown, undefined);
  assert.equal(withNext.queueRevision, 4);
  assert.equal(withNext.autoplay, false);
  const withoutNext = restoreQueue({
    ending: { state: 'countdown', completed: { id: 'c1' }, next: null, countdown: { endsAt: 5000 } },
  });
  assert.equal(withoutNext.ending.state, 'finished');
  coordinator.close();
});

test('restart preserves the room queue and history', async t => {
  const persistTo = mkdtempSync(joinPath(tmpdir(), 'watchnight-restart-'));
  const startWorker = () => unstable_dev('src/worker.mjs', {
    local: true, persistTo, port: 0, inspectorPort: 0, envFiles: [], logLevel: 'error',
    experimental: { watch: false, disableDevRegistry: true, disableExperimentalWarning: true },
  });
  let roomId;
  try {
    const w1 = await startWorker();
    try {
      const origin1 = 'http://127.0.0.1:' + w1.port;
      roomId = await createRoom(origin1);
      const peer = await join(t, roomId, undefined, origin1);
      assert.ok((await peer.command('queue.addBulk', { items: [1, 2, 3].map(item) })).ok);
      assert.ok((await peer.command('media.next')).ok);
      assert.equal(peer.state.media.ratingKey, '2');
    } finally {
      await w1.stop();
    }

    const w2 = await startWorker();
    try {
      const origin2 = 'http://127.0.0.1:' + w2.port;
      const peer2 = await join(t, roomId, undefined, origin2);
      assert.equal(peer2.state.media.ratingKey, '2');
      const upcoming = await peer2.command('queue.list');
      assert.ok(upcoming.ok);
      assert.deepEqual(upcoming.items.map(x => x.ratingKey), ['3']);
      const history = await peer2.command('queue.history.list');
      assert.ok(history.ok);
      assert.deepEqual(history.items.map(x => x.ratingKey), ['1']);
    } finally {
      await w2.stop();
    }
  } finally {
    try { rmSync(persistTo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('bulk add reports actual count and truncation, including a full queue, and strips extra fields', async t => {
  const empty100 = await join(t, await createRoom());
  const r100 = await empty100.command('queue.addBulk', {
    items: Array.from({ length: 100 }, (_, i) => ({
      ...item(i + 1),
      partKey: '/parts/' + (i + 1),
      width: 1920,
      bitrateKbps: 8000,
      audioTracks: [{ id: '1' }],
      subtitleTracks: [{ id: '2' }],
    })),
  });
  assert.equal(r100.ok, true);
  assert.equal(r100.added, 100);
  assert.equal(r100.truncated, false);
  assert.equal(empty100.state.media.partKey, undefined);
  assert.equal(empty100.state.media.audioTracks, undefined);
  assert.equal(empty100.state.media.width, undefined);

  const empty101 = await join(t, await createRoom());
  const r101 = await empty101.command('queue.addBulk', {
    items: Array.from({ length: 101 }, (_, i) => item(i + 1)),
  });
  assert.equal(r101.ok, true);
  assert.equal(r101.added, 101);
  assert.equal(r101.truncated, false);
  // Queue is now full (1 playing + 100 upcoming).
  const full = await empty101.command('queue.addBulk', { items: [item(200), item(201)] });
  assert.equal(full.ok, false);
  assert.equal(full.status, 400);
  assert.match(full.message, /queue limit/i);
  assert.equal(empty101.state.queueSummary.queueLength, 100);

  const empty102 = await join(t, await createRoom());
  const r102 = await empty102.command('queue.addBulk', {
    items: Array.from({ length: 102 }, (_, i) => item(i + 1)),
  });
  assert.equal(r102.ok, true);
  assert.equal(r102.added, 101);
  assert.equal(r102.truncated, true);

  // Partially full queue truncates to remaining capacity.
  const partial = await join(t, await createRoom());
  assert.ok((await partial.command('queue.addBulk', {
    items: Array.from({ length: 99 }, (_, i) => item(i + 1)),
  })).ok); // 1 playing + 98 queued
  const overflow = await partial.command('queue.addBulk', { items: [item(200), item(201), item(202)] });
  assert.equal(overflow.ok, true);
  assert.equal(overflow.added, 2);
  assert.equal(overflow.truncated, true);
  assert.equal(partial.state.queueSummary.queueLength, 100);

  // Client-side episode selection carries truncation across 101 vs 102 playable episodes.
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  const makeRows = count => [
    { ratingKey: 'bad', title: 'Missing', duration: 20000, Media: [{ Part: [{ key: '/p/bad', accessible: false }] }] },
    ...Array.from({ length: count }, (_, i) => ({
      ratingKey: String(i + 1), title: 'Ep ' + (i + 1), type: 'episode', duration: 20000,
      Media: [{ Part: [{ key: '/p/' + (i + 1), accessible: true }] }],
    })),
  ];
  let rows = makeRows(101);
  globalThis.fetch = async () => new Response(JSON.stringify({ MediaContainer: { Metadata: rows } }));
  const server = { machineId: 'one', conn: { uri: 'https://one.invalid' }, accessToken: 'tok' };
  const exact = await getEpisodesForContainer(server, '10', 'season', 'Alex');
  assert.equal(exact.items.length, 101);
  assert.equal(exact.truncated, false);
  rows = makeRows(102);
  const capped = await getEpisodesForContainer(server, '10', 'season', 'Alex');
  assert.equal(capped.items.length, 101);
  assert.equal(capped.truncated, true);
});

test('shared history restore and ending rules work in WatchNight rooms', async t => {
  const peer = await join(t, await createRoom());
  assert.ok((await peer.command('queue.addBulk', { items: [1, 2, 3, 4].map(item) })).ok);
  assert.ok((await peer.command('media.next')).ok); // 1 -> history, 2 playing
  assert.ok((await peer.command('media.next')).ok); // 2 -> history, 3 playing
  const historyBefore = await peer.command('queue.history.list');
  assert.deepEqual(historyBefore.items.map(x => x.ratingKey), ['2', '1']);
  const firstEntry = historyBefore.items[1];
  const goBack = await peer.command('queue.history.goBack', { entryId: firstEntry.id });
  assert.ok(goBack.ok);
  assert.equal(peer.state.media.ratingKey, '1');
  const queueAfter = await peer.command('queue.list');
  assert.deepEqual(queueAfter.items.map(x => x.ratingKey), ['2', '3', '4']);
  const historyAfter = await peer.command('queue.history.list');
  assert.equal(historyAfter.items.length, 0);

  // Fill queue to 100: goBack (restore) is rejected atomically, replay still succeeds.
  assert.ok((await peer.command('media.next')).ok); // 1 -> history, 2 playing, queue=[3,4]
  assert.ok((await peer.command('queue.addBulk', {
    items: Array.from({ length: 98 }, (_, i) => item(i + 10)),
  })).ok); // queue now 100
  const histFull = await peer.command('queue.history.list');
  const blocked = await peer.command('queue.history.goBack', { entryId: histFull.items[0].id });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 400);
  assert.equal(peer.state.media.ratingKey, '2');
  const replayed = await peer.command('queue.history.replay', { entryId: histFull.items[0].id });
  assert.equal(replayed.ok, true);
  assert.equal(peer.state.media.ratingKey, '1');
});

test('staged assets pass verification and catch broken imports or notice drift', t => {
  const hlsPkg = JSON.parse(readFileSync('node_modules/hls.js/package.json', 'utf8'));
  verifyStagedAssets('dist/public', hlsPkg.version);

  const dir = mkdtempSync(joinPath(tmpdir(), 'watchnight-stage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(joinPath(dir, 'vendor'), { recursive: true });
  writeFileSync(joinPath(dir, 'index.html'), '<script type="module" src="/boot.js"></script>');
  writeFileSync(joinPath(dir, 'boot.js'), "import '/missing.js';\n");
  writeFileSync(joinPath(dir, 'vendor', 'hls.mjs'), 'export default {};\n');
  writeFileSync(joinPath(dir, 'vendor', 'THIRD_PARTY_NOTICES.txt'), `hls.js ${hlsPkg.version} (Apache-2.0)\n`);
  assert.throws(() => verifyStagedAssets(dir, hlsPkg.version), /missing\.js/);

  writeFileSync(joinPath(dir, 'boot.js'), 'export const ok = true;\n');
  writeFileSync(joinPath(dir, 'vendor', 'THIRD_PARTY_NOTICES.txt'), 'hls.js 0.0.1 (Apache-2.0)\n');
  assert.throws(() => verifyStagedAssets(dir, hlsPkg.version), /THIRD_PARTY_NOTICES\.txt/);
});
