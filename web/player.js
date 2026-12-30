import { HttpRangeReader, UbuPlayer, warmUbuPlayerGpu } from '/ubuplayer.js';
import { createMediaSurface } from '/media-surface.js';
import { embeddedSubtitleOptions, parseSubtitleText } from '/watch-subtitles.js';
import { confirmsBurn, embeddedSubtitleId, getClientId, readPlexSubtitle } from './plex.js';
import { SUPPORTS_WEBCODECS } from './file-support.js';

export const QUALITIES = [
  { id: 'direct', label: 'Original' },
  { id: '1080p20', label: '1080p · 20 Mbps', bitrate: 20000, resolution: '1920x1080' },
  { id: '1080p12', label: '1080p · 12 Mbps', bitrate: 12000, resolution: '1920x1080' },
  { id: '1080p8', label: '1080p · 8 Mbps', bitrate: 8000, resolution: '1920x1080' },
  { id: '720p4', label: '720p · 4 Mbps', bitrate: 4000, resolution: '1280x720' },
  { id: '720p2', label: '720p · 2 Mbps', bitrate: 2000, resolution: '1280x720' },
];

export const IS_MOBILE = /Mobi|Android|iPhone|iPad/i.test(globalThis.navigator?.userAgent || '');

class DirectPlexRangeReader extends HttpRangeReader {
  fetchInit(rangeHeader, extraSignal) {
    const signals = [this.signal, extraSignal, AbortSignal.timeout(35_000)].filter(Boolean);
    return {
      headers: { Range: rangeHeader },
      mode: 'cors',
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.any(signals),
    };
  }
}

let hlsModulePromise = null;
async function loadHls() {
  if (!hlsModulePromise) {
    hlsModulePromise = import('/vendor/hls.mjs')
      .then(m => m.default || m.Hls || globalThis.Hls)
      .catch(() => globalThis.Hls || null);
  }
  return hlsModulePromise;
}

export function defaultQualityFor(conn, useUbuPlayer = true) {
  if (conn?.relay) return '720p2';
  if (IS_MOBILE || !SUPPORTS_WEBCODECS || !useUbuPlayer) return '720p4';
  return 'direct';
}

function wantHdrTarget(mode) {
  if (mode === 'hdr') return true;
  if (mode === 'sdr') return false;
  return Boolean(globalThis.matchMedia?.('(dynamic-range: high)')?.matches);
}

function buildPlexHlsParams({ server, ratingKey, mediaIndex = 0, quality, audioId, subtitleId, session }) {
  const q = QUALITIES.find(x => x.id === quality && x.bitrate) || QUALITIES[4];
  const burn = Boolean(subtitleId);
  const params = new URLSearchParams({
    path: `/library/metadata/${ratingKey}`,
    mediaIndex: String(mediaIndex),
    partIndex: '0',
    protocol: 'hls',
    directPlay: '0',
    directStream: burn ? '0' : '1',
    fastSeek: '1',
    hasMDE: '1',
    offset: '0',
    session,
    subtitles: burn ? 'burn' : 'none',
    audioBoost: '100',
    maxVideoBitrate: String(q.bitrate),
    videoResolution: q.resolution,
    videoQuality: '100',
    audioChannelCount: '2',
    'X-Plex-Client-Identifier': getClientId(),
    'X-Plex-Session-Identifier': session,
    'X-Plex-Client-Profile-Name': 'Generic',
    'X-Plex-Client-Profile-Extra': 'add-transcode-target(type=videoProfile&context=streaming&protocol=hls&container=mpegts&videoCodec=h264&audioCodec=aac)',
    'X-Plex-Token': server.accessToken,
  });
  if (audioId) params.set('audioStreamID', String(audioId));
  if (burn) {
    params.set('subtitleStreamID', String(subtitleId));
    params.set('advancedSubtitles', 'burn');
    params.set('subtitleSize', '100');
  }
  return params;
}

