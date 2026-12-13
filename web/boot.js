const $ = id => document.getElementById(id);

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

const hasStoredAuth = Boolean(
  localStorage.getItem('watchnight.plex.token') && localStorage.getItem('watchnight.plex.user'),
);
const onRoomRoute = location.pathname.startsWith('/r/');

if (hasStoredAuth || onRoomRoute) {
  void loadApp();
} else {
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
  const joinForm = $('join-form');
  if (joinForm) {
    joinForm.onsubmit = async e => {
      e.preventDefault();
      const errEl = $('lobby-error');
      const code = parseRoomCode($('join-input')?.value);
      if (!code) {
        if (errEl) {
          errEl.textContent = 'Enter a valid room code or link.';
          errEl.hidden = false;
        }
        return;
      }
      if (errEl) errEl.hidden = true;
      try {
        const mod = await loadApp();
        mod.enterRoom(code);
      } catch (err) {
        if (errEl) {
          errEl.textContent = err?.message || 'Could not load WatchNight.';
          errEl.hidden = false;
        }
      }
    };
  }
  window.addEventListener('popstate', () => {
    if (location.pathname.startsWith('/r/')) void loadApp();
  }, { once: true });
}
