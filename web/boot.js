import { startup, helpSharePreference, rememberHelpShare } from './startup.js';
import { SUPPORTS_WEBCODECS, SUPPORTS_DIRECT, FILE_PLAYBACK_HINT, DIRECT_PLAYBACK_HINT } from './file-support.js';
import { ubunym } from '/shared/ubumfa.mjs';

const $ = id => document.getElementById(id);
const DEFAULT_HEADING = 'Watch Plex together';
const DEFAULT_PITCH = 'Pick a movie or show, drop a link in chat, and watch in sync.';

function parseRoomCode(input) {
  const s = String(input || '').trim();
  const m = /\/r\/([a-z0-9]{6,16})(?:[/?#]|$)/i.exec(s)
    || /^([a-z0-9]{6,16})$/i.exec(s);
  return m ? m[1].toLowerCase() : '';
}

function fmtDuration(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
}

function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (!(n > 0)) return '';
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  if (n < 1024 * 1024 * 1024) {
    const mb = n / (1024 * 1024);
    return mb >= 100 ? `${Math.round(mb)} MB` : `${mb.toFixed(1).replace(/\.0$/, '')} MB`;
  }
  return `${(n / (1024 * 1024 * 1024)).toFixed(2).replace(/\.?0+$/, '')} GB`;
}

function initialGuestName() {
  try {
    const saved = localStorage.getItem('watchnight.guest.name')?.trim() || '';
    if (saved && saved !== 'Guest') return saved;
  } catch {}
  return ubunym().fullName;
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
  let inviteFile;
  let inviteCode = '';

  const invitePanel = $('invite-join-panel');
  const inviteNameInput = $('invite-guest-name');
  const inviteShuffle = $('invite-name-shuffle');
  const invitePrimary = $('invite-join-primary');
  const inviteUseCopy = $('invite-use-copy');
  const inviteWithout = $('invite-join-without');
  const inviteContributeRow = $('invite-contribute-row');
  const inviteContributeToggle = $('invite-contribute-toggle');

  if (inviteShuffle && inviteNameInput) {
    inviteShuffle.onclick = () => { inviteNameInput.value = ubunym().fullName; };
  }

  function chosenInviteName() {
    const raw = inviteNameInput?.value.trim() || '';
    const name = raw || ubunym().fullName;
    if (inviteNameInput && !raw) inviteNameInput.value = name;
    try { localStorage.setItem('watchnight.guest.name', name); } catch {}
    return name;
  }

  if (invitePrimary) {
    invitePrimary.onclick = async () => {
      const code = inviteCode || parseRoomCode(location.pathname);
      if (!code) return;
      const errEl = $('lobby-error');
      if (errEl) errEl.hidden = true;
      const name = chosenInviteName();
      invitePrimary.disabled = true;
      try {
        const app = await loadApp();
        if (!SUPPORTS_WEBCODECS) {
          app.joinAsGuest({ code, name });
        } else if (inviteFile?.shared && SUPPORTS_DIRECT) {
          const contribute = Boolean(inviteContributeToggle?.checked);
          rememberHelpShare(contribute);
          app.joinAsGuest({ code, name, autoReceive: true, contribute });
        } else {
          invitePrimary.disabled = false;
          app.openFileDialog({ code, media: inviteFile || null, presetName: name });
        }
      } catch (err) {
        invitePrimary.disabled = false;
        if (errEl) {
          errEl.textContent = err?.message || 'Could not join room.';
          errEl.hidden = false;
        }
      }
    };
  }

  if (inviteUseCopy) {
    inviteUseCopy.onclick = async () => {
      const code = inviteCode || parseRoomCode(location.pathname);
      if (!code) return;
      const name = chosenInviteName();
      try {
        const app = await loadApp();
        app.openFileDialog({ code, media: inviteFile || null, presetName: name });
      } catch (err) {
        const errEl = $('lobby-error');
        if (errEl) {
          errEl.textContent = err?.message || 'Could not load WatchNight.';
          errEl.hidden = false;
        }
      }
    };
  }

  if (inviteWithout) {
    inviteWithout.onclick = async () => {
      const code = inviteCode || parseRoomCode(location.pathname);
      if (!code) return;
      const name = chosenInviteName();
      try {
        const app = await loadApp();
        app.joinAsGuest({ code, name, autoReceive: false, contribute: false });
      } catch (err) {
        const errEl = $('lobby-error');
        if (errEl) {
          errEl.textContent = err?.message || 'Could not join room.';
          errEl.hidden = false;
        }
      }
    };
  }

  if ($('file-start')) $('file-start').onclick = async () => {
    try {
      const app = await loadApp();
      const code = parseRoomCode(location.pathname);
      app.openFileDialog({ code, media: code ? inviteFile : null });
    } catch (err) {
      $('lobby-error').textContent = err.message;
      $('lobby-error').hidden = false;
    }
  };
  if ($('join-form')) $('join-form').onsubmit = event => {
    event.preventDefault();
    const code = parseRoomCode($('join-input').value);
    if (code) location.assign('/r/' + code);
    else {
      $('lobby-error').textContent = 'Enter a valid room code or link.';
      $('lobby-error').hidden = false;
    }
  };

  function resetLobby(errorMessage = '') {
    const heading = $('lobby-heading');
    const pitch = $('lobby-pitch');
    const errEl = $('lobby-error');
    inviteFile = undefined;
    inviteCode = '';
    $('stage-lobby')?.classList.remove('file-invite');
    if (invitePanel) invitePanel.hidden = true;
    if (pitch) pitch.hidden = false;
    if ($('file-start')) {
      $('file-start').hidden = !SUPPORTS_WEBCODECS;
      $('file-start').className = 'quiet';
      $('file-start').textContent = 'Watch a file together';
    }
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
      const { title, viewerCount, file } = await res.json();
      if (appPromise || seq !== previewSeq) return;
      const heading = $('lobby-heading');
      const pitch = $('lobby-pitch');
      const errEl = $('lobby-error');
      if (errEl) errEl.hidden = true;
      if (heading) heading.textContent = 'Join the watch party';
      inviteCode = code;
      inviteFile = file && { ...file, title };
      $('stage-lobby')?.classList.toggle('file-invite', Boolean(file));

      if (file && invitePanel) {
        if (pitch) pitch.hidden = true;
        if ($('file-start')) $('file-start').hidden = true;
        invitePanel.hidden = false;
        if (inviteNameInput && !inviteNameInput.value.trim()) {
          inviteNameInput.value = initialGuestName();
        }
        const titleEl = $('invite-file-title');
        const subEl = $('invite-file-sub');
        const discEl = $('invite-disclosure');
        if (titleEl) titleEl.textContent = title || 'Watch together';
        const parts = [fmtDuration(file.duration)];
        if (file.shared?.size) parts.push(fmtSize(file.shared.size));
        if (file.shared?.by) parts.push(`Shared by ${file.shared.by}`);
        if (subEl) subEl.textContent = parts.filter(Boolean).join(' · ');

        if (file.shared && SUPPORTS_DIRECT) {
          if (invitePrimary) {
            invitePrimary.textContent = 'Join & watch';
            invitePrimary.disabled = false;
          }
          if (inviteContributeRow) inviteContributeRow.hidden = false;
          if (inviteContributeToggle) inviteContributeToggle.checked = helpSharePreference();
          if (discEl) {
            discEl.textContent = file.shared.swarm
              ? 'Direct peer-to-peer transfer within this room. Direct connections can reveal your IP address.'
              : `Direct transfer from ${file.shared.by || 'the host'}’s browser. Direct connections can reveal your IP address.`;
            discEl.hidden = false;
          }
          if (inviteUseCopy) inviteUseCopy.hidden = false;
          if (inviteWithout) inviteWithout.hidden = true;
        } else {
          if (invitePrimary) {
            invitePrimary.textContent = SUPPORTS_WEBCODECS ? 'Use my own copy' : 'Join as guest';
            invitePrimary.disabled = false;
          }
          if (inviteContributeRow) inviteContributeRow.hidden = true;
          if (discEl) {
            discEl.textContent = !SUPPORTS_WEBCODECS ? FILE_PLAYBACK_HINT : file.shared ? DIRECT_PLAYBACK_HINT : '';
            discEl.hidden = !discEl.textContent;
          }
          if (inviteUseCopy) inviteUseCopy.hidden = true;
          if (inviteWithout) inviteWithout.hidden = !SUPPORTS_WEBCODECS;
        }
      } else {
        if (invitePanel) invitePanel.hidden = true;
        if (pitch) pitch.hidden = false;
        if ($('file-start')) {
          $('file-start').hidden = false;
          $('file-start').className = 'quiet';
          $('file-start').textContent = 'Join as guest';
        }
        const people = viewerCount === 1 ? '1 viewer' : viewerCount + ' viewers';
        if (pitch) {
          pitch.textContent = `${title ? title + ' · ' : ''}${people} in the room. Sign in with Plex to watch or join as a guest.`;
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