function normalizeTracks(list, kind) {
  return (list || []).map((t, idx) => ({
    id: String(t.id),
    index: t.index ?? idx,
    codec: t.codec || '',
    language: t.lang || t.language || '',
    languageName: t.languageName || t.lang || t.language || '',
    title: t.title || '',
    channels: Number(t.channels) || (kind === 'audio' ? 2 : undefined),
    selected: Boolean(t.selected),
    forced: Boolean(t.forced),
    available: t.available !== false,
  }));
}

// A long GOP can take longer to decode than the seek lead. Reposition once
// for a large miss, then use the decoded frames to catch the moving target.
// A null rate requests a seek. Paused rooms have a stationary target.
export function replacementRate(delta, paused, repositioned) {
  if (paused) return Math.abs(delta) > 0.04 ? null : 1;
  if (!repositioned && Math.abs(delta) > 1) return null;
  if (Math.abs(delta) <= 0.035) return 1;
  if (Math.abs(delta) > 0.1) return delta < 0 ? 2 : 0.5;
  return delta < 0 ? 1.2 : 0.8;
}

// Run the replacement silently until it can take over at the room's current
// position. The active player still handles every room event during preparation.
function alignReplacement(stream, surface, promote, fail) {
  const player = stream.ubu || stream.video;
  let starting = false;
  let firstTime;
  let repositioned = false;
  let previousTarget;
  function check() {
    const paused = surface.paused();
    const target = stream.target();
    if (!Number.isFinite(target)) return;
    if (paused || Math.abs(target - previousTarget) > 1) repositioned = false;
    previousTarget = target;
    if (player.readyState < 2 || player.seeking || surface.seeking()) return;
    if (surface.width() && !player.videoWidth) return;
    const delta = player.currentTime - target;
    if (paused && !player.paused) {
      player.pause();
      firstTime = undefined;
    }
    const rate = replacementRate(delta, paused, repositioned);
    if (rate === null) {
      repositioned = !paused;
      player.currentTime = target + (paused ? 0 : 0.08);
      firstTime = undefined;
      return;
    }
    if (player.readyState < 3) return;
    if (!paused) {
      if (player.paused) {
        if (!starting) {
          starting = true;
          firstTime = player.currentTime;
          player.play().catch(error => {
            if (error.name !== 'AbortError' || !surface.paused()) fail();
          }).finally(() => { starting = false; });
        }
        return;
      }
      // A decoded seek preview isn't evidence of a running decoder.
      firstTime ??= player.currentTime;
      if (player.currentTime - firstTime < 0.08) return;
      if (player.playbackRate !== rate) {
        player.playbackRate = rate;
        return;
      }
      if (rate !== 1) return;
    }
    player.playbackRate = 1;
    promote();
  }
  stream.timer = setInterval(check, 25);
}

