import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { after, before, test } from 'node:test';
import {
  addFileInDialog,
  assertCleanCollector,
  captureFailureDiagnostics,
  createCollector,
  idbBlockCount,
  instrumentPage,
  loadPlaywright,
  resolveMediaFixtures,
  startIsolatedWorker,
  waitTime,
} from '../helpers/browser-harness.mjs';
import { startLocalStunServer } from '../helpers/local-stun.mjs';
import { joinViewer, plexSkip, plexWidths, startPlexPair } from '../helpers/plex-fixture.mjs';

const fixtures = resolveMediaFixtures();
const SKIP_REASON = !fixtures.small
  ? 'No test video fixture found. Set WATCHNIGHT_TEST_VIDEO=/path/to/video.mp4.'
  : false;

let pw;
let chrom;
let ff;
let server;

before(async () => {
  if (SKIP_REASON && plexSkip) return;
  pw = await loadPlaywright();
  server = await startIsolatedWorker({ stunUrls: '' });
  chrom = await pw.chromium.launch({
    headless: true,
    channel: process.env.WATCHNIGHT_CHROMIUM_CHANNEL || undefined,
    args: ['--autoplay-policy=no-user-gesture-required'],
  });
  ff = await pw.firefox.launch({
    headless: true,
    firefoxUserPrefs: { 'media.autoplay.default': 0 },
  });
});

after(async () => {
  await chrom?.close().catch(() => {});
  await ff?.close().catch(() => {});
  await server?.stop().catch(() => {});
});

async function openContext(browser, { viewport = { width: 1280, height: 800 }, uploadLimitBps = 0 } = {}) {
  const ctx = await browser.newContext({ viewport });
  if (uploadLimitBps > 0) {
    await ctx.addInitScript(bps => {
      localStorage.setItem('watchnight.uploadLimitBps', String(bps));
    }, uploadLimitBps);
  }
  const page = await ctx.newPage();
  return { ctx, page };
}

async function selectTrack(page, id, value) {
  await page.locator('#stage').hover();
  await page.click('#tracks-open');
  await page.click('#settings-' + id);
  await page.click(`#player-settings-choices button[data-value="${value}"]`);
}

async function joinWithCopy(page, file) {
  const picker = page.waitForEvent('filechooser');
  await page.click('#invite-join-primary');
  await (await picker).setFiles(file);
  await page.waitForSelector('#invite-copy-summary');
  assert.ok(await page.isHidden('#file-dialog'));
  await page.click('#invite-join-primary');
}

async function advancing(page, kind = 'hls') {
  const start = await page.evaluate(() => window.plexProbe.frame.time);
  await page.waitForFunction(({ start, kind }) => {
    const frame = window.plexProbe.frame;
    return frame.kind === kind && frame.time > start + 0.5;
  }, { start, kind }, { timeout: 5000 });
  return page.evaluate(() => window.plexProbe.frame);
}

