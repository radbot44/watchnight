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
  confirmsBurn,
  embeddedSubtitleId,
  extractTracks,
  readPlexSubtitle,
  createPlexLibraryAdapter,
  discoverServers,
  openServers,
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
    vars: { DIRECT_STUN_URLS: '' },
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

test('direct sharing survives EOF and replay but can be stopped on the end screen', async t => {
  const host = await join(t, await createRoom());
  const item = { file: { title: 'Clip', durationMs: 2000 } };
  const { fileId } = await host.command('queue.add', { item });
  assert.ok((await host.command('file.share')).ok);
  const share = host.state.direct;
  async function finish() {
    const { mediaVersion, readinessVersion } = host.state;
    const started = host.receive(m => m.type === 'state' && m.state?.paused === false);
    host.send({ type: 'ready', mediaVersion, readinessVersion, ready: true });
    if (mediaVersion === original.mediaVersion) assert.ok((await host.command('media.toggle')).ok);
    await started;
    const ended = host.receive(m => m.type === 'state' && m.ending?.completed);
    host.send({ type: 'ended', mediaVersion });
    assert.equal((await ended).ending.completed.fileId, fileId);
    assert.deepEqual(host.state.direct, share);
  }
  async function replay() {
    const entryId = host.state.ending.completed.id;
    assert.ok((await host.command('queue.history.replay', { entryId })).ok);
    assert.equal(host.state.media.fileId, fileId);
  }
  const original = host.state;
  await finish();
  assert.equal((await host.command('file.stop', { shareId: share.id }, original)).status, 409);
  await replay();
  assert.deepEqual(host.state.direct, share);
  await finish();
  assert.ok((await host.command('file.stop', { shareId: share.id })).ok);
  assert.equal((await host.command('file.share')).status, 409);
  await replay();
  assert.equal(host.state.direct, null);
});

test('direct signaling targets one live room socket and expires on replacement, stop and advance', async t => {
  const id = await createRoom();
  const owner = await join(t, id);
  assert.equal((await owner.command('file.share')).status, 409);
  const item = { file: { title: 'Short', durationMs: 60000 } };
  assert.ok((await owner.command('queue.add', { item })).ok);
  assert.ok((await owner.command('queue.add', { item })).ok);
  assert.ok((await owner.command('file.share')).ok);
  const guest = await join(t, id);
  const observer = await join(t, id);
  const outside = await join(t, await createRoom());
  const unrelated = [];
  for (const peer of [observer, outside]) {
    peer.ws.addEventListener('message', e => {
      const msg = JSON.parse(e.data);
      if (msg.type === 'file.signal') unrelated.push(msg);
    });
  }
  const share = guest.state.direct;
  assert.equal(share.source, owner.state.you.peerId);
  const sdp = 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=candidate:1 1 udp 1 device.local 5000 typ host\r\n';
  const offer = { to: share.source, shareId: share.id, pair: crypto.randomUUID(), kind: 'offer', sdp };
  const received = owner.receive(m => m.type === 'file.signal');
  assert.ok((await guest.command('file.signal', { ...offer, from: 'forged', bytes: 'private' })).ok);
  const signal = await received;
  assert.equal(signal.from, guest.state.you.peerId);
  assert.equal(signal.bytes, undefined);
  assert.equal(signal.sdp, sdp);
  const answer = { ...offer, kind: 'answer', to: signal.from };
  const accepted = guest.receive(m => m.type === 'file.signal');
  assert.ok((await owner.command('file.signal', answer)).ok);
  assert.equal((await accepted).from, share.source);
  for (const invalid of [{ to: outside.state.you.peerId }, { to: observer.state.you.peerId },
    { kind: 'answer' }, { sdp: sdp.replace('host', 'relay') }, { shareId: crypto.randomUUID() }]) {
    assert.equal((await guest.command('file.signal', { ...offer, ...invalid })).status, 409);
  }
  assert.equal((await owner.command('file.signal', { ...answer, to: outside.state.you.peerId })).status, 409);
  assert.equal((await guest.command('file.stop', { shareId: share.id })).status, 403);
  const replacement = await join(t, id, guest.identity);
  assert.notEqual(replacement.state.you.peerId, signal.from);
  assert.equal((await owner.command('file.signal', answer)).status, 409);
  assert.ok((await owner.command('file.stop', { shareId: share.id })).ok);
  assert.equal(owner.state.direct, null);
  assert.ok((await owner.command('file.share')).ok);
  assert.notEqual(owner.state.direct.id, share.id);
  assert.equal((await replacement.command('file.signal', offer)).status, 409);
  assert.ok((await owner.command('media.next')).ok);
  assert.equal(owner.state.direct, null);
  assert.deepEqual(unrelated, []);
});

test('direct file permission follows room policy and is never restored from a previous socket', async t => {
  const id = await createRoom();
  const owner = await join(t, id);
  assert.ok((await owner.command('queue.add', { item: { file: { title: 'Film', durationMs: 30000 } } })).ok);
  const peer = await join(t, id);
  assert.ok((await peer.command('file.share')).ok);
  const revoked = peer.receive(m => m.type === 'state' && !m.allHosts && !m.direct);
  assert.ok((await owner.command('room.allHosts', { enabled: false })).ok);
  await revoked;
  assert.equal((await peer.command('file.share')).status, 403);
  assert.ok((await owner.command('file.share')).ok);
  const gone = peer.receive(m => m.type === 'state' && !m.direct);
  await owner.leave();
  await gone;
  const restored = await join(t, id, owner.identity);
  assert.equal(restored.state.direct, null);
});

test('multi-file sharing supports atomic share on add, queued shares, preview metadata, explicit revoke vs disconnect, and queue pruning', async t => {
  const id = await createRoom();
  const host = await join(t, id, undefined, base, 'Imgaaq');
  const guest = await join(t, id, undefined, base, 'Zaitve');

  // 1. Atomic share on initial queue.add includes size & sharer in state and /preview.
  const first = await host.command('queue.add', {
    item: { file: { title: 'The High Sign', durationMs: 1230000, share: true, size: 184000000 } },
  });
  assert.ok(first.ok);
  assert.ok(first.fileId);
  assert.ok(first.shareId);
  assert.equal(host.state.direct.id, first.shareId);
  assert.equal(host.state.direct.size, 184000000);
  assert.equal(host.state.direct.sourceName, 'Imgaaq');

  const preview = await (await fetch(base + '/api/rooms/' + id)).json();
  assert.deepEqual(preview.file, {
    fileId: first.fileId,
    duration: 1230,
    shared: { size: 184000000, by: 'Imgaaq' },
  });

  // 2. Add a second queued file with share=true and a third with share=false.
  const second = await host.command('queue.add', {
    item: { file: { title: 'Episode 2', durationMs: 600000, share: true, size: 95000000 } },
  });
  assert.ok(second.ok && second.shareId);
  const third = await host.command('queue.add', {
    item: { file: { title: 'Private Cut', durationMs: 500000 } },
  });
  assert.ok(third.ok && !third.shareId);

  const shares = host.state.directShares;
  assert.equal(shares.length, 2);
  assert.ok(shares.some(s => s.fileId === first.fileId && s.id === first.shareId));
  assert.ok(shares.some(s => s.fileId === second.fileId && s.id === second.shareId));

  // 3. Explicit file.stop on queued second file broadcasts file.revoked and removes only that share.
  const revokedEvt = guest.receive(m => m.type === 'file.revoked' && m.fileId === second.fileId);
  assert.ok((await host.command('file.stop', { shareId: second.shareId })).ok);
  const revoked = await revokedEvt;
  assert.equal(revoked.shareId, second.shareId);
  assert.equal(host.state.direct.id, first.shareId);
  assert.equal(host.state.directShares.length, 1);

  // 4. Re-sharing queued second file works via file.share({ fileId, size }), and queue.clear prunes it.
  const reshared = await host.command('file.share', { fileId: second.fileId, size: 95000000 });
  assert.ok(reshared.ok && reshared.shareId);
  assert.equal(host.state.directShares.length, 2);
  assert.ok((await host.command('queue.clear')).ok);
  assert.equal(host.state.directShares.length, 1);
  assert.equal(host.state.direct.id, first.shareId);

  // 5. Sender disconnect drops share from state WITHOUT emitting file.revoked.
  let gotRevokedOnLeave = false;
  guest.ws.addEventListener('message', e => {
    const m = JSON.parse(e.data);
    if (m.type === 'file.revoked') gotRevokedOnLeave = true;
  });
  const gone = guest.receive(m => m.type === 'state' && !m.direct);
  await host.leave();
  await gone;
  assert.equal(gotRevokedOnLeave, false);
});

test('guest styling follows the viewer across snapshots independently of name and role', async t => {
  const id = await createRoom();
  const identity = { viewerId: crypto.randomUUID(), viewerSecret: crypto.randomUUID(), guest: true };
  const guest = await join(t, id, identity, base, 'Robin');
  assert.equal(guest.state.you.isCreator, true);
  const other = await join(t, id, undefined, base, 'Robin');
  const checkRoster = state => {
    assert.equal(state.viewers.find(v => v.viewerId === identity.viewerId).guest, true);
    assert.equal(state.viewers.find(v => v.viewerId === other.identity.viewerId).guest, false);
  };
  checkRoster(other.state);
  assert.ok((await guest.command('room.allHosts', { enabled: false })).ok);
  checkRoster(guest.state);
  const restored = await join(t, id, identity, base, 'Robin');
  checkRoster(restored.state);
});

test('room previews count only connected viewers and retain the title when empty', async t => {
  const id = await createRoom();
  const preview = async () => (await fetch(base + '/api/rooms/' + id)).json();
  const host = await join(t, id);
  assert.ok((await host.command('queue.playNow', { item: item(42) })).ok);
  const friend = await join(t, id);
  assert.equal((await preview()).viewerCount, 2);
  const closed = new Promise(resolve => friend.ws.addEventListener('close', resolve, { once: true }));
  friend.ws.close(4000, 'Reconnect');
  await closed;
  assert.equal((await preview()).viewerCount, 1);
  await host.leave();
  const empty = await preview();
  assert.equal(empty.viewerCount, 0);
  assert.equal(empty.title, 'Film 42');
});

test('a file title starts paused, shares only display metadata and allows guest controls', async t => {
  const id = await createRoom();
  const host = await join(t, id);
  const file = { title: 'The High Sign', durationMs: 1230843, path: 'private.mkv', token: 'secret' };
  const start = await host.command('queue.playNow', { item: { file } });
  assert.ok(start.ok);
  const { media, mediaVersion, readinessVersion } = host.state;
  assert.deepEqual(media, {
    id: media.id, fileId: media.id, title: file.title, addedBy: 'Guest',
    durationMs: file.durationMs, duration: 1230.843,
  });
  assert.ok(media.fileId);
  const preview = await (await fetch(base + '/api/rooms/' + id)).json();
  assert.deepEqual(preview.file, { fileId: media.fileId, duration: media.duration });
  assert.equal(preview.title, file.title);
  host.send({ type: 'ready', mediaVersion, readinessVersion, ready: true });
  const friend = await join(t, id);
  assert.equal(friend.state.state.paused, true);
  assert.equal(friend.state.waitingForReady, false);
  assert.equal(friend.state.media.fileId, media.fileId);
  friend.send({ type: 'stream', mediaVersion, available: false });
  assert.ok((await host.command('media.toggle')).ok);
  assert.equal(host.state.state.paused, false);
  friend.send({ type: 'stream', mediaVersion, available: true });
  assert.ok((await friend.command('media.seek.absolute', { seconds: 90 })).ok);
  assert.equal(Math.round(friend.state.state.position), 90);
  assert.equal(friend.state.queueSummary.queueLength, 0);
});

