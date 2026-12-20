import { pageStartup } from '/watch-startup.js';
import { SUPPORTS_WEBCODECS } from './file-support.js';

// Shared by the public entry point and the lazy watch app. The public
// lobby can finish without downloading the player or contacting Plex.
export const startup = pageStartup(document);

// Both the lightweight entry point and the mounted app return here after an invite.
export function showHome(signedIn = false) {
  const $ = id => document.getElementById(id);
  const lobby = $('stage-lobby');
  if (!lobby) return;
  delete lobby.dataset.invite;
  $('plex-signin-btn').before($('file-start'));
  $('invite-join-panel').hidden = true;
  $('lobby-heading').textContent = signedIn ? 'Watch Plex together' : 'Watch together';
  $('lobby-pitch').hidden = false;
  $('lobby-pitch').textContent = signedIn
    ? 'Play something from Media to start a room.'
    : 'Start a room, send a link and watch in sync.';
  $('file-start').hidden = !SUPPORTS_WEBCODECS;
  $('file-start-label').textContent = signedIn ? 'Watch a file together' : 'Watch a video file';
  $('plex-signin-label').textContent = 'Sign in with Plex';
}

// A viewer's choice is independent of sharing a file they picked themselves.
export function helpSharePreference() {
  try { return localStorage.getItem('watchnight.helpShare') === 'true'; } catch { return false; }
}

export function rememberHelpShare(enabled) {
  try { localStorage.setItem('watchnight.helpShare', String(enabled)); } catch {}
}