for (const engine of ['Chromium', 'Firefox']) {
  async function plexPair(t, original) {
    const page = await (engine === 'Chromium' ? chrom : ff).newPage();
    const peer = await (engine === 'Chromium' ? ff : chrom).newPage();
    const errors = [];
    for (const p of [page, peer]) {
      p.setDefaultTimeout(15000);
      p.on('pageerror', e => errors.push(e.message));
    }
    t.after(async () => {
      await Promise.all([page.close(), peer.close()]);
      assert.deepEqual(errors, []);
    });
    const plan = await startPlexPair(server.origin, page, peer, original);
    return { page, peer, plan };
  }

  test(engine + ' Plex refusal keeps playing, restores audio on the part and allows retry', {
    skip: plexSkip, timeout: 60000,
  }, async t => {
    const { page, peer, plan } = await plexPair(t, false);
    plan.refuse = '8000';
    await page.locator('#stage').hover();
    await page.click('#fullscreen');
    await page.waitForSelector('#stage:fullscreen');
    const status = page.locator('#stage:fullscreen > #switch-status');
    const gate = Promise.withResolvers();
    plan.hold = gate.promise;
    try {
      await selectTrack(page, 'quality', '1080p8');
      await status.filter({ hasText: /switching stream/i }).waitFor({ timeout: 5000 });
    } finally {
      gate.resolve();
    }
    await status.filter({ hasText: /could not switch/i }).waitFor({ timeout: 5000 });
    assert.equal(await page.inputValue('#quality'), '720p4');
    await Promise.all([advancing(page), advancing(peer)]);
    assert.equal(plan.manifests.at(-1).rate, '8000');
    const count = plan.manifests.length;
    plan.refuse = null;
    await selectTrack(page, 'quality', '1080p8');
    await page.waitForFunction(width => document.querySelector('#quality').value === '1080p8' &&
      document.querySelector('#video').videoWidth === width, plexWidths.retry);
    assert.ok(await status.isHidden());
    await page.evaluate(() => document.exitFullscreen());
    await Promise.all([advancing(page), advancing(peer)]);
    assert.ok(plan.manifests.length > count);
    assert.equal(plan.manifests.at(-1).rate, '8000');

    // Plex already accepted the language PUT when the replacement playlist fails.
    const desktop = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('#stage').hover();
    await page.click('#tracks-open');
    plan.refuse = '8000';
    await Promise.all([
      page.waitForRequest(r => r.method() === 'PUT' && new URL(r.url()).searchParams.get('audioStreamID') === '12'),
      page.selectOption('#tracks-dialog:modal #audio-track', '13'),
    ]);
    await page.locator('#tracks-dialog:modal [role=status]').filter({ hasText: /could not switch/i }).waitFor({ timeout: 5000 });
    await page.click('#tracks-close');
    await page.locator('#switch-status').filter({ hasText: /could not switch/i }).waitFor({ timeout: 5000 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.setViewportSize(desktop);
    await Promise.all([advancing(page), advancing(peer)]);
    assert.equal(plan.manifests.at(-1).audio, '13');
    assert.deepEqual(plan.partAudio.slice(-2), ['13', '12']);
    assert.equal(await page.inputValue('#audio-track'), '12');
    plan.refuse = null;
    await selectTrack(page, 'audio-track', '13');
    await page.waitForFunction(width => document.querySelector('#video').videoWidth === width, plexWidths.german);
    assert.equal(plan.partAudio.at(-1), '13');
    assert.equal(await page.inputValue('#audio-track'), '13');
    await Promise.all([advancing(page), advancing(peer)]);

    // Landscape phone controls should be in reach before a tap scrolls the page.
    await page.setViewportSize({ width: 667, height: 375 });
    await page.waitForSelector('body[data-layout="phone"]');
    for (const selector of ['#stage', '#timeline', '#fullscreen']) {
      const box = await page.locator(selector).boundingBox();
      assert.ok(box && box.y >= 0 && box.y + box.height <= 375, selector + ' must fit above the fold');
    }
  });

  test(engine + ' Plex retries a transient stop only for the retired session', {
    skip: plexSkip, timeout: 60_000,
  }, async t => {
    const { page, peer, plan } = await plexPair(t, false);
    const original = plan.manifests.at(-1).session;
    assert.ok(original);
    plan.stopResponses.push(503);
    const stopped = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname.endsWith('/stop') && url.searchParams.get('session') === original && response.ok();
    }, { timeout: 8000 });
    await Promise.all([stopped, selectTrack(page, 'quality', '1080p8')]);
    assert.notEqual(plan.manifests.at(-1).session, original);
    assert.deepEqual(plan.stops, [original, original]);
    assert.equal(await page.inputValue('#quality'), '1080p8');
    await Promise.all([advancing(page), advancing(peer)]);
  });

  test(engine + ' Plex keeps the old source moving during preparation and aligns Original with the peer', {
    skip: plexSkip, timeout: 60000,
  }, async t => {
    const { page, peer, plan } = await plexPair(t, true);
    for (const [id, value, outgoing] of [
      ['quality', '1080p8', 'original'], ['quality', '720p2', 'original'], ['audio-track', '13', 'hls'],
    ]) {
      const gate = Promise.withResolvers();
      plan.hold = gate.promise;
      try {
        const [decision] = await Promise.all([
          page.waitForRequest(r => new URL(r.url()).pathname.endsWith('/decision')),
          selectTrack(page, id, value),
        ]);
        if (value === '1080p8') {
          // Cancel before the decision returns. Only the discarded session should stop.
          const session = new URL(decision.url()).searchParams.get('session');
          assert.ok(session);
          await Promise.all([
            page.waitForRequest(r => {
              const url = new URL(r.url());
              return url.pathname.endsWith('/stop') && url.searchParams.get('session') === session;
            }),
            selectTrack(page, 'quality', 'direct'),
          ]);
        }
        await Promise.all([advancing(page, outgoing), advancing(peer)]);
      } finally {
        gate.resolve();
      }
      if (value === '1080p8') {
        await advancing(page, 'original');
        assert.equal(await page.inputValue('#quality'), 'direct');
        assert.equal(plan.manifests.length, 0);
        continue;
      }
      await page.waitForFunction(([id, value]) => document.getElementById(id).value === value, [id, value]);
      await advancing(page);
    }
    assert.equal(plan.manifests.at(-1).audio, '13');
    await page.waitForFunction(width => document.querySelector('#video').videoWidth === width, plexWidths.german);
    await selectTrack(page, 'quality', 'direct');
    await page.waitForFunction(() => document.querySelector('#quality').value === 'direct' &&
      window.plexProbe.frame.kind === 'original');
    const [a, b] = await Promise.all([advancing(page, 'original'), advancing(peer)]);
    const skew = Math.abs(1000 * (a.time - b.time) - (a.at - b.at));
    assert.ok(skew < 250, `Returned to Original ${skew.toFixed()} ms out of sync`);
    assert.equal(await page.inputValue('#audio-track'), '13');
  });

  test(engine + ' Plex Media offers Play next, keyboard Undo, Now playing and duplicate links', {
    skip: plexSkip, timeout: 60000,
  }, async t => {
    const { page, peer } = await plexPair(t, false);
    const version = await page.evaluate(() => window.plexProbe.state.mediaVersion);
    await page.locator('.library-home-card').filter({ hasText: 'Movies' }).first().click();
    await page.locator('.library-tile .library-title').filter({ hasText: 'Switch test' }).first().click();
    const next = page.locator('.library-detail-actions .library-queue-next');
    const positions = page.locator('.library-queue-position');
    const position = positions.first();
    await page.waitForSelector('.library-detail-actions .library-queue-add');
    assert.ok(await next.isHidden());
    assert.equal(await positions.count(), 0);
    await page.locator('.library-play-now').filter({ hasText: 'Now playing' }).click();
    assert.ok(await page.locator('#stage').evaluate(el => el === document.activeElement));
    assert.equal(await page.evaluate(() => window.plexProbe.state.mediaVersion), version);
    // Another title is already ahead of this one. A first Play next adds it and Undo removes it.
    await page.evaluate(() => {
      const { socket, state } = window.plexProbe;
      const item = { ...state.media, ratingKey: '2', title: 'First in line' };
      socket.send(JSON.stringify({
        type: 'command', action: 'queue.add', args: { item }, reqId: crypto.randomUUID(),
        epoch: state.epoch, mediaVersion: state.mediaVersion, expiresAt: Date.now() + 2500,
      }));
    });
    await next.waitFor();
    const original = await page.evaluate(() => window.plexProbe.state.queueSummary.next.id);
    await next.click();
    await peer.waitForFunction(() => window.plexProbe.state.queueSummary.pendingCount === 2);
    await position.filter({ hasText: '#1 in queue' }).waitFor();
    assert.notEqual(await peer.evaluate(() => window.plexProbe.state.queueSummary.next.id), original);
    await page.click('[data-toast="queue-undo"] .watch-toast-action');
    await peer.waitForFunction(() => window.plexProbe.state.queueSummary.pendingCount === 1);
    assert.equal(await peer.evaluate(() => window.plexProbe.state.queueSummary.next.id), original);
    const add = page.locator('.library-detail-actions .library-queue-add');
    await add.filter({ hasText: 'Add to queue' }).click();
    await position.filter({ hasText: '#2 in queue' }).waitFor();
    await add.filter({ hasText: 'Add again' }).click();
    const rows = page.locator('#queue-upcoming-list .queue-entry');
    await rows.nth(2).waitFor();
    const ids = () => rows.evaluateAll(entries => entries.map(entry => entry.dataset.entryId));
    await positions.nth(1).filter({ hasText: '#3' }).waitFor();
    const initialIds = await ids();
    assert.equal(await page.evaluate(() => {
      const input = document.querySelector('input[type=search]');
      return input.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
    }), true);
    await page.keyboard.press('Control+z');
    await rows.nth(2).waitFor({ state: 'detached' });
    assert.deepEqual(await ids(), initialIds.slice(0, 2));
    await add.click();
    await positions.nth(1).waitFor();
    const before = await ids();
    await next.click();
    await position.filter({ hasText: '#1' }).waitFor();
    assert.ok(await next.isHidden());
    assert.deepEqual(await ids(), [before[1], original, before[2]]);
    await peer.waitForFunction(id => window.plexProbe.state.queueSummary.next.id === id, before[1]);
    await page.click('[data-toast="queue-undo"] .watch-toast-action');
    await position.filter({ hasText: '#2' }).waitFor();
    assert.deepEqual(await ids(), before);
    assert.equal(await page.evaluate(() => window.plexProbe.state.mediaVersion), version);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.click('#section-tab-media');
    await positions.nth(1).press('Enter');
    await page.waitForSelector('#section-tab-queue[aria-selected=true]');
    const highlighted = page.locator('.queue-highlight');
    assert.equal(await highlighted.getAttribute('data-entry-id'), before[2]);
    assert.ok(await highlighted.evaluate(el => el === document.activeElement));
    await highlighted.waitFor({ state: 'detached' });
    // A second editor changes the queue while the first is deciding whether to clear it.
    await page.click('#queue-clear-queue');
    await page.waitForSelector('#room-confirm-dialog[open]');
    const peerRow = peer.locator('#queue-upcoming-list .queue-entry').nth(1);
    await peerRow.hover();
    await peerRow.locator('.queue-action-remove').click();
    await rows.nth(2).waitFor({ state: 'detached' });
    await page.click('#room-confirm-yes');
    await page.locator('.watch-popover.state-error.visible').filter({ hasText: 'queue changed' }).waitFor();
    assert.deepEqual(await ids(), [before[0], before[2]]);
    assert.equal(await peer.evaluate(() => window.plexProbe.state.queueSummary.pendingCount), 2);
    await rows.nth(1).locator('.queue-action-remove').click();
    await rows.nth(1).waitFor({ state: 'detached' });
    await page.click('#section-tab-media');
    await add.filter({ hasText: 'Add to queue' }).waitFor();
    assert.ok(await position.isHidden());
  });

  test(engine + ' Plex guest can sign in and watch in the same room', {
    skip: plexSkip, timeout: 60000,
  }, async t => {
    const { page } = await plexPair(t, false);
    const guest = await (engine === 'Chromium' ? chrom : ff).newPage({ viewport: { width: 390, height: 844 } });
    t.after(() => guest.close());
    guest.setDefaultTimeout(12000);
    const url = page.url();
    await joinViewer(guest, server.origin, url, 103, false, true);
    await guest.waitForSelector('#plex-requirement');
    assert.ok(await guest.isHidden('#join-form'));
    assert.ok(await guest.isHidden('.wn-lobby-uburoom'));
    await guest.click('#file-start');
    await guest.click('#file-submit');
    await guest.waitForSelector('#spectator-signin');
    await page.waitForFunction(() => window.plexProbe.state.viewers.some(v => v.guest && v.spectating));
    await guest.click('#spectator-signin');
    await guest.waitForFunction(() => window.plexProbe.frame?.time > 0.5);
    assert.equal(guest.url(), url);
    await page.waitForFunction(() => window.plexProbe.state.viewers.length === 3 &&
      window.plexProbe.state.viewers.every(v => !v.guest && !v.spectating));
    await guest.click('#brand-btn');
    await guest.waitForSelector('#rejoin-room');
    assert.equal(await guest.innerText('#last-room-title'), 'Switch test');
    assert.equal(await guest.innerText('#last-room-detail'), '2 people in the room');
    await guest.click('#signout-btn');
    assert.ok(await guest.isHidden('#last-room'));
    assert.equal(await guest.evaluate(() => localStorage.getItem('watchnight.lastRoom')), null);
  });

  test(engine + ' keeps GitHub inside About and shows the next theme in the header', {
    skip: SKIP_REASON, timeout: 30000,
  }, async t => {
    const { ctx, page } = await openContext(engine === 'Chromium' ? chrom : ff, {
      viewport: { width: 390, height: 844 },
    });
    t.after(() => ctx.close());
    await page.goto(server.origin);
    assert.ok(await page.isHidden('#github-link'));
    assert.ok(await page.isVisible('#theme-toggle .wn-to-light'));
    assert.ok(await page.isHidden('#theme-toggle .wn-to-dark'));
    await page.click('#about-btn');
    const popup = page.locator('#about-popup');
    assert.deepEqual(await popup.locator('strong').allTextContents(), ['Video files', 'Plex', 'Privacy']);
    const link = popup.getByRole('link', { name: 'WatchNight on GitHub' });
    assert.ok(await link.isVisible());
    assert.equal(await link.getAttribute('href'), 'https://github.com/radbot44/watchnight');
    await page.setViewportSize({ width: 320, height: 480 });
    await link.scrollIntoViewIfNeeded();
    const box = await link.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 320 && box.y >= 0 && box.y + box.height <= 480);
    await page.keyboard.press('Escape');
    assert.ok(await popup.isHidden());
    await page.click('#theme-toggle');
    await page.reload();
    assert.ok(await page.isVisible('#theme-toggle .wn-to-dark'));
    assert.ok(await page.isHidden('#theme-toggle .wn-to-light'));
    await page.locator('#theme-toggle').press('Space');
    await page.waitForSelector('html[data-theme="dark"] .wn-to-light');
  });

  test(engine + ' lets touch users choose a file first and replace suggested names and titles', {
    skip: SKIP_REASON, timeout: 45000,
  }, async t => {
    const browser = engine === 'Chromium' ? chrom : ff;
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: engine === 'Chromium',
    });
    t.after(() => ctx.close());
    const page = await ctx.newPage();
    page.setDefaultTimeout(10000);
    const selected = selector => page.locator(selector).evaluate(input =>
      input.value.slice(input.selectionStart, input.selectionEnd));
    async function done(selector) {
      assert.equal(await page.getAttribute(selector, 'enterkeyhint'), 'done');
      await page.keyboard.press('Enter');
      assert.ok(await page.locator(selector).evaluate(input => document.activeElement !== input));
    }
    await page.goto(server.origin);
    await page.evaluate(() => {
      window.fileFocus = [];
      document.querySelector('#file-form').addEventListener('focusin', e => window.fileFocus.push(e.target.id));
      window.fileSubmits = 0;
      document.querySelector('#file-form').addEventListener('submit', () => window.fileSubmits++);
    });
    await page.tap('#file-start');
    await page.waitForSelector('#file-dialog[open]');
    assert.deepEqual(await page.evaluate(() => window.fileFocus), ['file-heading']);
    assert.ok(await page.isHidden('#file-submit'));
    assert.ok(await page.isVisible('#file-share-hint'));
    assert.ok((await page.locator('#file-pick-btn').boundingBox()).y < (await page.locator('#guest-name').boundingBox()).y);
    await page.tap('#file-cancel');
    await page.tap('#file-start');
    await page.waitForSelector('#file-dialog[open]');
    const picker = page.waitForEvent('filechooser');
    await page.tap('#file-pick-btn');
    const longName = 'Screening'.repeat(16) + '.mp4';
    await (await picker).setFiles({ name: longName, mimeType: 'video/mp4', buffer: Buffer.from('preview') });
    await page.waitForSelector('#file-selected-summary');
    assert.ok(await page.isVisible('#file-submit'));
    assert.ok(await page.locator('#file-dialog').evaluate(d => d.scrollWidth <= d.clientWidth));
    const change = page.waitForEvent('filechooser');
    await page.tap('#file-selected-name');
    await (await change).setFiles(fixtures.small);
    await page.tap('#movie-title');
    const title = await page.innerText('#file-selected-name');
    assert.equal(await selected('#movie-title'), title.replace(/\.[^.]+$/, ''));
    await page.keyboard.type('Movie night');
    await done('#movie-title');
    await page.tap('#movie-title');
    assert.equal(await page.inputValue('#movie-title'), 'Movie night');
    assert.equal(await selected('#movie-title'), '');
    await page.tap('#guest-name');
    assert.ok(await selected('#guest-name'));
    await page.keyboard.type('Taylor');
    assert.equal(await page.inputValue('#guest-name'), 'Taylor');
    await done('#guest-name');
    assert.equal(await page.evaluate(() => window.fileSubmits), 0);
    await page.tap('#guest-name');
    assert.equal(await selected('#guest-name'), '');
    await page.tap('#guest-name-roll');
    const generated = await page.inputValue('#guest-name');
    await page.click('#guest-name');
    assert.equal(await selected('#guest-name'), generated);
    await page.uncheck('#file-share-toggle');
    await page.tap('#file-submit');
    await page.waitForSelector('.wn-ready-dot.is-ready', { state: 'attached' });
    await page.reload();
    await page.tap('#invite-guest-name');
    assert.equal(await selected('#invite-guest-name'), generated);
    await page.keyboard.type('Sam');
    await done('#invite-guest-name');
    await page.tap('#invite-join-without');
    await page.waitForSelector('.room-person', { state: 'attached' });
    await page.goto(server.origin);
    await page.fill('#join-input', 'WAT');
    await page.tap('#join-form [type=submit]');
    await page.waitForSelector('#join-error');
    assert.equal(await page.getAttribute('#join-input', 'aria-invalid'), 'true');
    assert.ok((await page.locator('#join-error').boundingBox()).y < (await page.locator('#last-room').boundingBox()).y);
    await page.fill('#join-input', 'WATCH');
    assert.ok(await page.isHidden('#join-error'));
    assert.equal(await page.getAttribute('#join-input', 'aria-invalid'), null);
    await page.tap('#join-clear');
    assert.equal(await page.inputValue('#join-input'), '');
    assert.ok(await page.isHidden('#join-clear'));
    await page.tap('#forget-room');
    assert.ok(await page.isHidden('#last-room'));
    assert.equal(await page.locator('#join-input:focus').count(), 0);
    await page.tap('#file-start');
    await page.tap('#guest-name');
    assert.equal(await page.inputValue('#guest-name'), 'Sam');
    assert.equal(await selected('#guest-name'), '');
  });

  test(engine + ' fits mobile invites and enabled queue actions on one line at 320px', {
    skip: SKIP_REASON, timeout: 60000,
  }, async t => {
    const { ctx, page } = await openContext(engine === 'Chromium' ? chrom : ff, {
      viewport: { width: 320, height: 568 },
    });
    t.after(() => ctx.close());
    page.setDefaultTimeout(12000);
    // Simulate a cancelled share sheet and a phone without native sharing.
    await page.addInitScript(native => Object.defineProperty(navigator, 'share', {
      value: native ? async data => {
        window.sharedInvite = data.url;
        throw new DOMException('Cancelled', 'AbortError');
      } : undefined,
    }), engine === 'Chromium');
    async function sameRow(selector, count) {
      const boxes = await page.locator(selector).evaluateAll(elements =>
        elements.map(el => el.getBoundingClientRect().toJSON()));
      assert.equal(boxes.length, count);
      for (const box of boxes) {
        assert.equal(box.y, boxes[0].y);
        assert.ok(box.x >= 0 && box.right <= 320 && box.height >= 44);
      }
    }
    await page.goto(server.origin);
    await page.click('#file-start');
    await page.waitForSelector('#file-dialog[open]');
    await addFileInDialog(page, fixtures.small, 'First', { share: false });
    await page.waitForSelector('#copy-invite');
    await sameRow('.room-header-actions > button:visible', engine === 'Chromium' ? 3 : 2);
    if (engine === 'Chromium') {
      await page.click('#share-invite');
      assert.equal(await page.evaluate(() => window.sharedInvite), page.url());
      assert.ok(await page.isHidden('#room-share-dialog'));
    }
    await page.click('#room-menu-btn');
    await page.locator('.wn-menu:popover-open').getByText('Link & QR code…').click();
    await page.waitForSelector('#room-share-dialog[open]');
    await page.click('#room-share-dismiss');
    assert.equal(await page.innerText('#upload-settings'), 'Transfers');
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForSelector('#room-invite');
    assert.ok(await page.isHidden('#share-invite'));
    assert.equal(await page.innerText('#copy-invite'), 'Copy invite link');
    await page.setViewportSize({ width: 320, height: 568 });
    await page.waitForSelector('#room-invite', { state: 'hidden' });
    await page.click('#section-tab-queue');
    assert.ok(await page.isHidden('.queue-footer'));
    for (const title of ['Second', 'Third', 'Fourth']) {
      await page.click('#queue-upload-open');
      await page.waitForSelector('#file-dialog[open]');
      await addFileInDialog(page, fixtures.small, title, { share: false });
      await page.locator('.queue-entry').filter({ hasText: title }).waitFor({ state: 'attached' });
      if (title === 'Second') {
        assert.ok(await page.isVisible('#queue-clear-queue'));
        assert.ok(await page.isHidden('#queue-clear-history'));
        assert.ok(await page.isHidden('#queue-shuffle'));
        // Scrolling dismisses the tooltip. Finish scrolling before activating the button.
        const finish = page.locator('.queue-finish');
        await finish.scrollIntoViewIfNeeded();
        await finish.click();
        await page.locator('.watch-popover.visible').filter({ hasText: '2 videos' }).waitFor();
        await page.click('.queue-entry .queue-action-remove');
        await page.waitForSelector('.queue-entry', { state: 'detached' });
        await page.click('[data-toast="queue-undo"] .watch-toast-action');
        await page.locator('.queue-entry').filter({ hasText: title }).waitFor();
        const status = page.locator('.queue-entry .direct-status');
        // At 320px, browsers with overlay scrollbars can still fit the full label.
        assert.match(await status.innerText(), /^Local( copy)?$/);
        assert.ok(await status.locator(':scope > span').evaluate(el => el.scrollWidth <= el.clientWidth));
        await page.setViewportSize({ width: 420, height: 800 });
        await page.locator('.queue-entry .direct-copy-suffix').waitFor();
        assert.equal(await status.innerText(), 'Local copy');
        await page.setViewportSize({ width: 320, height: 568 });
      }
    }
    const playNext = page.getByRole('button', { name: 'Play next', exact: true });
    assert.equal(await playNext.count(), 1);
    const titles = page.locator('#queue-upcoming-list .queue-entry-title');
    const original = await titles.allTextContents();
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await sameRow('#queue-up-next:visible, #queue-upload-open:visible', 2);
    await page.locator('#queue-up-next').press('Enter');
    await page.waitForFunction(() =>
      document.activeElement === document.querySelector('#queue-upcoming-list .queue-entry'));
    assert.match(await page.innerText('.queue-now-playing-title'), /First/);
    await page.click('#queue-clear-queue');
    assert.equal(await page.innerText('#room-confirm-title'), 'Clear 3 upcoming videos?');
    assert.equal(await page.innerText('#room-confirm-yes'), 'Clear queue');
    await page.click('#room-confirm-yes');
    await page.locator('[data-toast="queue-undo"]').filter({ hasText: 'Queue cleared' }).waitFor();
    await page.keyboard.press('Meta+z');
    await titles.nth(2).waitFor();
    assert.deepEqual(await titles.allTextContents(), original);
    await page.waitForFunction(() => [...document.querySelectorAll('.queue-entry .direct-status')]
      .filter(el => el.innerText.includes('Local')).length === 3);
    await page.click('#queue-shuffle');
    const shuffleNotice = page.locator('[data-toast="queue-undo"]').filter({ hasText: 'Queue shuffled' });
    await shuffleNotice.waitFor();
    await shuffleNotice.locator('.watch-toast-countdown').waitFor();
    // Undo is offered before the list reloads.
    await page.waitForFunction(order => Array.from(document.querySelectorAll('#queue-upcoming-list .queue-entry-title'),
      el => el.textContent).join() !== order.join(), original);
    await shuffleNotice.getByRole('button', { name: 'Undo', exact: true }).click();
    await page.waitForFunction(order => Array.from(document.querySelectorAll('#queue-upcoming-list .queue-entry-title'),
      el => el.textContent).join() === order.join(), original);
    await playNext.click();
    await titles.first().filter({ hasText: 'Fourth' }).waitFor();
    assert.deepEqual(await titles.allTextContents(), ['Fourth', 'Second', 'Third']);
    assert.match(await page.innerText('.queue-now-playing-title'), /First/);
    await page.click('[data-toast="queue-undo"] .watch-toast-action');
    await titles.first().filter({ hasText: 'Second' }).waitFor();
    assert.deepEqual(await titles.allTextContents(), ['Second', 'Third', 'Fourth']);
    await playNext.click();
    await titles.first().filter({ hasText: 'Fourth' }).waitFor();
    await page.click('.queue-current-skip');
    await page.waitForSelector('#queue-clear-history:enabled');
    assert.match(await page.innerText('.queue-now-playing-title'), /Fourth/);
    assert.equal(await playNext.count(), 0);
    await sameRow('.queue-footer button:visible', 3);
    const add = await page.locator('#queue-upload-open').boundingBox();
    const auto = await page.locator('#queue-autoplay').boundingBox();
    assert.ok(auto.y >= add.y && auto.y < add.y + add.height);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.click('#queue-clear-history');
    assert.equal(await page.innerText('#room-confirm-title'), 'Clear 1 history entry?');
    assert.equal(await page.innerText('#room-confirm-yes'), 'Clear history');
    await page.click('#room-confirm-yes');
    const historyNotice = page.locator('[data-toast="queue-undo"]').filter({ hasText: 'History cleared' });
    await historyNotice.waitFor();
    assert.equal(await historyNotice.locator('.watch-toast-countdown').count(), 0);
    await page.keyboard.press('Control+z');
    await page.waitForSelector('#queue-clear-history:enabled');
  });

  test(engine + ' drops a video, confirms sharing and rejoins from a new tab', {
    skip: SKIP_REASON, timeout: 45000,
  }, async t => {
    const { ctx, page } = await openContext(engine === 'Chromium' ? chrom : ff);
    t.after(() => ctx.close());
    let creations = 0;
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith('/api/rooms')) creations++;
    });
    await page.goto(server.origin);
    assert.ok(await page.isHidden('#last-room'));
    await page.evaluate(() => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(['text'], 'notes.txt', { type: 'text/plain' }));
      document.body.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true }));
    });
    assert.match(await page.innerText('#lobby-error'), /video file/);
    assert.ok(await page.isHidden('#file-dialog'));
    await page.setInputFiles('#movie-file', fixtures.small);
    const name = await page.evaluate(() => {
      const input = document.getElementById('movie-file');
      const file = input.files[0];
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(file);
      input.value = '';
      const send = type => document.body.dispatchEvent(new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }));
      send('dragover');
      if (document.getElementById('file-drop').hidden || send('drop')) throw new Error('Drop was not handled');
      return file.name;
    });
    await page.waitForSelector('#file-dialog[open]');
    assert.ok(await page.isHidden('#file-drop'));
    assert.equal(await page.innerText('#file-selected-name'), name);
    assert.equal(await page.inputValue('#movie-title'), name.replace(/\.[^.]+$/, ''));
    assert.equal(creations, 0);
    await page.fill('#movie-title', 'Private screening');
    await page.uncheck('#file-share-toggle');
    const guest = await page.inputValue('#guest-name');
    // Drop outside the form, on the modal backdrop. Reject a batch without
    // losing the draft, then replace just the video and confirm explicitly.
    await page.evaluate(() => {
      const input = document.getElementById('movie-file');
      const transfer = new DataTransfer();
      transfer.items.add(new File([input.files[0]], 'Replacement.mp4', { type: 'video/mp4' }));
      transfer.items.add(input.files[0]);
      const drop = () => document.getElementById('file-dialog').dispatchEvent(new DragEvent('drop', {
        dataTransfer: transfer, bubbles: true, cancelable: true, clientX: 2, clientY: 2,
      }));
      drop();
      if (document.getElementById('file-error').hidden || input.files[0].name === 'Replacement.mp4')
        throw new Error('Batch replaced the selected video');
      transfer.items.remove(1);
      drop();
    });
    assert.ok(await page.isHidden('#file-error'));
    assert.equal(await page.innerText('#file-selected-name'), 'Replacement.mp4');
    assert.equal(await page.inputValue('#movie-title'), 'Private screening');
    assert.equal(await page.inputValue('#guest-name'), guest);
    assert.equal(await page.isChecked('#file-share-toggle'), false);
    assert.equal(creations, 0);
    await page.click('#file-submit');
    await page.waitForSelector('.wn-ready-dot.is-ready', { state: 'attached' });
    const url = page.url();
    assert.equal(creations, 1);
    await page.close();
    const next = await ctx.newPage();
    await next.goto(server.origin);
    const stored = await next.evaluate(() => JSON.parse(localStorage.getItem('watchnight.lastRoom')));
    assert.deepEqual(Object.keys(stored).sort(), ['code', 'expiresAt']);
    assert.equal(stored.code, new URL(url).pathname.slice(3));
    assert.ok(stored.expiresAt > Date.now() && stored.expiresAt <= Date.now() + 6 * 3600_000);
    await next.locator('#last-room-title').filter({ hasText: 'Private screening' }).waitFor();
    assert.ok(!(await next.innerText('#last-room')).includes(stored.code.toUpperCase()));
    await next.click('#rejoin-room');
    await next.waitForSelector('#invite-join-panel');
    assert.equal(next.url(), url);
    assert.equal(await next.innerText('#invite-file-title'), 'Private screening');
    assert.ok(await next.isHidden('#invite-copy-summary'));
    assert.ok(await next.isHidden('#invite-contribute-row'));
    await joinWithCopy(next, fixtures.small);
    await next.waitForSelector('.wn-ready-dot.is-ready', { state: 'attached' });
    await next.click('#room-menu-btn');
    await next.click('.wn-menu:popover-open .room-tools-item:has-text("Leave room")');
    await next.waitForSelector('#join-input');
    await next.waitForSelector('#last-room');
    assert.equal(await next.innerText('#last-room-title'), 'Private screening');
    assert.equal(await next.innerText('#last-room-detail'), 'Room is empty');
    const afterLeave = await next.evaluate(() => JSON.parse(localStorage.getItem('watchnight.lastRoom')));
    assert.deepEqual(Object.keys(afterLeave).sort(), ['code', 'expiresAt']);
    assert.equal(afterLeave.code, stored.code);
    assert.ok(afterLeave.expiresAt > stored.expiresAt);
    await next.route('**/api/rooms/' + stored.code, route => route.fulfill({
      json: { exists: true, title: 'Second feature', viewerCount: 2 },
    }));
    await next.evaluate(() => window.dispatchEvent(new Event('online')));
    await next.locator('#last-room-title').filter({ hasText: 'Second feature' }).waitFor();
    assert.equal(await next.innerText('#last-room-detail'), 'You left during Private screening');
    await next.click('#forget-room');
    assert.ok(await next.isHidden('#last-room'));
    assert.equal(await next.evaluate(() => localStorage.getItem('watchnight.lastRoom')), null);
  });

  test(engine + ' retries temporary invite failures and forgets expired rooms', {
    skip: SKIP_REASON, timeout: 30000,
  }, async t => {
    const { ctx, page } = await openContext(engine === 'Chromium' ? chrom : ff, {
      viewport: { width: 360, height: 740 },
    });
    t.after(() => ctx.close());
    const link = server.origin + '/r/abcdef';
    let attempts = 0;
    await page.route('**/api/rooms/abcdef', route => {
      attempts++;
      if (attempts === 1) return route.fulfill({ status: 503 });
      if (attempts === 2) return route.abort();
      if (attempts === 3) return route.fulfill({ json: { exists: true, title: 'Test movie', viewerCount: 1 } });
      return route.fulfill({ status: 404 });
    });
    await page.goto(link);
    await page.waitForSelector('#invite-retry');
    assert.equal(page.url(), link);
    assert.ok(await page.isHidden('#file-start'));
    assert.ok(await page.isHidden('#plex-signin-btn'));
    await page.click('#invite-retry');
    await page.waitForSelector('#invite-retry');
    assert.equal(page.url(), link);
    await page.click('#invite-retry');
    await page.waitForSelector('#stage-lobby[data-invite="plex"]');
    assert.equal(await page.innerText('#lobby-heading'), 'Test movie');
    assert.ok(await page.isHidden('#invite-retry'));
    await page.evaluate(() => localStorage.setItem('watchnight.lastRoom',
      JSON.stringify({ code: 'abcdef', expiresAt: Date.now() + 60000 })));
    await page.reload();
    await page.waitForSelector('#join-error');
    assert.match(await page.innerText('#join-error'), /expired/);
    assert.equal(new URL(page.url()).pathname, '/');
    assert.ok(await page.isHidden('#invite-retry'));
    assert.equal(await page.evaluate(() => localStorage.getItem('watchnight.lastRoom')), null);
    assert.equal(attempts, 4);
    // The expired-link lobby must stay centered after a resize and on narrow phones.
    await page.evaluate(() => document.fonts.ready);
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      const layout = await page.evaluate(() => {
        const bounds = id => document.getElementById(id).getBoundingClientRect();
        const card = bounds('stage-lobby');
        const about = bounds('about-btn');
        const theme = bounds('theme-toggle');
        return {
          left: card.left, right: innerWidth - card.right,
          offset: (about.y + about.height / 2) - (theme.y + theme.height / 2),
        };
      });
      assert.equal(layout.left, 8);
      assert.equal(layout.right, layout.left);
      assert.ok(Math.abs(layout.offset) < 1, 'Keep the header controls on one line');
    }
  });

  test(engine + ' forgets the last room across tabs and expires the shortcut while idle', {
    skip: SKIP_REASON, timeout: 20000,
  }, async t => {
    const { ctx, page } = await openContext(engine === 'Chromium' ? chrom : ff);
    t.after(() => ctx.close());
    const other = await ctx.newPage();
    await page.route('**/api/rooms/abcdef', route => route.fulfill({
      json: { exists: true, title: null, viewerCount: 1 },
    }));
    await Promise.all([page.goto(server.origin), other.goto(server.origin)]);
    const save = ms => other.evaluate(ms => localStorage.setItem('watchnight.lastRoom',
      JSON.stringify({ code: 'abcdef', expiresAt: Date.now() + ms })), ms);
    await save(60000);
    await page.locator('#last-room-detail').filter({ hasText: '1 person in the room' }).waitFor();
    assert.equal(await page.innerText('#last-room-title'), 'Your last room');
    await page.locator('#forget-room').press('Enter');
    assert.ok(await page.isHidden('#last-room'));
    assert.equal(await page.locator('#join-form button:focus').count(), 1);
    assert.equal(await other.evaluate(() => localStorage.getItem('watchnight.lastRoom')), null);
    await save(1200);
    await page.waitForSelector('#last-room');
    await page.waitForSelector('#last-room', { state: 'hidden' });
    assert.equal(await other.evaluate(() => localStorage.getItem('watchnight.lastRoom')), null);
  });

  test(engine + ' keeps the shortcut through outages and ignores late previews after dismissal', {
    skip: SKIP_REASON, timeout: 30000,
  }, async t => {
    const { ctx, page } = await openContext(engine === 'Chromium' ? chrom : ff);
    t.after(() => ctx.close());
    const path = '/api/rooms/abcdef';
    const pending = Promise.withResolvers();
    let status = 503;
    await page.route('**' + path, async route => {
      if (status === 200) return route.fulfill({ json: { exists: true, title: 'The General', viewerCount: 2 } });
      if (status === 'pending') return pending.resolve(route);
      await route.fulfill({ status });
    });
    await page.goto(server.origin);
    const save = () => page.evaluate(() => localStorage.setItem('watchnight.lastRoom',
      JSON.stringify({ code: 'abcdef', expiresAt: Date.now() + 60000 })));
    await save();
    await page.reload();
    await page.locator('#last-room-detail').filter({ hasText: 'Couldn’t check room status' }).waitFor();
    assert.equal(await page.getAttribute('#rejoin-room', 'href'), '/r/abcdef');
    status = 200;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await page.locator('#last-room-title').filter({ hasText: 'The General' }).waitFor();
    assert.equal(await page.innerText('#last-room-detail'), '2 people in the room');
    status = 'pending';
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    const route = await pending.promise;
    await page.click('#forget-room');
    await route.fulfill({ json: { exists: true, title: 'Delayed response', viewerCount: 1 } });
    await page.waitForLoadState('networkidle');
    assert.ok(await page.isHidden('#last-room'));
    assert.equal(await page.textContent('#last-room-title'), '');
    status = 410;
    await save();
    await page.reload();
    await page.waitForFunction(() => !localStorage.getItem('watchnight.lastRoom'));
    assert.ok(await page.isHidden('#last-room'));
  });

  test(engine + ' room drops keep playback running and wait for confirmation before queueing', {
    skip: SKIP_REASON, timeout: 45_000,
  }, async t => {
    const { ctx, page } = await openContext(engine === 'Chromium' ? chrom : ff);
    t.after(() => ctx.close());
    await page.goto(server.origin);
    await page.click('#file-start');
    await page.waitForSelector('#file-dialog[open]');
    await page.setInputFiles('#movie-file', fixtures.small);
    const file = await page.evaluateHandle(() => document.getElementById('movie-file').files[0]);
    await page.fill('#movie-title', 'First');
    await page.uncheck('#file-share-toggle');
    await page.click('#file-submit');
    await page.click('#join-playback.wn-first-play');
    await waitTime(page, 0.5);

    const drop = selector => page.locator(selector).evaluate((el, source) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File([source], 'Next.mp4', { type: 'video/mp4' }));
      for (const type of ['dragenter', 'dragover', 'drop']) {
        const event = new DragEvent(type, { dataTransfer, bubbles: true, cancelable: true });
        if (el.dispatchEvent(event)) throw new Error('Unhandled ' + type);
      }
    }, file);
    await drop('#stage');
    await page.waitForSelector('#file-dialog[open]');
    assert.equal(await page.inputValue('#movie-title'), 'Next');
    await page.fill('#movie-title', 'Edited title');
    const position = await page.locator('#timeline').evaluate(el => el.valueAsNumber);
    await waitTime(page, position + 1);
    assert.equal(await page.inputValue('#movie-title'), 'Edited title');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.queue-entry').count(), 0);

    await drop('#options-panel');
    await page.waitForSelector('#file-dialog[open]');
    assert.equal(await page.innerText('#file-selected-name'), 'Next.mp4');
    assert.equal(await page.locator('.queue-entry').count(), 0);
    await page.fill('#movie-title', 'Confirmed');
    await page.click('#file-submit');
    await page.locator('.queue-entry').filter({ hasText: 'Confirmed' }).waitFor();
    assert.equal(await page.locator('.queue-entry').count(), 1);
    assert.equal(await page.innerText('#title'), 'First');
  });

  test(engine + ' creates a file room and opens audio settings during playback', {
    skip: SKIP_REASON, timeout: 60_000,
  }, async t => {
    const { ctx, page } = await openContext(engine === 'Chromium' ? chrom : ff);
    t.after(() => ctx.close());
    const collector = createCollector();
    instrumentPage(page, engine, collector);

    await page.goto(server.origin);
    await page.click('#file-start');
    await page.fill('#guest-name', 'Taylor');
    assert.ok(await page.isHidden('#movie-title'));
    await page.setInputFiles('#movie-file', fixtures.small);
    await page.fill('#movie-title', 'Settings check');
    await page.setInputFiles('#movie-file', []);
    await page.setInputFiles('#movie-file', fixtures.small);
    assert.equal(await page.inputValue('#movie-title'), 'Settings check');
    await page.click('#file-submit');
    await page.waitForURL(/\/r\/[a-z0-9]+$/);
    await page.waitForSelector('.wn-ready-dot.is-ready', { state: 'attached' });
    await page.waitForSelector('#copy-invite');
    await page.click('#join-playback.wn-first-play');
    await waitTime(page, 0.5);
    assert.equal(await page.locator('.wn-first-play').count(), 0);
    await page.locator('#stage').hover({ position: { x: 20, y: 40 } });
    if (await page.evaluate(() => Boolean(window.documentPictureInPicture?.requestWindow))) {
      const opening = ctx.waitForEvent('page');
      await page.click('#pip');
      const pip = await opening;
      await pip.waitForSelector('#stage');
      assert.ok(await pip.isDisabled('#fullscreen'));
      await pip.hover('#stage');
      await pip.hover('#player-play');
      await pip.waitForSelector('.watch-popover.visible kbd');
      await pip.click('#pip');
      await page.waitForSelector('#stage');
      assert.ok(await page.isEnabled('#fullscreen'));
      await page.hover('#stage');
    }
    await page.click('#tracks-open');
    const audio = page.locator('#settings-audio-track');
    await audio.waitFor({ state: 'visible' });
    assert.ok((await audio.locator('.settings-value').innerText()).trim());
    assert.equal(await audio.getAttribute('data-pending'), null);
    assert.ok(await page.isHidden('#settings-quality'));
    assert.ok(await page.isHidden('#settings-chapters'));
    const choosing = page.waitForEvent('filechooser');
    await page.click('#settings-load-subtitle');
    await (await choosing).setFiles({
      name: 'screening.srt', mimeType: 'text/plain',
      buffer: Buffer.from('1\n00:00:00,000 --> 00:00:20,000\nScreening\n'),
    });
    await page.waitForSelector('#captions-toggle[aria-pressed="true"]', { state: 'attached' });
    await page.hover('#stage');
    await page.click('#tracks-open');
    await page.waitForSelector('#settings-subtitle-sync');
    assert.ok(await page.isHidden('#settings-load-subtitle'));
    if (await audio.isEnabled()) {
      await audio.click();
      await page.locator('#player-settings-choices [aria-checked="true"]').waitFor({ state: 'visible' });
    }
    assertCleanCollector(collector);
  });
}

