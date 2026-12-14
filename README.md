# WatchNight

WatchNight is a lightweight Cloudflare Workers companion to [uburoom](https://github.com/radbot44/uburoom) for watching Plex together in the browser. Video streams directly from each viewer's Plex server to their browser—never through WatchNight.

## Setup and local development

Use Node.js 22.22 or newer.

```sh
git clone --recursive <repo-url>
# or, inside an existing clone:
git submodule update --init --recursive

npm ci
npm run dev
```

`npm run dev` stages the pinned `upstream/uburoom` web and shared assets into `dist/public`, verifies staged imports, worker/vendor paths, and third-party notices, and starts a local Wrangler Worker.

Useful scripts:
- `npm run stage` — stage `dist/public` and run asset/notice verification.
- `npm run dev` — stage assets and start `wrangler dev`.
- `npm test` — stage assets and run the local Worker and Durable Object tests.
- `npm run deploy` — stage assets and deploy with Wrangler (requires Cloudflare auth).

## Rooms, privacy, and expiry

- **Code-only room entry:** Anyone with a valid room code or invite link (`/r/<code>`) can join the room, see the participant list and queue, and use the controls allowed by the room's host setting. Share codes only with people you want in the room.
- **Per-viewer Plex access:** Sign in with Plex to create a room or watch video. Each viewer resolves and plays titles using their own Plex account (from a shared server or their own matching copy). Guests who open an invite without signing in can still view the room and won't delay playback for signed-in viewers.
- **No media proxying:** Plex tokens stay in the browser (`localStorage`), and media/metadata requests go directly from the browser to Plex. Queue items stored in the room Durable Object contain only shared title identity and display metadata.
- **Expiry:** Rooms are reserved via `POST /api/rooms`. Empty rooms expire automatically after 6 hours (`EMPTY_TTL_MS`) via a Durable Object alarm, deleting all stored room, queue, and history state. Unknown or expired room links return to the lobby.

## Feature boundary with uburoom

WatchNight pins `upstream/uburoom` as a Git submodule and reuses its portable modules rather than reimplementing sync or playback:

- **Shared from `upstream/uburoom`:**
  - Server-authoritative room sync engine, clock, readiness gate, and policy (`shared/sync/`)
  - Portable queue/history restore and ending state rules (`shared/queue-rules.mjs`)
  - Browser player, UbuPlayer/WebCodecs/libav/subtitle stack, and shared watch UI modules and styles (`web/`, staged into `dist/public/`)
- **Owned by WatchNight:**
  - Cloudflare Worker router and Durable Object room host (`src/worker.mjs`, `src/room-do.mjs`, `src/queue.mjs`)
  - Lightweight signed-out lobby entry point (`web/boot.js`) that defers loading the watch app until sign-in, authenticated restore, or room entry
  - Direct-from-browser Plex authentication, server discovery, and title matching (`web/plex.js`, `web/player.js`, `web/app.js`, `web/room.js`)
  - Asset staging and verification (`scripts/stage-assets.mjs`)

## Page startup

`web/startup.js` owns the shared page coordinator for both the public entry point and the watch app. On a signed-in reload, `boot.js` starts Plex discovery alongside the app import and passes the pending read to `startWatch`. Media uses that same startup region through catalog rendering. The signed-out lobby only needs its invite preview. A room starts independently of Plex and publishes its first snapshot before the queue finishes loading.

Use the [shared startup contract](upstream/uburoom/docs/development.md#first-paint-and-startup) for new panels. Keep provider calls and credentials in the browser.

## Updating the uburoom pin

1. Advance the `upstream/uburoom` submodule to the target commit (ensure that commit is pushed to the `uburoom` remote before pushing any WatchNight commit that pins it, or fresh recursive clones will not be able to fetch it).
2. Run `npm run stage` to copy staged assets, sync the `hls.js` version in `dist/public/vendor/THIRD_PARTY_NOTICES.txt` with `node_modules/hls.js/package.json`, and verify every staged ES import, worker/worklet path, and vendor asset.
3. Run `npm test` to verify staged assets and Worker/Durable Object behavior.

## Regression tests

Requires Node.js 22.22+.

```sh
git submodule update --init --recursive
npm ci
npm test
```

`npm test` stages and verifies `dist/public` and runs local Worker and Durable Object tests (concurrent advances, reconnects, failed saves, restart persistence, bulk queue limits, and shared history/ending rules). No live Plex account, media library, or Cloudflare credentials are required.
