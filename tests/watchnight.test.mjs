import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { chromium, firefox } from 'playwright-core';
import { unstable_dev } from 'wrangler';
import { createPlexLibraryAdapter } from '../web/plex.js';

let worker, base;
before(async () => {
  worker = await unstable_dev('src/worker.mjs', {
    local: true, persist: false, port: 0, inspectorPort: 0, envFiles: [], logLevel: 'error',
    experimental: { watch: false, disableDevRegistry: true, disableExperimentalWarning: true },
  });
  base = 'http://127.0.0.1:' + worker.port;
});
after(() => worker?.stop());

async function createRoom() {
  const res = await fetch(base + '/api/rooms', { method: 'POST' });
  assert.equal(res.status, 201);
  return (await res.json()).roomId;
}

const item = key => ({ ratingKey: String(key), title: 'Film ' + key, durationMs: 20000, originMachineId: 'one' });

async function join(t, id, identity = { viewerSecret: crypto.randomUUID(), viewerId: crypto.randomUUID() }) {
  const ws = new WebSocket(base.replace('http:', 'ws:') + '/api/rooms/' + id + '/ws');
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
    await t.test('a valid code or shared link admits a guest without Plex', async () => {
      const id = await createRoom();
      const host = await join(t, id);
      const link = base + '/r/' + id;
      const external = [];
      const track = req => { if (!req.url().startsWith(base)) external.push(new URL(req.url()).pathname); };
      page.on('request', track);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(base);
      await page.locator('#join-input').fill(id.toUpperCase());
      await page.locator('#join-form button').click();
      await page.locator('.room-person').nth(1).waitFor();
      assert.equal(page.url(), link);
      assert.ok(await page.locator('#section-tab-media').isHidden());
      assert.ok((await host.command('queue.add', { item: item(1) })).ok);
      await page.getByRole('heading', { name: 'Film 1' }).first().waitFor();
      assert.ok(await page.locator('#plex-signin-btn').isVisible());
      await page.locator('#close-room').click();
      await page.goto(link);
      await page.locator('.room-person').nth(1).waitFor();
      assert.deepEqual(external, []);
      page.off('request', track);
      host.send({ type: 'ready', ready: true, mediaVersion: host.state.mediaVersion, readinessVersion: host.state.readinessVersion });
      slow.resolve();
      await page.locator('#plex-signin-btn').click();
      await page.waitForFunction(() => document.querySelector('#account-name').textContent === 'Alex');
      await page.waitForFunction(() => document.querySelector('#time').textContent !== '0:00');
      assert.equal(page.url(), link);
      assert.equal(host.state.viewers.length, 2);
      assert.ok(await page.locator('#section-tab-media').isVisible());
      await page.locator('#signout-btn').evaluate(button => button.click());
      await page.goto(base + '/r/notreserved');
      await page.locator('#lobby-error').waitFor();
      assert.equal(new URL(page.url()).pathname, '/');
      assert.ok(await page.locator('#join-input').isVisible());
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
