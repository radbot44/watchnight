const $ = id => document.getElementById(id);
const DEFAULT_HEADING = 'Watch Plex together';
const DEFAULT_PITCH = 'Pick a movie or show, drop a link in chat, and watch in sync.';

function parseRoomCode(input) {
  const s = String(input || '').trim();
  const m = /\/r\/([a-z0-9]{6,16})(?:[/?#]|$)/i.exec(s)
    || /^([a-z0-9]{6,16})$/i.exec(s);
  return m ? m[1].toLowerCase() : '';
}

let appPromise = null;
function loadApp() {
  if (!appPromise) appPromise = import('/app.js');
  return appPromise;
}

// Probe Plex while the player modules load. Consume this once, only for the
// same signed-in account, and keep discovery cancellable on sign-out.
let restoring;
export function takeDiscovery(token) {
  const pending = restoring;
  restoring = undefined;
  if (pending?.token === token) return pending;
  pending?.controller.abort();
}

if (document.documentElement.dataset.signedIn) {
  const controller = new AbortController();
  const token = localStorage.getItem('watchnight.plex.token');
  const promise = import('/plex.js').then(mod => mod.discoverServers(token, controller.signal));
  promise.catch(() => {}); // initPlexServers reports failures once the UI is mounted.
  restoring = { token, controller, promise };
  void loadApp().catch(() => {
    controller.abort();
    delete document.body.dataset.enteringRoom;
    document.body.classList.add('outside-room');
    $('signed-in-lobby').inert = false;
    $('library-content').removeAttribute('aria-busy');
    $('lobby-error').textContent = 'WatchNight could not load. Reload the page to try again.';
    $('lobby-error').hidden = false;
  });
} else {
  let previewSeq = 0;

  function resetLobby(errorMessage = '') {
    const heading = $('lobby-heading');
    const pitch = $('lobby-pitch');
    const errEl = $('lobby-error');
    if (heading) heading.textContent = DEFAULT_HEADING;
    if (pitch) pitch.textContent = DEFAULT_PITCH;
    if (errEl) {
      errEl.textContent = errorMessage;
      errEl.hidden = !errorMessage;
    }
  }

  async function syncInvitePreview() {
    if (appPromise) return;
    const seq = ++previewSeq;
    const code = parseRoomCode(location.pathname);
    if (!code) {
      if (location.pathname.startsWith('/r/')) {
        history.replaceState(null, '', '/');
        resetLobby('This room doesn’t exist or has expired.');
      } else {
        resetLobby();
      }
      return;
    }
    try {
      const res = await fetch('/api/rooms/' + encodeURIComponent(code));
      if (appPromise || seq !== previewSeq) return;
      if (!res.ok) {
        history.replaceState(null, '', '/');
        resetLobby('This room doesn’t exist or has expired.');
        return;
      }
      const { title, viewerCount } = await res.json();
      if (appPromise || seq !== previewSeq) return;
      const heading = $('lobby-heading');
      const pitch = $('lobby-pitch');
      const errEl = $('lobby-error');
      if (errEl) errEl.hidden = true;
      if (heading) heading.textContent = 'Join the watch party';
      if (pitch) {
        if (title && viewerCount > 0) {
          pitch.textContent = `${viewerCount} watching ${title} — sign in with Plex to jump in.`;
        } else if (title) {
          pitch.textContent = `${title} is queued up — sign in with Plex to jump in.`;
        } else if (viewerCount > 0) {
          pitch.textContent = `${viewerCount === 1 ? '1 viewer is' : `${viewerCount} viewers are`} in the room — sign in with Plex to jump in.`;
        } else {
          pitch.textContent = 'Sign in with Plex to hop into this room and watch in sync.';
        }
      }
    } catch {
      // Leave default lobby copy if preview fetch fails.
    }
  }

  void syncInvitePreview();
  window.addEventListener('popstate', () => {
    if (!appPromise) void syncInvitePreview();
  });

  const signinBtn = $('plex-signin-btn');
  if (signinBtn) {
    signinBtn.onclick = async () => {
      const errEl = $('lobby-error');
      if (errEl) errEl.hidden = true;
      signinBtn.disabled = true;
      try {
        const mod = await loadApp();
        await mod.startSignIn();
      } catch (err) {
        if (errEl) {
          errEl.textContent = err?.message || 'Could not load WatchNight.';
          errEl.hidden = false;
        }
        signinBtn.disabled = false;
      }
    };
  }
}
