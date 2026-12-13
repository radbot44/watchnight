import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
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
  'styles/tokens.css',
  'styles/base.css',
  'assets/fonts',
  'assets/uburoom-favicon.ico',
  'assets/uburoom-favicon.svg',
  'assets/uburoom-oomark-brand.svg',
  'assets/plex-icon.png',
  'vendor/libav',
  'vendor/subtitles',
  'vendor/THIRD_PARTY_NOTICES.txt',
  'vendor/licenses',
]) {
  copy(join(upWeb, rel), join(out, rel));
}

for (const rel of ['playback-policy.mjs', 'icons-data.mjs', 'sync']) {
  copy(join(upShared, rel), join(out, 'shared', rel));
}

const hlsSrc = existsSync(join(root, 'node_modules/hls.js/dist/hls.mjs'))
  ? join(root, 'node_modules/hls.js/dist/hls.mjs')
  : join(root, 'node_modules/hls.js/dist/hls.min.js');
copy(hlsSrc, join(out, 'vendor', hlsSrc.endsWith('.mjs') ? 'hls.mjs' : 'hls.min.js'));
console.log('Staged Watch Night assets to dist/public');
