import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const plexSkip = spawnSync('ffmpeg', ['-version'], { timeout: 5000 }).error?.code === 'ENOENT'
  ? 'Install FFmpeg with libx264 and AAC to generate the Plex test media.'
  : false;

const item = { ratingKey: '1', title: 'Switch test', originMachineId: 'fixture', durationMs: 60000, type: 'movie' };
let files;

// Give the retry and language variants different dimensions so the test can identify
// the actual stream on screen independently of the selected menu entries.
export const plexWidths = { retry: 384, german: 256 };

// The final pictures require decoder flush and must survive three seconds without sound.
export function shortSoundtrack() {
  const dir = mkdtempSync(join(tmpdir(), 'watchnight-tail-'));
  const name = 'Short soundtrack.mp4';
  try {
    execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=4',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '2', '-bf', '3', '-g', '24',
      '-c:a', 'aac', '-movflags', '+faststart', name], { cwd: dir, timeout: 15000 });
    return { name, mimeType: 'video/mp4', buffer: readFileSync(join(dir, name)) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function generateMedia() {
  const dir = mkdtempSync(join(tmpdir(), 'watchnight-plex-'));
  const run = (...args) => execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', ...args], {
    cwd: dir, timeout: 30000,
  });
  try {
    run('-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30:duration=60',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=60',
      '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=60',
      '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'libx264', '-preset', 'ultrafast',
      '-g', '60', '-threads', '2', '-c:a', 'aac', '-ac', '2', '-metadata:s:a:0', 'language=eng',
      '-metadata:s:a:1', 'language=deu', '-movflags', '+faststart', 'file.mp4');
    // The provider lists the second embedded subtitle first. The two extra
    // audio streams and a sidecar make list ordinals especially misleading.
    writeFileSync(join(dir, 'first.srt'), '1\n00:00:00,000 --> 00:00:58,000\nOther stream\n');
    writeFileSync(join(dir, 'second.srt'), '1\n00:00:00,000 --> 00:00:58,000\nEmbedded four\n');
    run('-i', 'file.mp4', '-i', 'first.srt', '-i', 'second.srt', '-map', '0', '-map', '1', '-map', '2',
      '-c', 'copy', 'captions.mkv');
    for (const [variant, width] of Object.entries({ base: 320, ...plexWidths })) {
      run('-i', 'file.mp4', '-map', '0:v', '-map', variant === 'german' ? '0:a:1' : '0:a:0',
        '-vf', 'scale=' + width + ':-2', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '2',
        '-g', '60', '-c:a', 'copy', '-f', 'hls', '-hls_playlist_type', 'vod', '-hls_time', '2', variant + '.m3u8');
    }
    return new Map(readdirSync(dir).map(name => [name, readFileSync(join(dir, name))]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function instrumentViewer({ id, original, guest }) {
  if (!guest) {
    localStorage.setItem('watchnight.plex.token', 'fixture-' + id);
    localStorage.setItem('watchnight.plex.user', JSON.stringify({ name: 'Viewer ' + id, id }));
  }
  localStorage.setItem('watchnight.playerPrefs', JSON.stringify({ useUbuPlayer: original }));
  const probe = window.plexProbe = { decoders: 0 };
  // Observe the existing room connection to cue the test movie via a normal command.
  window.WebSocket = class extends WebSocket {
    send(message) {
      if (/X-Plex-Token|local-101|library\/streams|External 90|Embedded four/.test(String(message))) probe.captionLeak = true;
      return super.send(message);
    }
    constructor(...args) {
      super(...args);
      probe.socket = this;
      this.addEventListener('message', event => {
        const msg = JSON.parse(event.data);
        if (msg.type === 'state') probe.state = msg;
      });
    }
  };
  // Only count the displayed source. A prepared decoder can also be producing frames.
  let stage;
  const present = (kind, time) => { probe.frame = { kind, time, at: Date.now() }; };
  window.Worker = class extends Worker {
    constructor(...args) {
      super(...args);
      if (String(args[0]).includes('ubuplayer-worker')) probe.decoders++;
      this.addEventListener('message', ({ data }) => {
        if (data?.type === 'framePresented' && stage?.querySelector('#ubuplayer-canvas:not([hidden])')) {
          present('original', data.mediaTime);
        }
      });
    }
  };
  // Promotion can attach an already-playing video to the stage.
  let active;
  function observeVideo() {
    const video = stage.querySelector('#video');
    if (!video || video === active) return;
    active = video;
    video.requestVideoFrameCallback(function frame(_, meta) {
      if (active !== video) return;
      if (!video.hidden) present('hls', meta.mediaTime);
      video.requestVideoFrameCallback(frame);
    });
  }
  document.addEventListener('DOMContentLoaded', () => {
    stage = document.getElementById('stage');
    new MutationObserver(observeVideo).observe(stage, { childList: true });
    observeVideo();
  });
}

export async function joinViewer(page, origin, room, id, original, guest = false, captions = false) {
  const plan = { manifests: [], partAudio: [], stopResponses: [], stops: [] };
  const fileName = captions ? 'captions.mkv' : 'file.mp4';
  const movieBytes = files.get(fileName);
  const part = {
    id: '100', key: '/library/parts/100/' + fileName, size: movieBytes.length,
    Stream: ['English', 'German'].map((language, i) => ({
      id: String(i + 12), streamType: 2, index: i + 1, language, codec: 'aac', channels: 2, selected: !i,
    })),
  };
  if (captions) {
    plan.reads = [];
    plan.partSubtitles = [];
    for (const [id, fields] of [
      ['90', { key: '/library/streams/90.srt' }],
      ['91', { key: '/library/streams/91.srt' }],
      ['92', { key: '/library/streams/92.srt' }],
      ['93', {}],
      ['94', { index: 4 }],
      ['95', { index: 25 }],
    ]) part.Stream.push({ id, streamType: 3, language: 'Caption ' + id, codec: 'srt', ...fields });
  }
  const movie = { ...item, duration: item.durationMs, Media: [{ videoCodec: 'h264', container: captions ? 'mkv' : 'mp4', Part: [part] }] };
  await page.addInitScript(instrumentViewer, { id, original, guest });
  if (guest) {
    await page.context().route('https://app.plex.tv/**', route => route.fulfill({ body: 'Fixture sign-in' }));
  }
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (guest && url.hostname === 'plex.tv' && !path.endsWith('/resources')) {
      const json = path.endsWith('/pins') ? { id: 1, code: 'test' }
        : path.endsWith('/pins/1') ? { authToken: 'fixture-' + id }
        : { id, username: 'Viewer ' + id };
      return route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json });
    }
    if (url.hostname === 'plex.tv' && path.endsWith('/resources')) {
      return route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: [{
        name: 'Fixture', clientIdentifier: item.originMachineId, provides: 'server', accessToken: 'local-' + id,
        connections: [{ protocol: 'http', local: true, uri: origin + '/fixture' }],
      }] });
    }
    if (url.origin !== origin) return route.abort();
    if (!path.startsWith('/fixture/')) return route.continue();
    if (route.request().method() === 'PUT' && path.endsWith('/library/parts/100')) {
      plan.partSubtitles?.push(url.searchParams.get('subtitleStreamID'));
      plan.partAudio.push(url.searchParams.get('audioStreamID'));
      return route.fulfill({ json: {} });
    }
    if (path.endsWith('/stop')) {
      plan.stops.push(url.searchParams.get('session'));
      return route.fulfill({ status: plan.stopResponses.shift() ?? 200, json: {} });
    }
    if (path.endsWith('/identity')) {
      return route.fulfill({ json: {} });
    }
    if (path.endsWith('/sections')) {
      return route.fulfill({ json: { MediaContainer: { Directory: [{ type: 'movie', key: '1', title: 'Movies' }] } } });
    }
    if (captions && path.includes('/library/streams/')) {
      assert.equal(url.searchParams.get('X-Plex-Token'), 'local-' + id);
      const stream = path.split('/').at(-1);
      plan.reads.push(stream);
      if (stream === '91.srt') return route.fulfill({ status: 403, body: 'Refused' });
      if (stream === '92.srt') await plan.holdSidecar;
      return route.fulfill({ contentType: 'text/plain', body: '1\n00:00:00,000 --> 00:00:58,000\nExternal ' + stream + '\n' });
    }
    if (path.endsWith('/' + fileName)) {
      await plan.holdOriginal;
      const range = route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/);
      const start = Number(range?.[1] || 0);
      const end = Math.min(movieBytes.length - 1, Number(range?.[2] || movieBytes.length - 1));
      const headers = range ? { 'content-range': `bytes ${start}-${end}/${movieBytes.length}` } : {};
      return route.fulfill({ status: range ? 206 : 200, headers, contentType: captions ? 'video/x-matroska' : 'video/mp4', body: movieBytes.subarray(start, end + 1) });
    }
    if (path.endsWith('/decision')) {
      await plan.hold;
      if (plan.burn) return route.fulfill({ json: { MediaContainer: { Metadata: [{ Media: [{ Part: [{
        Stream: [{ streamType: 3, id: plan.burn, decision: 'burn' }],
      }] }] }] } } });
      return route.fulfill({ json: {} });
    }
    if (path.endsWith('/start.m3u8')) {
      const audio = url.searchParams.get('audioStreamID');
      const rate = url.searchParams.get('maxVideoBitrate');
      plan.manifests.push({ audio, rate, session: url.searchParams.get('session') });
      if (rate === plan.refuse) return route.fulfill({ status: 403, body: 'Unavailable quality' });
      const variant = audio === '13' ? 'german' : rate === '8000' ? 'retry' : 'base';
      return route.fulfill({ contentType: 'application/vnd.apple.mpegurl', body: files.get(variant + '.m3u8') });
    }
    if (path.endsWith('.ts')) return route.fulfill({ contentType: 'video/mp2t', body: files.get(path.split('/').at(-1)) });
    return route.fulfill({ json: { MediaContainer: { size: 1, totalSize: 1, Metadata: [movie] } } });
  });
  await page.goto(room);
  if (!guest) await page.waitForFunction(() => window.plexProbe.state?.you);
  return plan;
}

export async function startPlexPair(origin, page, peer, original, captions = false) {
  files ??= generateMedia();
  const response = await fetch(origin + '/api/rooms', { method: 'POST' });
  const room = origin + '/r/' + (await response.json()).roomId;
  const plan = await joinViewer(page, origin, room, 101, original, false, captions);
  await joinViewer(peer, origin, room, 102, false);
  await page.evaluate(item => {
    const { socket, state } = window.plexProbe;
    socket.send(JSON.stringify({
      type: 'command', action: 'queue.playNow', args: { item }, reqId: crypto.randomUUID(),
      epoch: state.epoch, mediaVersion: state.mediaVersion, expiresAt: Date.now() + 2500,
    }));
  }, item);
  await Promise.all([page, peer].map(p => p.waitForFunction(() => window.plexProbe.frame?.time > 0.8)));
  assert.equal(await page.evaluate(() => window.plexProbe.frame.kind), original ? 'original' : 'hls');
  return plan;
}
