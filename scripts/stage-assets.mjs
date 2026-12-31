import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spriteMarkup, svgMarkup, resolveName } from '../upstream/uburoom/shared/icons-data.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'dist', 'public');
const upWeb = join(root, 'upstream', 'uburoom', 'web');
const upShared = join(root, 'upstream', 'uburoom', 'shared');

function copy(src, dest) {
  if (!existsSync(src)) throw new Error(`Missing required asset: ${src}`);
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(src, dest, { recursive: true });
}

function walkJs(dir, files = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (name === 'vendor') continue;
    const st = statSync(full);
    if (st.isDirectory()) walkJs(full, files);
    else if (name.endsWith('.js') || name.endsWith('.mjs')) files.push(full);
  }
  return files;
}

function resolveStaged(baseDir, fromFile, spec) {
  const fromPath = '/' + relative(baseDir, fromFile).replace(/\\/g, '/');
  const { pathname } = new URL(spec, 'https://stage.invalid' + fromPath);
  return join(baseDir, pathname.slice(1));
}

export function verifyStagedAssets(outDir, hlsVersion) {
  const missing = [];
  const check = (owner, spec, target) => {
    if (!existsSync(target)) missing.push(`${relative(outDir, owner)} -> ${spec}`);
  };

  const htmlPath = join(outDir, 'index.html');
  const html = readFileSync(htmlPath, 'utf8');
  for (const m of html.matchAll(/\b(?:src|href)=["'](\/[^"'#?]+)["']/g)) {
    const spec = m[1];
    if (spec.startsWith('//')) continue;
    check(htmlPath, spec, resolveStaged(outDir, htmlPath, spec));
  }

  const importRe = /(?:^|[^\w$])(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]((?:\.\.?\/|\/)[^'"]+)['"]|\bimport\(\s*['"]((?:\.\.?\/|\/)[^'"]+)['"]\s*\)/gm;
  const assetPathRe = /['"]((?:\/|\.\.?\/)?(?:ubuplayer-(?:worker|worklet)\.js|vendor\/[^'"`${}\s]+\.[a-z0-9]+))['"]/g;

  for (const file of walkJs(outDir)) {
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(importRe)) {
      const spec = m[1] || m[2];
      check(file, spec, resolveStaged(outDir, file, spec));
    }
    for (const m of src.matchAll(assetPathRe)) {
      const spec = m[1];
      const target = spec.startsWith('/') || spec.startsWith('.')
        ? resolveStaged(outDir, file, spec)
        : join(outDir, spec);
      check(file, spec, target);
    }
  }

  const noticesPath = join(outDir, 'vendor', 'THIRD_PARTY_NOTICES.txt');
  const notices = readFileSync(noticesPath, 'utf8');
  const expectedNotice = `hls.js ${hlsVersion} (Apache-2.0)`;
  if (!notices.includes(expectedNotice)) {
    missing.push(`vendor/THIRD_PARTY_NOTICES.txt -> missing "${expectedNotice}"`);
  }
  check(noticesPath, '/vendor/hls.mjs', join(outDir, 'vendor', 'hls.mjs'));

  if (missing.length) {
    throw new Error(`Staged asset verification failed:\n  ${missing.join('\n  ')}`);
  }
}

export function stageAssets() {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });

  for (const name of ['index.html', 'boot.js', 'startup.js', 'file-support.js', 'app.js', 'plex.js', 'player.js', 'room.js', 'direct.js', 'style.css', '_headers']) {
    copy(join(root, 'web', name), join(out, name));
  }
  // Only ship the first paint's icons in the public lobby. The watch app
  // installs the complete sprite when it mounts.
  const page = join(out, 'index.html');
  const needed = new Set(['sun', 'moon'].map(name => resolveName(name)));
  const html = readFileSync(page, 'utf8').replace(/<!--icon:([\w-]+)-->/g, (_, name) => {
    needed.add(resolveName(name));
    return svgMarkup(name);
  });
  const sprite = spriteMarkup().replace(/<symbol id="icon-([^"]+)"[^>]*>.*?<\/symbol>/gs,
    (symbol, id) => needed.has(id) ? symbol : '');
  // Fonts are immutable for a year. Keep the preload and CSS on the same URL.
  const fontPath = '/assets/fonts/UburoomSans-Variable.woff2';
  const fontHash = createHash('sha256').update(readFileSync(join(upWeb, fontPath))).digest('hex').slice(0, 12);
  const versionFont = text => text.replaceAll(fontPath, fontPath + '?v=' + fontHash);
  // The shared queue uses the same confirmation dialog for both clear actions.
  const confirmDialog = readFileSync(join(upWeb, 'watch.html'), 'utf8')
    .match(/<dialog id="room-confirm-dialog"[^>]*>.*?<\/dialog>/s)?.[0];
  if (!confirmDialog || !html.includes('<!--room-confirm-dialog-->')) throw new Error('Missing room confirmation dialog');
  writeFileSync(page, versionFont(html.replace('<!--initial-icons-->', sprite)
    .replace('<!--room-confirm-dialog-->', confirmDialog)));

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
    'watch-file-drop.js',
    'watch-direct-ui.js',
    'watch-menu.js',
    'watch-dialogs.js',
    'watch-shortcuts.js',
    'watch-toasts.js',
    'watch-popover.js',
    'watch-share.js',
    'watch-player-ui.js',
    'watch-subtitles.js',
    'watch-sidebar.js',
    'watch-queue-ui.js',
    'watch/night-time.js',
    'watch-startup.js',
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
    'styles/toasts.css',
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
    'styles/direct.css',
    'styles/layout.css',
    'styles/exceptions.css',
  ].map(rel => readFileSync(join(upWeb, rel), 'utf8')).join('\n');
  mkdirSync(join(out, 'styles'), { recursive: true });
  writeFileSync(join(out, 'styles', 'uburoom.css'), versionFont(cssBundle));

  for (const rel of ['playback-policy.mjs', 'icons-data.mjs', 'room-protocol.mjs', 'queue-rules.mjs', 'library-progress.mjs', 'library-cards.mjs', 'upload-index.mjs', 'ubumfa.mjs', 'direct-cache.mjs', 'direct-diagnostics.mjs', 'direct-integrity.mjs', 'direct-file.mjs', 'direct-swarm.mjs', 'direct-room.mjs', 'sync']) {
    copy(join(upShared, rel), join(out, 'shared', rel));
  }

  const hlsPkg = JSON.parse(readFileSync(join(root, 'node_modules/hls.js/package.json'), 'utf8'));
  if (!hlsPkg.version || hlsPkg.license !== 'Apache-2.0') {
    throw new Error(`Unexpected hls.js package metadata: ${hlsPkg.version} (${hlsPkg.license})`);
  }
  const hlsSrc = ['hls.min.mjs', 'hls.min.js', 'hls.mjs']
    .map(name => join(root, 'node_modules/hls.js/dist', name))
    .find(existsSync);
  if (!hlsSrc) throw new Error('Missing hls.js distribution bundle in node_modules/hls.js/dist');
  copy(hlsSrc, join(out, 'vendor', 'hls.mjs'));
  const qr = JSON.parse(readFileSync(join(root, 'node_modules/qrcode-generator/package.json'), 'utf8'));
  if (!qr.version || qr.license !== 'MIT') throw new Error('Unexpected qrcode-generator package metadata');
  copy(join(root, 'node_modules/qrcode-generator/dist/qrcode.mjs'), join(out, 'vendor/qrcode.mjs'));

  const noticesPath = join(out, 'vendor', 'THIRD_PARTY_NOTICES.txt');
  const notices = readFileSync(noticesPath, 'utf8');
  const updatedNotices = notices.replace(/^hls\.js [^\r\n]+ \(Apache-2\.0\)$/m, `hls.js ${hlsPkg.version} (Apache-2.0)`);
  const qrLicense = readFileSync(join(out, 'vendor/licenses/qrcode-generator-MIT.txt'), 'utf8');
  writeFileSync(noticesPath, updatedNotices + `\n\nqrcode-generator ${qr.version} (MIT)\n\n${qrLicense}\n`);

  verifyStagedAssets(out, hlsPkg.version);
  console.log(`Staged and verified Watch Night assets to dist/public (hls.js ${hlsPkg.version})`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  stageAssets();
}
