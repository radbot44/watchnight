import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { after, before, test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { chromium, firefox } from 'playwright-core';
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

function clip() {
  return execFileSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=size=160x90:rate=24',
    '-f', 'lavfi', '-i', 'anullsrc', '-t', '20', '-c:v', 'libx264', '-g', '24',
    '-c:a', 'aac', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1',
  ], { timeout: 15000 });
}

for (const engine of [chromium, firefox]) {
  test(engine.name() + ' Plex and room lifecycle', { timeout: 45000 }, async t => {
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    const errors = [], sections = [], parts = [];
    const video = clip();
    let slow = Promise.withResolvers();
    const metadata = Promise.withResolvers();
    page.on('pageerror', e => errors.push(e.message));
    await page.context().route('**/*', async route => {
      const { origin, hostname, pathname } = new URL(route.request().url());
      if (origin === base) return route.continue();
      const json = data => route.fulfill({ json: data });
      if (pathname === '/api/v2/pins') return json({ id: 1, code: 'TEST' });
      if (pathname === '/api/v2/pins/1') return json({ authToken: 'fixture' });
      if (pathname === '/api/v2/user') return json({ id: 101, username: 'Alex' });
      if (pathname === '/api/v2/resources') return json(['one', 'two'].map(name => ({
        provides: 'server', name, clientIdentifier: name, accessToken: 'fixture',
        connections: [{ uri: 'https://' + name + '.invalid', protocol: 'https', local: true }],
      })));
      if (pathname === '/identity' && hostname === 'two.invalid') await slow.promise;
      if (pathname === '/library/sections') {
        sections.push(hostname);
        return json({ MediaContainer: { Directory: [{ key: '1', type: 'movie', title: hostname }] } });
      }
      if (pathname.startsWith('/library/metadata/')) {
        const key = pathname.split('/').pop();
        if (key === '2') await metadata.promise;
        return json({ MediaContainer: { Metadata: [{
          ...item(key), duration: 20000, Media: [{ Part: [{ key: '/parts/' + key, size: video.length }] }],
        }] } });
      }
      if (pathname.startsWith('/parts/')) {
        parts.push(pathname);
        const [start, last] = route.request().headers().range.slice(6).split('-').map(Number);
        const end = Math.min(last || video.length - 1, video.length - 1);
        return route.fulfill({ status: 206, body: video.subarray(start, end + 1), headers: {
          'content-type': 'video/mp4', 'access-control-allow-origin': '*', 'accept-ranges': 'bytes',
          'access-control-expose-headers': 'Content-Range',
          'content-range': 'bytes ' + start + '-' + end + '/' + video.length,
        } });
      }
      return json({ MediaContainer: {} });
    });
    await t.test('signed-out lobby and invite preview stay lightweight until Plex sign-in', async () => {
      const id = await createRoom();
      const host = await join(t, id);
      const link = base + '/r/' + id;
      const external = [];
      const scripts = [];
      const track = req => {
        const u = new URL(req.url());
        if (!req.url().startsWith(base)) external.push(u.pathname);
        else if (u.pathname.endsWith('.js') || u.pathname.endsWith('.mjs')) scripts.push(u.pathname);
      };
      page.on('request', track);
      await page.setViewportSize({ width: 1280, height: 720 });
      await page.goto(base);
      await page.locator('#plex-signin-btn').waitFor();
      assert.deepEqual([...new Set(scripts)].sort(), ['/boot.js', '/theme.js']);
      assert.ok(await page.locator('#join-form').isHidden());
      assert.ok(await page.locator('#create-room-btn').isHidden());
      assert.ok(await page.locator('#options-content').isHidden());
      assert.ok(await page.locator('#queue-content').isHidden());
      assert.ok(await page.locator('#library-content').isHidden());
      assert.ok(await page.locator('#options-title').isVisible());
      assert.ok(await page.locator('#queue-signed-out-header').isVisible());
      assert.ok(await page.locator('#library-heading').isVisible());
      const themeBefore = await page.evaluate(() => document.documentElement.dataset.theme);
      await page.locator('#theme-toggle').click();
      const themeAfter = await page.evaluate(() => document.documentElement.dataset.theme);
      assert.notEqual(themeAfter, themeBefore);
      await page.locator('#theme-toggle').click();
      assert.deepEqual([...new Set(scripts)].sort(), ['/boot.js', '/theme.js']);

      assert.ok((await host.command('queue.add', { item: item(1) })).ok);
      scripts.length = 0;
      await page.goto(link);
      await page.waitForFunction(() => document.querySelector('#lobby-heading')?.textContent === 'Join the watch party');
      assert.match(await page.locator('#lobby-pitch').textContent(), /1 watching Film 1/);
      assert.deepEqual([...new Set(scripts)].sort(), ['/boot.js', '/theme.js']);
      assert.equal(page.url(), link);
      assert.equal(host.state.viewers.length, 1);
      assert.deepEqual(external, []);

      host.send({ type: 'ready', ready: true, mediaVersion: host.state.mediaVersion, readinessVersion: host.state.readinessVersion });
      slow.resolve();
      await page.locator('#plex-signin-btn').click();
      await page.waitForFunction(() => document.querySelector('#account-name').textContent === 'Alex');
      await page.waitForFunction(() => document.querySelector('#time').textContent !== '0:00');
      assert.ok(scripts.includes('/app.js'));
      assert.equal(page.url(), link);
      assert.equal(host.state.viewers.length, 2);
      assert.ok(await page.locator('#options-content').isVisible());
      assert.ok(await page.locator('#queue-content').isVisible());
      assert.ok(await page.locator('#library-content').isVisible());
      assert.ok(await page.locator('#queue-signed-out-header').isHidden());

      await page.locator('#signout-btn').evaluate(button => button.click());
      await page.goto('about:blank');
      scripts.length = 0;
      await page.goto(base + '/r/notreserved');
      await page.locator('#lobby-error').waitFor();
      assert.equal(await page.locator('#lobby-error').textContent(), 'This room doesn’t exist or has expired.');
      assert.equal(new URL(page.url()).pathname, '/');
      assert.deepEqual([...new Set(scripts)].sort(), ['/boot.js', '/theme.js']);
      assert.ok(await page.locator('#join-form').isHidden());
      assert.ok(await page.locator('#plex-signin-btn').isVisible());
      page.off('request', track);
    });

    await page.setViewportSize({ width: 1280, height: 720 });
    slow = Promise.withResolvers();
    await page.addInitScript(() => {
      localStorage.setItem('watchnight.plex.token', 'fixture');
      localStorage.setItem('watchnight.plex.user', JSON.stringify({ id: '100', name: 'Owner' }));
    });
    await t.test('sign-out cancels in-flight server discovery', async () => {
      const probe = page.waitForRequest('https://two.invalid/identity*');
      await page.goto(base);
      await probe;
      // The normal probe deadline is 2.5s. A timeout must not count as cancellation.
      const aborted = page.waitForEvent('requestfailed', {
        predicate: req => req.url().startsWith('https://two.invalid/identity'), timeout: 1500,
      });
      await page.locator('#signout-btn').evaluate(button => button.click());
      await aborted;
    });

    sections.length = 0;
    parts.length = 0;
    const fast = page.waitForResponse('https://one.invalid/identity*');
    await page.goto(base);
    await fast;
    slow.resolve();
    await t.test('both servers reach the catalog even when the second probe finishes later', async () => {
      await page.getByText('two.invalid', { exact: true }).first().waitFor({ state: 'attached', timeout: 3500 });
      assert.deepEqual(sections.sort(), ['one.invalid', 'two.invalid']);
    });

    await t.test('leaving releases listeners on the shared player surface', async () => {
      const retained = await page.evaluate(async ids => {
        const { createRoomClient } = await import('/room.js');
        const { createWatchPlayer } = await import('/player.js');
        const watchPlayer = createWatchPlayer({ video: document.createElement('video'), stage: document.createElement('div') });
        const { surface } = watchPlayer;
        const active = new Set();
        for (const method of ['addEventListener', 'removeEventListener']) {
          const original = surface[method];
          surface[method] = (type, fn) => {
            if (method === 'addEventListener') active.add(fn);
            else active.delete(fn);
            original(type, fn);
          };
        }
        for (const roomId of ids) {
          const joined = Promise.withResolvers();
          const client = createRoomClient({ roomId, watchPlayer, onState: joined.resolve });
          await joined.promise;
          client.close();
        }
        return active.size;
      }, [await createRoom(), await createRoom()]);
      assert.equal(retained, 0);
    });

    await page.locator('#create-room-btn').click();
    await page.locator('.room-person').first().waitFor({ state: 'attached' });
    await page.locator('#close-room').evaluate(button => button.click());
    await page.locator('#create-room-btn').click();
    await page.locator('.room-person').first().waitFor({ state: 'attached' });
    const guest = await join(t, page.url().split('/').pop());
    assert.ok((await guest.command('queue.add', { item: item(1) })).ok);
    guest.send({ type: 'stream', mediaVersion: guest.state.mediaVersion, available: false });
    await page.waitForFunction(() => Number(document.querySelector('#timeline').value) >= 1 && document.querySelector('#time').textContent !== '0:00');
    await page.evaluate(() => {
      const button = document.querySelector('.room-person button');
      button.focus();
      window.kept = { button, option: document.querySelector('#quality option') };
    });
    await page.waitForFunction(() => Number(document.querySelector('#timeline').value) >= 3);
    await t.test('sync ticks preserve focused participants and track options', async () => {
      assert.ok(await page.evaluate(() => document.activeElement === kept.button && kept.option.isConnected));
    });
    assert.ok(parts.includes('/parts/1'));

    await page.locator('#all-hosts-switch').evaluate(button => button.click());
    await page.waitForFunction(() => document.querySelectorAll('.room-roster-role[title="Host"]').length === 0);
    await page.locator('#all-hosts-switch').evaluate(button => button.click());
    await page.waitForSelector('.room-roster-role[title="Host"]', { state: 'attached' });
    const pending = page.waitForRequest('**/library/metadata/2?*');
    assert.ok((await guest.command('queue.playNow', { item: item(2) })).ok);
    await pending;
    const cancelled = page.waitForEvent('requestfailed', {
      predicate: req => req.url().includes('/library/metadata/2?'), timeout: 2500,
    });
    await page.locator('#signout-btn').evaluate(button => button.click());
    metadata.resolve();
    await cancelled;
    await page.locator('#plex-signin-btn').waitFor();
    assert.ok(!parts.includes('/parts/2'));
    assert.deepEqual(errors, []);
  });
}
