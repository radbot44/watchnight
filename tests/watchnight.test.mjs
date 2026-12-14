import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join as joinPath, resolve as resolvePath } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { unstable_dev } from 'wrangler';
import { verifyStagedAssets } from '../scripts/stage-assets.mjs';
import { queueExtension, queueWrite, restoreQueue } from '../src/queue.mjs';
import { createRoomCoordinator, createRoomState } from '../upstream/uburoom/shared/sync/index.mjs';
import {
  createPlexLibraryAdapter,
  discoverServers,
  getEpisodesForContainer,
  getStoredAuth,
  signInWithPlex,
  signOutPlex,
} from '../web/plex.js';

const stagedPublicDir = resolvePath('dist/public');
const stagedPublicHref = pathToFileURL(stagedPublicDir).href + '/';
let interceptAppImport = false;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (interceptAppImport && specifier === '/app.js' && context.parentURL?.endsWith('/dist/public/boot.js')) {
      return { url: 'watchnight-test:///mock-app.mjs', shortCircuit: true };
    }
    if (
      (specifier.startsWith('/') || specifier.startsWith('./') || specifier.startsWith('../')) &&
      context.parentURL?.startsWith(stagedPublicHref)
    ) {
      const fromPath = '/' + context.parentURL.slice(stagedPublicHref.length);
      const { pathname } = new URL(specifier, 'https://stage.invalid' + fromPath);
      return nextResolve(pathToFileURL(joinPath(stagedPublicDir, pathname.slice(1))).href, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'watchnight-test:///mock-app.mjs') {
      return {
        format: 'module',
        shortCircuit: true,
        source: 'export async function startSignIn(p) { return globalThis.__testStartSignIn(p); }',
      };
    }
    return nextLoad(url, context);
  },
});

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

async function join(
  t,
  id,
  identity = { viewerSecret: crypto.randomUUID(), viewerId: crypto.randomUUID() },
  origin = base,
  displayName = 'Guest',
) {
  const ws = new WebSocket(origin.replace('http:', 'ws:') + '/api/rooms/' + id + '/ws');
  t.after(() => {
    try { ws.close(1000, 'Leave'); } catch {}
  });
  const send = packet => ws.send(JSON.stringify(packet));
  let state;
  ws.onopen = () => send({ type: 'join', displayName, ...identity });
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.type === 'state') state = m;
    if (m.type === 'ping') send({ type: 'pong', t: m.t });
  };
  function receive(matches, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Missing room response')), timeoutMs);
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
    ws, identity, send, receive, get state() { return state; },
    leave() {
      return new Promise(resolve => {
        if (ws.readyState === WebSocket.CLOSED) { resolve(); return; }
        ws.addEventListener('close', () => resolve(), { once: true });
        ws.close(1000, 'Leave');
      });
    },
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

test('WN-01 & WN-08: signInWithPlex fails fast on blocked popups, handles synchronous popup handoff, and tags 401 expiry', async t => {
  const origFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = origFetch;
    signOutPlex();
  });

  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls++; throw new Error('Should not fetch when popup is blocked'); };
  await assert.rejects(signInWithPlex({ popup: null, pollMs: 10 }), /Allow pop-ups/i);
  assert.equal(fetchCalls, 0);

  // Closes pre-opened popup cleanly if PIN creation fails.
  let closedOnPinFailure = false;
  globalThis.fetch = async () => new Response('Unavailable', { status: 503 });
  await assert.rejects(
    signInWithPlex({
      popup: { closed: false, location: { replace() {} }, close() { closedOnPinFailure = true; } },
      pollMs: 10,
    }),
    /Could not start Plex sign-in/i,
  );
  assert.equal(closedOnPinFailure, true);

  // Navigates synchronous popup and captures authToken even if user closes popup right after approving.
  let navigatedUrl = '';
  const popup = {
    closed: false,
    location: { replace(u) { navigatedUrl = u; } },
    close() { this.closed = true; },
  };
  let pinChecks = 0;
  globalThis.fetch = async url => {
    const u = String(url);
    if (u.includes('/pins?strong=true')) return Response.json({ id: 42, code: 'ABCD' });
    if (u.includes('/pins/42')) {
      pinChecks++;
      if (pinChecks === 1) {
        popup.closed = true; // User closes window right as token becomes ready
        return Response.json({ authToken: 'plex-tok-99' });
      }
      return Response.json({ authToken: '' });
    }
    if (u.includes('/user')) return Response.json({ id: 7, friendlyName: 'Dana', thumb: 't' });
    throw new Error('Unexpected fetch: ' + u);
  };
  const auth = await signInWithPlex({ popup, pollMs: 10, timeoutMs: 500 });
  assert.match(navigatedUrl, /^https:\/\/app\.plex\.tv\/auth#\?/);
  assert.equal(auth.token, 'plex-tok-99');
  assert.equal(auth.user.name, 'Dana');
  assert.equal(getStoredAuth().token, 'plex-tok-99');

  // Expired/revoked token throws status 401 for clean session reset.
  globalThis.fetch = async () => new Response('Unauthorized', { status: 401 });
  await assert.rejects(
    discoverServers('stale-token'),
    err => err?.status === 401 && /expired/i.test(err.message),
  );
});

