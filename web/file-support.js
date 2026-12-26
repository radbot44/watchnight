// Keep the invite and the player in agreement without loading the player in the lobby.
export const SUPPORTS_WEBCODECS =
  typeof VideoDecoder === 'function' &&
  typeof AudioDecoder === 'function' &&
  typeof OffscreenCanvas === 'function';
export const SUPPORTS_DIRECT = SUPPORTS_WEBCODECS && typeof RTCPeerConnection === 'function';

export const FILE_PLAYBACK_HINT = 'To watch this file, open the invite in an up-to-date Chrome or Firefox browser.';
export const DIRECT_PLAYBACK_HINT = 'This browser can’t receive shared videos. Choose your own copy or join without watching.';
