# watchnight

Anyone with a valid room code or link can join, see the participants and queue, and use the controls allowed by the room. Share the code only with people you want in the room. An unknown or expired code returns you to the lobby.

Sign in with Plex to start a room or watch. Each viewer needs access to the title through their own Plex account. Joining without signing in won't delay playback for others.

## Regression tests

Use Node.js 22.22 or newer with FFmpeg on PATH (including libx264 and AAC).

```sh
git submodule update --init --recursive
npm ci
npx playwright-core install chromium firefox
npm test
```

The tests stage the pinned uburoom assets, run a temporary local Worker, and play a generated clip in both browsers. Plex requests are intercepted. No account or media library is required.