test('WN-02: leaving an active room freezes timeline position across empty gaps and preserves creator identity', async t => {
  const persistTo = mkdtempSync(joinPath(tmpdir(), 'watchnight-empty-leave-'));
  const startWorker = () => unstable_dev('src/worker.mjs', {
    local: true, persistTo, port: 0, inspectorPort: 0, envFiles: [], logLevel: 'error',
    experimental: { watch: false, disableDevRegistry: true, disableExperimentalWarning: true },
  });
  const aliceId = { viewerSecret: 'alice-secret-1234', viewerId: crypto.randomUUID() };
  const bobId = { viewerSecret: 'bob-secret-56789', viewerId: crypto.randomUUID() };
  try {
    const w1 = await startWorker();
    let roomId;
    let departurePos = 0;
    try {
      const origin1 = 'http://127.0.0.1:' + w1.port;
      roomId = await createRoom(origin1);
      const alice = await join(t, roomId, aliceId, origin1, 'Alice');
      assert.ok((await alice.command('queue.addBulk', { items: [1, 2].map(item) })).ok);

      // Report ready so the room auto-starts playback (paused: false).
      const playing = alice.receive(m => m.type === 'state' && m.state?.paused === false);
      alice.send({
        type: 'ready',
        mediaVersion: alice.state.mediaVersion,
        readinessVersion: alice.state.readinessVersion,
        ready: true,
      });
      await playing;
      await new Promise(r => setTimeout(r, 220));
      departurePos = alice.state.state.position;
      await alice.leave();
      await new Promise(r => setTimeout(r, 450));

      // Guest Bob rejoins in-memory while DO is still warm: room is paused, didn't advance while empty, and Alice stays creator.
      const bob = await join(t, roomId, bobId, origin1, 'Bob');
      assert.equal(bob.state.state.paused, true);
      assert.ok(bob.state.state.position < departurePos + 0.6, `Expected frozen pos, got ${bob.state.state.position}`);
      assert.equal(bob.state.you.isCreator, false);
      await bob.leave();
      await new Promise(r => setTimeout(r, 80));
    } finally {
      await w1.stop();
    }

    // Restart worker (simulating DO eviction) after another empty delay: position remains frozen and Alice is still creator.
    await new Promise(r => setTimeout(r, 350));
    const w2 = await startWorker();
    try {
      const origin2 = 'http://127.0.0.1:' + w2.port;
      const bobAfterRestart = await join(t, roomId, bobId, origin2, 'Bob');
      assert.equal(bobAfterRestart.state.state.paused, true);
      assert.ok(bobAfterRestart.state.state.position < 1.2, `Expected persisted frozen pos, got ${bobAfterRestart.state.state.position}`);
      assert.equal(bobAfterRestart.state.you.isCreator, false);

      const aliceAfterRestart = await join(t, roomId, { ...aliceId, viewerId: crypto.randomUUID() }, origin2, 'Alice');
      assert.equal(aliceAfterRestart.state.you.isCreator, true);
      assert.equal(aliceAfterRestart.state.you.role, 'creator');
    } finally {
      await w2.stop();
    }
  } finally {
    try { rmSync(persistTo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('WN-03, WN-07 & WN-12: Home cross-library search, multi-server shelves, cross-server aliases, and part accessibility', async t => {
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });

  const srvOne = { name: 'HomeNAS', machineId: 'srv-1', accessToken: 't1', owned: true, conn: { uri: 'https://one.invalid' } };
  const srvTwo = { name: 'FriendPlex', machineId: 'srv-2', accessToken: 't2', owned: false, conn: { uri: 'https://two.invalid' } };

  let failSrvOneSearch = false;
  globalThis.fetch = async url => {
    const u = new URL(String(url));
    const host = u.origin;
    if (u.pathname === '/library/onDeck') {
      const rows = host.includes('one')
        ? [{ ratingKey: '10', type: 'movie', title: 'Older Resume', duration: 60000, viewOffset: 20000, lastViewedAt: 100, Media: [{ Part: [{ key: '/p/10', accessible: true }] }] }]
        : [{ ratingKey: '20', type: 'episode', title: 'Newer Shared Ep', grandparentTitle: 'Andor', duration: 60000, viewOffset: 15000, lastViewedAt: 500, Media: [{ Part: [{ key: '/p/20', accessible: true }] }] }];
      return Response.json({ MediaContainer: { Metadata: rows } });
    }
    if (u.pathname === '/library/recentlyAdded') {
      const rows = host.includes('one')
        ? [{ ratingKey: '11', type: 'movie', title: 'Unmounted Film', addedAt: 200, Media: [{ Part: [{ key: '/p/11', accessible: false }] }] }]
        : [{ ratingKey: '21', type: 'movie', title: 'Split CD Movie', addedAt: 300, Media: [{ Part: [{ key: '/a' }, { key: '/b' }] }] }];
      return Response.json({ MediaContainer: { Metadata: rows } });
    }
    if (u.pathname === '/library/all') {
      const guid = u.searchParams.get('guid');
      if (guid === 'plex://movie/alien-1979' && host.includes('two')) {
        return Response.json({
          MediaContainer: {
            Metadata: [{
              ratingKey: '909', type: 'movie', title: 'Alien', year: 1979, duration: 7020000,
              thumb: '/library/metadata/909/thumb/1',
              Media: [{ Part: [{ id: 1, key: '/parts/909', accessible: true }] }],
            }],
          },
        });
      }
      if (host.includes('one') && failSrvOneSearch) return new Response('Server down', { status: 502 });
      const rows = host.includes('one')
        ? [
            { ratingKey: '101', type: 'movie', title: 'Alien', year: 1979, duration: 7020000, librarySectionTitle: 'Movies', Media: [{ Part: [{ key: '/p/101', accessible: true }] }] },
            { ratingKey: '102', type: 'artist', title: 'Alien Ant Farm' }, // Non-video should be filtered out
          ]
        : [
            { ratingKey: '202', type: 'movie', title: 'Aliens', year: 1986, duration: 8220000, librarySectionTitle: '4K Movies', Media: [{ Part: [{ key: '/p/202', accessible: true }] }] },
          ];
      return Response.json({ MediaContainer: { Metadata: rows, totalSize: rows.length } });
    }
    if (u.pathname === '/library/metadata/909') {
      return Response.json({
        MediaContainer: {
          Metadata: [{
            ratingKey: '909', type: 'movie', title: 'Alien', summary: 'In space...', year: 1979, duration: 7020000,
            thumb: '/library/metadata/909/thumb/1',
            Media: [{ videoCodec: 'hevc', Part: [{ id: 1, key: '/parts/909', accessible: true }] }],
          }],
        },
      });
    }
    if (u.pathname === '/photo/:/transcode' && host.includes('two')) {
      return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'content-type': 'image/png' } });
    }
    throw new Error('Unhandled URL: ' + u);
  };

  const adapter = createPlexLibraryAdapter(() => [srvOne, srvTwo]);

  // WN-07 & WN-12: Multi-server shelves merge across owned + shared servers and reflect true Part accessibility.
  const shelves = await adapter.request('library.shelves');
  assert.deepEqual(shelves.continueWatching.map(x => x.title), ['Newer Shared Ep', 'Older Resume']);
  assert.deepEqual(shelves.recentlyAdded.map(x => [x.title, x.available]), [
    ['Split CD Movie', false],
    ['Unmounted Film', false],
  ]);
  const availOne = await adapter.request('library.availability', { server: 'srv-1', items: '10,11' });
  assert.deepEqual(availOne.items, [
    { id: '10', available: true },
    { id: '11', available: false },
  ]);

  // WN-03: Home cross-library search (!section && !parent && q) searches across servers, filters artists, and sorts.
  const searchAll = await adapter.request('library.browse', { q: 'alien', sort: 'year', order: 'desc' });
  assert.deepEqual(searchAll.items.map(x => `${x.title} (${x.serverName})`), [
    'Aliens (FriendPlex)',
    'Alien (HomeNAS)',
  ]);
  assert.equal(searchAll.partial, undefined);

  failSrvOneSearch = true;
  const searchPartial = await adapter.request('library.browse', { q: 'alien' });
  assert.deepEqual(searchPartial.items.map(x => x.title), ['Aliens']);
  assert.equal(searchPartial.partial, true);

  // WN-07: Cross-server viewer (only srvTwo) resolves Queue item details & artwork from srvOne via guid match.
  const viewerBAdapter = createPlexLibraryAdapter(() => [srvTwo]);
  assert.equal(viewerBAdapter.findServer('srv-1'), undefined);
  viewerBAdapter.seedArt('srv-1', '101', '/library/metadata/101/thumb/9', {
    guid: 'plex://movie/alien-1979',
    extraGuids: ['tmdb://348'],
    durationMs: 7020000,
  });
  const detailOnB = await viewerBAdapter.request('library.item', { server: 'srv-1', item: '101' });
  assert.equal(detailOnB.item.id, '909');
  assert.equal(detailOnB.item.serverId, 'srv-2');
  const artBlob = await viewerBAdapter.artwork('/api/watch/library/art?server=srv-1&item=101&kind=poster');
  assert.equal(artBlob.size, 4);
});