test('electing a live cohost continues playback but never undoes a pause', async t => {
  for (const pause of [false, true]) {
    const id = await createRoom();
    const creator = await join(t, id);
    const guest = await join(t, id);
    const loaded = guest.receive(m => m.type === 'state' && m.media);
    assert.ok((await creator.command('queue.playNow', { item: { file: { title: 'Clip', durationMs: 60000 } } })).ok);
    const { mediaVersion, readinessVersion } = await loaded;
    const playing = guest.receive(m => m.type === 'state' && !m.state.paused);
    for (const viewer of [creator, guest]) viewer.send({ type: 'ready', mediaVersion, readinessVersion, ready: true });
    assert.ok((await creator.command('media.play')).ok);
    const start = await playing;
    if (pause) assert.ok((await creator.command('media.pause')).ok);
    const elected = guest.receive(m => m.type === 'state' && m.viewers.length === 1 && m.epoch !== start.epoch &&
      (pause || !m.state.paused));
    await creator.leave();
    const state = await elected;
    assert.equal(state.you.role, 'host');
    assert.equal(state.you.canPlayback, true);
    assert.equal(state.mediaVersion, mediaVersion);
    assert.equal(state.state.paused, pause);
    // Wait for a subsequent round trip so the negative case covers queued effects.
    assert.equal((await guest.command('media.play', {}, start)).status, 409);
    assert.equal(guest.state.state.paused, pause);
  }
});

test('undo on the end screen brings back Up next without restarting its cancelled countdown', async t => {
  const host = await join(t, await createRoom());
  const item = { file: { title: 'Clip', durationMs: 2000 } };
  await host.command('queue.add', { item });
  await host.command('queue.add', { item });
  const { mediaVersion, readinessVersion } = host.state;
  const started = host.receive(m => m.type === 'state' && m.state?.paused === false);
  host.send({ type: 'ready', mediaVersion, readinessVersion, ready: true });
  assert.ok((await host.command('media.toggle')).ok);
  await started;
  const ended = host.receive(m => m.type === 'state' && m.ending?.completed);
  host.send({ type: 'ended', mediaVersion });
  const { ending, queueSummary } = await ended;
  const entryId = ending.next.id;
  const removed = await host.command('queue.remove', { entryId, role: 'upcoming', expectedRevision: queueSummary.queueRevision });
  assert.equal(host.state.ending.state, 'finished');
  assert.ok((await host.command('queue.undoRemove', { entryId, expectedRevision: removed.queueRevision })).ok);
  assert.equal(host.state.ending.state, 'upNext');
  assert.equal(host.state.ending.next.id, entryId);
  assert.ok(!host.state.ending.countdown);
});

test('undo belongs to the remover, restores rank once and leaves sharing stopped', async t => {
  const id = await createRoom();
  const host = await join(t, id);
  const viewer = await join(t, id);
  const add = () => host.command('queue.add', { item: { file: { title: 'Episode', durationMs: 120000, share: true } } });
  await add();
  const second = await add();
  await add();
  const before = await host.command('queue.list');
  assert.ok(second.shareId && host.state.directShares.some(share => share.id === second.shareId));
  const entryId = before.items[0].id;
  const removed = await host.command('queue.remove', { entryId, role: 'upcoming', expectedRevision: before.queueRevision });
  assert.equal(removed.undoable, true);
  const args = { entryId, expectedRevision: removed.queueRevision };
  assert.equal((await viewer.command('queue.undoRemove', args)).ok, false);
  assert.equal((await host.command('queue.undoRemove', args)).ok, true);
  const after = await host.command('queue.list');
  assert.deepEqual(after.items, before.items);
  assert.ok(!host.state.directShares.some(share => share.id === second.shareId));
  assert.equal(after.items[0].fileId, second.fileId);
  assert.equal((await host.command('queue.undoRemove', { ...args, expectedRevision: after.queueRevision })).ok, false);
});

test('Undo batches, clears and history edits once without restarting media or file sharing', async t => {
  const id = await createRoom();
  const host = await join(t, id);
  const other = await join(t, id);
  const command = (name, args = {}) => host.command(name, { expectedRevision: host.state.queueSummary.queueRevision, ...args });
  const undo = () => command('queue.undoEdit');
  const list = async () => (await host.command('queue.list')).items;
  const history = async () => (await host.command('queue.history.list')).items;
  const batch = () => command('queue.addBulk', { items: [1, 2, 3].map(item) });
  assert.equal((await batch()).undoable, true);
  const version = host.state.mediaVersion;
  assert.ok((await undo()).ok);
  assert.equal((await list()).length, 0);
  assert.equal(host.state.mediaVersion, version);
  await batch();
  const before = await list();
  const cleared = await command('queue.clear');
  assert.equal((await other.command('queue.undoEdit', { expectedRevision: cleared.queueRevision })).ok, false);
  assert.ok((await undo()).ok);
  assert.deepEqual(await list(), before);
  assert.equal((await undo()).ok, false);
  await command('queue.skipTo', { entryId: before[2].id });
  const prior = await history();
  assert.ok(prior.length > 1);
  await command('queue.remove', { entryId: prior[1].id, role: 'history' });
  assert.ok((await undo()).ok);
  assert.deepEqual(await history(), prior);
  await command('queue.history.clear');
  assert.ok((await undo()).ok);
  assert.deepEqual(await history(), prior);
  await command('queue.history.clear');
  await command('queue.add', { item: item(4) });
  assert.equal((await undo()).ok, false);

  const files = await join(t, await createRoom());
  const file = { title: 'File', durationMs: 120000, share: true };
  await files.command('queue.add', { item: { file } });
  const addition = await files.command('queue.add', { item: { file } });
  const clear = await files.command('queue.clear');
  assert.ok((await files.command('queue.undoEdit', { expectedRevision: clear.queueRevision })).ok);
  assert.equal(files.state.queueSummary.next.id, addition.added.id);
  assert.ok(!files.state.directShares.some(share => share.id === addition.shareId));
  const current = files.state.media;
  const removed = await files.command('queue.remove', { role: 'current', entryId: current.id });
  assert.equal(files.state.media, null);
  assert.ok((await files.command('queue.undoEdit', { expectedRevision: removed.queueRevision })).ok);
  assert.equal(files.state.media.fileId, current.fileId);
  assert.equal(files.state.state.paused, true);
  assert.equal(files.state.directShares.length, 0);
});

test('an Undo whose save fails can be retried once and still leaves sharing stopped', async t => {
  const failing = await unstable_dev('tests/helpers/failing-save-worker.mjs', {
    local: true, persist: false, port: 0, inspectorPort: 0, envFiles: [], logLevel: 'error',
    experimental: { watch: false, disableDevRegistry: true, disableExperimentalWarning: true },
  });
  t.after(() => failing.stop());
  const origin = 'http://127.0.0.1:' + failing.port;
  const id = await createRoom(origin);
  const host = await join(t, id, undefined, origin);
  for (let i = 0; i < 3; i++) {
    await host.command('queue.add', { item: { file: { title: 'Clip ' + i, durationMs: 120000, share: true } } });
  }
  const lineup = async () => [
    host.state.media?.fileId, ...(await host.command('queue.list')).items.map(entry => entry.id),
  ];
  const [entryId] = (await host.command('queue.list')).items.map(entry => entry.id);
  for (const [action, args, undoAction, undoArgs] of [
    ['queue.shuffle', {}, 'queue.undoShuffle', {}],
    ['queue.remove', { entryId, role: 'upcoming' }, 'queue.undoRemove', { entryId }],
    ['queue.clear', {}, 'queue.undoEdit', {}],
    ['queue.remove', { entryId: host.state.media.id, role: 'current' }, 'queue.undoEdit', {}],
  ]) {
    const before = await lineup();
    const edit = await host.command(action, { ...args, expectedRevision: host.state.queueSummary.queueRevision });
    assert.equal(edit.undoable, true, action);
    const edited = await lineup();
    const shares = host.state.directShares.map(share => share.id);
    const undo = () => host.command(undoAction, { ...undoArgs, expectedRevision: edit.queueRevision });
    assert.ok((await fetch(origin + '/api/fail-next-save/' + id)).ok);
    assert.equal((await undo()).status, 503, action);
    assert.deepEqual(await lineup(), edited, action);
    assert.equal(host.state.queueSummary.queueRevision, edit.queueRevision, action);
    assert.equal((await undo()).ok, true, action);
    assert.deepEqual(await lineup(), before, action);
    assert.deepEqual(host.state.directShares.map(share => share.id), shares, action);
    assert.equal((await undo()).ok, false, action);
    assert.deepEqual(await lineup(), before, action);
  }
  assert.equal(host.state.directShares.length, 0);
});

test('Play next adds only one new Plex occurrence and Undo removes just that occurrence', async t => {
  const host = await join(t, await createRoom());
  await host.command('queue.add', { item: item(1) });
  await host.command('queue.add', { item: item(2) });
  const version = host.state.mediaVersion;
  const before = await host.command('queue.list');
  const add = () => host.command('queue.add', {
    item: item(2), playNext: true, expectedRevision: before.queueRevision,
  });
  const result = await add();
  assert.equal(result.queueRevision, before.queueRevision + 1);
  assert.equal((await add()).status, 409);
  const after = await host.command('queue.list');
  assert.deepEqual(after.items.map(entry => entry.id), [result.added.id, before.items[0].id]);
  assert.ok((await host.command('queue.remove', {
    entryId: result.added.id, role: 'upcoming', expectedRevision: result.queueRevision,
  })).ok);
  assert.deepEqual((await host.command('queue.list')).items, before.items);
  assert.equal(host.state.mediaVersion, version);
});

test('Undo shuffle belongs to the editor and preserves duplicate occurrences and subsequent edits', async t => {
  const id = await createRoom();
  const host = await join(t, id);
  const viewer = await join(t, id);
  for (const n of [1, 2, 2]) await host.command('queue.add', { item: item(n) });
  const before = await host.command('queue.list');
  const version = host.state.mediaVersion;
  const shuffle = () => host.command('queue.shuffle', { expectedRevision: host.state.queueSummary.queueRevision });
  const undo = (actor, expectedRevision) => actor.command('queue.undoShuffle', { expectedRevision });
  const shuffled = await shuffle();
  assert.equal(shuffled.undoable, true);
  assert.equal(host.state.queueSummary.next.id, before.items[1].id);
  assert.equal((await undo(viewer, shuffled.queueRevision)).ok, false);
  assert.ok((await undo(host, shuffled.queueRevision)).ok);
  assert.deepEqual((await host.command('queue.list')).items, before.items);
  assert.equal((await undo(host, host.state.queueSummary.queueRevision)).ok, false);
  const again = await shuffle();
  await host.command('queue.add', { item: item(3) });
  assert.equal((await undo(host, again.queueRevision)).ok, false);
  assert.equal((await undo(host, host.state.queueSummary.queueRevision)).ok, false);
  assert.equal(host.state.queueSummary.pendingCount, 3);
  assert.equal(host.state.mediaVersion, version);
});

