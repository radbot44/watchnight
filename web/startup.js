import { pageStartup } from '/watch-startup.js';
import { ubunym } from '/shared/ubumfa.mjs';
import { SUPPORTS_WEBCODECS } from './file-support.js';

// Shared by the public entry point and the lazy watch app. The public
// lobby can finish without downloading the player or contacting Plex.
export const startup = pageStartup(document);

export function parseRoomCode(input) {
  const s = String(input || '').trim();
  const m = /\/r\/([a-z0-9]{6,16})(?:[/?#]|$)/i.exec(s)
    || /^([a-z0-9]{6,16})$/i.exec(s);
  return m ? m[1].toLowerCase() : '';
}

export function showJoinError(message = '') {
  const field = document.getElementById('join-input');
  const error = document.getElementById('join-error');
  if (message) field.setAttribute('aria-invalid', 'true');
  else field.removeAttribute('aria-invalid');
  error.hidden = !message;
  error.textContent = message;
}

// The lazy player takes over navigation after it loads. Both entry points
// validate identically and leave unrelated lobby errors alone while editing.
export function bindJoinForm(join) {
  const form = document.getElementById('join-form');
  if (!form) return;
  const field = document.getElementById('join-input');
  let check = 0;
  field.oninput = () => {
    check++;
    showJoinError();
  };
  document.getElementById('join-clear').onclick = () => {
    field.value = '';
    field.oninput();
    field.focus();
  };
  form.onsubmit = async event => {
    event.preventDefault();
    const code = parseRoomCode(field.value);
    document.getElementById('lobby-error').hidden = true;
    if (!code) return showJoinError('Enter the full room code or invite link.');
    showJoinError();
    // Look the room up before leaving the lobby. A mistyped code stays here
    // instead of opening a room page and coming straight back.
    const attempt = ++check;
    try {
      const room = await roomPreview(code);
      if (attempt !== check || !document.body.classList.contains('outside-room')) return;
      if (!room) return showJoinError('Room not found or expired. Check the code or ask for a new link.');
    } catch {
      if (attempt === check) showJoinError('Couldn�t reach the room. Try again.');
      return;
    }
    if (join) join(code);
    else location.assign('/r/' + code);
  };
}

const lastRoomKey = 'watchnight.lastRoom';
const lastRoomLifetime = 6 * 60 * 60 * 1000;
let expiryTimer;
let refreshTimer;
let displayed;
let departure;

// Both invitations and the shortcut use the same public metadata. A temporary
// failure must never cause the browser to forget a valid room.
export async function roomPreview(code) {
  const res = await fetch('/api/rooms/' + encodeURIComponent(code), {
    cache: 'no-store', signal: AbortSignal.timeout(10000),
  });
  if (res.status === 404 || res.status === 410) return null;
  if (!res.ok) throw new Error('Preview unavailable');
  const data = await res.json();
  if (!data?.exists || !Number.isInteger(data.viewerCount) || data.viewerCount < 0 ||
      (data.title != null && typeof data.title !== 'string')) throw new Error('Invalid room preview');
  return data;
}

function readLastRoom() {
  try {
    const entry = JSON.parse(localStorage.getItem(lastRoomKey));
    if (typeof entry?.code === 'string' && /^[a-z0-9]{6,16}$/.test(entry.code) &&
        Number.isFinite(entry.expiresAt)) return entry;
  } catch {}
}

// Only the code and deadline survive a page load. Never restore a shortcut
// dismissed in another tab or overwrite a newer visit when leaving.
export function rememberRoom(code, snapshot = null) {
  const expiresAt = Date.now() + lastRoomLifetime;
  try { localStorage.setItem(lastRoomKey, JSON.stringify({ code, expiresAt })); } catch {}
  departure = snapshot && { code, expiresAt, ...snapshot };
}

export function rememberDeparture(state) {
  if (!state?.you || readLastRoom()?.code !== state.roomId) return;
  const media = state.media || state.ending?.completed;
  const title = media?.grandparentTitle ? media.grandparentTitle + ' · ' + media.title : media?.title;
  const viewerCount = state.viewers.filter(v => v.connected && v.viewerId !== state.you.viewerId).length;
  rememberRoom(state.roomId, { title, viewerCount });
}

export function forgetRoom(code) {
  if (code && readLastRoom()?.code !== code) return;
  try { localStorage.removeItem(lastRoomKey); } catch {}
  departure = null;
  hideLastRoom();
}

export function hideLastRoom() {
  clearTimeout(expiryTimer);
  clearTimeout(refreshTimer);
  displayed = null;
  document.getElementById('last-room').hidden = true;
  document.getElementById('forget-room').onclick = null;
  document.getElementById('rejoin-room').removeAttribute('href');
  document.getElementById('last-room-title').textContent = '';
  document.getElementById('last-room-title').removeAttribute('title');
  document.getElementById('last-room-detail').textContent = '';
}

function showDetails(title, viewerCount) {
  const heading = document.getElementById('last-room-title');
  const detail = document.getElementById('last-room-detail');
  heading.textContent = title || 'Your last room';
  heading.title = heading.textContent;
  detail.textContent = title && departure?.title && title !== departure.title
    ? 'You left during ' + departure.title
    : viewerCount === 0 ? 'Room is empty'
    : viewerCount === 1 ? '1 person in the room' : viewerCount + ' people in the room';
}

async function refreshPreview(entry) {
  if (entry !== displayed || document.hidden) return;
  try {
    const preview = await roomPreview(entry.code);
    if (entry !== displayed) return;
    if (!preview) return forgetRoom(entry.code);
    showDetails(preview.title, preview.viewerCount);
  } catch {
    if (entry !== displayed) return;
    document.getElementById('last-room-detail').textContent = 'Couldn’t check room status';
  }
  if (!document.hidden) refreshTimer = setTimeout(() => refreshPreview(entry), 60000);
}

function renderLastRoom() {
  const lobby = document.getElementById('stage-lobby');
  if (!lobby || lobby.hidden || lobby.dataset.invite || !document.body.classList.contains('outside-room')) return;
  const entry = readLastRoom();
  if (!entry) {
    departure = null;
    return hideLastRoom();
  }
  const remaining = entry.expiresAt - Date.now();
  if (remaining <= 0 || remaining > lastRoomLifetime) return forgetRoom(entry.code);
  clearTimeout(expiryTimer);
  clearTimeout(refreshTimer);
  const changed = entry.code !== displayed?.code || entry.expiresAt !== displayed?.expiresAt;
  displayed = entry;
  if (entry.code !== departure?.code || entry.expiresAt !== departure?.expiresAt) departure = null;
  const link = document.getElementById('rejoin-room');
  link.href = '/r/' + entry.code;
  document.getElementById('last-room').hidden = false;
  document.getElementById('forget-room').onclick = event => {
    forgetRoom(entry.code);
    // Keep keyboard navigation nearby without opening a touch keyboard.
    if (event.detail === 0) document.querySelector('#join-form [type=submit]').focus();
  };
  expiryTimer = setTimeout(renderLastRoom, remaining);
  if (changed) {
    if (departure) showDetails(departure.title, departure.viewerCount);
    else {
      const heading = document.getElementById('last-room-title');
      heading.textContent = 'Your last room';
      heading.removeAttribute('title');
      document.getElementById('last-room-detail').textContent = 'Checking room…';
    }
  }
  // The server may still be processing our own socket close. Show the local
  // count immediately and give the leave a moment before checking again.
  if (changed && departure) refreshTimer = setTimeout(() => refreshPreview(entry), 1000);
  else void refreshPreview(entry);
}

window.addEventListener('storage', event => {
  if (event.key === lastRoomKey || event.key === null) renderLastRoom();
});
window.addEventListener('pageshow', event => { if (event.persisted) renderLastRoom(); });
window.addEventListener('online', renderLastRoom);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) clearTimeout(refreshTimer);
  else renderLastRoom();
});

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
  $('lobby-pitch').textContent = !SUPPORTS_WEBCODECS
    ? 'This browser can’t play video files. You can still watch with Plex or join a room.'
    : signedIn
      ? 'Play something from Media to start a room.'
      : 'Start a room, send a link and watch in sync.';
  $('file-start').hidden = !SUPPORTS_WEBCODECS;
  $('file-start-error').hidden = true;
  $('file-start-label').textContent = signedIn ? 'Watch a file together' : 'Watch a video file';
  $('plex-signin-label').textContent = 'Sign in with Plex';
}

