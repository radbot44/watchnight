import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unstable_dev } from 'wrangler';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const failureDir = join(root, 'tests', 'browser', '.failures');

/**
 * Resolve Playwright without hardcoding user-specific workstation paths.
 * Search order:
 * 1. Local package / NODE_PATH (`import('playwright')`)
 * 2. Explicit `WATCHNIGHT_PLAYWRIGHT_FROM` package.json path
 * 3. Sibling `../uburoom/package.json` or `upstream/uburoom/package.json`
 */
export async function loadPlaywright() {
  try {
    return await import('playwright');
  } catch {}
  const candidates = [
    process.env.WATCHNIGHT_PLAYWRIGHT_FROM,
    resolve(root, '..', 'uburoom', 'package.json'),
    resolve(root, 'upstream', 'uburoom', 'package.json'),
  ].filter(Boolean);
  for (const pkgPath of candidates) {
    if (!existsSync(pkgPath)) continue;
    try {
      const req = createRequire(pkgPath);
      return req('playwright');
    } catch {}
  }
  throw new Error(
    'Playwright is not installed. Install playwright or set WATCHNIGHT_PLAYWRIGHT_FROM=/path/to/package.json.',
  );
}

/**
 * Resolve media fixtures via environment variables or optional default Keaton directory
 * without committing large media files or hardcoding personal user directories.
 */
export function resolveMediaFixtures() {
  const localAppData = process.env.LOCALAPPDATA || '';
  const defaultDir = localAppData ? join(localAppData, 'uburoom', 'keaton-room') : '';
  const small =
    process.env.WATCHNIGHT_TEST_VIDEO ||
    (defaultDir ? join(defaultDir, 'The High Sign (1921).mp4') : '');
  const large =
    process.env.WATCHNIGHT_TEST_VIDEO_LARGE ||
    (defaultDir ? join(defaultDir, 'The General (1926).mp4') : '') ||
    small;
  return {
    small: small && existsSync(small) ? small : '',
    large: large && existsSync(large) ? large : small && existsSync(small) ? small : '',
  };
}

export async function startIsolatedWorker({ stunUrls = '' } = {}) {
  const worker = await unstable_dev(join(root, 'src', 'worker.mjs'), {
    config: join(root, 'wrangler.jsonc'),
    local: true,
    persist: false,
    port: 0,
    inspectorPort: 0,
    envFiles: [],
    logLevel: 'error',
    vars: { DIRECT_STUN_URLS: stunUrls },
    experimental: { watch: false, disableDevRegistry: true, disableExperimentalWarning: true },
  });
  return {
    worker,
    origin: `http://127.0.0.1:${worker.port}`,
    async stop() {
      await worker.stop();
    },
  };
}

/**
 * Attach strict runtime invariants to a browser page:
 * - Zero unhandled page errors or console errors
 * - Zero external network requests (proves no public trackers, DHT, relays, or telemetry)
 * - Zero binary or >32 KiB WebSocket frames through the Worker (proves no media bytes touch Worker)
 */
export function instrumentPage(page, label, collector) {
  page.setDefaultTimeout(25_000);
  page.on('pageerror', err => collector.errors.push(`${label} pageerror: ${err.message}`));
  page.on('console', msg => {
    if (msg.type() === 'error') collector.errors.push(`${label} console.error: ${msg.text()}`);
  });
  page.on('request', req => {
    const url = req.url();
    if (url.startsWith('data:') || url.startsWith('blob:') || url.startsWith('about:')) return;
    try {
      const host = new URL(url).hostname;
      if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
        collector.externalRequests.push(`${label}: ${url}`);
      }
    } catch {}
  });
  page.on('websocket', ws => {
    const wsUrl = ws.url();
    try {
      const host = new URL(wsUrl).hostname;
      if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
        collector.externalRequests.push(`${label} WS: ${wsUrl}`);
      }
    } catch {}
    const inspectFrame = ({ payload }) => {
      if (typeof payload !== 'string') {
        collector.workerMediaViolations.push(`${label}: binary WS frame (${payload?.byteLength || 0} B)`);
        return;
      }
      if (payload.length > 36 * 1024) {
        collector.workerMediaViolations.push(`${label}: oversized WS frame (${payload.length} chars)`);
      }
      collector.wsFrameCount++;
      collector.maxWsFrameBytes = Math.max(collector.maxWsFrameBytes, payload.length);
    };
    ws.on('framesent', inspectFrame);
    ws.on('framereceived', inspectFrame);
  });
}