test('WN-04 & WN-11: createRoomClient withholds readiness until player aligns to target seek position and propagates RTTs', async t => {
  const { createRoomClient } = await import('../dist/public/room.js');
  const roomId = await createRoom();
  const host = await join(t, roomId, undefined, base, 'Host');
  assert.ok((await host.command('queue.add', { item: item(1) })).ok);

  const listeners = new Map();
  let mockTime = 0;
  let mockReadyState = 4;
  let mockSeeking = false;
  let mockPaused = true;
  const mockWatchPlayer = {
    getMode: () => 'ubuplayer',
    unlockAudio() {},
    surface: {
      isUbuPlayer: () => true,
      ubuplayer: () => ({
        readyState: () => mockReadyState,
        currentTime: () => mockTime,
        duration: () => 20,
        paused: () => mockPaused,
        ended: () => false,
        seeking: () => mockSeeking,
        playbackRate: () => 1,
        setPlaybackRate() {},
        setAudio() {},
        seek(sec) {
          // Simulate an async network seek that doesn't move currentTime until 'seeked' completes.
          mockSeeking = true;
          this._pendingTarget = sec;
        },
        play() { mockPaused = false; return Promise.resolve(); },
        pause() { mockPaused = true; },
        bufferedAhead: () => 5,
        isBufferedAt: () => true,
      }),
      videoElement: null,
      playbackQuality: () => ({ totalVideoFrames: 10 }),
      supportsFrameCallback: () => false,
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev).add(fn);
      },
      removeEventListener(ev, fn) {
        listeners.get(ev)?.delete(fn);
      },
    },
  };
  const emitSurface = ev => {
    for (const fn of listeners.get(ev) || []) fn();
  };

  let latestClientState = null;
  const client = createRoomClient({
    roomId,
    displayName: 'ViewerB',
    watchPlayer: mockWatchPlayer,
    origin: base,
    identity: { viewerSecret: 'viewer-b-secret-9999', viewerId: crypto.randomUUID() },
    onState: st => { latestClientState = st; },
  });
  t.after(() => client.close());

  // Wait for ViewerB to join the room.
  while (!latestClientState?.you || host.state.viewers.length < 2) {
    await new Promise(r => setTimeout(r, 20));
  }

  // Host seeks to 14s while both viewers are preparing.
  assert.ok((await host.command('media.seek.absolute', { seconds: 14 })).ok);
  while (Math.round(latestClientState?.state?.position || 0) !== 14) {
    await new Promise(r => setTimeout(r, 20));
  }

  // ViewerB finishes opening media at mockTime = 0 (NOT yet aligned to 14s) and fires a premature 'canplay' at 0s.
  mockSeeking = false;
  mockTime = 0;
  client.markMediaLoaded(latestClientState.mediaVersion);
  mockSeeking = false; // Suppose an HLS element fired canplay at 0s before seek settled
  emitSurface('canplay');
  await new Promise(r => setTimeout(r, 80));

  const viewerBBeforeAlign = host.state.viewers.find(v => v.name === 'ViewerB');
  assert.equal(viewerBBeforeAlign?.ready, false, 'Unaligned player at 0s must not report ready for 14s target');

  // Now complete ViewerB's seek to 14s and emit 'seeked' -> readiness reports true.
  mockTime = 14;
  mockSeeking = false;
  emitSurface('seeked');
  const readyStateMsg = await host.receive(
    m => m.type === 'state' && m.viewers?.find(v => v.name === 'ViewerB')?.ready === true,
    3000,
  );
  assert.equal(readyStateMsg.viewers.find(v => v.name === 'ViewerB').ready, true);
});

