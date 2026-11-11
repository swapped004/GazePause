# GazePause

Implicit attention tracking for automatic video playback control. A Chrome extension that
pauses YouTube when you look away from the screen and rewinds a little when you look back.

> Status: **M0 (scaffold)**. Settings, popup and the YouTube content script work; camera and
> gaze tracking come in later milestones.

## Setup

Requires Node.js 20+.

```bash
npm install
```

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
src/entrypoints/popup/        settings popup
src/shared/                   settings + message types (shared by all parts)
tests/                        unit tests
```