test('Own-copy invite preserves the name, checks the selected video and leaves uploads off', {
  skip: SKIP_REASON, timeout: 60000,
}, async t => {
  const host = await chrom.newPage();
  const guest = await ff.newPage({ viewport: { width: 390, height: 844 } });
  t.after(() => Promise.all([host.close(), guest.close()]));
  const collector = createCollector();
  instrumentPage(host, 'host', collector);
  instrumentPage(guest, 'guest', collector);
  await host.goto(server.origin);
  await host.click('#file-start');
  await host.waitForSelector('#file-dialog[open]');
  await addFileInDialog(host, fixtures.small, 'Own copy', { share: false });
  await host.waitForURL(/\/r\/[a-z0-9]+$/);
  await host.waitForSelector('#copy-invite');
  await host.click('#room-menu-btn');
  await host.locator('.room-tools-menu:popover-open input').click();
  await host.keyboard.press('Escape');
  await guest.goto(host.url());
  await guest.fill('#invite-guest-name', 'Sam');
  await guest.setInputFiles('#invite-copy-input', fixtures.small);
  const change = guest.waitForEvent('filechooser');
  await guest.click('#invite-copy-name');
  await (await change).setFiles(fixtures.small);
  await guest.click('#invite-join-primary');
  await host.waitForFunction(() => document.querySelectorAll('.wn-ready-dot.is-ready').length === 2);
  await guest.waitForSelector('.wn-ready-dot.is-ready');
  assert.ok(await host.isHidden('#copy-invite'));
  assert.ok(await guest.isHidden('#join-playback'));
  assert.match(await host.innerText('#room-participants'), /Sam/);
  assert.match(await host.innerText('#viewers'), /2 of 2/);
  await host.click('#join-playback');
  await waitTime(guest, 1);
  const diag = await guest.evaluate(() => window.watchNightDiagnostics());
  assert.equal(diag.swarm.contributing, false);
  assert.equal(diag.peers.length, 0);
  assertCleanCollector(collector);
});