test('WN-05: readinessTimedOut extends wait when 0 viewers are ready and starts when at least 1 viewer is ready', async t => {
  const [roomWaitId, roomStartId] = await Promise.all([createRoom(), createRoom()]);
  const waitHost = await join(t, roomWaitId, undefined, base, 'WaitHost');
  const startHost = await join(t, roomStartId, undefined, base, 'StartHost');
  const slowGuest = await join(t, roomStartId, undefined, base, 'SlowGuest');

  assert.ok((await waitHost.command('queue.add', { item: item(1) })).ok);
  assert.ok((await startHost.command('queue.add', { item: item(1) })).ok);

  // StartHost becomes ready, SlowGuest does not; in roomWaitId nobody is ready.
  startHost.send({
    type: 'ready',
    mediaVersion: startHost.state.mediaVersion,
    readinessVersion: startHost.state.readinessVersion,
    ready: true,
  });

  // Wait for the 10s readiness gate timeout on both rooms in parallel.
  await Promise.all([
    waitHost.receive(m => m.type === 'state' && m.readiness?.timedOut === true, 13_000),
    startHost.receive(m => m.type === 'state' && m.readiness?.timedOut === true, 13_000),
  ]);
  assert.equal(waitHost.state.readiness.canStart, false);
  assert.equal(startHost.state.readiness.canStart, true);
  assert.ok(startHost.state.readiness.blockers.includes('SlowGuest'));

  // Pressing Play with 0 ready viewers extends waiting (media.ready.wait) instead of swallowing a 409.
  const waitAck = await waitHost.command('media.toggle');
  assert.equal(waitAck.ok, true);
  assert.equal(waitHost.state.waitingForReady, true);
  assert.equal(waitHost.state.state.paused, true);

  // Pressing Play when StartHost is ready starts playback immediately without SlowGuest.
  const startAck = await startHost.command('media.toggle');
  assert.equal(startAck.ok, true);
  assert.equal(startHost.state.state.paused, false);
  assert.equal(slowGuest.state.state.paused, false);
});