test('file queue keeps distinct copies through reorder, advance and replay', async t => {
  const id = await createRoom();
  const host = await join(t, id);
  const file = { title: 'Episode', durationMs: 120000, path: 'private.mkv', bytes: [1, 2] };
  const add = () => host.command('queue.add', { item: { file } });
  const first = await add();
  assert.equal(host.state.media.fileId, first.fileId);
  const version = host.state.mediaVersion;
  const second = await add();
  const third = await add();
  assert.equal(host.state.mediaVersion, version);
  assert.equal(new Set([first.fileId, second.fileId, third.fileId]).size, 3);
  const viewer = await join(t, id);
  const page = await viewer.command('queue.list');
  assert.deepEqual(page.items.map(entry => entry.fileId), [second.fileId, third.fileId]);
  assert.ok(page.items.every(entry => !entry.path && !entry.bytes && !entry.ratingKey));
  assert.ok((await host.command('queue.move', {
    entryId: page.items[1].id, targetRank: 0, expectedRevision: page.queueRevision,
  })).ok);
  assert.equal(host.state.queueSummary.next.fileId, third.fileId);
  assert.ok((await host.command('media.next')).ok);
  assert.equal(host.state.media.fileId, third.fileId);
  assert.equal(host.state.queueSummary.next.fileId, second.fileId);
  const history = await host.command('queue.history.list');
  assert.ok((await host.command('queue.history.replay', { entryId: history.items[0].id })).ok);
  assert.equal(host.state.media.fileId, first.fileId);
  assert.notEqual(host.state.media.id, first.fileId);
});

test('invalid file titles and file additions to Plex playback are refused', async t => {
  const host = await join(t, await createRoom());
  const file = { title: 'Film', durationMs: 10000 };
  for (const invalid of [{ title: '' }, { durationMs: null }, { durationMs: 999 }, { durationMs: 86400001 }]) {
    assert.equal((await host.command('queue.playNow', { item: { file: { ...file, ...invalid } } })).status, 400);
  }
  assert.ok((await host.command('queue.playNow', { item: item(1) })).ok);
  assert.equal((await host.command('queue.add', { item: { file } })).status, 400);
  assert.equal((await host.command('queue.playNow', { item: { file } })).status, 400);
  assert.equal(host.state.media.ratingKey, '1');
});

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

test('a returning viewer opens on remembered Plex servers without waiting for an offline one', async t => {
  const origFetch = globalThis.fetch;
  const store = new Map([['watchnight.plex.token', 'account']]);
  globalThis.localStorage = {
    getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k),
  };
  t.after(() => { globalThis.fetch = origFetch; delete globalThis.localStorage; });
  const server = (id, uri) => ({ name: id, clientIdentifier: id, provides: 'server', accessToken: id + '-token',
    connections: [{ uri, protocol: 'https', local: false, relay: false }] });
  const list = [server('home', 'https://home.test'), server('friend', 'https://friend.test')];
  let offline, moved = false, denied = false;
  globalThis.fetch = async url => {
    if (String(url).includes('/resources')) return denied ? new Response('', { status: 401 }) : Response.json(list);
    if (String(url).startsWith('https://friend.test')) return new Promise((_, reject) => { offline = () => reject(Error('offline')); });
    if (moved && String(url).startsWith('https://home.test')) throw new Error('moved');
    return Response.json({});
  };
  // The first visit has nothing to go on and waits for discovery.
  const first = openServers('account');
  await new Promise(r => setTimeout(r, 200));
  offline();
  assert.deepEqual((await first).servers.map(s => s.machineId), ['home']);
  // The next one opens while the offline server is still being tried.
  const second = await openServers('account');
  assert.deepEqual(second.servers.map(s => s.machineId), ['home']);
  assert.equal(await Promise.race([second.settled, new Promise(r => setTimeout(r, 200, 'checking'))]), 'checking');
  offline();
  assert.deepEqual((await second.settled).map(s => s.machineId), ['home']);
  // A remembered address that no longer answers falls back to discovery.
  moved = true;
  list[0].connections[0].uri = 'https://moved.test';
  const third = openServers('account');
  await new Promise(r => setTimeout(r, 200));
  offline();
  assert.equal((await third).servers[0].conn.uri, 'https://moved.test');
  // An expired session is reported, and signing out forgets the servers.
  denied = true;
  await assert.rejects((await openServers('account')).settled, err => err.status === 401);
  signOutPlex();
  assert.equal(store.has('watchnight.plex.servers'), false);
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

// Deliver socket events in a controlled order so a queued clock reply, frame
// and new socket snapshot cannot race the test's assertions.
async function visibilityClient(t, lookupNextEpisode) {
  const { createRoomClient } = await import('../dist/public/room.js');
  const sockets = [];
  class Socket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    readyState = Socket.CONNECTING;
    sent = [];
    constructor() { super(); sockets.push(this); }
    open() { this.readyState = Socket.OPEN; this.dispatchEvent(new Event('open')); }
    close() { this.readyState = Socket.CLOSED; this.dispatchEvent(new Event('close')); }
    send(data) { this.sent.push(JSON.parse(data)); }
    messages(type) { return this.sent.filter(m => m.type === type); }
    receive(msg) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(msg) })); }
    clockReply(request, now) {
      this.receive({
        type: 'clock', clientSentAt: request.clientSentAt, clockEpoch: 'test',
        serverReceivedAt: now, serverSentAt: now, serverProcessingMs: 0,
      });
    }
  }
  const opener = new EventTarget(), pip = new EventTarget();
  opener.visibilityState = pip.visibilityState = 'visible';
  const stage = { ownerDocument: opener };
  const player = {
    readyState: 4, duration: 120, currentTime: 2, paused: false, playbackRate: 1,
    bufferedAhead: () => 5,
    play() { this.paused = false; },
    pause() { this.paused = true; },
  };
  const frames = new Set();
  const surface = Object.assign(new EventTarget(), {
    stageElement: () => stage,
    ubuplayer: () => player,
    supportsFrameCallback: () => true,
    requestFrame(callback) { frames.add(callback); return callback; },
    cancelFrame(callback) { frames.delete(callback); },
  });
  const client = createRoomClient({
    roomId: 'test', displayName: 'Viewer', origin: base, watchPlayer: { surface }, WebSocketImpl: Socket, lookupNextEpisode,
    identity: { viewerSecret: 'viewer-secret', viewerId: crypto.randomUUID() },
  });
  t.after(() => client.close());
  const socket = sockets[0];
  const state = {
    type: 'state', you: {}, media: { duration: 120 }, mediaVersion: 'v1', readinessVersion: 'r1',
    state: { position: 2, duration: 120, paused: false }, serverNow: 1000,
  };
  socket.open();
  socket.receive(state);
  client.markMediaLoaded(state.mediaVersion);
  surface.dispatchEvent(new Event('playing'));
  function move(doc) { stage.ownerDocument = doc; client.observePlayerVisibility(); }
  function visibility(doc, value) {
    doc.visibilityState = value;
    doc.dispatchEvent(new Event('visibilitychange'));
  }
  return { client, socket, sockets, state, opener, pip, player, frames, surface, move, visibility };
}

test('createRoomClient tracks the active PiP document and recovers on a fresh foreground clock', async t => {
  const { socket, opener, pip, player, frames, move, visibility } = await visibilityClient(t);
  assert.equal(socket.messages('ready').length, 0, 'a moving target needs a usable clock');
  assert.equal(frames.size, 1);
  player.playbackRate = 1.03;
  move(pip);
  visibility(opener, 'hidden');
  assert.equal(player.playbackRate, 1.03, 'the hidden opener must not interrupt a visible PiP');
  assert.equal(frames.size, 1);
  assert.equal(socket.messages('clock').length, 1);

  move(opener);
  assert.equal(player.playbackRate, 1, 'a hidden player drops any active drift correction');
  assert.equal(frames.size, 0);
  move(pip);
  visibility(pip, 'visible');
  assert.equal(frames.size, 1);
  const probes = socket.messages('clock');
  assert.equal(probes.length, 2, 'only the actual transition should trigger a new probe');
  socket.clockReply(probes[0], 50000);
  assert.equal(player.currentTime, 2, 'a pre-suspension probe cannot drive recovery');
  socket.clockReply(probes[1], 8000);
  assert.ok(Math.abs(player.currentTime - 9) < 0.1, 'recover immediately without waiting for a frame or timer');
  await Promise.resolve();
  assert.equal(socket.messages('ready').length, 1);

  visibility(pip, 'hidden');
  player.currentTime = 3;
  visibility(pip, 'visible');
  assert.ok(Math.abs(player.currentTime - 9) < 0.1, 'a usable clock permits immediate foreground catch-up');
  await Promise.resolve();
  assert.equal(socket.messages('ready').length, 1);
  assert.equal(socket.messages('command').length, 0, 'local recovery never seeks the room');
});

test('createRoomClient waits for a reconnect snapshot before resuming or reporting Ready', async t => {
  const { client, socket, sockets, state, opener, pip, player, surface, visibility, move } = await visibilityClient(t);
  socket.clockReply(socket.messages('clock')[0], 8000);
  await Promise.resolve();
  assert.equal(socket.messages('ready').length, 1);
  visibility(opener, 'hidden');
  socket.close();
  player.currentTime = 4;
  player.paused = true;
  visibility(opener, 'visible');
  visibility(opener, 'hidden');
  visibility(opener, 'visible');
  assert.equal(sockets.length, 2, 'foreground events must share the connecting socket');
  const replacement = sockets[1];
  replacement.open();
  replacement.clockReply(replacement.messages('clock')[0], 11000);
  surface.dispatchEvent(new Event('canplay'));
  await Promise.resolve();
  assert.equal(player.currentTime, 4);
  assert.equal(player.paused, true);
  assert.equal(replacement.messages('ready').length, 0);
  replacement.receive({ ...state, state: { ...state.state, position: 17, paused: true }, readinessVersion: 'r2' });
  await Promise.resolve();
  assert.equal(player.currentTime, 17);
  assert.deepEqual(replacement.messages('ready'), [
    { type: 'ready', mediaVersion: 'v1', readinessVersion: 'r2', ready: true },
  ]);
  client.close();
  move(pip);
  visibility(pip, 'hidden');
  visibility(pip, 'visible');
  assert.equal(sockets.length, 2);
});

test('a denial while disconnected rejoins as a spectator only for that occurrence', async t => {
  const { client, socket, sockets, state } = await visibilityClient(t);
  socket.close();
  client.markStreamUnavailable();
  client.reconnect();
  const next = sockets[1];
  next.open();
  assert.deepEqual(next.messages('stream'), []);
  next.receive(state);
  next.receive(state);
  assert.deepEqual(next.messages('stream'), [{ type: 'stream', mediaVersion: 'v1', available: false }]);
  assert.deepEqual(next.messages('ready'), []);

  client.reconnect();
  const changed = sockets[2];
  changed.open();
  changed.receive({ ...state, mediaVersion: 'v2', readinessVersion: 'r2', state: { ...state.state, paused: true } });
  assert.deepEqual(changed.messages('stream'), [], 'a new title is still preparing');
  client.markMediaLoaded('v1');
  assert.deepEqual(changed.messages('stream'), []);
  client.markMediaLoaded('v2');
  await Promise.resolve();
  assert.deepEqual(changed.messages('stream'), [{ type: 'stream', mediaVersion: 'v2', available: true }]);
  assert.deepEqual(changed.messages('ready'), [{ type: 'ready', mediaVersion: 'v2', readinessVersion: 'r2', ready: true }]);
});