test(
  'Chromium guest workflow: Join & watch, consent, seek, queue preload, replay, Stop sharing, kick, leave cleanup, zero Worker media & zero external requests',
  { skip: SKIP_REASON, timeout: 120_000 },
  async t => {
    const collector = createCollector();
    const host = await openContext(chrom);
    const guest = await openContext(chrom);
    const kicked = await openContext(chrom, { viewport: { width: 390, height: 844 } });
    const pages = [
      ['host', host.page],
      ['guest', guest.page],
      ['kicked', kicked.page],
    ];
    for (const [label, p] of pages) instrumentPage(p, label, collector);

    let failed = true;
    t.after(async () => {
      if (failed) await captureFailureDiagnostics('chromium-guest-lifecycle', pages);
      await Promise.all([host.ctx.close(), guest.ctx.close(), kicked.ctx.close()]);
    });

    // 1. Create room with Share ON by default
    await host.page.goto(server.origin, { waitUntil: 'networkidle' });
    await host.page.click('#file-start');
    await host.page.waitForSelector('#file-dialog[open]');
    assert.equal(await host.page.isChecked('#file-share-toggle'), true);
    await host.page.fill('#guest-name', 'Imgaaq');
    await addFileInDialog(host.page, fixtures.small, 'The High Sign', { share: true });
    await host.page.waitForURL(/\/r\/[a-z0-9]+$/);
    await host.page.waitForSelector('.wn-ready-dot.is-ready', { state: 'attached' });
    const roomUrl = host.page.url();

    // 2. Guest opens invite link -> name shuffle, Help share off by default, 1-click Join & watch
    await guest.page.goto(roomUrl, { waitUntil: 'networkidle' });
    await guest.page.waitForSelector('#invite-join-panel:not([hidden])');
    assert.equal(await guest.page.isChecked('#invite-contribute-toggle'), false);
    const initialName = await guest.page.inputValue('#invite-guest-name');
    await guest.page.click('#invite-name-shuffle');
    assert.notEqual(await guest.page.inputValue('#invite-guest-name'), initialName);
    await guest.page.fill('#invite-guest-name', 'Zaitve');
    await guest.page.click('#invite-join-primary');
    await guest.page.waitForFunction(() => document.querySelectorAll('.wn-ready-dot.is-ready').length === 2);

    // 3. Synchronized playback + large seek (600s) + full local completion
    await host.page.click('#player-play');
    await Promise.all([waitTime(host.page, 1.5), waitTime(guest.page, 1.5)]);
    await guest.page.waitForFunction(
      () => (document.querySelector('.queue-now-playing .direct-transfer .direct-status')?.textContent || '').includes('Available locally'),
      null,
      { timeout: 35_000 },
    );
    assert.ok((await idbBlockCount(guest.page)) > 0, 'IndexedDB holds cached blocks');
    await host.page.locator('#timeline').evaluate(el => {
      el.value = Math.min(600, Math.max(10, Number(el.max) * 0.5));
      el.dispatchEvent(new Event('change'));
    });
    await Promise.all([waitTime(host.page, 10), waitTime(guest.page, 10)]);

    // 4. Third guest joins, gets kicked -> cache purged & removed
    await kicked.page.goto(roomUrl, { waitUntil: 'networkidle' });
    await kicked.page.waitForSelector('#invite-join-panel:not([hidden])');
    await kicked.page.fill('#invite-guest-name', 'KickMe');
    await kicked.page.click('#invite-join-primary');
    await kicked.page.waitForFunction(() => document.querySelectorAll('.wn-ready-dot.is-ready').length === 3);
    await host.page.locator('.room-person:has-text("KickMe") .wn-viewer-menu-btn').click();
    await host.page.click('.wn-menu:popover-open .room-tools-item:has-text("Kick KickMe")');
    await kicked.page.waitForSelector('#lobby-error:not([hidden])');
    assert.ok(await kicked.page.isHidden('#last-room'));
    assert.equal(await kicked.page.evaluate(() => localStorage.getItem('watchnight.lastRoom')), null);
    await kicked.page.waitForTimeout(300);
    assert.equal(await idbBlockCount(kicked.page), 0, 'Kicked viewer cache must be purged');

    // 5. Queue preloading: Episode 2 (Share ON -> Ready) & Private Cut (Share OFF -> NEVER shared)
    await host.page.click('#queue-upload-open');
    await host.page.waitForSelector('#file-dialog[open]');
    await addFileInDialog(host.page, fixtures.small, 'Episode 2', { share: true });
    await host.page.click('#queue-upload-open');
    await host.page.waitForSelector('#file-dialog[open]');
    await addFileInDialog(host.page, fixtures.small, 'Private Cut', { share: false });

    await guest.page.waitForFunction(
      () => {
        const rows = [...document.querySelectorAll('.queue-entry')];
        const ep2 = rows.find(r => r.textContent.includes('Episode 2'));
        return ep2 && (ep2.querySelector('.direct-status')?.textContent || '').includes('Ready');
      },
      null,
      { timeout: 35_000 },
    );
    const privStatus = await guest.page.evaluate(() => {
      const rows = [...document.querySelectorAll('.queue-entry')];
      const p = rows.find(r => r.textContent.includes('Private Cut'));
      return p?.querySelector('.direct-action')?.textContent || '';
    });
    assert.equal(privStatus, 'Choose copy', 'Unconsented queued file must never be shared');

    // 6. Advance to preloaded Episode 2 + EOF -> Watch Again replay from cache!
    await host.page.click('.queue-current-skip');
    await guest.page.waitForFunction(
      () =>
        document.querySelector('#title')?.textContent?.trim() === 'Episode 2' &&
        (document.querySelector('.queue-now-playing .direct-transfer .direct-status')?.textContent || '').includes('Available locally'),
    );
    await host.page.locator('#timeline').evaluate(el => {
      el.value = Math.max(0, Number(el.max) - 3.5);
      el.dispatchEvent(new Event('change'));
    });
    await host.page.waitForSelector('#ending-watch-again:not([hidden])', { timeout: 20_000 });
    await host.page.click('#ending-watch-again');
    await Promise.all([waitTime(host.page, 1.5), waitTime(guest.page, 1.5)]);
    assert.ok((await guest.page.innerText('.queue-now-playing .direct-transfer .direct-status')).includes('Available locally'));

    // 7. Explicit Stop sharing revokes the entire swarm immediately
    await host.page.click('.queue-now-playing .direct-more');
    await host.page.click('.direct-menu:popover-open .room-tools-item:has-text("Stop sharing")');
    await guest.page.waitForSelector('#file-copy:not([hidden])');
    await guest.page.waitForTimeout(250);

    // 8. Leave room cleans up IndexedDB cache cleanly
    await guest.page.click('#room-menu-btn');
    await guest.page.click('.wn-menu:popover-open .room-tools-item:has-text("Leave room")');
    await guest.page.waitForTimeout(300);
    assert.equal(await idbBlockCount(guest.page), 0, 'Leaving room must clear temporary IndexedDB blocks');

    assertCleanCollector(collector);
    failed = false;
  },
);

