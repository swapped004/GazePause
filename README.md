# GazePause

A Chrome extension that pauses YouTube when you look away from the screen and rewinds a bit
when you look back. It only uses the laptop webcam, and everything runs locally: no video
leaves your machine.

## How to run it

You need **Node.js 20+** and **Google Chrome**.

```bash
git clone https://github.com/swapped004/GazePause.git
cd GazePause
npm install        # also copies MediaPipe's WASM files and downloads the face model (~4 MB)
npm run build
```

Then load it into Chrome:

1. Open `chrome://extensions` and turn on **Developer mode** (top right).
2. Click **Load unpacked** and pick the `dist/chrome-mv3` folder.
3. A camera page opens on first install. Click to allow camera access.

Using it:

1. Click the GazePause icon in the toolbar and hit **Start** to turn the camera on.
2. Click **Calibrate** (recommended, takes ~15 s): look at five dots on the screen. Tick
   *Two-step* for a more accurate version that also fits your eye movement.
3. Open any YouTube video and watch. Look away for a moment and a countdown ring appears;
   after T seconds (1.2 s by default) the video pauses. Look back and it rewinds T + B
   seconds and keeps playing.

`Alt+Shift+G` turns it on/off. If you pause the video yourself, GazePause never resumes it
behind your back. The popup has sliders for T and B, and a **Developer** section with a debug
panel, a live camera preview on YouTube, and the evaluation recorder.

Other commands:

| Command | What it does |
|---|---|
| `npm run dev` | Opens a separate Chrome window with the extension, reloads on every change |
| `npm test` | Unit tests (Vitest) |
| `npm run compile` | Type-check |
| `node eval/tune.mjs` | Parameter tuning from recorded logs (needs Node 23.6+, see below) |
| `node eval/calibration.mjs` | One-step vs two-step calibration comparison from calibration-test logs |

## How the code is organised

It's a Manifest V3 Chrome extension written in TypeScript and built with [WXT](https://wxt.dev).
Face tracking uses Google's MediaPipe Face Landmarker.

### The big picture

Each camera frame passes through three parts of the extension:

```
webcam ──► offscreen page ──► background worker ──► YouTube tab
           "is the viewer      forwards the          state machine decides:
            looking?"           result                pause / rewind / play
```

1. **Offscreen page:** a hidden page that keeps the webcam open. Chrome doesn't let
   extensions use the camera in the background, so this page exists for that. It runs
   MediaPipe on every frame and works out whether you're looking at the screen.
2. **Background worker:** turns the camera on and off and passes each result to the
   YouTube tab.
3. **Content script:** runs inside the YouTube page and controls the video.

### Top-level folders

| Folder | What's inside |
|---|---|
| [`src/entrypoints/`](src/entrypoints) | The parts of the extension Chrome loads: popup, background, offscreen page, YouTube script, camera page |
| [`src/shared/`](src/shared) | The core logic (gaze, calibration, state machine). Plain TypeScript with no browser APIs, so it's unit-tested |
| [`src/youtube/`](src/youtube) | Everything drawn on or done to the YouTube page |
| [`eval/`](eval) | Scripts that analyse recorded logs for the evaluation, plus the results |
| [`tests/`](tests) | Vitest unit tests |
| [`scripts/`](scripts) | Setup script that bundles MediaPipe into `public/` (extensions can't load remote code) |

### `src/entrypoints/`: the parts Chrome loads

| File | Role |
|---|---|
| `offscreen/` | Hidden page: opens the webcam and runs MediaPipe at about 15 fps |
| `background.ts` | Service worker: starts and stops the camera, forwards results to YouTube, handles the keyboard shortcut |
| `youtube.content.ts` | Runs on youtube.com and connects the player, state machine and overlay |
| `popup/` | Toolbar popup: on/off switch, camera, sliders for T and B, developer options |
| `camera/` | Camera permission page, live face preview, and calibration (`calibrate.ts` runs the 5-dot routine) |

### `src/shared/`: the core logic

| File | Role |
|---|---|
| `attention.ts` | MediaPipe output → head pose + eye direction → gaze → "on screen" or "away", with blink filtering and hysteresis |
| `calibration.ts` | Turns the 5 calibration dots into your personal screen box. Two-step mode also fits your eye gain |
| `gazeController.ts` | The state machine: WATCHING → AWAY (countdown) → PAUSED → RESUMING → rewind and play |
| `playback.ts` | YouTube URL parsing, rewind maths, telling GazePause's pauses apart from yours |
| `settings.ts` | T, B, D and other options, stored in `chrome.storage` |
| `messages.ts` | Types for the messages passed between the parts |
| `faceTracker.ts` | Loads MediaPipe (GPU, with a CPU fallback) |
| `evalLog.ts` | Log format and spoken-cue schedules for the evaluation recorder |

### `src/youtube/`: on the YouTube page

| File | Role |
|---|---|
| `player.ts` | Finds YouTube's `<video>` element (also across navigation, Shorts and ads) and pauses, seeks or plays it |
| `overlay.ts` | Countdown ring, "paused because you looked away" card, rewind message |
| `trackingPreview.ts` | Optional live camera preview with the face mesh (for demos) |
| `debugPanel.ts` | Optional developer panel showing player state, attention and settings |
| `evalRecorder.ts` | Evaluation recorder: speaks cues, logs attention, downloads a JSON log |

### `eval/`: evaluation

| File | Role |
|---|---|
| `analyze.ts` | Replays logs through the real state machine for many values of T and D |
| `tune.mjs` | Command-line script: prints the sweep and picks T, B and D |
| `calibration.ts` / `calibration.mjs` | Calibration comparison: applies each calibration to each test session |
| `results/` | Outputs: CSV files, charts, and the write-ups `TUNING_RESULTS.md` and `CALIBRATION_RESULTS.md` |

### Where to look for…

| If you want to change… | Look at |
|---|---|
| When a look counts as "away" | `src/shared/attention.ts` |
| The calibration routine | `src/entrypoints/camera/calibrate.ts` and `src/shared/calibration.ts` |
| When the video pauses, rewinds or resumes | `src/shared/gazeController.ts` |
| What the viewer sees on YouTube | `src/youtube/overlay.ts` |
| Default values of T, B and D | `src/shared/settings.ts` |
| Permissions and the keyboard shortcut | `wxt.config.ts` |

### Parameters

| | Default | Meaning |
|---|---|---|
| **T** | 1.2 s | how long you have to look away before it pauses (shorter glances are ignored) |
| **B** | 0.5 s | extra rewind on top of T, so you don't miss anything |
| **D** | 0.3 s | how long you have to look back before it resumes |

### Evaluation

To redo the parameter tuning: turn on **Evaluation recorder** in the popup's Developer section, record
a scripted session (follow the spoken cues) and a free one on YouTube, put the downloaded
`gazepause-*.json` files in `eval/logs/`, and run `node eval/tune.mjs`. For the calibration
comparison, record a **Calibration test** with each calibration and run `node eval/calibration.mjs`. The raw logs aren't
in the repo; the results are in `eval/results/`.