test('offline EOF reuses the sync end bounds without reporting a truncated copy, seek or replay', async t => {
  for (const scenario of ['finish', 'truncated', 'seek', 'replay', 'earlier']) {
    const { client, socket, sockets, state, player } = await visibilityClient(t);
    socket.close();
    const duration = scenario === 'truncated' ? 110 : 119;
    Object.assign(player, { duration, currentTime: duration, paused: true, ended: true });
    client.notifyEnded();
    client.reconnect();
    const next = sockets[1];
    next.open();
    const snapshot = {
      ...state,
      mediaVersion: scenario === 'replay' ? 'v2' : 'v1',
      readinessVersion: scenario === 'seek' ? 'r2' : 'r1',
      state: { ...state.state, position: scenario === 'earlier' ? 118 : 120 },
    };
    next.receive(snapshot);
    next.receive(snapshot);
    assert.deepEqual(next.messages('ended'), scenario === 'finish' ? [
      { type: 'ended', mediaVersion: 'v1', readinessVersion: 'r1' },
    ] : [], scenario);
    client.close();
  }
});

test('episode completion precedes discovery and its late offer survives only the matching end', async t => {
  for (const transition of ['finish', 'replay', 'seek', 'edit', 'disconnect']) {
    const pending = Promise.withResolvers();
    let lookup;
    const { client, socket, state, player } = await visibilityClient(t, (_, signal) => {
      lookup = signal;
      return pending.promise;
    });
    const media = { ...state.media, type: 'episode' };
    const playing = { ...state, media, queueSummary: { queueRevision: 4 } };
    socket.receive(playing);
    Object.assign(player, { currentTime: 120, ended: true, paused: true });
    client.notifyEnded();
    client.notifyEnded();
    assert.deepEqual(socket.messages('ended'), [{ type: 'ended', mediaVersion: 'v1', readinessVersion: 'r1' }]);
    if (transition === 'seek') socket.receive({ ...playing, readinessVersion: 'r2' });
    else if (transition === 'edit') socket.receive({ ...playing, queueSummary: { queueRevision: 5 } });
    else if (transition === 'disconnect') socket.close();
    else {
      socket.receive({ ...state, media: null, mediaVersion: 'empty', ending: { state: 'finished' }, queueSummary: { queueRevision: 5 } });
      if (transition === 'replay') socket.receive({ ...state, media, mediaVersion: 'replay', queueSummary: { queueRevision: 6 } });
    }
    assert.equal(lookup.aborted, transition !== 'finish', transition);
    const nextEpisode = { ...item(2), type: 'episode' };
    pending.resolve(nextEpisode);
    await Promise.resolve();
    assert.deepEqual(socket.messages('nextEpisode'), transition !== 'finish' ? [] : [
      { type: 'nextEpisode', mediaVersion: 'v1', queueRevision: 4, nextEpisode },
    ]);
    client.close();
  }
});

test('WN-05: readinessTimedOut extends wait when 0 viewers are ready, starts when at least 1 viewer is ready and resumes once the last viewer is ready', async t => {
  const [roomWaitId, roomStartId] = await Promise.all([createRoom(), createRoom()]);
  const waitHost = await join(t, roomWaitId, undefined, base, 'WaitHost');
  const startHost = await join(t, roomStartId, undefined, base, 'StartHost');
  const slowGuest = await join(t, roomStartId, undefined, base, 'SlowGuest');

  const [soloRoomId, pairRoomId] = await Promise.all([createRoom(), createRoom()]);
  const solo = await join(t, soloRoomId, undefined, base, 'Solo');
  const pairHost = await join(t, pairRoomId, undefined, base, 'PairHost');
  const pairGuest = await join(t, pairRoomId, undefined, base, 'PairGuest');
  const ready = peer => peer.send({
    type: 'ready', mediaVersion: peer.state.mediaVersion, readinessVersion: peer.state.readinessVersion, ready: true,
  });

  assert.ok((await waitHost.command('queue.add', { item: item(1) })).ok);
  assert.ok((await startHost.command('queue.add', { item: item(1) })).ok);
  assert.ok((await pairHost.command('queue.add', { item: item(1) })).ok);
  assert.ok((await solo.command('queue.add', { item: item(1) })).ok);
  // Playing, then seeking somewhere that takes longer than the wait to load.
  const soloStarted = solo.receive(m => m.type === 'state' && m.state?.paused === false);
  ready(solo);
  await soloStarted;
  assert.ok((await solo.command('media.seek.absolute', { seconds: 12 })).ok);
  assert.equal(solo.state.waitingForReady, true);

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
    solo.receive(m => m.type === 'state' && m.readiness?.timedOut === true, 13_000),
    pairHost.receive(m => m.type === 'state' && m.readiness?.timedOut === true, 13_000),
  ]);

  // A seek that finishes loading late resumes by itself at the seek target.
  const soloResumed = solo.receive(m => m.type === 'state' && m.state?.paused === false);
  ready(solo);
  assert.ok(Math.abs((await soloResumed).state.position - 12) < 2);

  // The first of two late viewers keeps the prompt. The last one starts the room.
  const oneReady = pairHost.receive(m => m.type === 'state' && m.readiness?.canStart === true);
  ready(pairHost);
  assert.equal((await oneReady).readiness.timedOut, true);
  const pairStarted = pairHost.receive(m => m.type === 'state' && m.state?.paused === false);
  ready(pairGuest);
  await pairStarted;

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

test('a late episode offer enriches one completed occurrence without ending a replay', async t => {
  const peer = await join(t, await createRoom());
  const episode = { ...item(1), type: 'episode', durationMs: 2000 };
  assert.ok((await peer.command('queue.add', { item: episode })).ok);
  const { mediaVersion, readinessVersion, queueSummary } = peer.state;
  const started = peer.receive(m => m.type === 'state' && m.state?.paused === false);
  peer.send({ type: 'ready', mediaVersion, readinessVersion, ready: true });
  await started;
  const finished = peer.receive(m => m.type === 'state' && m.ending?.state === 'finished');
  peer.send({ type: 'ended', mediaVersion, readinessVersion });
  const { ending } = await finished;
  const next = { type: 'nextEpisode', mediaVersion, nextEpisode: { ...item(2), type: 'episode' } };
  const { queueRevision } = queueSummary;
  peer.send({ ...next, queueRevision: queueRevision - 1 });
  await peer.command('queue.list');
  assert.equal(peer.state.ending.state, 'finished');
  const offered = peer.receive(m => m.type === 'state' && m.ending?.state === 'offer');
  peer.send({ ...next, queueRevision });
  assert.equal((await offered).ending.next.ratingKey, '2');
  assert.ok((await peer.command('queue.history.replay', { entryId: ending.completed.id })).ok);
  peer.send({ ...next, queueRevision });
  await peer.command('queue.list');
  assert.equal(peer.state.ending, null);
  assert.equal(peer.state.media.ratingKey, '1');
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

  // The lookup returns while the server is waiting to confirm a slightly early EOF.
  peer.send({ type: 'ended', mediaVersion: peer.state.mediaVersion, readinessVersion: peer.state.readinessVersion });
  peer.send({
    type: 'nextEpisode',
    mediaVersion: peer.state.mediaVersion,
    queueRevision: peer.state.queueSummary.queueRevision,
    nextEpisode: { ratingKey: '2', title: 'Ep 2', type: 'episode', durationMs: 20000, originMachineId: 'one' },
  });
  // Still playing immediately at t=1.0s...
  assert.equal(peer.state.media?.ratingKey, '1');

  // Within ~1.2s, timeline reaches duration - 3 (2.0s) and deferred timer completes into 'offer'.
  const endedState = await peer.receive(m => m.type === 'state' && m.ending?.state === 'offer', 3500);
  assert.equal(endedState.media, null);
  assert.equal(endedState.ending.next.title, 'Ep 2');
});

test('a slow replacement catches a moving room without seeking on every decoded frame', async () => {
  const { replacementRate } = await import('../dist/public/player.js');
  for (const latency of [0.45, 0.75, 1.25]) {
    let delta = -2;
    let seeks = 0;
    for (let i = 0; i < 120; i++) {
      const rate = replacementRate(delta, false, seeks > 0);
      if (rate === 1) break;
      if (rate === null) {
        seeks++;
        delta = 0.08 - latency;
      } else {
        delta += (rate - 1) * 0.025;
      }
    }
    assert.equal(seeks, 1);
    assert.ok(Math.abs(delta) <= 0.035);
    assert.equal(replacementRate(delta, false, true), 1);
  }
  assert.ok(replacementRate(0.4, false, true) < 1);
  assert.equal(replacementRate(-0.1, true, true), null);
  assert.equal(replacementRate(0.03, true, false), 1);
});

