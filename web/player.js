import { HttpRangeReader, UbuPlayer, warmUbuPlayerGpu } from '/ubuplayer.js';
import { createMediaSurface } from '/media-surface.js';
import { getClientId } from './plex.js';

export const QUALITIES = [
  { id: 'direct', label: 'Original' },
  { id: '1080p20', label: '1080p · 20 Mbps', bitrate: 20000, resolution: '1920x1080' },
  { id: '1080p12', label: '1080p · 12 Mbps', bitrate: 12000, resolution: '1920x1080' },
  { id: '1080p8', label: '1080p · 8 Mbps', bitrate: 8000, resolution: '1920x1080' },
  { id: '720p4', label: '720p · 4 Mbps', bitrate: 4000, resolution: '1280x720' },
  { id: '720p2', label: '720p · 2 Mbps', bitrate: 2000, resolution: '1280x720' },
];

export const IS_MOBILE = /Mobi|Android|iPhone|iPad/i.test(globalThis.navigator?.userAgent || '');
export const SUPPORTS_WEBCODECS =
  typeof VideoDecoder === 'function' &&
  typeof AudioDecoder === 'function' &&
  typeof OffscreenCanvas === 'function';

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

export function createWatchPlayer({ video, stage, getCaptions, getPrefs, onTracks, onError, onReady, onEnded }) {
  const surface = createMediaSurface({ video, stage });
  let hls = null;
  let current = null;
  let localFile = null;
  let quality = 'direct';
  let audioId = null;
  let subtitleId = null;
  let subtitleMode = 'auto';
  let mode = 'idle';
  let volume = 1;
  let muted = false;
  let loadGen = 0;
  let preparingHls;
  let readyGen = -1;
  let embeddedCueKey = '';
  let lastMeta = null;
  let sharedAudioCtx = null;
  let activeHls = null;
  let gpuWarmed = false;
  const mutatedPartSubs = new Set();
  const lastPartStreams = new Map();

  function getAudioContext() {
    if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
      const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
      if (Ctx) sharedAudioCtx = new Ctx({ sampleRate: 48000, latencyHint: 'playback' });
    }
    return sharedAudioCtx;
  }

  function toUbuSubId(id) {
    if (!id || localFile || !current?.subtitleTracks?.length) return id || null;
    const t = current.subtitleTracks.find(x => x.id === String(id));
    return t && Number.isInteger(t.streamIndex) ? `local-s-${t.streamIndex}` : id;
  }

  function fireReady(gen) {
    if (gen !== loadGen || readyGen === gen) return;
    readyGen = gen;
    onReady?.();
  }

  function stopPlexTranscode() {
    if (!activeHls) return;
    const { uri, token, session } = activeHls;
    activeHls = null;
    const url = `${uri}/video/:/transcode/universal/stop?session=${encodeURIComponent(session)}&X-Plex-Token=${encodeURIComponent(token)}`;
    fetch(url, { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer', keepalive: true }).catch(() => {});
  }
  globalThis.window?.addEventListener?.('pagehide', stopPlexTranscode);

  function clearEmbeddedSubtitles() {
    if (!embeddedCueKey) return;
    embeddedCueKey = '';
    getCaptions?.()?.setLocalSubtitle?.(null);
  }

  function stop() {
    loadGen++;
    preparingHls?.abort();
    current = null;
    lastMeta = null;
    stopPlexTranscode();
    clearEmbeddedSubtitles();
    if (hls) { try { hls.destroy(); } catch {} hls = null; }
    surface.detachUbuPlayer();
    video.pause();
    video.removeAttribute('src');
    video.load();
    mode = 'idle';
  }

  function buildUbuOptions(gen, opts, resolved) {
    const prefs = getPrefs?.() || {};
    const captions = getCaptions?.();
    const audioContext = getAudioContext();
    return {
      duration: localFile ? undefined : (Number(resolved?.meta?.duration) || 0) / 1000,
      volume,
      muted,
      audioId,
      subtitleId: toUbuSubId(subtitleId),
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
        if (gen !== loadGen) return;
        lastMeta = meta;
        const subList = !localFile && resolved?.subtitleTracks?.length ? resolved.subtitleTracks : meta.subtitleTracks;
        onTracks?.({
          quality,
          format: localFile ? 'local' : 'ubuplayer',
          audioTracks: normalizeTracks(meta.audioTracks?.length ? meta.audioTracks : resolved?.audioTracks, 'audio'),
          subtitleTracks: normalizeTracks(subList, 'subtitle'),
          selectedAudioId: ubuSelectedAudio(meta),
          selectedSubtitleId: subtitleId,
          meta,
        });
      },
      onSubtitleInit: msg => {
        if (gen !== loadGen || !msg?.format) return;
        if (!['ass', 'pgs', 'vobsub'].includes(msg.format)) return;
        embeddedCueKey = `emb:${gen}:${subtitleId}:${msg.format}`;
        void captions?.setLocalSubtitle?.({
          key: embeddedCueKey,
          format: msg.format,
          data: msg.header ? new TextEncoder().encode(msg.header) : undefined,
          fonts: msg.fonts || [],
          pushStream: true,
        });
      },
      onSubtitleReset: () => {
        if (gen !== loadGen) return;
        if (embeddedCueKey.startsWith('cues:')) {
          captions?.clearCues?.();
        } else {
          captions?.resetLocalRenderer?.();
        }
      },
      onSubtitleCues: cues => {
        if (gen !== loadGen) return;
        const key = `cues:${gen}:${subtitleId}`;
        if (embeddedCueKey !== key) {
          embeddedCueKey = key;
          void captions?.setLocalSubtitle?.({ key, format: 'cues', cues: cues || [] });
        } else {
          captions?.appendLocalCues?.(cues || []);
        }
      },
      onSubtitleData: (_fmt, bytes) => {
        if (gen === loadGen) void captions?.appendLocalData?.(bytes);
      },
    };
  }

  function ubuSelectedAudio(meta) {
    const ubu = surface.ubuplayer();
    return ubu?.selectedAudioId || audioId || meta?.audioTracks?.[0]?.id || null;
  }

  async function open(resolved, opts = {}) {
    stop();
    const gen = loadGen;
    current = resolved;
    const prefs = getPrefs?.() || {};
    const useUbu = prefs.useUbuPlayer !== false && SUPPORTS_WEBCODECS;
    if (opts.localFile !== undefined) localFile = opts.localFile;
    quality = opts.quality || defaultQualityFor(resolved?.server?.conn, useUbu);
    audioId = opts.audioId ?? null;
    subtitleId = opts.subtitleId ?? null;
    subtitleMode = opts.subtitleMode || subtitleMode || 'auto';
    const startPos = Math.max(0, Number(opts.startAt) || 0);
    const useBurn = subtitleMode === 'burn' && Boolean(subtitleId);

    if ((localFile || (quality === 'direct' && useUbu && !useBurn)) && SUPPORTS_WEBCODECS) {
      if (!gpuWarmed) { gpuWarmed = true; warmUbuPlayerGpu(); }
      mode = localFile ? 'local' : 'ubuplayer';
      const source = localFile
        ? (localFile.reader ? { reader: localFile.reader } : { file: localFile })
        : {
            readerFactory: signal => new DirectPlexRangeReader(resolved.directUrl, {
              direct: true,
              fileSize: Number(resolved.part.size) || 0,
              signal,
            }),
          };
      const ubu = surface.attachUbuPlayer(canvas => new UbuPlayer(
        canvas,
        source,
        () => opts.getTarget?.() ?? startPos,
        (message, error) => {
          if (gen !== loadGen) return;
          if (!localFile && quality === 'direct' && resolved) {
            void open(resolved, { ...opts, quality: '720p4', audioId, subtitleId, subtitleMode, startAt: opts.getTarget?.() ?? startPos });
          } else {
            onError?.(message || 'Playback failed.', error);
          }
        },
        buildUbuOptions(gen, opts, resolved),
      ));
      ubu.addEventListener('canplay', () => fireReady(gen));
      ubu.addEventListener('ended', () => { if (gen === loadGen) onEnded?.(); });
      return { mode, quality };
    }

    if (!resolved) return { mode: 'idle', quality };
    if (!useBurn && quality === 'direct') quality = '720p4';
    const hlsQuality = quality === 'direct' ? '1080p20' : quality;
    mode = 'hls';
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
    preparingHls = new AbortController();
    const partKey = resolved.part?.id ? `${resolved.server.machineId || ''}:${resolved.part.id}` : '';
    const needClearSub = Boolean(partKey && !subtitleId && mutatedPartSubs.has(partKey));
    const desiredSig = `${audioId || ''}:${subtitleId || ''}`;
    if (partKey && (audioId || subtitleId || needClearSub) && lastPartStreams.get(partKey) !== desiredSig) {
      const partParams = new URLSearchParams({
        subtitleStreamID: subtitleId ? String(subtitleId) : '0',
        'X-Plex-Token': resolved.server.accessToken,
      });
      if (audioId) partParams.set('audioStreamID', String(audioId));
      const putOk = await fetch(`${resolved.server.conn.uri}/library/parts/${encodeURIComponent(resolved.part.id)}?${partParams}`, {
        method: 'PUT',
        mode: 'cors',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.any([preparingHls.signal, AbortSignal.timeout(5_000)]),
      }).then(r => r.ok, () => false);
      if (putOk) {
        lastPartStreams.set(partKey, desiredSig);
        if (subtitleId) mutatedPartSubs.add(partKey);
        else mutatedPartSubs.delete(partKey);
      }
      if (gen !== loadGen) return { mode: 'hls', quality };
    }
    await fetch(`${resolved.server.conn.uri}/video/:/transcode/universal/decision?${hlsParams}`, {
      headers: { Accept: 'application/json' },
      mode: 'cors',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([preparingHls.signal, AbortSignal.timeout(10_000)]),
    }).catch(() => {});
    if (gen !== loadGen) return { mode: 'hls', quality };
    activeHls = { uri: resolved.server.conn.uri, token: resolved.server.accessToken, session };
    video.volume = volume;
    video.muted = muted;
    onTracks?.({
      quality,
      format: 'hls',
      audioTracks: normalizeTracks(resolved.audioTracks, 'audio'),
      subtitleTracks: normalizeTracks(resolved.subtitleTracks, 'subtitle'),
      selectedAudioId: audioId || resolved.audioTracks.find(t => t.selected)?.id || resolved.audioTracks[0]?.id || null,
      selectedSubtitleId: subtitleId,
      subtitleDelivery: subtitleId ? 'burn' : 'none',
    });
    const Hls = await hlsPromise;
    if (gen !== loadGen) return { mode: 'hls', quality };
    if (Hls?.isSupported?.()) {
      let retries = 0;
      hls = new Hls({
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
        if (gen !== loadGen || !data?.fatal) return;
        if (retries < 3 && data.type === Hls.ErrorTypes.NETWORK_ERROR) { retries++; hls.startLoad(); return; }
        if (retries < 3 && data.type === Hls.ErrorTypes.MEDIA_ERROR) { retries++; hls.recoverMediaError(); return; }
        onError?.('HLS stream failed to load.');
      });
      hls.loadSource(hlsUrl);
      hls.attachMedia(video);
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = hlsUrl;
      video.addEventListener('loadedmetadata', () => {
        if (gen !== loadGen) return;
        if (startPos > 0) video.currentTime = startPos;
      }, { once: true, signal: preparingHls.signal });
      video.addEventListener('error', () => {
        if (gen === loadGen && !surface.isUbuPlayer()) onError?.('HLS stream failed to load.');
      }, { once: true, signal: preparingHls.signal });
    } else {
      onError?.('HLS playback is not supported in this browser.');
    }
    return { mode: 'hls', quality };
  }

  video.addEventListener('canplay', () => { if (mode === 'hls') fireReady(loadGen); });
  video.addEventListener('ended', () => { if (mode === 'hls') onEnded?.(); });

  return {
    surface,
    open,
    stop,
    getMode: () => mode,
    getLocalFile: () => localFile,
    getQuality: () => quality,
    getAudioId: () => audioId,
    getSubtitleId: () => subtitleId,
    getSubtitleMode: () => subtitleMode,
    getSourceFormat: () => localFile ? lastMeta : current?.meta?.Media?.[current.mediaIndex],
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
    },
    applyPrefs(prefs, getTarget) {
      const ubu = surface.ubuplayer();
      if (!ubu) return;
      ubu.setHdrTarget?.(wantHdrTarget(prefs.hdrMode));
      ubu.setVideoOptions?.({
        peakDetect: (prefs.tonemap || 'dynamic') !== 'static',
        debandMode: prefs.deband || 'auto',
        scalingMode: prefs.scaling || (IS_MOBILE ? 'standard' : 'high'),
      });
      ubu.setBufferPreset?.(prefs.bufferPreset || 'auto');
      ubu.setAudioMode?.(prefs.audioMode || 'normal');
      if (prefs.audioOutput && ubu.audioOutput !== prefs.audioOutput && (current || localFile)) {
        void open(current, { quality, audioId, subtitleId, localFile, startAt: getTarget?.() ?? surface.currentTime(), getTarget });
      }
    },
    setQuality(nextQuality, getTarget) {
      if (!current) return;
      if (nextQuality === quality && !localFile) return;
      localFile = null;
      void open(current, { quality: nextQuality, audioId, subtitleId, startAt: getTarget?.() ?? surface.currentTime(), getTarget });
    },
    setAudioTrack(id, getTarget) {
      audioId = id || null;
      if (!current && !localFile) return;
      if (surface.isUbuPlayer()) surface.ubuplayer().selectAudio(audioId);
      else void open(current, { quality, audioId, subtitleId, startAt: getTarget?.() ?? surface.currentTime(), getTarget });
    },
    setSubtitleTrack(id, getTarget) {
      subtitleId = id || null;
      clearEmbeddedSubtitles();
      if (!current && !localFile) return;
      if (!localFile && subtitleMode === 'burn') {
        void open(current, { quality, audioId, subtitleId, subtitleMode, startAt: getTarget?.() ?? surface.currentTime(), getTarget });
        return;
      }
      if (surface.isUbuPlayer()) surface.ubuplayer().selectSubtitle(toUbuSubId(subtitleId));
      else void open(current, { quality, audioId, subtitleId, subtitleMode, startAt: getTarget?.() ?? surface.currentTime(), getTarget });
    },
    setSubtitleMode(nextMode, getTarget) {
      subtitleMode = nextMode === 'burn' ? 'burn' : 'auto';
      if (!current || localFile || !subtitleId) return;
      void open(current, { quality, audioId, subtitleId, subtitleMode, startAt: getTarget?.() ?? surface.currentTime(), getTarget });
    },
    openDirect(reader, getTarget) {
      // The room owns the connection. Reopening the decoder keeps the same reader.
      return open(null, { localFile: { reader }, quality: 'direct', startAt: getTarget(), getTarget });
    },
    openLocalFile(file, getTarget) {
      localFile = file || null;
      if (!localFile && !current) return;
      void open(current, { localFile, quality: 'direct', startAt: getTarget?.() ?? surface.currentTime(), getTarget });
    },
    clearLocalFile(getTarget) {
      localFile = null;
      if (!current) { stop(); return; }
      void open(current, { localFile: null, startAt: getTarget?.() ?? surface.currentTime(), getTarget });
    },
    resetLocalFile() {
      localFile = null;
    },
  };
}