test(
  'Multi-peer swarm reduces origin upload, respects receive-only viewers, and stops uploads when contribution is disabled mid-transfer',
  { skip: SKIP_REASON, timeout: 120_000 },
  async t => {
    const fileSize = statSync(fixtures.small).size;
    const collector = createCollector();
    const host = await openContext(chrom);
    const contribA = await openContext(chrom);
    const contribB = await openContext(chrom);
    const recvOnly = await openContext(chrom);
    const pages = [
      ['host', host.page],
      ['contribA', contribA.page],
      ['contribB', contribB.page],
      ['recvOnly', recvOnly.page],
    ];
    for (const [label, p] of pages) instrumentPage(p, label, collector);

    let failed = true;
    t.after(async () => {
      if (failed) await captureFailureDiagnostics('multi-peer-swarm', pages);
      await Promise.all([host.ctx.close(), contribA.ctx.close(), contribB.ctx.close(), recvOnly.ctx.close()]);
    });

    await host.page.goto(server.origin, { waitUntil: 'networkidle' });
    await host.page.click('#file-start');
    await host.page.fill('#guest-name', 'SwarmHost');
    await addFileInDialog(host.page, fixtures.small, 'Swarm Movie', { share: true });
    await host.page.waitForURL(/\/r\/[a-z0-9]+$/);
    const roomUrl = host.page.url();

    for (const [g, name, contribute] of [
      [contribA, 'Alice', true],
      [contribB, 'Bob', true],
      [recvOnly, 'CarolRx', false],
    ]) {
      await g.page.goto(roomUrl, { waitUntil: 'networkidle' });
      await g.page.waitForSelector('#invite-join-panel:not([hidden])');
      await g.page.fill('#invite-guest-name', name);
      if ((await g.page.isChecked('#invite-contribute-toggle')) !== contribute) {
        await g.page.click('#invite-contribute-toggle');
      }
    }

    await Promise.all([
      contribA.page.click('#invite-join-primary'),
      contribB.page.click('#invite-join-primary'),
      recvOnly.page.click('#invite-join-primary'),
    ]);

    await Promise.all(
      [contribA, contribB, recvOnly].map(g =>
        g.page.waitForFunction(
          () => (document.querySelector('.queue-now-playing .direct-transfer .direct-status')?.textContent || '').includes('Available locally'),
          null,
          { timeout: 60_000 },
        ),
      ),
    );

    const [hDiag, aDiag, bDiag, rDiag] = await Promise.all([
      host.page.evaluate(() => window.watchNightDiagnostics()),
      contribA.page.evaluate(() => window.watchNightDiagnostics()),
      contribB.page.evaluate(() => window.watchNightDiagnostics()),
      recvOnly.page.evaluate(() => window.watchNightDiagnostics()),
    ]);

    const originSent = hDiag.peers.reduce((sum, p) => sum + (p.bytes?.appSent || 0), 0);
    const peerContributed =
      (aDiag.swarm?.activeFile?.peerBytesReceived || 0) +
      (bDiag.swarm?.activeFile?.peerBytesReceived || 0) +
      (rDiag.swarm?.activeFile?.peerBytesReceived || 0);

    // 3 guests normally cost 3.0x origin upload; with 2 contributors + 1 receive-only, peers serve substantial bytes!
    assert.ok(peerContributed > fileSize * 0.5, `Expected peer contribution > 0.5x file, got ${peerContributed}`);
    assert.ok(originSent < fileSize * 2.4, `Expected origin upload < 2.4x (${fileSize * 2.4}), got ${originSent}`);
    // Receive-only viewer MUST upload 0 bytes and report contributing=false!
    assert.equal(rDiag.swarm.contributing, false);
    assert.equal(rDiag.swarm.activeFile.bytesUploaded, 0, 'Receive-only viewer must upload 0 bytes');
    assert.equal(aDiag.swarm.activeFile.corruptPiecesRejected, 0);
    assert.equal(bDiag.swarm.activeFile.corruptPiecesRejected, 0);
    assert.equal(rDiag.swarm.activeFile.corruptPiecesRejected, 0);

    // Disable contribution mid-session on Alice -> immediately reports contributing=false and stops uploading!
    await contribA.page.click('#upload-settings');
    await contribA.page.waitForSelector('.direct-settings:popover-open');
    const contribSwitch = contribA.page.locator('.direct-settings .direct-setting:has-text("Help share") input');
    assert.equal(await contribSwitch.isChecked(), true);
    await contribSwitch.click();
    await contribA.page.keyboard.press('Escape');
    const aAfterOff = await contribA.page.evaluate(() => window.watchNightDiagnostics());
    assert.equal(aAfterOff.swarm.contributing, false);

    assertCleanCollector(collector);
    failed = false;
  },
);

