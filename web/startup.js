import { pageStartup } from '/watch-startup.js';

// Shared by the public entry point and the lazy watch app. The public
// lobby can finish without downloading the player or contacting Plex.
export const startup = pageStartup(document);