export function suggestedTextField(input) {
  let suggested = '';
  const isSuggested = () => Boolean(suggested) && input.value === suggested;
  input.addEventListener('input', () => { suggested = ''; });
  input.addEventListener('click', () => {
    if (isSuggested() && input.selectionStart === input.selectionEnd) {
      input.setSelectionRange(0, input.value.length);
    }
  });
  // Done finishes editing. Sharing and joining require an explicit action.
  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    input.blur();
  });
  return {
    isSuggested,
    set(value, generated = true) {
      suggested = generated ? value : '';
      input.value = value;
    },
  };
}

// Older versions didn't distinguish generated names from custom ones.
export function guestNameField(input, shuffle) {
  const field = suggestedTextField(input);
  const suggest = () => field.set(ubunym().fullName);
  shuffle.onclick = suggest;

  return {
    reset() {
      try {
        const saved = localStorage.getItem('watchnight.guest.name')?.trim();
        if (saved && saved !== 'Guest') {
          field.set(saved, localStorage.getItem('watchnight.guest.generated') === '1');
          return;
        }
      } catch {}
      suggest();
    },
    save() {
      if (!input.value.trim()) suggest();
      const name = input.value.trim();
      try {
        localStorage.setItem('watchnight.guest.name', name);
        if (field.isSuggested()) localStorage.setItem('watchnight.guest.generated', '1');
        else localStorage.removeItem('watchnight.guest.generated');
      } catch {}
      return name;
    },
  };
}

// A viewer's choice is independent of sharing a file they picked themselves.
export function helpSharePreference() {
  try { return localStorage.getItem('watchnight.helpShare') === 'true'; } catch { return false; }
}

export function rememberHelpShare(enabled) {
  try { localStorage.setItem('watchnight.helpShare', String(enabled)); } catch {}
}