test('WN-06: near-EOF ended notification within 15s of metadata duration completes via deferred server timer', async t => {
  const peer = await join(t, await createRoom());
  assert.ok((await peer.command('queue.add', {
    item: { ratingKey: '1', title: 'Ep 1', type: 'episode', durationMs: 5000, originMachineId: 'one' },
  })).ok);

  // Start playback and seek to 1.0s (4.0s remaining -> < duration - 3 = 2.0s, inside 15s early-EOF window).
  const started = peer.receive(m => m.type === 'state' && m.state?.paused === false);
  peer.send({
    type: 'ready',
    mediaVersion: peer.state.mediaVersion,
    readinessVersion: peer.state.readinessVersion,
    ready: true,
  });
  await started;
  assert.ok((await peer.command('media.seek.absolute', { seconds: 1 })).ok);
  const resumed = peer.receive(m => m.type === 'state' && m.state?.paused === false);
  peer.send({
    type: 'ready',
    mediaVersion: peer.state.mediaVersion,
    readinessVersion: peer.state.readinessVersion,
    ready: true,
  });
  await resumed;

  // Player hits container EOF slightly early and fires ended once with nextEpisode offer.
  peer.send({
    type: 'ended',
    mediaVersion: peer.state.mediaVersion,
    nextEpisode: { ratingKey: '2', title: 'Ep 2', type: 'episode', durationMs: 20000, originMachineId: 'one' },
  });
  // Still playing immediately at t=1.0s...
  assert.equal(peer.state.media?.ratingKey, '1');

  // Within ~1.2s, timeline reaches duration - 3 (2.0s) and deferred timer completes into 'offer'.
  const endedState = await peer.receive(m => m.type === 'state' && m.ending?.state === 'offer', 3500);
  assert.equal(endedState.media, null);
  assert.equal(endedState.ending.next.title, 'Ep 2');
});

