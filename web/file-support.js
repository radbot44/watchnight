// Keep the invite and the player in agreement without loading the player in the lobby.
export const SUPPORTS_WEBCODECS =
  typeof VideoDecoder === 'function' &&
  typeof AudioDecoder === 'function' &&
  typeof OffscreenCanvas === 'function';
export const SUPPORTS_DIRECT = SUPPORTS_WEBCODECS && typeof RTCPeerConnection === 'function';

export const FILE_PLAYBACK_HINT = 'To play files, use a browser with WebCodecs and OffscreenCanvas.';
export const DIRECT_PLAYBACK_HINT = 'Direct sharing requires WebRTC. You can still use your own copy.';
