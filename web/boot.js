import { startup } from './startup.js';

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

if (document.documentElement.dataset.signedIn) {
  const opening = startup.beginMedia($('library-content'));
  // Start discovery and the watch app together. The app takes ownership of
  // this read only if the stored account is still the same when it mounts.
  const controller = new AbortController();
  const token = localStorage.getItem('watchnight.plex.token');
  const promise = import('/plex.js').then(mod => mod.discoverServers(token, controller.signal));
  promise.catch(() => {}); // The discovery consumer reports errors.
  const mounted = loadApp().then(app => app.startWatch({ token, controller, promise })).catch(() => {
    controller.abort();
    startup.cancelEntry();
    startup.cancel('room');
    opening.cancel();
    document.body.classList.add('outside-room');
    $('lobby-error').textContent = 'WatchNight could not load. Reload the page to try again.';
    $('lobby-error').hidden = false;
  });
  startup.shell.wait('watch app', mounted);
  startup.shell.finished.then(() => { $('signed-in-lobby').inert = false; });
  startup.shell.ready();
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

  startup.shell.wait('invite preview', syncInvitePreview());
  startup.shell.ready({ waitMs: 1200 });
  window.addEventListener('popstate', () => {
    if (!appPromise) void syncInvitePreview();
  });

  const signinBtn = $('plex-signin-btn');
  if (signinBtn) {
    signinBtn.onclick = async () => {
      const errEl = $('lobby-error');
      if (errEl) errEl.hidden = true;
      // Open the auth popup synchronously during the click gesture before any
      // async module import or PIN request so Safari/iOS popup blockers allow it.
      const popup = window.open('about:blank', 'watchnight-plex-auth', 'width=520,height=680');
      signinBtn.disabled = true;
      try {
        const mod = await loadApp();
        await mod.startSignIn(popup);
      } catch (err) {
        try { popup?.close(); } catch {}
        if (errEl) {
          errEl.textContent = err?.message || 'Could not load WatchNight.';
          errEl.hidden = false;
        }
        signinBtn.disabled = false;
      }
    };
  }
}