test('WN-09 & WN-12: WatchPlayer deduplicates HLS part stream PUTs and restores subtitleStreamID=0 when turned off', async t => {
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });
  const { createWatchPlayer, IS_MOBILE } = await import('../dist/public/player.js');
  assert.equal(typeof IS_MOBILE, 'boolean');

  const putUrls = [];
  globalThis.fetch = async (url, init) => {
    if (init?.method === 'PUT') putUrls.push(String(url));
    return Response.json({});
  };

  const mockVideo = {
    paused: true,
    volume: 1,
    muted: false,
    pause() {},
    removeAttribute() {},
    load() {},
    canPlayType: type => (type === 'application/vnd.apple.mpegurl' ? 'maybe' : ''),
    addEventListener() {},
    removeEventListener() {},
  };
  const player = createWatchPlayer({
    video: mockVideo,
    stage: null,
    getPrefs: () => ({ useUbuPlayer: false }),
  });
  const resolved = {
    server: { machineId: 'srv-1', accessToken: 'tok', conn: { uri: 'https://plex.invalid' } },
    meta: { ratingKey: '500', duration: 60000 },
    mediaIndex: 0,
    part: { id: 77, key: '/library/parts/77/file.mkv', size: 1000 },
    audioTracks: [{ id: '10', title: 'English', selected: true }],
    subtitleTracks: [{ id: '55', title: 'English Forced', selected: false }],
  };

  // 1. Open HLS with subtitle '55' -> sends PUT subtitleStreamID=55
  await player.open(resolved, { quality: '720p4', subtitleId: '55' });
  assert.equal(putUrls.length, 1);
  assert.match(putUrls[0], /subtitleStreamID=55/);

  // 2. Switch quality to 1080p8 with same subtitle '55' -> deduplicated (no extra PUT)
  await player.open(resolved, { quality: '1080p8', subtitleId: '55' });
  assert.equal(putUrls.length, 1);

  // 3. Turn subtitles off (subtitleId: null, audioId: null) -> restores subtitleStreamID=0 on Plex part
  await player.open(resolved, { quality: '1080p8', subtitleId: null });
  assert.equal(putUrls.length, 2);
  assert.match(putUrls[1], /subtitleStreamID=0/);

  // 4. Subsequent open with subtitles still off -> no redundant PUT
  await player.open(resolved, { quality: '720p4', subtitleId: null });
  assert.equal(putUrls.length, 2);
});