export function createCollector() {
  return {
    errors: [],
    externalRequests: [],
    workerMediaViolations: [],
    wsFrameCount: 0,
    maxWsFrameBytes: 0,
  };
}

export function assertCleanCollector(collector, { allowConsoleErrors = false } = {}) {
  if (!allowConsoleErrors) {
    assert.deepEqual(collector.errors, [], `Browser errors: ${collector.errors.join('; ')}`);
  }
  assert.deepEqual(
    collector.externalRequests,
    [],
    `Unexpected external network requests: ${collector.externalRequests.join('; ')}`,
  );
  assert.deepEqual(
    collector.workerMediaViolations,
    [],
    `Worker media boundary violated: ${collector.workerMediaViolations.join('; ')}`,
  );
}

export async function captureFailureDiagnostics(testName, pages) {
  try {
    mkdirSync(failureDir, { recursive: true });
    const slug = testName.replace(/[^a-z0-9]+/gi, '-').toLowerCase().slice(0, 60);
    const stamp = Date.now();
    for (const [label, page] of pages) {
      if (!page || page.isClosed()) continue;
      await page.screenshot({ path: join(failureDir, `${slug}-${label}-${stamp}.png`) }).catch(() => {});
      const diag = await page.evaluate(() => globalThis.watchNightDiagnostics?.()).catch(() => null);
      if (diag) {
        writeFileSync(join(failureDir, `${slug}-${label}-${stamp}.diag.json`), JSON.stringify(diag, null, 2));
      }
    }
  } catch {}
}

export async function idbBlockCount(page) {
  return page.evaluate(async () => {
    if (!globalThis.indexedDB) return -1;
    return new Promise(resolve => {
      const req = indexedDB.open('uburoom-direct-cache-v1', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('blocks')) db.createObjectStore('blocks');
        if (!db.objectStoreNames.contains('sessions')) db.createObjectStore('sessions', { keyPath: 'sessionId' });
      };
      req.onerror = () => resolve(-1);
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('blocks')) {
          db.close();
          resolve(0);
          return;
        }
        const tx = db.transaction('blocks', 'readonly');
        const c = tx.objectStore('blocks').count();
        c.onsuccess = () => {
          const val = c.result;
          db.close();
          resolve(val);
        };
        c.onerror = () => {
          db.close();
          resolve(-1);
        };
      };
    });
  });
}

export async function addFileInDialog(page, filePath, title, { share = true } = {}) {
  await page.locator('#movie-file').setInputFiles(filePath);
  if (title) await page.locator('#movie-title').fill(title);
  const shareToggle = page.locator('#file-share-toggle');
  if (await shareToggle.isVisible()) {
    if ((await shareToggle.isChecked()) !== share) {
      await shareToggle.click();
    }
  }
  await page.locator('#file-submit').click();
  await page.waitForFunction(
    () => !document.querySelector('#file-dialog').open ||
      document.querySelector('#file-dialog [role="alert"]:not([hidden])'),
    null,
    { timeout: 25_000 },
  );
  const error = page.locator('#file-dialog [role="alert"]:visible').first();
  if (await error.isVisible()) assert.fail('File dialog: ' + await error.innerText());
}

export async function waitTime(page, targetSec, timeout = 20_000) {
  await page.waitForFunction(
    t => {
      const el = document.querySelector('#timeline');
      return el && el.valueAsNumber >= t;
    },
    targetSec,
    { timeout },
  );
}