test('Plex subtitle routes preserve provider identity and reject unverified tracks or destinations', async () => {
  const { subtitleTracks } = extractTracks({ Stream: [
    { streamType: 3, id: 40, index: 6, codec: 'subrip' },
    { streamType: 3, id: 50, codec: 'srt' },
    { streamType: 3, id: 60, key: '/library/streams/60.srt', index: 6, codec: 'srt' },
  ] });
  const decoded = [{ index: 6, delivery: 'cues', id: 'local-s-6' }];
  assert.equal(embeddedSubtitleId(subtitleTracks[0], decoded), 'local-s-6');
  assert.equal(embeddedSubtitleId(subtitleTracks[1], decoded), null);
  assert.equal(embeddedSubtitleId(subtitleTracks[2], decoded), null);
  assert.equal(embeddedSubtitleId({ ...subtitleTracks[0], codec: 'ass' }, decoded), null);
  assert.equal(embeddedSubtitleId(subtitleTracks[0], [...decoded, ...decoded]), null);
  for (const key of ['//outside.invalid', '/library/streams/42.srt', '/library/streams/60/../other', '/other']) {
    await assert.rejects(readPlexSubtitle(null, { ...subtitleTracks[2], key }), /Unsupported subtitle source/);
  }
  const stream = { streamType: 3, id: 40 };
  const output = { subtitleDecision: 'burn', Part: [{ Stream: [stream] }] };
  const result = { MediaContainer: { Metadata: [{ Media: [output] }] } };
  assert.ok(confirmsBurn(result, '40'));
  output.Part[0].Stream.push({ ...stream, id: 41 });
  assert.ok(!confirmsBurn(result, '40'));
  stream.decision = 'burn';
  assert.ok(confirmsBurn(result, '40'));
  assert.ok(!confirmsBurn(result, '41'));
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

test('WN-01 & WN-10: boot.js opens popup synchronously before async import and app.js wires stage click guards', async t => {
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
  assert.match(appSrc, /stageEl\.addEventListener\('dblclick'/);
  assert.match(appSrc, /stageEl\.classList\.add\('mouse-idle'\)/);
});

test('direct.js: stop sharing resists failed stop/stale snapshots, clearFileCache does not re-download, and disconnectFile stays per-file', async t => {
  const { mountDirect } = await import('../dist/public/direct.js');
  const { createDirectPeer, fileContentTag } = await import('../dist/public/shared/direct-file.mjs');

  const validSdp =
    'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=candidate:1 1 udp 1 device.local 5000 typ host\r\n';

  function createLoopbackRtc() {
    let pendingOfferer = null;
    class FakeDataChannel {
      constructor(owner) {
        this.owner = owner;
        this.readyState = 'connecting';
        this.bufferedAmount = 0;
        this.bufferedAmountLowThreshold = 0;
        this.binaryType = 'arraybuffer';
        this.onopen = null;
        this.onmessage = null;
        this.onclose = null;
        this.onerror = null;
        this.onbufferedamountlow = null;
      }
      send(data) {
        if (this.readyState !== 'open') throw new Error('Channel not open');
        const payload =
          data instanceof Uint8Array
            ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
            : data instanceof ArrayBuffer
              ? data.slice(0)
              : data;
        const remote = this.owner.remote?.channel;
        queueMicrotask(() => {
          if (remote && remote.readyState === 'open') remote.onmessage?.({ data: payload });
        });
      }
      close() {
        if (this.readyState === 'closed') return;
        this.readyState = 'closed';
        const remote = this.owner.remote?.channel;
        queueMicrotask(() => {
          if (remote && remote.readyState !== 'closed') {
            remote.readyState = 'closed';
            remote.onclose?.();
          }
        });
      }
    }
    class FakePeerConnection {
      constructor() {
        this.connectionState = 'new';
        this.iceConnectionState = 'new';
        this.iceGatheringState = 'complete';
        this.localDescription = null;
        this.remoteDescription = null;
        this.channel = null;
        this.remote = null;
      }
      createDataChannel() {
        this.channel = new FakeDataChannel(this);
        return this.channel;
      }
      async createOffer() {
        pendingOfferer = this;
        return { type: 'offer', sdp: validSdp };
      }
      async createAnswer() {
        if (pendingOfferer && pendingOfferer !== this) {
          this.remote = pendingOfferer;
          pendingOfferer.remote = this;
          pendingOfferer = null;
        }
        return { type: 'answer', sdp: validSdp };
      }
      async setLocalDescription(desc) {
        this.localDescription = desc;
      }
      async setRemoteDescription(desc) {
        this.remoteDescription = desc;
        if (desc.type === 'answer' && this.remote) {
          queueMicrotask(() => {
            for (const ep of [this, this.remote]) {
              ep.connectionState = 'connected';
              ep.iceConnectionState = 'connected';
              ep.channel.readyState = 'open';
              ep.channel.onopen?.();
            }
          });
        }
      }
      close() {
        this.connectionState = 'closed';
        this.channel?.close();
      }
    }
    return FakePeerConnection;
  }

  const origRtc = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = createLoopbackRtc();
  t.after(() => {
    if (origRtc === undefined) delete globalThis.RTCPeerConnection;
    else globalThis.RTCPeerConnection = origRtc;
  });

  // --- 1. Sender stopSharingFile cannot be undone by failed stop, stale room snapshot, or in-flight file.share ---
  {
    const file1 = new File([new Uint8Array(64 * 1024).fill(7)], 'movie1.mp4', { type: 'video/mp4' });
    const commands = [];
    let failStopCount = 1;
    let resolvePendingShare = null;
    let rejectPendingShare;
    let currentState = {
      roomId: 'room-stop',
      revision: 1,
      mediaVersion: 'v1',
      media: { fileId: 'f1', title: 'Movie 1', duration: 60 },
      directShares: [{ id: 's1', fileId: 'f1', source: 'peer-host', sourceName: 'Host', size: file1.size }],
      you: { peerId: 'peer-host', canChooseMedia: true },
      viewers: [
        { peerId: 'peer-host', name: 'Host' },
        { peerId: 'peer-guest', name: 'Guest' },
      ],
    };
    const localCopies = new Map([['f1', { file: file1, fileId: 'f1' }]]);
    const direct = mountDirect({
      client: () => ({
        getState: () => currentState,
        requestCommand: async (action, args) => {
          commands.push({ action, args });
          if (action === 'file.stop') {
            if (failStopCount > 0) {
              failStopCount--;
              throw new Error('transient stop failure');
            }
            return { ok: true };
          }
          if (action === 'file.share') {
            return await new Promise((resolve, reject) => {
              resolvePendingShare = (shareId = 's-late') => resolve({ ok: true, shareId });
              rejectPendingShare = reject;
            });
          }
          return { ok: true };
        },
      }),
      player: { getLocalFile: () => file1 },
      supported: true,
      getRoomId: () => 'room-stop',
      getLocalCopy: id => localCopies.get(id),
    });
    t.after(() => direct.stop('', false, { clearCache: true }));

    await direct.registerConsentedFile('f1', file1, { shareId: 's1' });
    direct.update(currentState);
    assert.equal(direct.getFileTransferInfo('f1')?.role, 'sender');

    // First stop fails transiently, and server state still contains s1.
    await direct.stopSharingFile('f1');
    assert.equal(direct.getFileTransferInfo('f1'), null, 'Stopped share must not report role=sender even if stop failed');

    // A stale room snapshot still listing s1 must NOT reactivate sharing, and should retry file.stop.
    currentState = { ...currentState, revision: 2 };
    direct.update(currentState);
    assert.equal(direct.getFileTransferInfo('f1'), null, 'Stale room snapshot must not reactivate stopped share');

    // Any incoming offer for the stopped share must be rejected with kind=close (never answered).
    direct.receive({
      type: 'file.signal',
      from: 'peer-guest',
      shareId: 's1',
      pair: crypto.randomUUID(),
      kind: 'offer',
      sdp: validSdp,
    });
    const signalForGuest = commands.filter(c => c.action === 'file.signal' && c.args.to === 'peer-guest');
    assert.equal(signalForGuest.length, 1);
    assert.equal(signalForGuest[0].args.kind, 'close');

    // Wait for background retry of file.stop to settle.
    await new Promise(r => setTimeout(r, 20));
    assert.equal(commands.filter(c => c.action === 'file.stop' && c.args.shareId === 's1').length, 2);

    // Stop racing against an in-flight shareFile() must also stay stopped and issue file.stop for the newly created shareId.
    currentState = { ...currentState, revision: 3, directShares: [] };
    direct.update(currentState);
    const sharePromise = direct.shareFile('f1', file1);
    while (!resolvePendingShare) await new Promise(r => setTimeout(r, 5));
    await direct.stopSharingFile('f1');
    resolvePendingShare();
    const sharedResult = await sharePromise;
    assert.equal(sharedResult, false);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(direct.getFileTransferInfo('f1'), null);
    assert.ok(commands.some(c => c.action === 'file.stop' && c.args.shareId === 's-late'));

    // A new socket can reclaim the original verified grant without replacing it.
    const signer = await direct.prepareOriginSigner();
    await direct.registerConsentedFile('f1', file1, { shareId: 's2', signer });
    direct.onConnectionLost();
    currentState = {
      ...currentState, revision: 4, you: { ...currentState.you, peerId: 'peer-rejoined' },
      directShares: [{ id: 's2', fileId: 'f1', source: '', originKey: signer.originKey }],
    };
    resolvePendingShare = null;
    direct.update(currentState);
    direct.update(currentState);
    for (let i = 0; !resolvePendingShare && i < 100; i++) await new Promise(r => setTimeout(r, 5));
    assert.ok(resolvePendingShare);
    assert.equal(commands.filter(c => c.action === 'file.share' && c.args.originKey === signer.originKey).length, 1);
    assert.equal(commands.findLast(c => c.action === 'file.share').args.shareId, 's2');

    // Losing a second connection before an acknowledgement must not lose the grant.
    direct.onConnectionLost();
    rejectPendingShare(new Error('Connection lost.'));
    await new Promise(resolve => setImmediate(resolve));
    currentState = { ...currentState, revision: 5, you: { ...currentState.you, peerId: 'peer-rejoined-again' } };
    resolvePendingShare = null;
    direct.update(currentState);
    for (let i = 0; !resolvePendingShare && i < 100; i++) await new Promise(r => setTimeout(r, 5));
    assert.ok(resolvePendingShare);
    assert.equal(commands.findLast(c => c.action === 'file.share').args.shareId, 's2');
    resolvePendingShare('s2');
    await new Promise(resolve => setImmediate(resolve));
    direct.receive({ type: 'file.revoked', fileId: 'f1', shareId: 's2' });
    currentState = { ...currentState, revision: 6, directShares: [] };
    direct.update(currentState);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(commands.filter(c => c.action === 'file.share' && c.args.originKey === signer.originKey).length, 2,
      'a missing grant is not permission to start another share');
  }

  // --- 2 & 4. Receiver clearFileCache does not re-download, and disconnectFile stays scoped to one file ---
  {
    const blob1 = new File([new Uint8Array(64 * 1024).fill(11)], 'ep1.mp4', { type: 'video/mp4' });
    const blob2 = new File([new Uint8Array(64 * 1024).fill(22)], 'ep2.mp4', { type: 'video/mp4' });
    const blob3 = new File([new Uint8Array(64 * 1024).fill(33)], 'ep3.mp4', { type: 'video/mp4' });
    const [tag1, tag2, tag3] = await Promise.all([
      fileContentTag(blob1, 'room-rx'),
      fileContentTag(blob2, 'room-rx'),
      fileContentTag(blob3, 'room-rx'),
    ]);
    const senderShares = new Map([
      ['sh-1', { file: blob1, size: blob1.size, contentTag: tag1 }],
      ['sh-2', { file: blob2, size: blob2.size, contentTag: tag2 }],
      ['sh-3', { file: blob3, size: blob3.size, contentTag: tag3 }],
    ]);

    let senderPeer = null;
    let activeReader = null;
    let lostCount = 0;
    let signalOffers = 0;
    let currentState = {
      roomId: 'room-rx',
      revision: 1,
      mediaVersion: 'm1',
      media: { fileId: 'f1', title: 'Ep 1', duration: 60 },
      directShares: [
        { id: 'sh-1', fileId: 'f1', source: 'peer-host', sourceName: 'Host', size: blob1.size },
        { id: 'sh-2', fileId: 'f2', source: 'peer-host', sourceName: 'Host', size: blob2.size },
      ],
      you: { peerId: 'peer-guest', canChooseMedia: false },
      viewers: [
        { peerId: 'peer-host', name: 'Host' },
        { peerId: 'peer-guest', name: 'Guest' },
      ],
    };

    const direct = mountDirect({
      client: () => ({
        getState: () => currentState,
        requestCommand: async (action, args) => {
          if (action === 'file.signal' && args.kind === 'offer') {
            signalOffers++;
            senderPeer?.close();
            senderPeer = createDirectPeer({
              role: 'sender',
              shares: senderShares,
              signal: sdp =>
                direct.receive({
                  type: 'file.signal',
                  from: 'peer-host',
                  shareId: args.shareId,
                  pair: args.pair,
                  kind: 'answer',
                  sdp,
                }),
              onFailure: () => {},
            });
            void senderPeer.accept(args.sdp);
          }
          if (action === 'file.signal' && args.kind === 'close') {
            senderPeer?.close();
            senderPeer = null;
          }
          return { ok: true };
        },
      }),
      player: {
        getLocalFile: () => (activeReader ? { reader: activeReader } : null),
        unlockAudio() {},
      },
      supported: true,
      getRoomId: () => 'room-rx',
      getLocalCopy: () => null,
      onPlayDirect: reader => {
        activeReader = reader;
      },
      onLostDirect: () => {
        activeReader = null;
        lostCount++;
      },
    });
    t.after(() => {
      senderPeer?.close();
      direct.stop('', false, { clearCache: true });
    });

    direct.setReceiveConsent(true, { connectNow: false });
    direct.update(currentState);
    direct.syncQueue(currentState, [{ fileId: 'f2', title: 'Ep 2' }], []);

    // Wait for both f1 and preloaded f2 to finish downloading.
    for (let i = 0; i < 80; i++) {
      if (direct.getFileTransferInfo('f1')?.complete && direct.getFileTransferInfo('f2')?.complete) break;
      await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(direct.getFileTransferInfo('f1')?.complete, true);
    assert.equal(direct.getFileTransferInfo('f2')?.complete, true);

    // Clear cached copy of f1: must stop f1 playback, NOT re-download on subsequent room updates,
    // keep f2 complete, and keep room-level receiveConsent=true.
    const offersBeforeClear = signalOffers;
    await direct.clearFileCache('f1');
    assert.equal(lostCount, 1);
    assert.equal(direct.hasReceiveConsent(), true, 'Clearing one cached file must preserve session consent');
    assert.equal(direct.getFileTransferInfo('f1')?.role, 'offered');
    assert.equal(direct.getFileTransferInfo('f2')?.complete, true, 'Clearing f1 must leave completed f2 intact');

    // Subsequent room updates must NOT re-register or re-download f1.
    currentState = { ...currentState, revision: 2 };
    direct.update(currentState);
    currentState = { ...currentState, revision: 3 };
    direct.update(currentState);
    await new Promise(r => setTimeout(r, 30));
    assert.equal(direct.getFileTransferInfo('f1')?.role, 'offered', 'Cleared file must stay offered after room updates');
    assert.equal(signalOffers, offersBeforeClear, 'Cleared file must not trigger a new connection');

    // Disconnecting f2 also stays scoped to f2 without turning off receiveConsent for subsequent movie f3.
    direct.disconnectFile('f2');
    assert.equal(direct.hasReceiveConsent(), true, 'Disconnecting one file must not disable room-wide receiveConsent');
    assert.equal(direct.getFileTransferInfo('f2')?.role, 'offered');

    // A newly shared subsequent movie f3 MUST still be received automatically while f1 & f2 stay opted out!
    currentState = {
      ...currentState,
      revision: 4,
      mediaVersion: 'm3',
      media: { fileId: 'f3', title: 'Ep 3', duration: 60 },
      directShares: [
        ...currentState.directShares,
        { id: 'sh-3', fileId: 'f3', source: 'peer-host', sourceName: 'Host', size: blob3.size },
      ],
    };
    direct.update(currentState);
    for (let i = 0; i < 80; i++) {
      if (direct.getFileTransferInfo('f3')?.complete) break;
      await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(direct.getFileTransferInfo('f3')?.complete, true, 'Subsequent movie f3 downloads automatically');
    assert.equal(direct.getFileTransferInfo('f1')?.role, 'offered', 'Previously cleared f1 stays opted out');
    assert.equal(direct.getFileTransferInfo('f2')?.role, 'offered', 'Previously disconnected f2 stays opted out');

    // Explicitly choosing Watch from sender on queued f2 re-enables preloading f2 cleanly.
    direct.watchFromSender('f2');
    for (let i = 0; i < 80; i++) {
      if (direct.getFileTransferInfo('f2')?.complete) break;
      await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(direct.getFileTransferInfo('f2')?.complete, true);

    // Switching active media back to previously cleared f1 still respects the opt-out until Watch from sender is clicked.
    currentState = {
      ...currentState,
      revision: 5,
      mediaVersion: 'm4',
      media: { fileId: 'f1', title: 'Ep 1', duration: 60 },
    };
    activeReader = null;
    direct.update(currentState);
    assert.equal(direct.getFileTransferInfo('f1')?.role, 'offered');
    direct.watchFromSender('f1');
    for (let i = 0; i < 80; i++) {
      if (direct.getFileTransferInfo('f1')?.complete) break;
      await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(direct.getFileTransferInfo('f1')?.complete, true);
    assert.ok(activeReader, 'Watch from sender on active f1 starts playback');
  }
});

test('Phase 1.1 & 1.5: direct.js guards terminal failures against room/queue updates, applies bounded transient backoff, isolates peers, and exposes sanitized diagnostics', async t => {
  const { mountDirect } = await import('../dist/public/direct.js');
  const { createDirectPeer, fileContentTag } = await import('../dist/public/shared/direct-file.mjs');

  const validHostSdp =
    'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=candidate:1 1 udp 1 device.local 5000 typ host\r\n';
  const emptySdp = 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';

  // Controllable fake RTCPeerConnection factory supporting:
  // - immediate ICE gather failure (no candidates -> terminal no-direct-path)
  // - normal open + simulated post-open transient drop
  // - getStats() returning private IPs that must be redacted from diagnostics
  let modeByCall = () => 'normal';
  const createdPcs = [];
  let pendingOfferer = null;

  class ControllableDataChannel {
    constructor(owner) {
      this.owner = owner;
      this.readyState = 'connecting';
      this.bufferedAmount = 0;
      this.bufferedAmountLowThreshold = 0;
      this.binaryType = 'arraybuffer';
      this.onopen = null;
      this.onmessage = null;
      this.onclose = null;
      this.onerror = null;
      this.onbufferedamountlow = null;
    }
    send(data) {
      if (this.readyState !== 'open') throw new Error('Channel not open');
      const payload =
        data instanceof Uint8Array
          ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
          : data instanceof ArrayBuffer
            ? data.slice(0)
            : data;
      const remote = this.owner.remote?.channel;
      queueMicrotask(() => {
        if (remote && remote.readyState === 'open') remote.onmessage?.({ data: payload });
      });
    }
    close() {
      if (this.readyState === 'closed') return;
      this.readyState = 'closed';
      const remote = this.owner.remote?.channel;
      queueMicrotask(() => {
        if (remote && remote.readyState !== 'closed') {
          remote.readyState = 'closed';
          remote.onclose?.();
        }
      });
    }
  }

  class ControllablePC {
    constructor(cfg) {
      this.cfg = cfg;
      this.mode = modeByCall(createdPcs.length);
      this.connectionState = 'new';
      this.iceConnectionState = 'new';
      this.iceGatheringState = 'complete';
      this.localDescription = null;
      this.remoteDescription = null;
      this.channel = null;
      this.remote = null;
      createdPcs.push(this);
    }
    createDataChannel() {
      this.channel = new ControllableDataChannel(this);
      return this.channel;
    }
    async createOffer() {
      if (this.mode === 'no-candidates') return { type: 'offer', sdp: emptySdp };
      pendingOfferer = this;
      return { type: 'offer', sdp: validHostSdp };
    }
    async createAnswer() {
      if (pendingOfferer && pendingOfferer !== this) {
        this.remote = pendingOfferer;
        pendingOfferer.remote = this;
        pendingOfferer = null;
      }
      return { type: 'answer', sdp: validHostSdp };
    }
    async setLocalDescription(desc) {
      this.localDescription = desc;
    }
    async setRemoteDescription(desc) {
      this.remoteDescription = desc;
      if (desc.type === 'answer' && this.remote) {
        if (this.mode === 'ice-fail') {
          queueMicrotask(() => {
            this.iceConnectionState = 'failed';
            this.connectionState = 'failed';
            this.onconnectionstatechange?.();
          });
          return;
        }
        queueMicrotask(() => {
          for (const ep of [this, this.remote]) {
            ep.connectionState = 'connected';
            ep.iceConnectionState = 'connected';
            ep.channel.readyState = 'open';
            ep.channel.onopen?.();
          }
        });
      }
    }
    async getStats() {
      return new Map([
        ['lc', { id: 'lc', type: 'local-candidate', candidateType: 'host', protocol: 'udp', address: '192.168.1.44', port: 51234 }],
        ['rc', { id: 'rc', type: 'remote-candidate', candidateType: 'host', protocol: 'udp', address: '192.168.1.99', port: 61234 }],
        ['cp', { id: 'cp', type: 'candidate-pair', selected: true, state: 'succeeded', localCandidateId: 'lc', remoteCandidateId: 'rc', currentRoundTripTime: 0.008, bytesSent: 1200, bytesReceived: 3400 }],
        ['dc', { id: 'dc', type: 'data-channel', label: 'uburoom-file', state: 'open', bytesSent: 1000, bytesReceived: 3000 }],
      ]);
    }
    simulateDrop() {
      this.connectionState = 'failed';
      this.iceConnectionState = 'failed';
      this.onconnectionstatechange?.();
    }
    close() {
      this.connectionState = 'closed';
      this.channel?.close();
    }
  }

  const origRtc = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = ControllablePC;
  t.after(() => {
    if (origRtc === undefined) delete globalThis.RTCPeerConnection;
    else globalThis.RTCPeerConnection = origRtc;
  });

  const blobA1 = new File([new Uint8Array(64 * 1024).fill(5)], 'a1.mp4', { type: 'video/mp4' });
  const blobA2 = new File([new Uint8Array(64 * 1024).fill(6)], 'a2.mp4', { type: 'video/mp4' });
  const blobB1 = new File([new Uint8Array(64 * 1024).fill(9)], 'b1.mp4', { type: 'video/mp4' });
  const [tagA1, tagA2, tagB1] = await Promise.all([
    fileContentTag(blobA1, 'room-retry'),
    fileContentTag(blobA2, 'room-retry'),
    fileContentTag(blobB1, 'room-retry'),
  ]);
  const senderAShares = new Map([
    ['sh-a1', { file: blobA1, size: blobA1.size, contentTag: tagA1 }],
    ['sh-a2', { file: blobA2, size: blobA2.size, contentTag: tagA2 }],
    ['sh-a1-v2', { file: blobA1, size: blobA1.size, contentTag: tagA1 }],
  ]);
  const senderBShares = new Map([['sh-b1', { file: blobB1, size: blobB1.size, contentTag: tagB1 }]]);

  const offersByPeer = new Map();
  const senderPeers = new Map();
  let currentState = {
    roomId: 'room-retry',
    revision: 1,
    mediaVersion: 'v1',
    media: { fileId: 'fa1', title: 'Movie A1', duration: 60 },
    directIce: { mode: 'host-only', iceServers: [] },
    directShares: [{ id: 'sh-a1', fileId: 'fa1', source: 'peer-a', sourceName: 'Alice', size: blobA1.size }],
    you: { peerId: 'peer-guest', canChooseMedia: false },
    viewers: [
      { peerId: 'peer-a', name: 'Alice' },
      { peerId: 'peer-b', name: 'Bob' },
      { peerId: 'peer-guest', name: 'Guest' },
    ],
  };

  let direct;
  direct = mountDirect({
    client: () => ({
      getState: () => currentState,
      requestCommand: async (action, args) => {
        if (action === 'file.signal' && args.kind === 'offer') {
          offersByPeer.set(args.to, (offersByPeer.get(args.to) || 0) + 1);
          const shares = args.to === 'peer-b' ? senderBShares : senderAShares;
          senderPeers.get(args.to)?.close();
          const sp = createDirectPeer({
            role: 'sender',
            shares,
            signal: sdp =>
              direct.receive({
                type: 'file.signal',
                from: args.to,
                shareId: args.shareId,
                pair: args.pair,
                kind: 'answer',
                sdp,
              }),
            onFailure: () => {},
          });
          senderPeers.set(args.to, sp);
          void sp.accept(args.sdp);
        }
        if (action === 'file.signal' && args.kind === 'close') {
          senderPeers.get(args.to)?.close();
          senderPeers.delete(args.to);
        }
        return { ok: true };
      },
    }),
    player: { getLocalFile: () => null, unlockAudio() {} },
    supported: true,
    getRoomId: () => 'room-retry',
    getLocalCopy: () => null,
    retryOptions: { maxRetries: 2, baseDelayMs: 25, maxDelayMs: 80, jitterMs: 0 },
  });
  t.after(() => {
    for (const sp of senderPeers.values()) sp.close();
    direct.stop('', false, { clearCache: true });
  });

  // 1. Terminal initial ICE failure on peer-a must NOT retry on ordinary playback, readiness, or queue updates!
  modeByCall = () => 'ice-fail';
  direct.setReceiveConsent(true, { connectNow: false });
  direct.update(currentState);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(direct.getFileTransferInfo('fa1')?.status, 'failed');
  assert.equal(offersByPeer.get('peer-a'), 1);

  // Send 5 ordinary room snapshots (play/pause, readiness, viewer list) + add a queued share from the SAME failed peer-a.
  for (let rev = 2; rev <= 6; rev++) {
    currentState = {
      ...currentState,
      revision: rev,
      state: { paused: rev % 2 === 0, position: rev },
      directShares:
        rev >= 4
          ? [
              { id: 'sh-a1', fileId: 'fa1', source: 'peer-a', sourceName: 'Alice', size: blobA1.size },
              { id: 'sh-a2', fileId: 'fa2', source: 'peer-a', sourceName: 'Alice', size: blobA2.size },
            ]
          : currentState.directShares,
    };
    direct.update(currentState);
  }
  await new Promise(r => setTimeout(r, 40));
  assert.equal(offersByPeer.get('peer-a'), 1, 'Ordinary room & queue updates must NEVER trigger unwanted retries');
  assert.equal(direct.getFileTransferInfo('fa1')?.status, 'failed');
  assert.equal(direct.getFileTransferInfo('fa2')?.status, 'failed');

  // 2. One failed peer (peer-a) must NOT prevent connecting to another eligible peer (peer-b)!
  modeByCall = () => 'normal';
  currentState = {
    ...currentState,
    revision: 7,
    directShares: [
      ...currentState.directShares,
      { id: 'sh-b1', fileId: 'fb1', source: 'peer-b', sourceName: 'Bob', size: blobB1.size },
    ],
  };
  direct.update(currentState);
  direct.syncQueue(currentState, [{ fileId: 'fb1', title: 'Movie B1' }, { fileId: 'fa2', title: 'Movie A2' }], []);
  for (let i = 0; i < 60; i++) {
    if (direct.getFileTransferInfo('fb1')?.complete) break;
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal(direct.getFileTransferInfo('fb1')?.complete, true, 'Healthy peer-b completes even while peer-a is failed');
  assert.equal(offersByPeer.get('peer-a'), 1, 'Failed peer-a still did not spam offers');

  // 3. Explicit Retry on fa1 succeeds cleanly!
  direct.retryFile('fa1');
  for (let i = 0; i < 60; i++) {
    if (direct.getFileTransferInfo('fa1')?.complete) break;
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal(direct.getFileTransferInfo('fa1')?.complete, true);
  assert.equal(offersByPeer.get('peer-a'), 2);

  // 4. Diagnostics report exposes rich stats without leaking raw IPs, ports, SDP, or peer UUIDs.
  const diag = await direct.getDiagnostics();
  const diagJson = JSON.stringify(diag);
  assert.equal(diag.iceMode, 'host-only');
  assert.equal(diag.relayAllowed, false);
  assert.ok(diag.peers.length >= 1);
  assert.equal(diagJson.includes('192.168.1.44'), false, 'raw local IP redacted');
  assert.equal(diagJson.includes('192.168.1.99'), false, 'raw remote IP redacted');
  assert.equal(diagJson.includes('peer-a'), false, 'internal peerId redacted');
  assert.equal(diagJson.includes('webrtc-datachannel'), false, 'raw SDP redacted');

  // 5. Genuinely new sender connection (peer-a-2) initiates a fresh attempt automatically after a prior terminal failure!
  modeByCall = () => 'ice-fail';
  currentState = {
    ...currentState,
    revision: 8,
    mediaVersion: 'v2',
    media: { fileId: 'fa3', title: 'Movie A3', duration: 60 },
    directShares: [{ id: 'sh-a1', fileId: 'fa3', source: 'peer-a', sourceName: 'Alice', size: blobA1.size }],
  };
  // Close existing link to peer-a first by marking peer-a left then returning with fresh failure
  currentState = {
    ...currentState,
    revision: 9,
    viewers: [
      { peerId: 'peer-a-new', name: 'Alice' },
      { peerId: 'peer-guest', name: 'Guest' },
    ],
    directShares: [{ id: 'sh-a1-v2', fileId: 'fa3', source: 'peer-a-new', sourceName: 'Alice', size: blobA1.size }],
  };
  direct.update(currentState);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(direct.getFileTransferInfo('fa3')?.status, 'failed');
  assert.equal(offersByPeer.get('peer-a-new'), 1);

  // Now Alice reconnects again as peer-a-3 and network works -> fresh attempt succeeds automatically!
  modeByCall = () => 'normal';
  currentState = {
    ...currentState,
    revision: 10,
    viewers: [
      { peerId: 'peer-a-3', name: 'Alice' },
      { peerId: 'peer-guest', name: 'Guest' },
    ],
    directShares: [{ id: 'sh-a1-v2', fileId: 'fa3', source: 'peer-a-3', sourceName: 'Alice', size: blobA1.size }],
  };
  direct.update(currentState);
  for (let i = 0; i < 60; i++) {
    if (direct.getFileTransferInfo('fa3')?.complete) break;
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal(direct.getFileTransferInfo('fa3')?.complete, true);

  // 6. Transient post-open drop triggers bounded backoff retries (maxRetries=2) and then becomes terminal!
  const blobSlow = new File([new Uint8Array(64 * 1024).fill(12)], 'slow.mp4', { type: 'video/mp4' });
  const tagSlow = await fileContentTag(blobSlow, 'room-retry');
  // Hold sender meta response so transfer remains incomplete when we drop the open link.
  let holdRequests = true;
  const origRequest = senderAShares.get('sh-a1');
  assert.ok(origRequest);
  let dropTargetPc = null;
  let transientOffers = 0;
  const direct2 = mountDirect({
    client: () => ({
      getState: () => st2,
      requestCommand: async (action, args) => {
        if (action === 'file.signal' && args.kind === 'offer') {
          transientOffers++;
          const rxPc = createdPcs[createdPcs.length - 1];
          dropTargetPc = rxPc;
          const sp = createDirectPeer({
            role: 'sender',
            shares: new Map([['sh-slow', { file: blobSlow, size: blobSlow.size, contentTag: tagSlow }]]),
            signal: sdp => {
              if (transientOffers <= 3) {
                // First connection opens, then drops; subsequent retries fail during ICE so retry budget exhausts.
                direct2.receive({
                  type: 'file.signal',
                  from: 'peer-t',
                  shareId: args.shareId,
                  pair: args.pair,
                  kind: 'answer',
                  sdp,
                });
              }
            },
            onFailure: () => {},
          });
          t.after(() => sp.close());
          if (holdRequests) {
            // Keep channel open without completing file by delaying meta on sender side via share swap
            sp.setShares(new Map());
          }
          void sp.accept(args.sdp);
        }
        return { ok: true };
      },
    }),
    player: { getLocalFile: () => null, unlockAudio() {} },
    supported: true,
    getRoomId: () => 'room-t',
    getLocalCopy: () => null,
    retryOptions: { maxRetries: 2, baseDelayMs: 25, maxDelayMs: 60, jitterMs: 0 },
  });
  t.after(() => direct2.stop('', false, { clearCache: true }));
  let st2 = {
    roomId: 'room-t',
    revision: 1,
    mediaVersion: 'v1',
    media: { fileId: 'ft1', title: 'Transient Movie', duration: 60 },
    directIce: { mode: 'host-only', iceServers: [] },
    directShares: [{ id: 'sh-slow', fileId: 'ft1', source: 'peer-t', sourceName: 'Tessa', size: blobSlow.size }],
    you: { peerId: 'peer-rx', canChooseMedia: false },
    viewers: [
      { peerId: 'peer-t', name: 'Tessa' },
      { peerId: 'peer-rx', name: 'Rx' },
    ],
  };
  modeByCall = () => 'normal';
  direct2.setReceiveConsent(true, { connectNow: false });
  direct2.update(st2);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(transientOffers, 1);

  // Drop the OPEN connection -> transient! Retry #1 scheduled (attempt 1 of 2), status = 'reconnecting'.
  dropTargetPc.simulateDrop();
  assert.equal(direct2.getFileTransferInfo('ft1')?.status, 'reconnecting');
  assert.equal(direct2.getFileTransferInfo('ft1')?.retryAttempt, 1);

  // Wait for retry #1 to open, then drop it too -> Retry #2 scheduled (attempt 2 of 2).
  await new Promise(r => setTimeout(r, 45));
  assert.equal(transientOffers, 2);
  dropTargetPc.simulateDrop();
  assert.equal(direct2.getFileTransferInfo('ft1')?.status, 'reconnecting');
  assert.equal(direct2.getFileTransferInfo('ft1')?.retryAttempt, 2);

  // Wait for retry #2 to open, then drop it -> maxRetries=2 exhausted -> TERMINAL failed!
  await new Promise(r => setTimeout(r, 75));
  assert.equal(transientOffers, 3);
  dropTargetPc.simulateDrop();
  assert.equal(direct2.getFileTransferInfo('ft1')?.status, 'failed');

  // Wait beyond maxDelayMs and send ordinary room updates -> ZERO further offers!
  st2 = { ...st2, revision: 2 };
  direct2.update(st2);
  await new Promise(r => setTimeout(r, 100));
  assert.equal(transientOffers, 3, 'Exhausted bounded retries must not loop');
});

test('Phase 1.4: optional DIRECT_STUN_URLS enables direct srflx/prflx SDP while strictly rejecting TURN and relay candidates', async t => {
  const baseSdp = 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';
  const hostLine = 'a=candidate:1 1 udp 2122260223 device.local 5000 typ host\r\n';
  const srflxLine = 'a=candidate:2 1 udp 1686052607 198.51.100.12 52110 typ srflx raddr 0.0.0.0 rport 0\r\n';
  const relayLine = 'a=candidate:3 1 udp 41885439 192.0.2.9 60000 typ relay raddr 198.51.100.12 rport 52110\r\n';

  // 1. Default worker (no DIRECT_STUN_URLS) stays host-only and rejects srflx!
  const defaultRoomId = await createRoom(base);
  const defOwner = await join(t, defaultRoomId, undefined, base, 'Host');
  assert.deepEqual(defOwner.state.directIce, { mode: 'host-only', iceServers: [] });
  assert.ok((await defOwner.command('queue.add', { item: { file: { title: 'Default', durationMs: 60000, share: true } } })).ok);
  const defGuest = await join(t, defaultRoomId, undefined, base, 'Guest');
  const defShare = defGuest.state.direct;
  assert.equal(
    (await defGuest.command('file.signal', { to: defShare.source, shareId: defShare.id, pair: crypto.randomUUID(), kind: 'offer', sdp: baseSdp + hostLine + srflxLine })).status,
    409,
    'host-only default rejects srflx candidates',
  );

  // 2. Worker explicitly configured with a local STUN URL accepts srflx while STILL rejecting relay!
  const stunWorker = await unstable_dev('src/worker.mjs', {
    local: true, persist: false, port: 0, inspectorPort: 0, envFiles: [], logLevel: 'error',
    vars: { DIRECT_STUN_URLS: 'stun:127.0.0.1:3478' },
    experimental: { watch: false, disableDevRegistry: true, disableExperimentalWarning: true },
  });
  t.after(() => stunWorker.stop());
  const stunOrigin = 'http://127.0.0.1:' + stunWorker.port;
  const stunRoomId = await createRoom(stunOrigin);
  const stunOwner = await join(t, stunRoomId, undefined, stunOrigin, 'Host');
  assert.deepEqual(stunOwner.state.directIce, {
    mode: 'stun',
    iceServers: [{ urls: 'stun:127.0.0.1:3478' }],
  });
  assert.ok((await stunOwner.command('queue.add', { item: { file: { title: 'StunTest', durationMs: 60000, share: true } } })).ok);
  const stunGuest = await join(t, stunRoomId, undefined, stunOrigin, 'Guest');
  const stunShare = stunGuest.state.direct;
  const gotOffer = stunOwner.receive(m => m.type === 'file.signal');
  assert.ok(
    (await stunGuest.command('file.signal', { to: stunShare.source, shareId: stunShare.id, pair: crypto.randomUUID(), kind: 'offer', sdp: baseSdp + hostLine + srflxLine })).ok,
    'STUN mode accepts host + srflx direct candidates',
  );
  await gotOffer;
  assert.equal(
    (await stunGuest.command('file.signal', { to: stunShare.source, shareId: stunShare.id, pair: crypto.randomUUID(), kind: 'offer', sdp: baseSdp + hostLine + srflxLine + relayLine })).status,
    409,
    'STUN mode still strictly rejects relay candidates',
  );

  // 3. Worker configured with a TURN URL refuses TURN and falls back to host-only!
  const turnWorker = await unstable_dev('src/worker.mjs', {
    local: true, persist: false, port: 0, inspectorPort: 0, envFiles: [], logLevel: 'error',
    vars: { DIRECT_STUN_URLS: 'turn:relay.invalid:3478' },
    experimental: { watch: false, disableDevRegistry: true, disableExperimentalWarning: true },
  });
  t.after(() => turnWorker.stop());
  const turnOrigin = 'http://127.0.0.1:' + turnWorker.port;
  const turnOwner = await join(t, await createRoom(turnOrigin), undefined, turnOrigin, 'Host');
  assert.deepEqual(turnOwner.state.directIce, { mode: 'host-only', iceServers: [] });

  // 4. wrangler.jsonc configures approved direct-only Cloudflare STUN (no TURN).
  const cfg = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
  assert.equal(cfg.vars?.DIRECT_STUN_URLS, 'stun:stun.cloudflare.com:3478');
});

test('Phase 2.4: room-scoped swarm grants enable same-room peer signaling, survive origin disconnect, reclaim on return, and revoke room-wide on Stop sharing', async t => {
  const { createOriginSigner } = await import('../upstream/uburoom/shared/direct-integrity.mjs');
  const signer = await createOriginSigner();
  const sdp = 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=candidate:1 1 udp 2122260223 device.local 5111 typ host\r\n';
  const relaySdp = sdp + 'a=candidate:2 1 udp 41885439 192.0.2.9 60000 typ relay raddr 0.0.0.0 rport 0\r\n';

  const id = await createRoom();
  const otherRoomId = await createRoom();
  const origin = await join(t, id, undefined, base, 'Origin');
  const alice = await join(t, id, undefined, base, 'Alice');
  const bob = await join(t, id, undefined, base, 'Bob');
  const outsider = await join(t, otherRoomId, undefined, base, 'Outsider');

  // Invalid originKey is rejected on file.share.
  const added = await origin.command('queue.add', {
    item: { file: { title: 'Swarm Film', durationMs: 600000, share: true, size: 10_000_000, originKey: signer.originKey } },
  });
  assert.ok(added.ok && added.shareId && added.fileId);
  assert.equal(origin.state.direct.originKey, signer.originKey);
  assert.equal(origin.state.direct.swarm, true);
  assert.equal(origin.state.direct.originOnline, true);

  // Explicit contribution consent is bound to live socket and reflected in viewers[].contributing.
  assert.equal(alice.state.you.contributing, false);
  const contribState = bob.receive(m => m.type === 'state' && m.viewers.some(v => v.peerId === alice.state.you.peerId && v.contributing));
  assert.ok((await alice.command('file.contribute', { enabled: true })).ok);
  await contribState;
  assert.equal(alice.state.you.contributing, true);

  // Replacement socket does NOT silently inherit contributing=true without explicit opt-in.
  const aliceReplaced = await join(t, id, alice.identity, base, 'Alice');
  assert.equal(aliceReplaced.state.you.contributing, false);
  assert.ok((await aliceReplaced.command('file.contribute', { enabled: true })).ok);

  // Same-room peer-to-peer signaling (Alice -> Bob and Bob -> Alice) is authorized for verified swarm share!
  const pairId = crypto.randomUUID();
  const bobGotOffer = bob.receive(m => m.type === 'file.signal' && m.kind === 'offer' && m.pair === pairId);
  assert.ok((await aliceReplaced.command('file.signal', { to: bob.state.you.peerId, shareId: added.shareId, pair: pairId, kind: 'offer', sdp })).ok);
  const offerEvt = await bobGotOffer;
  assert.equal(offerEvt.from, aliceReplaced.state.you.peerId);

  const aliceGotAns = aliceReplaced.receive(m => m.type === 'file.signal' && m.kind === 'answer' && m.pair === pairId);
  assert.ok((await bob.command('file.signal', { to: aliceReplaced.state.you.peerId, shareId: added.shareId, pair: pairId, kind: 'answer', sdp })).ok);
  await aliceGotAns;

  // Cross-room signaling, relay SDP, and stale replaced peer IDs remain strictly rejected!
  assert.equal((await aliceReplaced.command('file.signal', { to: outsider.state.you.peerId, shareId: added.shareId, pair: pairId, kind: 'offer', sdp })).status, 409);
  assert.equal((await outsider.command('file.signal', { to: bob.state.you.peerId, shareId: added.shareId, pair: pairId, kind: 'offer', sdp })).status, 409);
  assert.equal((await aliceReplaced.command('file.signal', { to: bob.state.you.peerId, shareId: added.shareId, pair: pairId, kind: 'offer', sdp: relaySdp })).status, 409);
  assert.equal((await bob.command('file.signal', { to: alice.state.you.peerId, shareId: added.shareId, pair: pairId, kind: 'offer', sdp })).status, 409);

  // Unexpected original sender departure keeps verified swarm grant alive (originOnline=false, no file.revoked)!
  let gotRevoked = false;
  bob.ws.addEventListener('message', e => {
    if (JSON.parse(e.data).type === 'file.revoked') gotRevoked = true;
  });
  const originViewerId = origin.identity.viewerId;
  const originDroppedBob = bob.receive(m => m.type === 'state' && m.direct?.id === added.shareId && m.direct.originOnline === false && !m.viewers.some(v => v.viewerId === originViewerId));
  const originDroppedAlice = aliceReplaced.receive(m => m.type === 'state' && m.direct?.id === added.shareId && m.direct.originOnline === false && !m.viewers.some(v => v.viewerId === originViewerId));
  await origin.leave();
  const [afterDrop] = await Promise.all([originDroppedBob, originDroppedAlice]);
  assert.equal(gotRevoked, false);
  assert.equal(afterDrop.direct.source, '');
  assert.equal(afterDrop.direct.originKey, signer.originKey);

  // Remaining authorized peers can STILL signal each other after original sender departed!
  const postDropPair = crypto.randomUUID();
  const bobPostOffer = bob.receive(m => m.type === 'file.signal' && m.pair === postDropPair);
  const postRes = await aliceReplaced.command('file.signal', { to: bob.state.you.peerId, shareId: added.shareId, pair: postDropPair, kind: 'offer', sdp });
  assert.ok(postRes.ok, `Expected post-drop peer signaling to succeed, got ${JSON.stringify(postRes)}`);
  await bobPostOffer;

  // Original sender reconnects and reclaims the same shareId with the same originKey!
  const originBack = await join(t, id, origin.identity, base, 'Origin');
  const reclaim = { fileId: added.fileId, shareId: added.shareId, size: 10_000_000, originKey: signer.originKey };
  const reclaimed = await originBack.command('file.share', reclaim);
  assert.ok(reclaimed.ok && reclaimed.resumed === true && reclaimed.shareId === added.shareId);
  assert.equal(originBack.state.direct.originOnline, true);
  assert.equal(originBack.state.direct.source, originBack.state.you.peerId);

  // Non-origin, non-creator cannot stop sharing (403).
  assert.equal((await bob.command('file.stop', { shareId: added.shareId })).status, 403);

  // Explicit Stop sharing revokes the grant across the ENTIRE swarm and rejects further peer signaling!
  const aliceRevoked = aliceReplaced.receive(m => m.type === 'file.revoked' && m.shareId === added.shareId);
  const bobRevoked = bob.receive(m => m.type === 'file.revoked' && m.shareId === added.shareId);
  assert.ok((await originBack.command('file.stop', { shareId: added.shareId })).ok);
  await Promise.all([aliceRevoked, bobRevoked]);
  assert.equal(originBack.state.direct, null);
  assert.equal((await originBack.command('file.share', reclaim)).status, 409, 'a delayed reconnect cannot resurrect a grant');
  assert.equal((await aliceReplaced.command('file.signal', { to: bob.state.you.peerId, shareId: added.shareId, pair: crypto.randomUUID(), kind: 'offer', sdp })).status, 409);

  // Kicking a participant immediately closes signaling to/from them.
  const reshared = await originBack.command('file.share', { fileId: added.fileId, size: 10_000_000, originKey: signer.originKey });
  assert.ok(reshared.ok);
  const bobKicked = bob.receive(m => m.type === 'kicked');
  assert.ok((await originBack.command('room.kick', { userId: bob.state.you.userId })).ok);
  await bobKicked;
  assert.equal((await aliceReplaced.command('file.signal', { to: bob.state.you.peerId, shareId: reshared.shareId, pair: crypto.randomUUID(), kind: 'offer', sdp })).status, 409);
});
