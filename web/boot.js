import {
  startup, showHome, roomPreview, forgetRoom, guestNameField, helpSharePreference, rememberHelpShare,
  parseRoomCode, bindJoinForm, showJoinError,
} from './startup.js';
import { SUPPORTS_WEBCODECS, SUPPORTS_DIRECT, FILE_PLAYBACK_HINT, DIRECT_PLAYBACK_HINT } from './file-support.js';
import { bindFileDrop, videoDropError } from '/watch-file-drop.js';

const $ = id => document.getElementById(id);

document.addEventListener('keydown', async event => {
  if (event.key !== '?' || !document.body.classList.contains('outside-room')) return;
  const { shortcutHelp } = await import('/watch-shortcuts.js');
  shortcutHelp(event, { alternatePlayback: true, search: document.documentElement.dataset.signedIn === 'true' });
});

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

let appPromise = null;
function loadApp() {
  if (!appPromise) appPromise = import('/app.js');
  return appPromise;
}

// Intercept file drops even outside the lobby so a browser never replaces a
// running watch party with a dropped file. Keep text and link drags native.
function canStartFile() {
  const lobby = $('stage-lobby');
  return !lobby.hidden && !lobby.dataset.invite && !lobby.closest('[inert]') &&
    document.body.classList.contains('outside-room') && !document.querySelector('dialog[open]');
}

function canReplaceFile() {
  return $('file-dialog').open && !$('file-fields').hidden && !$('file-selected-summary').disabled;
}
const resetDrop = bindFileDrop(window, {
  preventNavigation: true,
  enabled: () => canReplaceFile() || canStartFile(),
  showDrop(active) {
    const modal = $('file-dialog').open;
    $('file-drop').hidden = !active || modal || !SUPPORTS_WEBCODECS;
    $('picker-drop').hidden = !active || !modal;
  },
  onFiles: dropVideo,
});
$('file-dialog')?.addEventListener('close', resetDrop);