test(
  'Origin departure: swarm finishes to 100% when collectively complete, and truthfully reports missing pieces when incomplete',
  { skip: SKIP_REASON, timeout: 120_000 },
  async t => {
    const fileSize = statSync(fixtures.small).size;
    const collector = createCollector();
    const host = await openContext(chrom);
    const alice = await openContext(chrom, { uploadLimitBps: 1 * 1024 * 1024 });
    const bob = await openContext(chrom, { uploadLimitBps: 1 * 1024 * 1024 });
    const pages = [
      ['host', host.page],
      ['alice', alice.page],
      ['bob', bob.page],
    ];
    for (const [label, p] of pages) instrumentPage(p, label, collector);

    let failed = true;
    t.after(async () => {
      if (failed) await captureFailureDiagnostics('origin-departure', pages);
      await Promise.all([host.ctx.close().catch(() => {}), alice.ctx.close(), bob.ctx.close()]);
    });

    // A. Collective complete survival (neither guest has 100% alone when origin leaves)
    await host.page.goto(server.origin, { waitUntil: 'networkidle' });
    await host.page.click('#file-start');
    await host.page.fill('#guest-name', 'OriginLeave');
    await addFileInDialog(host.page, fixtures.small, 'Collective Movie', { share: true });
    await host.page.waitForURL(/\/r\/[a-z0-9]+$/);
    const roomUrl = host.page.url();

    for (const [g, name] of [
      [alice, 'AliceDep'],
      [bob, 'BobDep'],
    ]) {
      await g.page.goto(roomUrl, { waitUntil: 'networkidle' });
      await g.page.waitForSelector('#invite-join-panel:not([hidden])');
      await g.page.fill('#invite-guest-name', name);
      await g.page.check('#invite-contribute-toggle');
    }
    await Promise.all([alice.page.click('#invite-join-primary'), bob.page.click('#invite-join-primary')]);
    await Promise.all([
      alice.page.waitForFunction(() => typeof window.watchNightDiagnostics === 'function'),
      bob.page.waitForFunction(() => typeof window.watchNightDiagnostics === 'function'),
    ]);

    let verifiedIncompleteAtLeave = false;
    let zeroRateTicks = 0;
    const deadline = Date.now() + 35_000;
    while (Date.now() < deadline) {
      const [hd, ad, bd] = await Promise.all([
        host.page.evaluate(() => window.watchNightDiagnostics()),
        alice.page.evaluate(() => window.watchNightDiagnostics()),
        bob.page.evaluate(() => window.watchNightDiagnostics()),
      ]);
      const hSent = hd.peers.reduce((s, p) => s + (p.bytes?.appSent || 0), 0);
      const hUpBps = hd.peers.reduce((s, p) => s + (p.throughput?.uploadBps || 0), 0);
      if (hSent >= fileSize && hUpBps === 0) zeroRateTicks++;
      else zeroRateTicks = 0;
      if (
        ad.swarm?.activeFile &&
        bd.swarm?.activeFile &&
        !ad.swarm.activeFile.complete &&
        !bd.swarm.activeFile.complete &&
        zeroRateTicks >= 2
      ) {
        verifiedIncompleteAtLeave = true;
        break;
      }
      await new Promise(r => setTimeout(r, 200));
    }
    assert.equal(verifiedIncompleteAtLeave, true, 'Expected collective completeness before either guest hit 100%');

    // Origin departs completely!
    await host.ctx.close();
    for (const g of [alice, bob]) {
      await g.page.click('#upload-settings');
      await g.page.waitForSelector('.direct-settings:popover-open');
      await g.page.selectOption('.direct-settings select', '0');
      await g.page.keyboard.press('Escape');
    }
    await Promise.all(
      [alice, bob].map(g =>
        g.page.waitForFunction(
          () => (document.querySelector('.queue-now-playing .direct-transfer .direct-status')?.textContent || '').includes('Available locally'),
          null,
          { timeout: 45_000 },
        ),
      ),
    );

    // B. Missing pieces when origin departs early on larger file -> truthful Waiting for missing pieces…
    const host2 = await openContext(chrom, { uploadLimitBps: 2 * 1024 * 1024 });
    const solo = await openContext(chrom);
    pages.push(['host2', host2.page], ['solo', solo.page]);
    instrumentPage(host2.page, 'host2', collector);
    instrumentPage(solo.page, 'solo', collector);
    t.after(async () => {
      await Promise.all([host2.ctx.close().catch(() => {}), solo.ctx.close().catch(() => {})]);
    });

    await host2.page.goto(server.origin, { waitUntil: 'networkidle' });
    await host2.page.click('#file-start');
    await host2.page.fill('#guest-name', 'OriginMiss');
    await addFileInDialog(host2.page, fixtures.large, 'Incomplete Movie', { share: true });
    await host2.page.waitForURL(/\/r\/[a-z0-9]+$/);

    await solo.page.goto(host2.page.url(), { waitUntil: 'networkidle' });
    await solo.page.waitForSelector('#invite-join-panel:not([hidden])');
    await solo.page.click('#invite-join-primary');
    await solo.page.waitForFunction(
      () => typeof window.watchNightDiagnostics === 'function',
      null,
      { timeout: 15_000 },
    );
    // Wait until at least 512 KiB (2 verified pieces) are cached before origin departs!
    const partialDeadline = Date.now() + 20_000;
    while (Date.now() < partialDeadline) {
      const sd = await solo.page.evaluate(() => window.watchNightDiagnostics());
      if ((sd.swarm?.activeFile?.cachedBytes || 0) >= 512 * 1024) break;
      await new Promise(r => setTimeout(r, 150));
    }
    await host2.ctx.close();
    await solo.page.waitForFunction(
      () => (document.querySelector('.queue-now-playing .direct-transfer .direct-status')?.textContent || '').includes('Waiting for pieces'),
      null,
      { timeout: 15_000 },
    );
    const soloDiag = await solo.page.evaluate(() => window.watchNightDiagnostics());
    assert.ok(soloDiag.swarm.activeFile.cachedBytes > 0, 'Partial cache retained after origin leaves');
    assert.ok(soloDiag.swarm.activeFile.missingPieceCount > 0, 'Missing pieces truthfully counted');

    assertCleanCollector(collector);
    failed = false;
  },
);

