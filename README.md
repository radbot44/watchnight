# WatchNight

WatchNight is a lightweight Cloudflare Workers companion to [uburoom](https://github.com/radbot44/uburoom) for watching together in the browser. Play your own file, connect directly to a viewer sharing a file, or stream from Plex. The room service coordinates playback without carrying the video.

## Watch a file together

1. Drop a video onto the homepage or choose **Watch a video file** (**Watch a file together** when signed in) and select a video. Keep the suggested guest name, shuffle it, or type your own. Check the title your friends will see. **Share this video with the room** is on by default and remembered for this session. Choose **Create & share** or turn sharing off and choose **Create room**. Dropping a file alone never creates a room or shares the video.
2. On a phone, tap **Share invite** where supported or **Copy link**. The Room `⋯` menu also has a QR code. On desktop, choose **Copy invite link** or open the adjacent menu. Once someone joins, these options are under **Invite**.
3. Friends opening a shared invite can keep the suggested name and choose **Join & watch** to start buffering. To play a local copy, choose **Use my own copy** (or **Choose my video file** when nobody is sharing), select the file and confirm with **Join & watch**.
4. Check the ready count and press **Play**. By default anyone in the room can play, pause, or seek. The room leader can change **Everyone can control** from the Room `⋯` menu.

No account is needed. File playback requires WebCodecs, OffscreenCanvas and a supported video codec. Direct sharing also needs WebRTC. Without WebRTC you can still use your own copy. If your browser lacks file playback support, you can join the room as a guest.

When playing separate local copies, use the same cut. WatchNight warns when runtimes differ by more than 30 seconds, though matching runtimes do not guarantee matching edits. Refreshing requires picking the file again because file selections stay in memory only.

In a file room, drop a video anywhere on the page or choose **Add file** in Queue, even after a title ends. Check the title and sharing preference, then confirm to add it. Playback continues while you decide. Turning sharing off keeps that file private on your device. Viewers who opted into receiving shared files automatically preload upcoming shared titles one at a time once the current title is sufficiently buffered (toggle **Preload upcoming files** in **Transfers**).

File playback uses the pinned uburoom queue, history, and Auto-play controls. WatchNight shares the title and runtime for each entry and associates local copies and caches with its room-scoped ID. Plex titles still require individual Plex access.

Select **up next** in the Queue header to jump to the next video without playing it. Choose **Undo** or press **Ctrl+Z** (**⌘Z** on Mac) within five seconds to reverse your latest queue edit, before anyone changes the queue. You can undo additions, moves, shuffles, removals and clearing the queue or history. Restoring a removed current video leaves it paused. Sharing stays off until you choose to share it again. In Media, choose **Now playing** to return to the player or select a queue position to jump to that copy. Hover over or tap the finish time to see how much playback is left and how many videos it includes. Press `?` for keyboard shortcuts.

## Changing playback during a watch

The playback source shows **Local file** for your own copy, **Direct from viewer** while receiving a shared file, and **Cached copy** when your browser holds the entire verified file. All three play at Original quality.

When only the host can control playback, “Host controls playback” appears beside the ready or viewer count in the player. **?** hides shared playback shortcuts. You can still join playback locally, adjust volume and change captions.

Press **P** or select **Picture-in-Picture** to float the video. On narrow screens, look in **Player settings**. Browsers with Document Picture-in-Picture keep the controls and captions in the floating window. Press **P** again or choose **Return video** on the room page to bring it back. Browsers with only native video Picture-in-Picture can float compatible video streams without the room controls.

If Plex cannot play the room’s title, you stay in the room as a spectator. **Retry Plex** checks your servers and looks for the title again. While the player is unavailable, use **Pause room** or **Play room** to change playback for everyone if the host allows it.

When you change Plex quality or a transcoded audio track, your current stream continues while the new one loads and catches up to the room. The player shows progress and any failure in fullscreen and in settings. You can retry the same option. Your friend keeps their own playback settings. Preparing a change can briefly require two streams from your Plex server. WatchNight retries temporary failures when releasing the old stream.

You can change the volume or speaker layout during a stream switch. The incoming player stays muted until it takes over.

In **Automatic** mode, WatchNight checks embedded tracks against the file you are playing and loads supported external subtitles directly from your Plex server. With **Burn-in**, Plex must confirm the requested track before the new stream takes over. If the selection fails, your previous captions stay selected. The room service receives neither your subtitle data nor your Plex token.

When you seek together, the room waits for both players to be ready and allows time for the start command to reach everyone. If someone is still loading after 10 seconds, follow the prompt in the player.

If a room connection drops briefly, an active file transfer can wait up to five seconds for an authorized source to reconnect. Your browser checks its playback position before reporting Ready again. If the leader leaves during playback, an eligible replacement can keep the room playing. A paused room stays paused.

## Private room-scoped file sharing

- **Single-step consent:** Enabling **Share this video with the room** when creating a room or adding a file authorizes room members to download and share verified pieces of that file with each other. Choosing **Join & watch** on a shared invite without picking your own copy opts you into receiving shared files. The **Help send the video to others** switch (off by default, remembers your choice on this device) lets you choose whether to contribute upload bandwidth while watching. Existing viewers are never opted in silently, receive-only viewers never upload, and unconsented or independently opened local files are never shared.
- **Verified piece integrity & room-scoped authority:** Each original share generates an ephemeral, non-extractable Web Crypto ECDSA P-256 keypair (`originKey`) published in the room's server-authoritative share descriptor. Files are divided into 256 KiB pieces matching the cache block size and grouped into 32-piece (8 MiB) hash pages signed by `originKey`. Every piece hash is room- and offset-scoped (`SHA-256("uburoom-piece-v1:" + shareId + ":" + pieceIndex + ":" || bytes)`), avoiding global file fingerprints outside the room and preventing cross-room or piece-swap replay. Pages are hashed progressively on demand (with bounded lookahead) so multi-gigabyte movies start playing immediately. Receivers verify signed hash pages against the room's `originKey` and verify every piece's SHA-256 before caching or advertising it; corrupted pieces are discarded, re-requested from healthy peers, and offending peers are banned after two strikes.
- **Swarm survival & temporary caching:** Verified 256 KiB pieces live in bounded memory and origin-private temporary browser storage (IndexedDB—never saved to your Downloads folder), tracked by exact unique bytes. Evicted pieces immediately broadcast `dont-have` updates so peers never request evicted data. Playback demand and seeks preempt background work, deterministic contributor striding reduces duplicate original-sender uploads, and **Watch again** replays from cache. If the original sender disconnects unexpectedly, the room's verified share grant stays active while remaining authorized viewers are present so peers can finish downloading any collectively available pieces (or truthfully report **Waiting for missing pieces…** while retaining cached data). Note the realistic limitation that data already delivered to a participant cannot be guaranteed to be erased from a device controlled by that participant.
- **Contextual controls & revocation:** Open **Transfers** below the viewer list to control receiving, helping share, preloading and the upload limit. Manage per-file options from Now Playing or Queue (**Stop sharing**, **Share file**, **Disconnect**, **Retry connection**, **Use my own copy**, **Clear cached copy**). **Stop sharing** revokes the grant across the entire room immediately; leaving or being kicked closes peer connections and purges temporary cached data.
- **Privacy & direct-only network model:** All movie bytes travel strictly browser-to-browser over encrypted, multiplexed WebRTC DataChannels (bounded peer degree, deterministic glare-free signaling) between currently authorized members of the same room. There are no public torrents, `.torrent`/magnet imports, public trackers, DHT, external peer discovery, TURN relays, background seeding after leaving, or media bytes through Cloudflare Workers/Durable Objects. `wrangler.jsonc` configures optional direct-only STUN discovery (`DIRECT_STUN_URLS: "stun:stun.cloudflare.com:3478"`) to help traverse common NATs while strictly rejecting `turn:`/`turns:` URLs and `relay` ICE candidates; set `DIRECT_STUN_URLS` to empty to run strictly host-only. Direct peer connections can reveal IP addresses between connected peers. Sanitized connection diagnostics (with raw IPs, SDP, and internal IDs redacted) are available under **Player settings → Media information → Connection details**.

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
- `npm test` — stage assets and run the fast local Worker, Durable Object, and coordinator tests.
- `npm run test:browser` — stage assets and run the Playwright Chromium & Firefox browser integration suite (`WATCHNIGHT_TEST_VIDEO` and optional `WATCHNIGHT_TEST_VIDEO_LARGE` configure media fixtures).
- `npm run deploy` — stage assets and deploy with Wrangler (requires Cloudflare auth).

## Rooms, privacy, and expiry

- **Code-only room entry:** Anyone with a valid room code or invite link (`/r/<code>`) can join the room, see the participant list and queue, and use the controls allowed by the room's host setting. Share codes only with people you want in the room.
- **Per-viewer Plex access:** Sign in with Plex to browse and play Plex titles. Each viewer resolves titles using their own Plex account (from a shared server or their own matching copy). **Join without watching** lets guests view the room without delaying playback. They can sign in from the player to watch in the same room.
- **No media proxying:** Plex tokens stay in the browser (`localStorage`), and media/metadata requests go directly from the browser to Plex. The servers and connections that worked last time are kept there too, so Media opens without waiting for discovery. Signing out removes them. Queue items stored in the room Durable Object contain only shared title identity and display metadata.
- **Rejoin** opens the usual invite link, even after you choose **Leave room**. The lobby shows the current title and how many people are connected. If the title changes while you’re on that page, the row also shows what you left. The previous title stays in memory on that page. Only the code and expiry time are saved for the shortcut, for up to six hours after joining or leaving. Use × to forget the room. Signing out, being removed or an expired room clears the shortcut too. Temporary connection failures keep it available. Pick your local file again if needed.
- **Expiry:** Rooms are reserved via `POST /api/rooms`. Empty rooms expire automatically after 6 hours (`EMPTY_TTL_MS`) via a Durable Object alarm, deleting all stored room, queue, and history state. Unknown or expired room links return to the lobby. If a guest invite lookup times out or the connection fails, **Try again** checks the same link.

## Feature boundary with uburoom

WatchNight pins `upstream/uburoom` as a Git submodule and reuses its portable modules rather than reimplementing sync or playback:

- **Shared from `upstream/uburoom`:**
  - Server-authoritative room sync engine, clock, readiness gate, and policy (`shared/sync/`)
  - Portable queue/history restore and ending state rules (`shared/queue-rules.mjs`)
  - Browser player, UbuPlayer/WebCodecs/libav/subtitle stack, and shared watch UI modules and styles including menus, transfer rates, file actions, upload settings and codec errors (`web/`, staged into `dist/public/`)
  - Direct WebRTC multi-file transport, optional direct-only STUN validation, diagnostics, progressive piece integrity, private swarm scheduler, and bounded temporary block cache (`shared/direct-file.mjs`, `shared/direct-cache.mjs`, `shared/direct-diagnostics.mjs`, `shared/direct-integrity.mjs`, `shared/direct-swarm.mjs`). The self-hosted app does not enable these by default.
- **Owned by WatchNight:**
  - Cloudflare Worker router and Durable Object room host (`src/worker.mjs`, `src/room-do.mjs`, `src/queue.mjs`)
  - Guest consent prompts, room integration and room-scoped signaling (`web/direct.js`, `web/room.js`, `src/room-do.mjs`)
  - Lightweight signed-out lobby entry point (`web/boot.js`) that defers loading the watch app until sign-in, authenticated restore, or guest setup
  - Direct-from-browser Plex authentication, server discovery, and title matching (`web/plex.js`, `web/player.js`, `web/app.js`, `web/room.js`)
  - Asset staging and verification (`scripts/stage-assets.mjs`)

## Page startup

`web/startup.js` owns the shared page coordinator for both the public entry point and the watch app. On a signed-in reload, `boot.js` starts Plex discovery alongside the app import and passes the pending read to `startWatch`. Media uses that same startup region through catalog rendering. The lobby uses the public room preview for invites and the Rejoin row. The shortcut refreshes in the background once a minute while the lobby is visible and when you return to the tab. A room starts independently of Plex and publishes its first snapshot before the queue finishes loading.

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
# Optional Chromium + Firefox Playwright integration suite:
WATCHNIGHT_TEST_VIDEO=/path/to/sample.mp4 npm run test:browser
```

Set `WATCHNIGHT_CHROMIUM_CHANNEL=chrome` to run the Chromium cases in installed Google Chrome. The suite also runs Firefox. Both browsers check file room creation and the audio settings during playback.

The two-viewer Plex tests use FFmpeg on `PATH` with libx264 and AAC to generate a short movie and HLS streams in a temporary directory. They intercept discovery and media requests locally and need no Plex account or private media. They check continued playback during quality and audio changes, visible failures and retries, cleanup of retired sessions, and alignment when returning to Original. If FFmpeg is missing, only the Plex cases skip. To run these cases alone, run `npm run stage` followed by `node --test --test-name-pattern=" Plex " tests/browser/swarm.browser.test.mjs`.

`npm test` stages and verifies `dist/public` and runs fast local Worker, Durable Object, room-scoped swarm authorization, retry-guard, and STUN/relay rejection tests without needing a Plex account, media files, or Cloudflare credentials.

`npm run test:browser` runs the permanent Playwright integration suite in `tests/browser/swarm.browser.test.mjs` against an isolated local Worker (`DIRECT_STUN_URLS` empty by default, plus a local RFC 5389 loopback UDP STUN fixture in `tests/helpers/local-stun.mjs`). It verifies guest workflows, upload consent, multi-peer swarm savings, origin departure survival, per-file disconnect/cache clear, retry exhaustion, Chromium ↔ Firefox interoperability, zero media traffic through the Worker, and zero external requests. Failure screenshots and diagnostics are captured under `tests/browser/.failures/`.