async function dropVideo(files) {
  if (!files.length) return;
  const replace = canReplaceFile();
  if (!SUPPORTS_WEBCODECS) return;
  const error = $(replace ? 'file-error' : 'file-start-error');
  const file = files[0];
  if (videoDropError(files, $('movie-file').accept)) {
    const message = files.length > 1 ? 'Choose one video file.' : !file.size ? 'Empty file. Try another.' : 'Choose a video file.';
    if (replace && $('file-selected-summary').hidden) {
      $('file-label').textContent = message;
      return;
    }
    error.textContent = message;
    error.hidden = false;
    return;
  }
  error.hidden = true;
  if (replace) {
    // Use the same change handler as the native picker. Keep the current draft.
    $('movie-file').files = files;
    $('movie-file').dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }
  try {
    const app = await loadApp();
    if (canStartFile()) app.openFileDialog({ droppedFile: file });
  } catch {
    error.textContent = 'Couldn’t load. Try again.';
    error.hidden = false;
  }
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
  const inviteName = inviteNameInput && guestNameField(inviteNameInput, $('invite-name-shuffle'));
  const invitePrimary = $('invite-join-primary');
  const inviteUseCopy = $('invite-use-copy');
  const inviteWithout = $('invite-join-without');
  const inviteContributeRow = $('invite-contribute-row');
  const inviteContributeToggle = $('invite-contribute-toggle');

  const copyInput = $('invite-copy-input');
  const disclosure = $('invite-disclosure');
  const ownCopyHint = 'You’ll need your own copy of the same cut to watch. Your file stays on this device.';

  function renderFileChoices() {
    $('invite-copy-error').hidden = true;
    $('invite-copy-summary').removeAttribute('aria-describedby');
    invitePrimary.disabled = false;
    const selected = copyInput.files[0];
    const shared = inviteFile.shared && SUPPORTS_DIRECT;
    $('invite-copy-summary').hidden = !selected;
    $('invite-copy-name').textContent = selected?.name || '';
    inviteContributeRow.hidden = !shared || Boolean(selected);
    inviteUseCopy.hidden = !shared;
    inviteUseCopy.textContent = selected ? 'Watch the shared video instead' : 'Use my own copy';
    inviteWithout.hidden = !SUPPORTS_WEBCODECS || Boolean(shared);
    invitePrimary.textContent = !SUPPORTS_WEBCODECS ? 'Join without watching'
      : selected || shared ? 'Join & watch' : 'Choose my video file…';
    disclosure.hidden = false;
    if (!SUPPORTS_WEBCODECS) disclosure.textContent = FILE_PLAYBACK_HINT;
    else if (selected) disclosure.textContent = 'Use the same cut. Your file stays on this device.';
    else if (shared) disclosure.textContent = 'You’ll receive the video directly from other viewers. They may see your IP address.';
    else disclosure.textContent = inviteFile.shared ? DIRECT_PLAYBACK_HINT : ownCopyHint;
  }

  function updateCopy() {
    $('lobby-error').hidden = true;
    renderFileChoices();
  }

  if (copyInput) {
    copyInput.onchange = updateCopy;
    $('invite-copy-summary').onclick = () => copyInput.click();
    inviteUseCopy.onclick = () => {
      if (!copyInput.files.length) return copyInput.click();
      copyInput.value = '';
      updateCopy();
    };
  }

  async function joinFileRoom(watch) {
    const code = inviteCode;
    if (!code || !inviteFile) return;
    const file = watch && copyInput.files[0];
    const receive = Boolean(watch && !file && inviteFile.shared && SUPPORTS_DIRECT);
    // Trigger the native picker in the click gesture, before importing the player.
    if (watch && SUPPORTS_WEBCODECS && !file && !receive) return copyInput.click();
    const error = $('lobby-error');
    error.hidden = true;
    invitePanel.inert = true;
    let validating = false;
    try {
      const app = await loadApp();
      validating = Boolean(file);
      const copy = file ? await app.checkCopy(file, inviteFile) : null;
      validating = false;
      if ((file && !copy) || code !== parseRoomCode(location.pathname) || $('stage-lobby').hidden) return;
      const contribute = receive && inviteContributeToggle.checked;
      if (receive) rememberHelpShare(contribute);
      app.joinAsGuest({ code, name: inviteName.save(), copy, autoReceive: receive, contribute });
      copyInput.value = '';
      $('invite-copy-name').textContent = '';
    } catch (err) {
      if (validating && file === copyInput.files[0]) {
        const notice = $('invite-copy-error');
        notice.textContent = err.message + ' Choose another copy.';
        notice.hidden = false;
        $('invite-copy-summary').setAttribute('aria-describedby', notice.id);
        invitePrimary.disabled = true;
      } else {
        error.textContent = err?.message || 'Could not join room.';
        error.hidden = false;
      }
    } finally {
      invitePanel.inert = false;
      if (invitePrimary.disabled) $('invite-copy-summary').focus();
    }
  }
  if (invitePrimary) invitePrimary.onclick = () => joinFileRoom(true);
  if (inviteWithout) inviteWithout.onclick = () => joinFileRoom(false);

  if ($('file-start')) $('file-start').onclick = async () => {
    $('file-start-error').hidden = true;
    try {
      const app = await loadApp();
      const code = $('stage-lobby').dataset.invite ? parseRoomCode(location.pathname) : '';
      app.openFileDialog({ code });
    } catch (err) {
      $('lobby-error').textContent = err.message;
      $('lobby-error').hidden = false;
    }
  };
  bindJoinForm();

  function resetLobby(errorMessage = '') {
    const errEl = $('lobby-error');
    inviteFile = undefined;
    inviteCode = '';
    showHome();
    if (errEl) errEl.hidden = true;
    if ($('join-form')) showJoinError(errorMessage);
  }

  async function syncInvitePreview() {
    if (appPromise) return;
    const seq = ++previewSeq;
    const code = parseRoomCode(location.pathname);
    if (!code) {
      if (location.pathname.startsWith('/r/')) {
        history.replaceState(null, '', '/');
        resetLobby('This invite link is invalid. Check the room code or ask for a new link.');
      } else {
        resetLobby();
      }
      return;
    }
    const retry = $('invite-retry');
    const lobby = $('stage-lobby');
    const heading = $('lobby-heading');
    const pitch = $('lobby-pitch');
    lobby.dataset.invite = 'pending';
    heading.textContent = 'Join the watch party';
    pitch.hidden = false;
    pitch.textContent = 'Looking up the room…';
    invitePanel.hidden = true;
    retry.hidden = true;
    $('lobby-error').hidden = true;
    try {
      const preview = await roomPreview(code);
      if (appPromise || seq !== previewSeq) return;
      if (!preview) {
        forgetRoom(code);
        history.replaceState(null, '', '/');
        resetLobby('Room not found or expired. Check the code or ask for a new link.');
        return;
      }
      const { title, viewerCount, file } = preview;
      inviteCode = code;
      inviteFile = file && { ...file, title };
      lobby.dataset.invite = file ? 'file' : title ? 'plex' : 'empty';

      if (file && invitePanel) {
        if (pitch) pitch.hidden = true;
        if ($('file-start')) $('file-start').hidden = true;
        invitePanel.hidden = false;
        if (!inviteNameInput.value.trim()) inviteName.reset();
        const titleEl = $('invite-file-title');
        const subEl = $('invite-file-sub');
        if (titleEl) titleEl.textContent = title || 'Watch together';
        const parts = [fmtDuration(file.duration)];
        if (file.shared?.size) parts.push(fmtSize(file.shared.size));
        if (file.shared?.by) parts.push(`Shared by ${file.shared.by}`);
        if (subEl) subEl.textContent = parts.filter(Boolean).join(' · ');

        inviteContributeToggle.checked = helpSharePreference();
        copyInput.value = '';
        renderFileChoices();
      } else {
        invitePanel.hidden = true;
        $('plex-signin-btn').after($('file-start'));
        $('file-start').hidden = false;
        $('file-start-label').textContent = title ? 'Join without watching' : 'Join as guest';
        $('plex-signin-label').textContent = title ? 'Sign in with Plex to watch' : 'Sign in with Plex';
        const people = viewerCount === 1 ? '1 viewer' : viewerCount + ' viewers';
        heading.textContent = title || 'Join the watch party';
        pitch.hidden = false;
        pitch.textContent = (title ? 'Plex · ' : '') + people + ' in the room';
      }
    } catch (err) {
      if (seq !== previewSeq || appPromise) return;
      lobby.dataset.invite = 'error';
      heading.textContent = navigator.onLine ? 'Couldn’t reach the room' : 'You’re offline';
      pitch.textContent = !navigator.onLine ? 'Reconnect to the internet, then try again.'
        : err.name === 'TimeoutError' ? 'The room took too long to respond. Try again.'
        : 'Check your connection or try again in a moment.';
      retry.hidden = false;
      retry.onclick = syncInvitePreview;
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