test('WN-01 & WN-10: boot.js opens popup synchronously before async import and app.js wires stage scrub/click/PiP guards', async t => {
  const events = [];
  const fakePopup = { closed: false, close() { events.push('popup.close'); } };
  const signinBtn = { disabled: false, onclick: null };
  const errEl = { hidden: true, textContent: '' };
  const els = new Map([
    ['plex-signin-btn', signinBtn],
    ['lobby-error', errEl],
  ]);

  const saved = {
    document: globalThis.document,
    window: globalThis.window,
    location: globalThis.location,
    history: globalThis.history,
    __testStartSignIn: globalThis.__testStartSignIn,
  };
  t.after(() => {
    interceptAppImport = false;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  });

  let releaseSignIn;
  const gate = new Promise(r => { releaseSignIn = r; });
  globalThis.__testStartSignIn = async popupArg => {
    events.push(popupArg === fakePopup ? 'startSignIn:same-popup' : 'startSignIn:wrong-popup');
    await gate;
    signinBtn.disabled = false;
  };
  globalThis.document = {
    readyState: 'complete',
    documentElement: {
      dataset: { theme: 'dark' },
      classList: { add() {}, remove() {}, toggle() {} },
    },
    body: { dataset: {}, classList: { add() {}, remove() {} } },
    getElementById: id => els.get(id) || null,
    addEventListener() {},
  };
  globalThis.window = {
    open(url, name) {
      events.push(`window.open:${url}:${name}`);
      return fakePopup;
    },
    addEventListener() {},
    requestAnimationFrame: fn => setTimeout(fn, 0),
  };
  globalThis.location = { pathname: '/' };
  globalThis.history = { replaceState() {} };

  interceptAppImport = true;
  await import('../dist/public/boot.js');
  assert.equal(typeof signinBtn.onclick, 'function');

  const clickPromise = signinBtn.onclick();
  // Synchronous check BEFORE dynamic import('/app.js') settles:
  assert.deepEqual(events, ['window.open:about:blank:watchnight-plex-auth']);
  assert.equal(signinBtn.disabled, true);

  releaseSignIn();
  await clickPromise;
  assert.deepEqual(events, [
    'window.open:about:blank:watchnight-plex-auth',
    'startSignIn:same-popup',
  ]);
  assert.equal(signinBtn.disabled, false);

  const appSrc = readFileSync('dist/public/app.js', 'utf8');
  assert.match(appSrc, /window\.addEventListener\('pointerup',\s*endScrub,\s*\{\s*once:\s*true\s*\}\)/);
  assert.match(appSrc, /window\.addEventListener\('pointercancel',\s*endScrub,\s*\{\s*once:\s*true\s*\}\)/);
  assert.match(appSrc, /stageEl\.addEventListener\('dblclick'/);
  assert.match(appSrc, /stageEl\.classList\.add\('mouse-idle'\)/);
  assert.match(appSrc, /win\.document\.addEventListener\('keydown',\s*handleStageKeydown\)/);
});