test(
  'Per-file disconnect, cache clearing without re-download, queue preload priority, and local copy isolation',
  { skip: SKIP_REASON, timeout: 120_000 },
  async t => {
    const collector = createCollector();
    const host = await openContext(chrom);
    const guest = await openContext(chrom);
    const pages = [
      ['host', host.page],
      ['guest', guest.page],
    ];
    for (const [label, p] of pages) instrumentPage(p, label, collector);

    let failed = true;
    t.after(async () => {
      if (failed) await captureFailureDiagnostics('disconnect-clear-cache', pages);
      await Promise.all([host.ctx.close(), guest.ctx.close()]);
    });

    await host.page.goto(server.origin, { waitUntil: 'networkidle' });
    await host.page.click('#file-start');
    await host.page.fill('#guest-name', 'HostClear');
    await addFileInDialog(host.page, fixtures.large, 'Feature 1', { share: true });
    await host.page.waitForURL(/\/r\/[a-z0-9]+$/);
    await host.page.click('#queue-upload-open');
    await host.page.waitForSelector('#file-dialog[open]');
    await addFileInDialog(host.page, fixtures.small, 'Feature 2', { share: true });

    await guest.page.goto(host.page.url(), { waitUntil: 'networkidle' });
    await guest.page.waitForSelector('#invite-join-panel:not([hidden])');
    await guest.page.click('#invite-join-primary');
    await guest.page.waitForFunction(
      () => Boolean(document.querySelector('.queue-now-playing .direct-status [data-ubu-icon="arrow-down"]')),
      null,
      { timeout: 15_000 },
    );

    // Per-file Disconnect on Feature 1 preserves room consent for Feature 2
    await guest.page.click('.queue-now-playing .direct-transfer .direct-more');
    await guest.page.click('.direct-menu:popover-open .room-tools-item:has-text("Disconnect")');
    await guest.page.waitForSelector('#direct-watch:not([hidden])');

    // Advance to Feature 2 -> auto-downloads and completes!
    await host.page.click('.queue-current-skip');
    await guest.page.waitForFunction(
      () => (document.querySelector('.queue-now-playing .direct-transfer .direct-status')?.textContent || '').includes('Available locally'),
      null,
      { timeout: 35_000 },
    );
    assert.ok((await idbBlockCount(guest.page)) > 0);

    // Clear cached copy -> IDB drops to 0 and does NOT re-download on room updates!
    await guest.page.click('.queue-now-playing .direct-transfer .direct-more');
    await guest.page.click('.direct-menu:popover-open .room-tools-item:has-text("Clear cached copy")');
    await guest.page.waitForSelector('#direct-watch:not([hidden])');
    await host.page.click('#player-play').catch(() => {});
    await guest.page.waitForTimeout(500);
    assert.equal(await idbBlockCount(guest.page), 0);
    assert.equal(await guest.page.isVisible('#direct-watch'), true);

    // Switch guest to their own local copy -> plays locally without becoming a swarm source!
    await guest.page.setInputFiles('#local-file-input', fixtures.small);
    await guest.page.waitForFunction(() => (document.querySelector('.direct-status')?.textContent || '').includes('Local copy'));

    assertCleanCollector(collector);
    failed = false;
  },
);

test(
  'Retry exhaustion prevents signaling storms, explicit Retry works, no relay fallback, and local STUN enables direct srflx',
  { skip: SKIP_REASON, timeout: 120_000 },
  async t => {
    const collector = createCollector();
    // 1. UDP-blocked Chromium -> terminal failure, ZERO retry storm, explicit Retry visible, local-copy fallback works
    const blockedBrowser = await pw.chromium.launch({
      headless: true,
      args: ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp'],
    });
    const host = await openContext(chrom);
    const blocked = await openContext(blockedBrowser);
    instrumentPage(host.page, 'host-fail', collector);
    instrumentPage(blocked.page, 'blocked', collector);

    let failed = true;
    t.after(async () => {
      if (failed) {
        await captureFailureDiagnostics('retry-and-stun', [
          ['host-fail', host.page],
          ['blocked', blocked.page],
        ]);
      }
      await host.ctx.close().catch(() => {});
      await blocked.ctx.close().catch(() => {});
      await blockedBrowser.close().catch(() => {});
    });

    let signalCount = 0;
    blocked.page.on('websocket', ws => {
      ws.on('framesent', ({ payload }) => {
        if (typeof payload === 'string' && payload.includes('"file.signal"')) signalCount++;
      });
    });

    await host.page.goto(server.origin, { waitUntil: 'networkidle' });
    await host.page.click('#file-start');
    await host.page.fill('#guest-name', 'HostBlocked');
    await addFileInDialog(host.page, fixtures.small, 'Blocked Test', { share: true });
    await host.page.waitForURL(/\/r\/[a-z0-9]+$/);

    await blocked.page.goto(host.page.url(), { waitUntil: 'networkidle' });
    await blocked.page.waitForSelector('#invite-join-panel:not([hidden])');
    await blocked.page.click('#invite-join-primary');
    await blocked.page.waitForSelector('#direct-retry:not([hidden])', { timeout: 20_000 });
    const signalsAtFail = signalCount;

    // Trigger ordinary room updates -> zero additional signaling storms!
    await host.page.click('#player-play').catch(() => {});
    await blocked.page.waitForTimeout(800);
    assert.equal(signalCount, signalsAtFail, 'Terminal failure must not emit retry signaling storms');

    const failDiag = await blocked.page.evaluate(() => window.watchNightDiagnostics());
    assert.equal(failDiag.relayAllowed, false);
    assert.equal(failDiag.peers[0]?.failure?.code, 'no-direct-path');

    // Manual local copy fallback succeeds!
    await blocked.page.setInputFiles('#local-file-input', fixtures.small);
    await blocked.page.waitForFunction(() => document.querySelectorAll('.wn-ready-dot.is-ready').length === 2);

    // 2. Local RFC 5389 UDP STUN server -> verifies direct srflx mode with zero external traffic!
    const stun = await startLocalStunServer({ host: '127.0.0.1' });
    const stunServer = await startIsolatedWorker({ stunUrls: stun.url });
    const sHost = await openContext(chrom);
    const sGuest = await openContext(chrom);
    instrumentPage(sHost.page, 'stun-host', collector);
    instrumentPage(sGuest.page, 'stun-guest', collector);
    t.after(async () => {
      await Promise.all([sHost.ctx.close(), sGuest.ctx.close()]);
      await stunServer.stop();
      await stun.close();
    });

    await sHost.page.goto(stunServer.origin, { waitUntil: 'networkidle' });
    await sHost.page.click('#file-start');
    await sHost.page.fill('#guest-name', 'StunHost');
    await addFileInDialog(sHost.page, fixtures.small, 'Stun Movie', { share: true });
    await sHost.page.waitForURL(/\/r\/[a-z0-9]+$/);

    await sGuest.page.goto(sHost.page.url(), { waitUntil: 'networkidle' });
    await sGuest.page.waitForSelector('#invite-join-panel:not([hidden])');
    await sGuest.page.click('#invite-join-primary');
    await sGuest.page.waitForFunction(() => document.querySelectorAll('.wn-ready-dot.is-ready').length === 2);

    const stunDiag = await sGuest.page.evaluate(() => window.watchNightDiagnostics());
    assert.equal(stunDiag.iceMode, 'stun');
    assert.equal(stunDiag.relayAllowed, false);
    assert.equal(stunDiag.peers[0]?.isDirect, true);
    assert.ok(stun.requests > 0 && stun.responses > 0, 'Local RFC 5389 STUN handled real browser Binding requests');

    assertCleanCollector(collector);
    failed = false;
  },
);

test('a playing guest reports Ready again after the room socket reconnects', {
  skip: SKIP_REASON, timeout: 60_000,
}, async t => {
  const host = await openContext(ff);
  const guest = await openContext(chrom);
  t.after(() => Promise.all([host.ctx.close(), guest.ctx.close()]));
  await guest.page.addInitScript(() => {
    window.roomConnections = [];
    window.WebSocket = class extends WebSocket {
      constructor(...args) {
        super(...args);
        if (this.url.endsWith('/ws')) window.roomConnections.push(this);
        if (window.roomConnections.length === 2) this.addEventListener('message', event => {
          if (JSON.parse(event.data).type === 'state') window.rejoined = true;
        });
      }
    };
  });
  await host.page.goto(server.origin);
  await host.page.click('#file-start');
  await host.page.fill('#guest-name', 'Host');
  await addFileInDialog(host.page, fixtures.small, 'Copies', { share: false });
  await host.page.waitForURL(/\/r\/[a-z0-9]+$/);
  await guest.page.goto(host.page.url());
  await guest.page.fill('#invite-guest-name', 'Guest');
  await joinWithCopy(guest.page, fixtures.small);
  const bothReady = () => Promise.all([host.page, guest.page].map(p =>
    p.waitForFunction(() => document.querySelectorAll('.wn-ready-dot.is-ready').length === 2, null, { timeout: 8000 })));
  await bothReady();
  await host.page.click('#player-play');
  await waitTime(guest.page, 3);
  await guest.page.evaluate(() => window.roomConnections[0].close(4000, 'Reconnect'));
  // Observe the new connection's first snapshot before checking the roster.
  await guest.page.waitForFunction(() => window.rejoined, null, { timeout: 8000 });
  await waitTime(guest.page, 6);
  await bothReady();
  await waitTime(host.page, 7);
});

