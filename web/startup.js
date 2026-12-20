import { pageStartup } from '/watch-startup.js';
import { SUPPORTS_WEBCODECS } from './file-support.js';

// Shared by the public entry point and the lazy watch app. The public
// lobby can finish without downloading the player or contacting Plex.
export const startup = pageStartup(document);

const lastRoomKey = 'watchnight.lastRoom';
const lastRoomLifetime = 6 * 60 * 60 * 1000;
let expiryTimer;

function readLastRoom() {
  try {
    const entry = JSON.parse(localStorage.getItem(lastRoomKey));
    if (!entry) return;
    const remaining = entry.expiresAt - Date.now();
    if (typeof entry.code === 'string' && /^[a-z0-9]{6,16}$/.test(entry.code) &&
        remaining > 0 && remaining <= lastRoomLifetime) return entry;
    localStorage.removeItem(lastRoomKey);
  } catch {}
}

// Save only after the server admits this viewer. The link follows the normal
// invite flow, including the file picker and receive/upload choices.
export function rememberRoom(code) {
  try {
    localStorage.setItem(lastRoomKey, JSON.stringify({ code, expiresAt: Date.now() + lastRoomLifetime }));
  } catch {}
  renderLastRoom();
}

export function forgetRoom(code) {
  if (code && readLastRoom()?.code !== code) return;
  try { localStorage.removeItem(lastRoomKey); } catch {}
  renderLastRoom();
}

function renderLastRoom() {
  const row = document.getElementById('last-room');
  if (!row) return;
  clearTimeout(expiryTimer);
  const entry = readLastRoom();
  row.hidden = !entry;
  const link = document.getElementById('rejoin-room');
  if (!entry) {
    link.removeAttribute('href');
    document.getElementById('last-room-code').textContent = '';
    return;
  }
  link.href = '/r/' + entry.code;
  document.getElementById('last-room-code').textContent = entry.code.toUpperCase();
  document.getElementById('forget-room').onclick = () => {
    forgetRoom(entry.code);
    document.getElementById('join-input').focus();
  };
  expiryTimer = setTimeout(renderLastRoom, entry.expiresAt - Date.now());
}

window.addEventListener('storage', event => {
  if (event.key === lastRoomKey || event.key === null) renderLastRoom();
});
window.addEventListener('pageshow', renderLastRoom);

// Both the lightweight entry point and the mounted app return here after an invite.
export function showHome(signedIn = false) {
  const $ = id => document.getElementById(id);
  const lobby = $('stage-lobby');
  if (!lobby) return;
  delete lobby.dataset.invite;
  $('invite-retry').hidden = true;
  renderLastRoom();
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
