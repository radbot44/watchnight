import { HttpRangeReader, UbuPlayer, warmUbuPlayerGpu } from '/ubuplayer.js';
import { createMediaSurface } from '/media-surface.js';
import { subtitleRenderers } from '/subtitle-renderers.js';
import { getClientId } from './plex.js';

export const QUALITIES = [
  { id: 'original', label: 'Original' },
  { id: '1080p', label: '1080p (8 Mbps)', bitrate: 8000, resolution: '1920x1080' },
  { id: '720p', label: '720p (4 Mbps)', bitrate: 4000, resolution: '1280x720' },
  { id: '480p', label: '480p (1.5 Mbps)', bitrate: 1500, resolution: '854x480' },
];

const IS_MOBILE = /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);
const SUPPORTS_WEBCODECS =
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

export function defaultQualityFor(conn) {
  if (conn?.relay) return '480p';
  if (IS_MOBILE || !SUPPORTS_WEBCODECS) return '720p';
  return 'original';
}

function buildPlexHlsUrl({ server, ratingKey, quality, audioId, subtitleId, session }) {
  const q = QUALITIES.find(x => x.id === quality) || QUALITIES[2];
  const burn = Boolean(subtitleId);
  const params = new URLSearchParams({
    path: `/library/metadata/${ratingKey}`,
    mediaIndex: '0',
    partIndex: '0',
    protocol: 'hls',
    directPlay: '0',
    directStream: '1',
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
    params.set('advancedSubtitles', 'burn');
    params.set('subtitleSize', '100');
  }
  return `${server.conn.uri}/video/:/transcode/universal/start.m3u8?${params}`;
}

export function createWatchPlayer({ video, stage, cueBox, onTracks, onError, onReady, onEnded }) {
  const surface = createMediaSurface({ video, stage });
  let hls = null;
  let subController = null;
  let subAbort = null;
  let activeCues = [];
  let current = null;
  let quality = 'original';
  let audioId = null;
  let subtitleId = null;
  let volume = 1;
  let muted = false;
  let loadGen = 0;

  if (SUPPORTS_WEBCODECS) warmUbuPlayerGpu();

  function clearSubtitles() {
    subAbort?.abort();
    subAbort = null;
    subController?.destroy?.();
    subController = null;
    activeCues = [];
    if (cueBox) cueBox.textContent = '';
  }

  function renderTextCues() {
    if (!cueBox || !activeCues.length) {
      if (cueBox) cueBox.textContent = '';
      return;
    }
    const t = surface.currentTime();
    const lines = activeCues.filter(c => t >= c.start && t <= c.end).map(c => c.text).filter(Boolean);
    cueBox.textContent = lines.join('\n');
  }
  surface.addEventListener('timeupdate', renderTextCues);
  surface.addEventListener('seeked', renderTextCues);

  function stop() {
    loadGen++;
    clearSubtitles();
    if (hls) { try { hls.destroy(); } catch {} hls = null; }
    surface.detachUbuPlayer();
    video.pause();
    video.removeAttribute('src');
    video.load();
  }

  async function initEmbeddedSubtitle(msg, gen) {
    clearSubtitles();
    if (gen !== loadGen || !msg?.format || !subtitleRenderers.supported()) return;
    if (!['ass', 'pgs', 'vobsub'].includes(msg.format)) return;
    subAbort = new AbortController();
    try {
      subController = await subtitleRenderers.create(
        surface,
        msg.format,
        {
          data: msg.header ? new TextEncoder().encode(msg.header) : undefined,
          index: msg.index ? new TextEncoder().encode(msg.index) : undefined,
          fonts: msg.fonts || [],
          pushStream: true,
        },
        0,
        subAbort.signal,
      );
    } catch {}
  }

  async function open(resolved, opts = {}) {
    stop();
    const gen = loadGen;
    current = resolved;
    quality = opts.quality || defaultQualityFor(resolved.server.conn);
    audioId = opts.audioId ?? null;
    subtitleId = opts.subtitleId ?? null;
    const startPos = Math.max(0, Number(opts.startAt) || 0);

    if (quality === 'original' && SUPPORTS_WEBCODECS) {
      const serverAudioIds = resolved.audioTracks.map(t => t.id);
      const ubu = surface.attachUbuPlayer(canvas => new UbuPlayer(
        canvas,
        {
          readerFactory: signal => new DirectPlexRangeReader(resolved.directUrl, {
            direct: true,
            fileSize: Number(resolved.part.size) || 0,
            signal,
          }),
        },
        () => opts.getTarget?.() ?? startPos,
        (message) => {
          if (gen !== loadGen) return;
          if (quality === 'original') {
            void open(resolved, { ...opts, quality: '720p', startAt: opts.getTarget?.() ?? startPos });
          } else {
            onError?.(message || 'Playback failed.');
          }
        },
        {
          duration: (Number(resolved.meta.duration) || 0) / 1000,
          volume,
          muted,
          audioId,
          subtitleId,
          serverAudioIds,
          ...(IS_MOBILE ? { deviceMemory: 4, scalingMode: 'standard' } : {}),
          onMetadata: meta => {
            if (gen !== loadGen) return;
            onTracks?.({
              quality,
              audioTracks: meta.audioTracks?.length ? meta.audioTracks : resolved.audioTracks,
              subtitleTracks: meta.subtitleTracks?.length ? meta.subtitleTracks : resolved.subtitleTracks,
              selectedAudioId: ubu.selectedAudioId,
              selectedSubtitleId: subtitleId,
            });
          },
          onSubtitleInit: msg => { void initEmbeddedSubtitle(msg, gen); },
          onSubtitleReset: () => { activeCues = []; subController?.reset?.(); renderTextCues(); },
          onSubtitleCues: cues => { if (gen === loadGen) { activeCues = cues || []; renderTextCues(); } },
          onSubtitleData: (_fmt, bytes) => { if (gen === loadGen) void subController?.append?.(bytes); },
        },
      ));
      ubu.addEventListener('canplay', () => { if (gen === loadGen) onReady?.(); });
      ubu.addEventListener('ended', () => { if (gen === loadGen) onEnded?.(); });
      return { mode: 'ubuplayer', quality };
    }

    if (quality === 'original') quality = '720p';
    const session = crypto.randomUUID();
    const hlsUrl = buildPlexHlsUrl({
      server: resolved.server,
      ratingKey: resolved.meta.ratingKey,
      quality,
      audioId,
      subtitleId,
      session,
    });
    video.volume = volume;
    video.muted = muted;
    onTracks?.({
      quality,
      audioTracks: resolved.audioTracks,
      subtitleTracks: resolved.subtitleTracks,
      selectedAudioId: audioId || resolved.audioTracks.find(t => t.selected)?.id || resolved.audioTracks[0]?.id || null,
      selectedSubtitleId: subtitleId,
    });
    const Hls = await loadHls();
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
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (gen === loadGen) onReady?.();
      });
      hls.on(Hls.Events.ERROR, (_ev, data) => {
        if (gen !== loadGen || !data?.fatal) return;
        if (retries < 3 && data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          retries++;
          hls.startLoad();
          return;
        }
        if (retries < 3 && data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          retries++;
          hls.recoverMediaError();
          return;
        }
        onError?.('HLS stream failed to load.');
      });
      hls.loadSource(hlsUrl);
      hls.attachMedia(video);
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = hlsUrl;
      video.addEventListener('loadedmetadata', () => {
        if (startPos > 0) video.currentTime = startPos;
        if (gen === loadGen) onReady?.();
      }, { once: true });
    } else {
      onError?.('HLS playback is not supported in this browser.');
    }
    return { mode: 'hls', quality };
  }

  video.addEventListener('canplay', () => { if (!surface.isUbuPlayer()) onReady?.(); });
  video.addEventListener('ended', () => { if (!surface.isUbuPlayer()) onEnded?.(); });

  return {
    surface,
    open,
    stop,
    getQuality: () => quality,
    getAudioId: () => audioId,
    getSubtitleId: () => subtitleId,
    unlockAudio() {
      const ctx = surface.ubuplayer()?.audioContext;
      if (ctx?.state === 'suspended') void ctx.resume().catch(() => {});
    },
    setVolume(v, m) {
      volume = Math.max(0, Math.min(1, Number(v)));
      muted = Boolean(m);
      if (surface.isUbuPlayer()) surface.ubuplayer().setAudio(volume, muted);
      else { video.volume = volume; video.muted = muted; }
    },
    setQuality(nextQuality, getTarget) {
      if (!current || nextQuality === quality) return;
      void open(current, { quality: nextQuality, audioId, subtitleId, startAt: getTarget?.() ?? surface.currentTime(), getTarget });
    },
    setAudioTrack(id, getTarget) {
      audioId = id || null;
      if (!current) return;
      if (surface.isUbuPlayer()) surface.ubuplayer().selectAudio(audioId);
      else void open(current, { quality, audioId, subtitleId, startAt: getTarget?.() ?? surface.currentTime(), getTarget });
    },
    setSubtitleTrack(id, getTarget) {
      subtitleId = id || null;
      clearSubtitles();
      if (!current) return;
      if (surface.isUbuPlayer()) surface.ubuplayer().selectSubtitle(subtitleId);
      else void open(current, { quality, audioId, subtitleId, startAt: getTarget?.() ?? surface.currentTime(), getTarget });
    },
  };
}
