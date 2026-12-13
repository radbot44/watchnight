import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'dist', 'public');
const upWeb = join(root, 'upstream', 'uburoom', 'web');
const upShared = join(root, 'upstream', 'uburoom', 'shared');

function copy(src, dest) {
  if (!existsSync(src)) throw new Error(`Missing required asset: ${src}`);
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(src, dest, { recursive: true });
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

for (const name of ['index.html', 'app.js', 'plex.js', 'player.js', 'room.js', 'style.css', '_headers']) {
  copy(join(root, 'web', name), join(out, name));
}

for (const rel of [
  'ubuplayer.js',
  'ubuplayer-worker.js',
  'ubuplayer-worklet.js',
  'ubuplayer-gpu.js',
  'playback-policy.js',
  'refresh-rate.js',
  'media-surface.js',
  'subtitle-renderers.js',
  'icons.js',
  'theme.js',
  'trace.js',
  'watch-controls.js',
  'watch-dialogs.js',
  'watch-popover.js',
  'watch-share.js',
  'watch-player-ui.js',
  'watch-subtitles.js',
  'watch-sidebar.js',
  'watch-queue-ui.js',
  'watch-library.js',
  'watch-library-choices.js',
  'watch-library-details.js',
  'watch-library-pictures.js',
  'watch-library-scroll.js',
  'watch-library-shelves.js',
  'upload-client.js',
  'assets/fonts',
  'assets/uburoom-favicon.ico',
  'assets/uburoom-favicon.svg',
  'assets/uburoom-oomark-brand.svg',
  'assets/uburoom-wordmark-brand.svg',
  'assets/plex-icon.png',
  'vendor/libav',
  'vendor/subtitles',
  'vendor/THIRD_PARTY_NOTICES.txt',
  'vendor/licenses',
]) {
  copy(join(upWeb, rel), join(out, rel));
}

const cssBundle = [
  'styles/tokens.css',
  'styles/base.css',
  'styles/share.css',
  'styles/controls.css',
  'styles/panels.css',
  'styles/dialogs.css',
  'styles/transport-bar.css',
  'styles/player.css',
  'styles/ending.css',
  'styles/tracks-menu.css',
  'styles/popover.css',
  'styles/room.css',
  'styles/rooms.css',
  'styles/account.css',
  'styles/library.css',
  'styles/queue.css',
  'styles/layout.css',
  'styles/exceptions.css',
].map(rel => readFileSync(join(upWeb, rel), 'utf8')).join('\n');
mkdirSync(join(out, 'styles'), { recursive: true });
writeFileSync(join(out, 'styles', 'uburoom.css'), cssBundle);

for (const rel of ['playback-policy.mjs', 'icons-data.mjs', 'room-protocol.mjs', 'library-progress.mjs', 'library-cards.mjs', 'upload-index.mjs', 'sync']) {
  copy(join(upShared, rel), join(out, 'shared', rel));
}

const hlsSrc = ['hls.min.mjs', 'hls.min.js', 'hls.mjs']
  .map(name => join(root, 'node_modules/hls.js/dist', name))
  .find(existsSync);
copy(hlsSrc, join(out, 'vendor', 'hls.mjs'));
console.log('Staged Watch Night assets to dist/public');
