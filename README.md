# GazePause

Implicit attention tracking for automatic video playback control. A Chrome extension that
pauses YouTube when you look away from the screen and rewinds a little when you look back.

> Status: **M5 (settings & calibration)**. Look away for T seconds → countdown on the player →
> pause. Look back → rewinds T + B seconds and resumes. Start the camera from the popup first.
> Calibrate once on the camera page (popup → Calibrate). Turn on/off with Alt+Shift+G.

## Setup

Requires Node.js 20+.

```bash
npm install
```
This also runs `scripts/setup-mediapipe.mjs`, which copies MediaPipe's WASM files into
`public/mediapipe/` and downloads the face model (~4 MB). Re-run with `npm run setup:mediapipe`.

## Run

**Option A, dev mode (auto-reload):**
```bash
npm run dev
```
This opens a fresh Chrome window with the extension loaded and reloads it on every code change.

**Option B, load into your own Chrome:**
```bash
npm run build
```
Then in Chrome open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**
and pick the `dist/chrome-mv3` folder. After rebuilding, click the reload icon on the
extension card and refresh the YouTube tab.

## Other scripts

| Command | What it does |
|---|---|
| `npm test` | Unit tests (Vitest) |
| `npm run compile` | Type-check with TypeScript |
| `npm run zip` | Package the extension as a zip |

## Layout

```
wxt.config.ts                 manifest settings
src/entrypoints/background.ts service worker
src/entrypoints/youtube.content.ts  runs on youtube.com
src/entrypoints/popup/        settings popup + camera start/stop
src/entrypoints/offscreen/    hidden page: webcam + MediaPipe face tracking
src/entrypoints/camera/       camera permission + live landmark preview
src/youtube/                  player control + debug panel used by the content script
src/shared/                   settings, message types, MediaPipe loader, playback helpers,
                              attention.ts (looking at screen or not, pure logic)
scripts/setup-mediapipe.mjs   bundles MediaPipe files into public/
tests/                        unit tests
```