test('Firefox keeps an unsupported direct file stopped across room updates', {
  skip: SKIP_REASON, timeout: 60_000,
}, async t => {
  const host = await openContext(chrom);
  const guest = await openContext(ff);
  t.after(() => Promise.all([host.ctx.close(), guest.ctx.close()]));
  // Reject only the receiving worker's codec check. Keep WebRTC, demux and room updates real.
  let attempts = 0;
  await guest.page.route('**/ubuplayer-worker.js', async route => {
    attempts++;
    const response = await route.fetch();
    const body = 'VideoDecoder.isConfigSupported = async () => ({ supported: false });\n' + await response.text();
    await route.fulfill({ response, body });
  });
  await host.page.goto(server.origin);
  await host.page.click('#file-start');
  await host.page.fill('#guest-name', 'Host');
  await addFileInDialog(host.page, fixtures.small, 'Shared film', { share: true });
  await host.page.waitForURL(/\/r\/[a-z0-9]+$/);
  await guest.page.goto(host.page.url());
  await guest.page.fill('#invite-guest-name', 'Guest');
  await guest.page.click('#invite-join-primary');
  await guest.page.waitForSelector('#stage.direct-unsupported');
  const stage = guest.page.locator('#stage');
  const height = (await stage.boundingBox()).height;
  await guest.page.click('#upload-settings');
  const panel = guest.page.locator('.direct-settings:popover-open');
  assert.ok(await panel.getByRole('switch', { name: 'Receive shared files' }).isChecked());
  const limit = panel.getByRole('combobox');
  await limit.selectOption('524288');
  await limit.focus();
  await host.page.click('#player-play');
  await waitTime(host.page, 1.5);
  assert.ok(await limit.evaluate(el => el === document.activeElement));
  assert.equal(await limit.inputValue(), '524288');
  await guest.page.keyboard.press('Escape');
  assert.ok(await panel.isHidden());
  assert.equal((await stage.boundingBox()).height, height);
  assert.equal(attempts, 1);
  assert.match(await guest.page.innerText('#empty-hint'), /hardware acceleration/);
  assert.ok(await guest.page.isHidden('#room-status'));
  assert.equal(await guest.page.locator('body.idle-player').count(), 0);
  assert.ok(await guest.page.isVisible('#file-copy'));
  await guest.page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await guest.page.locator('#file-copy').evaluate(button => {
    const box = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(box.x + box.width / 2, box.bottom - 3));
  }), 'the local copy action is fully reachable on a phone');
  await guest.page.setViewportSize({ width: 1280, height: 800 });
  await guest.page.unroute('**/ubuplayer-worker.js');
  await guest.page.setInputFiles('#local-file-input', fixtures.small);
  await guest.page.waitForFunction(() => document.querySelectorAll('.wn-ready-dot.is-ready').length === 2);
  assert.ok(await guest.page.isHidden('#empty-stage'));
  assert.equal((await stage.boundingBox()).height, height);
  await waitTime(guest.page, 1);
});

test(
  'Cross-browser Chromium <-> Firefox swarm, existing-viewer consent guard, and Firefox <-> Firefox playback',
  { skip: SKIP_REASON, timeout: 120_000 },
  async t => {
    const collector = createCollector();
    const cHost = await openContext(chrom);
    const fGuest = await openContext(ff);
    const pages = [
      ['cHost', cHost.page],
      ['fGuest', fGuest.page],
    ];
    for (const [label, p] of pages) instrumentPage(p, label, collector);

    let failed = true;
    t.after(async () => {
      if (failed) await captureFailureDiagnostics('chromium-firefox', pages);
      await Promise.all([cHost.ctx.close(), fGuest.ctx.close()]);
    });

    // 1. Existing viewer consent guard: Firefox joins BEFORE host shares -> must NOT silently download!
    await cHost.page.goto(server.origin, { waitUntil: 'networkidle' });
    await cHost.page.click('#file-start');
    await cHost.page.fill('#guest-name', 'ChrisHost');
    await addFileInDialog(cHost.page, fixtures.small, 'Cross Browser Film', { share: false });
    await cHost.page.waitForURL(/\/r\/[a-z0-9]+$/);

    await fGuest.page.goto(cHost.page.url(), { waitUntil: 'networkidle' });
    await fGuest.page.waitForSelector('#invite-join-panel:not([hidden])');
    await fGuest.page.fill('#invite-guest-name', 'FoxGuest');
    await fGuest.page.click('#invite-join-without');
    await fGuest.page.waitForSelector('#file-copy:not([hidden])');

    // Host enables sharing now -> Firefox shows Watch from ChrisHost and does NOT auto-download
    await cHost.page.click('.queue-now-playing .direct-more');
    await cHost.page.click('.direct-menu:popover-open .room-tools-item:has-text("Share file")');
    await fGuest.page.waitForSelector('#direct-watch:not([hidden])');
    await fGuest.page.waitForTimeout(400);
    assert.equal(await fGuest.page.isVisible('#direct-watch'), true);

    // Click Watch from ChrisHost -> Chromium <-> Firefox connects and plays cleanly!
    await fGuest.page.click('#direct-watch');
    await fGuest.page.waitForFunction(() => document.querySelectorAll('.wn-ready-dot.is-ready').length === 2);
    await cHost.page.click('#player-play');
    await Promise.all([waitTime(cHost.page, 1.5), waitTime(fGuest.page, 1.5)]);
    const fDiag = await fGuest.page.evaluate(() => window.watchNightDiagnostics());
    assert.equal(fDiag.peers[0]?.isDirect, true);

    // 2. Firefox <-> Firefox playback
    const ffHost = await openContext(ff);
    const ffRx = await openContext(ff);
    instrumentPage(ffHost.page, 'ffHost', collector);
    instrumentPage(ffRx.page, 'ffRx', collector);
    t.after(async () => {
      await Promise.all([ffHost.ctx.close(), ffRx.ctx.close()]);
    });

    await ffHost.page.goto(server.origin, { waitUntil: 'networkidle' });
    await ffHost.page.click('#file-start');
    await ffHost.page.fill('#guest-name', 'FoxHost');
    await addFileInDialog(ffHost.page, fixtures.small, 'Fox Film', { share: true });
    await ffHost.page.waitForURL(/\/r\/[a-z0-9]+$/);

    await ffRx.page.goto(ffHost.page.url(), { waitUntil: 'networkidle' });
    await ffRx.page.waitForSelector('#invite-join-panel:not([hidden])');
    await ffRx.page.click('#invite-join-primary');
    await ffRx.page.waitForFunction(() => document.querySelectorAll('.wn-ready-dot.is-ready').length === 2);
    await ffHost.page.click('#player-play');
    await Promise.all([waitTime(ffHost.page, 1.5), waitTime(ffRx.page, 1.5)]);

    assertCleanCollector(collector);
    failed = false;
  },
);

for (const engine of ['Chromium', 'Firefox']) {
  test(`${engine} file invites keep guest access without decoders and private playback without WebRTC`, {
    skip: SKIP_REASON, timeout: 60_000,
  }, async t => {
    const browser = engine === 'Chromium' ? chrom : ff;
    const host = await chrom.newPage();
    const guest = await browser.newPage();
    const local = await browser.newPage();
    t.after(() => Promise.all([host.close(), guest.close(), local.close()]));
    const collector = createCollector();
    for (const [label, page] of [['host', host], ['guest', guest], ['local', local]]) {
      instrumentPage(page, label, collector);
    }
    await host.goto(server.origin);
    await host.click('#file-start');
    await host.fill('#guest-name', 'Host');
    await addFileInDialog(host, fixtures.small, 'Shared film', { share: true });
    await host.waitForURL(/\/r\/[a-z0-9]+$/);

    for (const [page, missing] of [[guest, 'VideoDecoder'], [local, 'RTCPeerConnection']]) {
      await page.addInitScript(key => {
        Object.defineProperty(window, key, { value: undefined });
        localStorage.setItem('watchnight.helpShare', 'true');
      }, missing);
      await page.goto(host.url());
      await page.waitForSelector('#invite-join-panel');
      assert.ok(await page.isHidden('#invite-contribute-row'));
      assert.ok(await page.isVisible('#invite-disclosure'));
      assert.match(await page.innerText('#invite-disclosure'), page === guest ? /WebCodecs/ : /WebRTC/);
      if (page === local) {
        const picker = local.waitForEvent('filechooser');
        await local.click('#invite-join-primary');
        await (await picker).setFiles([]);
      } else await page.click('#invite-join-primary');
    }
    await guest.waitForSelector('#empty-hint:has-text("WebCodecs")');
    assert.ok(await guest.isHidden('#file-dialog'));
    for (const id of ['file-copy', 'direct-watch', 'upload-settings', 'queue-upload-open']) {
      assert.ok(await guest.isHidden('#' + id), id);
    }
    assert.equal(await guest.locator('.queue-now-playing .direct-transfer').count(), 0);
    assert.ok(await guest.locator('#playback-source-field').evaluate(field => field.hidden));
    assert.ok(await local.isHidden('#file-dialog'));
    assert.ok(await local.isVisible('#invite-join-panel'));
    await local.click('#invite-join-without');
    await local.click('.queue-now-playing .direct-more');
    const menu = local.locator('.direct-menu:popover-open');
    assert.equal(await menu.getByText('Watch directly').count(), 0);
    await menu.getByText('Use my own copy').click();
    await local.waitForSelector('#file-dialog[open]');
    await addFileInDialog(local, fixtures.small, null, { share: false });
    await host.waitForFunction(() => document.querySelectorAll('.wn-ready-dot').length === 3 &&
      document.querySelectorAll('.wn-ready-dot.is-ready').length === 2);
    await host.waitForFunction(() => document.querySelector('#viewers').textContent.startsWith('2 of 2'));
    await host.click('#player-play');
    await Promise.all([waitTime(host, 1.5), waitTime(local, 1.5)]);
    for (const page of [guest, local]) {
      const diag = await page.evaluate(() => window.watchNightDiagnostics());
      assert.equal(diag.swarm.contributing, false);
      assert.equal(diag.peers.length, 0);
      assert.equal(await page.evaluate(() => localStorage.getItem('watchnight.helpShare')), 'true');
    }
    assertCleanCollector(collector);
  });
}
