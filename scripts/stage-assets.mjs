import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const webDir = path.join(rootDir, 'web');
const upstreamWebDir = path.join(rootDir, 'upstream', 'uburoom', 'web');
const upstreamSharedDir = path.join(rootDir, 'upstream', 'uburoom', 'shared');
const outDir = path.join(rootDir, 'dist', 'public');

const UPSTREAM_WEB_FILES = [
  'ubuplayer.js',
  'ubuplayer-worker.js',
  'ubuplayer-worklet.js',
  'ubuplayer-gpu.js',
  'playback-policy.js',
  'refresh-rate.js',
  'media-surface.js',
  'vendor/THIRD_PARTY_NOTICES.txt',
];

const UPSTREAM_WEB_DIRS = [
  'vendor/libav',
  'vendor/licenses',
];

const UPSTREAM_SHARED_FILES = [
  'playback-policy.mjs',
  'sync/timing.mjs',
];

function copyFile(src, dest) {
  if (!fs.existsSync(src)) {
    throw new Error(`Missing required source file: ${path.relative(rootDir, src)}`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function copyDir(src, dest) {
  if (!fs.existsSync(src)) {
    throw new Error(`Missing required source directory: ${path.relative(rootDir, src)}`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true });
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

// 1. Copy local web/ assets
copyDir(webDir, outDir);

// 2. Copy required UbuPlayer files and vendor assets into root of dist/public/
for (const rel of UPSTREAM_WEB_FILES) {
  copyFile(path.join(upstreamWebDir, rel), path.join(outDir, rel));
}
for (const rel of UPSTREAM_WEB_DIRS) {
  copyDir(path.join(upstreamWebDir, rel), path.join(outDir, rel));
}

// 3. Copy required shared/ module
for (const rel of UPSTREAM_SHARED_FILES) {
  copyFile(path.join(upstreamSharedDir, rel), path.join(outDir, 'shared', rel));
}

console.log(`Staged Watch Night static assets to ${path.relative(rootDir, outDir)}`);