export function createWatchPlayer({ video, stage, getCaptions, getPrefs, onTracks, onError, onReady, onEnded, onSwitch }) {
  const surface = createMediaSurface({ video, stage });
  let active = null;
  let pending = null;
  let localFile = null;
  let subtitleMode = getPrefs?.()?.subtitleMode === 'burn' ? 'burn' : 'auto';
  let volume = 1;
  let muted = false;
  let generation = 0;
  let captionRequest = null;
  let sharedAudioCtx = null;
  let gpuWarmed = false;
  const mutatedPartSubs = new Set();
  const lastPartStreams = new Map();
  let partUpdates = Promise.resolve();

  function getAudioContext() {
    if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
      const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (Ctx) sharedAudioCtx = new Ctx({ sampleRate: 48000, latencyHint: 'playback' });
    }
    return sharedAudioCtx;
  }

  function embeddedId(stream, id) {
    const decoded = stream.meta?.subtitleTracks || [];
    if (stream.file || !stream.resolved?.subtitleTracks?.length) {
      return decoded.find(t => t.id === id && t.available !== false)?.id;
    }
    const track = stream.resolved.subtitleTracks.find(t => t.id === id);
    return embeddedSubtitleId(track, decoded);
  }

  function cancelCaptionRequest() {
    const request = captionRequest;
    if (!request) return;
    captionRequest = null;
    request.controller.abort();
    // Stop an unacknowledged worker selection before its delayed init can
    // take over a different track. A failed fetch never touches the decoder.
    if (request.changedDecoder) restoreEmbedded(request.stream);
  }

  function restoreEmbedded(stream) {
    const id = stream.sidecar ? null : embeddedId(stream, stream.subtitleId);
    void stream.ubu?.selectSubtitle(id || null);
  }

  function unavailable() {
    onSwitch?.('These subtitles are unavailable. Choose another track.', { failed: true });
  }

  function cancelActivation(stream) {
    if (!stream?.activating) return;
    stream.activating.abort();
    stream.activating = null;
    if (stream.ubu?.selectedSubtitleId) void stream.ubu.selectSubtitle(null);
  }

  async function chooseCaption(id, getTarget, sidecar = null) {
    const stream = active;
    if (!stream) return;
    const next = captionRequest?.next;
    cancelCaptionRequest();
    cancelActivation(pending);
    const request = captionRequest = { id, stream, next, controller: new AbortController() };
    const { signal } = request.controller;
    const current = () => stream === active && request === captionRequest && !signal.aborted;
    const captions = getCaptions();
    try {
      const plex = stream.file ? null : stream.resolved?.subtitleTracks;
      const track = plex?.length && plex.find(t => t.id === id);
      if (id && !sidecar && plex?.length && !track) throw new Error('No such track');
      if (!sidecar && track?.external && subtitleMode !== 'burn') {
        const { format, data } = await readPlexSubtitle(stream.resolved.server, track, signal);
        if (!current()) return;
        const key = `plex:${stream.generation}:${id}`;
        if (format === 'cues') {
          const cues = parseSubtitleText(new TextDecoder().decode(data));
          if (!cues.length) throw new Error('No readable cues');
          sidecar = { key, format, cues };
        } else sidecar = { key, format, data };
      }

      // Baked-in pixels can change only through a new Plex decision. A
      // browser overlay can instead follow a switch already in progress.
      const destination = pending || stream;
      const burn = id && !sidecar && !stream.file && (subtitleMode === 'burn' || destination.mode === 'hls');
      if (stream.burnId || destination.burnId || burn || (pending && id && !sidecar)) {
        captionRequest = null;
        return switchPlex({ ...request.next?.change, subtitleId: id, sidecar }, getTarget);
      }
      if (sidecar || !id) {
        if (!await captions.setLocalSubtitle(sidecar, signal, current)) throw new Error('Renderer refused');
        if (!current()) return;
        if (stream.ubu?.selectedSubtitleId) void stream.ubu.selectSubtitle(null);
      } else {
        const localId = embeddedId(stream, id);
        if (!localId || !stream.ubu) throw new Error('No matching embedded track');
        request.changedDecoder = true;
        if (!await stream.ubu.selectSubtitle(localId)) throw new Error('Decoder refused');
        if (!current()) return;
      }
      stream.subtitleId = id;
      stream.sidecar = sidecar;
      if (pending) {
        pending.subtitleId = id;
        pending.sidecar = sidecar;
      }
      publishTracks(stream);
      if (!pending) onSwitch?.('');
    } catch {
      if (!current()) return;
      if (request.changedDecoder) restoreEmbedded(stream);
      unavailable();
    } finally {
      if (current()) {
        captionRequest = null;
        if (request.next) void switchPlex(request.next.change, request.next.getTarget);
      }
    }
  }

  function ready(stream) {
    if (stream !== active || stream.ready) return;
    stream.ready = true;
    if (stream.awaitingCaption) {
      stream.awaitingCaption = false;
      if (stream.ubu || stream.sidecar) {
        const requested = stream.subtitleId;
        const sidecar = stream.sidecar;
        stream.subtitleId = null;
        stream.sidecar = null;
        void chooseCaption(requested, stream.target, sidecar);
      } else publishTracks(stream);
    }
    onReady?.();
  }

  async function stopPlexTranscode(stream) {
    if (!stream?.transcode) return;
    const { uri, token, session } = stream.transcode;
    stream.transcode = null;
    const url = `${uri}/video/:/transcode/universal/stop?session=${encodeURIComponent(session)}&X-Plex-Token=${encodeURIComponent(token)}`;
    // A failed stop can occupy the last transcode slot. Only retry the
    // retired session, never whichever stream happens to be active later.
    for (const delay of [0, 350, 1400]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      const response = await fetch(url, {
        mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer',
        keepalive: true, signal: AbortSignal.timeout(5000),
      }).catch(() => null);
      if (response && response.status < 500 && response.status !== 408) return;
    }
  }

  function clearPreparation(stream) {
    clearInterval(stream.timer);
    clearTimeout(stream.deadline);
  }

  function dispose(stream) {
    if (!stream) return;
    clearPreparation(stream);
    cancelActivation(stream);
    stream.controller.abort();
    stopPlexTranscode(stream);
    stream.hls?.destroy();
    if (stream.video) {
      stream.video.pause();
      stream.video.removeAttribute('src');
      stream.video.load();
    }
    stream.ubu?.destroy();
  }

  function cancelSwitch(failed = false) {
    const previous = pending;
    if (!previous) return;
    pending = null;
    dispose(previous);
    if (previous.restorePart) void selectPartStreams(previous.restorePart);
    onSwitch?.(failed ? 'Could not switch. Kept the previous stream.' : '', { failed });
  }

  globalThis.window?.addEventListener?.('pagehide', () => {
    cancelSwitch();
    stopPlexTranscode(active);
  });

  function stop() {
    cancelCaptionRequest();
    cancelSwitch();
    const previous = active;
    active = null;
    if (previous) void getCaptions?.()?.setLocalSubtitle(null);
    surface.detachUbuPlayer();
    dispose(previous);
  }

  function fail(stream, message, error) {
    if (pending === stream) {
      cancelSwitch(true);
    } else if (active === stream) {
      if (stream.mode === 'ubuplayer' && !localFile && stream.resolved) {
        void open(stream.resolved, { quality: '720p4', audioId: stream.audioId, subtitleId: stream.subtitleId, sidecar: stream.sidecar,
          getTarget: stream.target, startAt: stream.target() });
      } else {
        stream.failed = true;
        onError?.(message || 'Playback failed.', error);
      }
    }
  }

  function publishTracks(stream) {
    if (stream !== active) return;
    const { quality, mode, audioId, subtitleId, resolved, meta } = stream;
    const audio = meta?.audioTracks?.length ? meta.audioTracks : resolved?.audioTracks;
    const subtitles = !localFile && resolved?.subtitleTracks?.length ? resolved.subtitleTracks : meta?.subtitleTracks;
    onTracks?.({
      quality,
      format: mode,
      audioTracks: normalizeTracks(audio, 'audio'),
      subtitleTracks: normalizeTracks(subtitles, 'subtitle'),
      selectedAudioId: stream.ubu?.selectedAudioId || audioId || audio?.find(t => t.selected)?.id || audio?.[0]?.id || null,
      selectedSubtitleId: stream.awaitingCaption ? null : subtitleId,
      selectedLocalSpec: subtitleId === 'local' && !stream.awaitingCaption ? stream.sidecar : null,
      subtitleDelivery: !subtitleId || stream.awaitingCaption ? 'none'
        : stream.sidecar ? 'sidecar' : stream.burnId ? 'burn' : 'embedded',
      meta,
    });
  }

  function startOriginal(stream) {
    const { resolved, audioId, generation: gen, file } = stream;
    const preparing = stream === pending;
    const prefs = getPrefs?.() || {};
    const audioContext = getAudioContext();
    if (!gpuWarmed) { gpuWarmed = true; warmUbuPlayerGpu(); }
    const source = file
      ? (file.reader ? { reader: file.reader } : { file })
      : {
          readerFactory: signal => new DirectPlexRangeReader(resolved.directUrl, {
            direct: true,
            fileSize: Number(resolved.part.size) || 0,
            duration: (Number(resolved.meta?.duration) || 0) / 1000,
            signal,
          }),
        };
    const options = {
      duration: file ? undefined : (Number(resolved?.meta?.duration) || 0) / 1000,
      volume,
      muted: preparing || muted,
      audioId,
      subtitleId: null,
      ...(audioContext ? { audioContext } : {}),
      serverAudioIds: resolved?.audioTracks?.map(t => t.id) || [],
      targetHdr: wantHdrTarget(prefs.hdrMode),
      peakDetect: (prefs.tonemap || 'dynamic') !== 'static',
      debandMode: prefs.deband || 'auto',
      scalingMode: prefs.scaling || (IS_MOBILE ? 'standard' : 'high'),
      bufferPreset: prefs.bufferPreset || 'auto',
      audioMode: prefs.audioMode || 'normal',
      audioOutput: prefs.audioOutput || 'auto',
      ...(IS_MOBILE ? { deviceMemory: 4 } : {}),
      onMetadata: meta => {
        stream.meta = meta;
        publishTracks(stream);
      },
      ...embeddedSubtitleOptions({
        getCaptions,
        key: id => `emb:${gen}:${id}`,
        isCurrent: () => stream === active || (stream === pending && stream.activating),
      }),
    };
    const create = canvas => new UbuPlayer(canvas, source, stream.target,
      (message, error) => fail(stream, message, error), options);
    if (preparing) {
      stream.canvas = document.createElement('canvas');
      stream.ubu = create(stream.canvas);
    } else {
      stream.ubu = surface.attachUbuPlayer(create);
    }
    stream.ubu.addEventListener('canplay', () => ready(stream));
    stream.ubu.addEventListener('ended', () => { if (stream === active) onEnded?.(); });
  }

  // Plex stores stream preferences on the part, outside a transcode session.
  // Order changes and compensating writes so a cancelled request cannot undo
  // a newer selection. The decision for a new stream waits for its own write.
  function selectPartStreams(stream) {
    const { resolved, audioId, burnId: subtitleId } = stream;
    const part = resolved.part?.id;
    if (!part) return;
    const key = `${resolved.server.machineId || ''}:${part}`;
    const signature = `${audioId || ''}:${subtitleId || ''}`;
    partUpdates = partUpdates.then(async () => {
      if (stream.controller?.signal.aborted || lastPartStreams.get(key) === signature) return;
      if (!audioId && !subtitleId && !mutatedPartSubs.has(key)) return;
      if (pending === stream) {
        stream.restorePart = {
          resolved,
          audioId: (!localFile && active.audioId) || resolved.audioTracks?.find(t => t.selected)?.id || resolved.audioTracks?.[0]?.id,
          burnId: localFile ? null : active.burnId,
        };
      }
      const params = new URLSearchParams({
        subtitleStreamID: subtitleId ? String(subtitleId) : '0',
        'X-Plex-Token': resolved.server.accessToken,
      });
      if (audioId) params.set('audioStreamID', String(audioId));
      const ok = await fetch(`${resolved.server.conn.uri}/library/parts/${encodeURIComponent(part)}?${params}`, {
        method: 'PUT',
        mode: 'cors',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.timeout(5_000),
      }).then(r => r.ok, () => false);
      if (!ok) {
        lastPartStreams.delete(key);
        return;
      }
      lastPartStreams.set(key, signature);
      if (subtitleId) mutatedPartSubs.add(key);
      else mutatedPartSubs.delete(key);
    });
    return partUpdates;
  }

  async function startHls(stream) {
    const { resolved, quality, audioId, burnId: subtitleId, controller } = stream;
    const { signal } = controller;
    const element = stream.video = stream === pending ? document.createElement('video') : video;
    element.playsInline = true;
    element.preload = 'auto';
    element.volume = volume;
    element.muted = stream === pending || muted;
    element.addEventListener('canplay', () => ready(stream), { signal });
    element.addEventListener('ended', () => { if (stream === active) onEnded?.(); }, { signal });
    const hlsQuality = quality === 'direct' ? '1080p20' : quality;
    const session = crypto.randomUUID();
    const hlsParams = buildPlexHlsParams({
      server: resolved.server,
      ratingKey: resolved.meta.ratingKey,
      mediaIndex: resolved.mediaIndex ?? 0,
      quality: hlsQuality,
      audioId,
      subtitleId,
      session,
    });
    const hlsUrl = `${resolved.server.conn.uri}/video/:/transcode/universal/start.m3u8?${hlsParams}`;
    const hlsPromise = loadHls();
    await selectPartStreams(stream);
    if (signal.aborted) return;
    stream.transcode = { uri: resolved.server.conn.uri, token: resolved.server.accessToken, session };
    const decision = await fetch(`${resolved.server.conn.uri}/video/:/transcode/universal/decision?${hlsParams}`, {
      headers: { Accept: 'application/json' },
      mode: 'cors',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    }).then(response => subtitleId && response.ok ? response.json() : null).catch(() => null);
    if (signal.aborted) return;
    if (subtitleId && !confirmsBurn(decision, subtitleId)) {
      fail(stream, 'Plex did not confirm burning these subtitles.');
      return;
    }
    const Hls = await hlsPromise;
    if (signal.aborted) return;
    const startPos = stream.target();
    if (Hls?.isSupported?.()) {
      let retries = 0;
      const hls = stream.hls = new Hls({
        enableWorker: true,
        startPosition: startPos,
        manifestLoadTimeOut: 20_000,
        levelLoadTimeOut: 20_000,
        fragLoadTimeOut: 30_000,
        fragLoadMaxRetry: 8,
        fragLoadRetryDelay: 1000,
        xhrSetup: xhr => { xhr.withCredentials = false; },
      });
      hls.on(Hls.Events.ERROR, (_ev, data) => {
        if (signal.aborted || !data?.fatal) return;
        // startLoad cannot retry a refused master playlist. A failed candidate
        // must never tear down or mark the playing stream unavailable.
        if (stream === active && retries < 3) {
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR && hls.levels?.length) { retries++; hls.startLoad(); return; }
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR) { retries++; hls.recoverMediaError(); return; }
        }
        fail(stream, 'HLS stream failed to load.');
      });
      hls.loadSource(hlsUrl);
      hls.attachMedia(element);
    } else if (element.canPlayType('application/vnd.apple.mpegurl')) {
      element.addEventListener('loadedmetadata', () => {
        if (startPos > 0) element.currentTime = startPos;
      }, { once: true, signal });
      element.addEventListener('error', () => fail(stream, 'HLS stream failed to load.'), { once: true, signal });
      element.src = hlsUrl;
    } else {
      fail(stream, 'HLS playback is not supported in this browser.');
    }
  }

  async function promote(stream) {
    if (stream !== pending || stream.activating || captionRequest) return;
    // A new caption choice can interrupt renderer setup without losing
    // the candidate decoder or starting a second Plex session.
    const activation = stream.activating = new AbortController();
    const current = () => stream === pending && stream.activating === activation;
    try {
      if (stream.sidecar) {
        if (active.sidecar !== stream.sidecar &&
            !await getCaptions().setLocalSubtitle(stream.sidecar, activation.signal, current)) {
          throw new Error('Overlay refused');
        }
      } else if (stream.subtitleId && stream.ubu) {
        const id = embeddedId(stream, stream.subtitleId);
        if (!id || !await stream.ubu.selectSubtitle(id)) throw new Error('No matching embedded track');
      } else if (active.subtitleId) {
        await getCaptions().setLocalSubtitle(null);
      }
    } catch {
      if (current()) cancelSwitch(true);
      return;
    }
    if (!current()) return;
    stream.activating = null;
    clearPreparation(stream);
    const previous = active;
    pending = null;
    active = stream;
    localFile = null;
    stream.restorePart = null;
    if (stream.ubu) {
      if (previous.burnId) void selectPartStreams({ resolved: stream.resolved, audioId: stream.audioId });
      surface.attachUbuPlayer(() => stream.ubu, stream.canvas);
      stream.ubu.setAudio(volume, muted);
    } else {
      if (previous.ubu) surface.detachUbuPlayer();
      else previous.video.muted = true;
      const previousVideo = video;
      video = stream.video;
      surface.replaceVideo(video);
      previousVideo.remove();
      video.volume = volume;
      video.muted = muted;
    }
    dispose(previous);
    publishTracks(stream);
    onSwitch?.('');
    ready(stream);
  }

  function makeStream(resolved, opts) {
    const useUbu = getPrefs?.()?.useUbuPlayer !== false && SUPPORTS_WEBCODECS;
    let quality = opts.quality || defaultQualityFor(resolved?.server?.conn, useUbu);
    const burn = subtitleMode === 'burn' && Boolean(opts.subtitleId) && !opts.sidecar;
    const original = quality === 'direct' && useUbu && !burn;
    if (!opts.localFile && !original && !burn && quality === 'direct') quality = '720p4';
    return {
      resolved, quality,
      file: opts.localFile,
      mode: opts.localFile ? 'local' : original ? 'ubuplayer' : 'hls',
      generation: ++generation,
      controller: new AbortController(),
      audioId: opts.audioId || null,
      subtitleId: opts.subtitleId || null,
      sidecar: opts.sidecar || null,
      burnId: !opts.localFile && !original && !opts.sidecar ? opts.subtitleId || null : null,
      target: () => opts.getTarget?.() ?? Math.max(0, Number(opts.startAt) || 0),
    };
  }

  // Output belongs to the viewer. A change must reach a warming decoder too,
  // without letting it become audible until it owns the surface.
  function applyOutput(stream, prefs) {
    const ubu = stream?.ubu;
    if (!ubu) return;
    ubu.setHdrTarget(wantHdrTarget(prefs.hdrMode));
    ubu.setVideoOptions({
      peakDetect: (prefs.tonemap || 'dynamic') !== 'static',
      debandMode: prefs.deband || 'auto',
      scalingMode: prefs.scaling || (IS_MOBILE ? 'standard' : 'high'),
    });
    ubu.setBufferPreset(prefs.bufferPreset || 'auto');
    ubu.setAudioMode(prefs.audioMode || 'normal');
    ubu.setAudioOutput(prefs.audioOutput || 'auto');
  }

  async function open(resolved, opts = {}) {
    stop();
    if (opts.localFile !== undefined) localFile = opts.localFile;
    if (!resolved && !localFile) return { mode: 'idle', quality: 'direct' };
    const stream = active = makeStream(resolved, opts);
    stream.awaitingCaption = Boolean(stream.subtitleId);
    if (stream.mode === 'hls') {
      publishTracks(stream);
      await startHls(stream);
    } else {
      startOriginal(stream);
    }
    return { mode: stream.mode, quality: stream.quality };
  }

  async function switchPlex(change, getTarget) {
    if (!active?.resolved) return;
    // A decision must use the last accepted track. In particular, a quality
    // click during ASS startup must not prepare an unsubtitled transcode.
    if (captionRequest) {
      captionRequest.next = { change: { ...captionRequest.next?.change, ...change }, getTarget };
      return;
    }
    const { quality, audioId, subtitleId, sidecar } = pending || active;
    const opts = { quality, audioId, subtitleId, sidecar, ...change, getTarget, startAt: surface.currentTime() };
    cancelSwitch();
    if (localFile) {
      opts.audioId = null;
      opts.subtitleId = null;
      opts.sidecar = null;
    }
    if (!active.ready || active.failed) {
      localFile = null;
      return open(active.resolved, opts);
    }
    const stream = makeStream(active.resolved, opts);
    if (stream.quality === active.quality && stream.mode === active.mode &&
        stream.audioId === active.audioId && stream.subtitleId === active.subtitleId && stream.sidecar === active.sidecar) {
      return;
    }
    pending = stream;
    const reject = () => {
      if (stream === pending) fail(stream, 'Could not switch.');
    };
    stream.deadline = setTimeout(reject, 30_000);
    onSwitch?.(change.audioId ? 'Switching audio…' : 'Switching stream…');
    try {
      if (stream.mode === 'hls') await startHls(stream);
      else startOriginal(stream);
      if (pending === stream) alignReplacement(stream, surface, () => promote(stream), reject);
    } catch {
      reject();
    }
  }

  return {
    surface,
    open,
    stop,
    getMode: () => active?.mode || 'idle',
    getLocalFile: () => localFile,
    getQuality: () => active?.quality || 'direct',
    getAudioId: () => active?.audioId,
    pendingAudioId: () => pending?.audioId,
    getSubtitleId: () => active?.subtitleId,
    getSubtitleMode: () => subtitleMode,
    getSourceFormat: () => localFile ? active?.meta : active?.resolved?.meta?.Media?.[active.resolved.mediaIndex],
    unlockAudio() {
      const ctx = getAudioContext();
      if (ctx?.state === 'suspended') void ctx.resume().catch(() => {});
      if (!surface.isUbuPlayer() && video.paused) void video.play().catch(() => {});
    },
    setVolume(v, m) {
      volume = Math.max(0, Math.min(1, Number(v)));
      muted = Boolean(m);
      if (surface.isUbuPlayer()) surface.ubuplayer().setAudio(volume, muted);
      else { video.volume = volume; video.muted = muted; }
      if (pending?.ubu) pending.ubu.setAudio(volume, true);
      if (pending?.video) pending.video.volume = volume;
    },
    applyPrefs(prefs) {
      applyOutput(active, prefs);
      applyOutput(pending, prefs);
    },
    setQuality(quality, getTarget) {
      void switchPlex({ quality }, getTarget);
    },
    setAudioTrack(audioId, getTarget) {
      if (!active) return;
      if (surface.isUbuPlayer() && !pending) {
        active.audioId = audioId || null;
        surface.ubuplayer().selectAudio(active.audioId);
      } else void switchPlex({ audioId }, getTarget);
    },
    setSubtitleTrack(subtitleId, getTarget, sidecar) {
      return chooseCaption(subtitleId || null, getTarget, sidecar);
    },
    clearLocalSubtitle(getTarget) {
      if (captionRequest?.id === 'local') {
        const next = captionRequest.next;
        cancelCaptionRequest();
        if (next) void switchPlex(next.change, next.getTarget);
      }
      if (active?.subtitleId === 'local' || pending?.subtitleId === 'local') void chooseCaption(null, getTarget);
    },
    setSubtitleMode(nextMode, getTarget) {
      subtitleMode = nextMode === 'burn' ? 'burn' : 'auto';
      const id = (pending || active)?.subtitleId;
      if (active?.resolved && !localFile && id && id !== 'local') void chooseCaption(id, getTarget);
    },
    openDirect(reader, getTarget) {
      return open(null, { localFile: { reader }, quality: 'direct', startAt: getTarget(), getTarget });
    },
    openLocalFile(file, getTarget) {
      if (!file && !active?.resolved) return;
      void open(active?.resolved, { localFile: file, quality: 'direct', startAt: getTarget?.() ?? surface.currentTime(), getTarget });
    },
    clearLocalFile(getTarget) {
      if (!active?.resolved) { localFile = null; stop(); return; }
      void switchPlex({ quality: defaultQualityFor(active.resolved.server.conn, getPrefs?.()?.useUbuPlayer !== false) }, getTarget);
    },
    resetLocalFile() {
      localFile = null;
    },
  };
}
