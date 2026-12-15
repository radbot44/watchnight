import { pageStartup } from '/watch-startup.js';

// Shared by the public entry point and the lazy watch app. The public
// lobby can finish without downloading the player or contacting Plex.
export const startup = pageStartup(document);

// A viewer's choice is independent of sharing a file they picked themselves.
export function helpSharePreference() {
  try { return localStorage.getItem('watchnight.helpShare') === 'true'; } catch { return false; }
}

export function rememberHelpShare(enabled) {
  try { localStorage.setItem('watchnight.helpShare', String(enabled)); } catch {}
}
