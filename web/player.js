import { HttpRangeReader, UbuPlayer, warmUbuPlayerGpu } from '/ubuplayer.js';
import { createMediaSurface } from '/media-surface.js';
import { getClientId } from './plex.js';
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
  let subtitleMode = 'auto';
  let volume = 1;
  let muted = false;
  let generation = 0;
  let embeddedCueKey = '';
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

  function toUbuSubId(id) {
    const current = active?.resolved;
    if (!id || localFile || !current?.subtitleTracks?.length) return id || null;
    const t = current.subtitleTracks.find(x => x.id === String(id));
    return t && Number.isInteger(t.streamIndex) ? `local-s-${t.streamIndex}` : id;
  }

  function ready(stream) {
    if (stream !== active || stream.ready) return;
    stream.ready = true;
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

  function clearEmbeddedSubtitles() {
    if (!embeddedCueKey) return;
    embeddedCueKey = '';
    getCaptions?.()?.setLocalSubtitle?.(null);
  }

  function clearPreparation(stream) {
    clearInterval(stream.timer);
    clearTimeout(stream.deadline);
  }

  function dispose(stream) {
    if (!stream) return;
    clearPreparation(stream);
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
    cancelSwitch();
    const previous = active;
    active = null;
    clearEmbeddedSubtitles();
    surface.detachUbuPlayer();
    dispose(previous);
  }

  function fail(stream, message, error) {
    if (pending === stream) {
      cancelSwitch(true);
    } else if (active === stream) {
      if (stream.mode === 'ubuplayer' && !localFile && stream.resolved) {
        void open(stream.resolved, { quality: '720p4', audioId: stream.audioId, subtitleId: stream.subtitleId,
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
      selectedSubtitleId: subtitleId,
      subtitleDelivery: mode === 'hls' && subtitleId ? 'burn' : 'none',
      meta,
    });
  }

  function startOriginal(stream) {
    const { resolved, audioId, subtitleId, generation: gen, file } = stream;
    const preparing = stream === pending;
    const prefs = getPrefs?.() || {};
    const captions = getCaptions?.();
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
      subtitleId: preparing ? null : toUbuSubId(subtitleId),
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
      onSubtitleInit: msg => {
        if (stream !== active || !msg?.format) return;
        if (!['ass', 'pgs', 'vobsub'].includes(msg.format)) return;
        embeddedCueKey = `emb:${gen}:${stream.subtitleId}:${msg.format}`;
        void captions?.setLocalSubtitle?.({
          key: embeddedCueKey,
          format: msg.format,
          data: msg.header ? new TextEncoder().encode(msg.header) : undefined,
          fonts: msg.fonts || [],
          pushStream: true,
        });
      },
      onSubtitleReset: () => {
        if (stream !== active) return;
        if (embeddedCueKey.startsWith('cues:')) {
          captions?.clearCues?.();
        } else {
          captions?.resetLocalRenderer?.();
        }
      },
      onSubtitleCues: cues => {
        if (stream !== active) return;
        const key = `cues:${gen}:${stream.subtitleId}`;
        if (embeddedCueKey !== key) {
          embeddedCueKey = key;
          void captions?.setLocalSubtitle?.({ key, format: 'cues', cues: cues || [] });
        } else {
          captions?.appendLocalCues?.(cues || []);
        }
      },
      onSubtitleData: (_fmt, bytes) => {
        if (stream === active) void captions?.appendLocalData?.(bytes);
      },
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
    const { resolved, audioId, subtitleId } = stream;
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
          subtitleId: localFile ? null : active.subtitleId,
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
    const { resolved, quality, audioId, subtitleId, controller } = stream;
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
    await fetch(`${resolved.server.conn.uri}/video/:/transcode/universal/decision?${hlsParams}`, {
      headers: { Accept: 'application/json' },
      mode: 'cors',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    }).catch(() => {});
    if (signal.aborted) return;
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

  function promote(stream) {
    if (stream !== pending) return;
    clearPreparation(stream);
    const previous = active;
    pending = null;
    active = stream;
    localFile = null;
    stream.restorePart = null;
    clearEmbeddedSubtitles();
    if (stream.ubu) {
      surface.attachUbuPlayer(() => stream.ubu, stream.canvas);
      if (stream.subtitleId) stream.ubu.selectSubtitle(toUbuSubId(stream.subtitleId));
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
    const burn = subtitleMode === 'burn' && Boolean(opts.subtitleId);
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
    const { quality, audioId, subtitleId } = pending || active;
    const opts = { quality, audioId, subtitleId, ...change, getTarget, startAt: surface.currentTime() };
    cancelSwitch();
    if (localFile) {
      opts.audioId = null;
      opts.subtitleId = null;
    }
    if (!active.ready || active.failed) {
      localFile = null;
      return open(active.resolved, opts);
    }
    const stream = makeStream(active.resolved, opts);
    if (stream.quality === active.quality && stream.mode === active.mode &&
        stream.audioId === active.audioId && stream.subtitleId === active.subtitleId) {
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
    setSubtitleTrack(subtitleId, getTarget) {
      if (!active) return;
      if (surface.isUbuPlayer() && !pending && (localFile || subtitleMode !== 'burn')) {
        active.subtitleId = subtitleId || null;
        clearEmbeddedSubtitles();
        surface.ubuplayer().selectSubtitle(toUbuSubId(active.subtitleId));
      } else void switchPlex({ subtitleId }, getTarget);
    },
    setSubtitleMode(nextMode, getTarget) {
      subtitleMode = nextMode === 'burn' ? 'burn' : 'auto';
      if (!active?.resolved || localFile || !(pending || active).subtitleId) return;
      void switchPlex({}, getTarget);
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
