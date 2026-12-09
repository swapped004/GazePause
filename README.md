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

It's a Manifest V3 extension built with [WXT](https://wxt.dev) and TypeScript. Face tracking
is Google's MediaPipe Face Landmarker. Frames flow through the extension like this:

```
webcam → offscreen page (MediaPipe → head pose + eye direction → "looking or not")
       → background worker → YouTube tab (state machine → pause / rewind / play)
```

Chrome extensions can't keep a camera open in the background, so the camera lives in a hidden
**offscreen page**. The background service worker passes each frame's result to the active
YouTube tab, where the **content script** decides what to do with the video.

```
src/
  entrypoints/            one folder/file per part of the extension
    offscreen/            hidden page: opens the webcam, runs MediaPipe at ~15 fps
    background.ts         service worker: starts/stops the camera, forwards results to YouTube,
                          keyboard shortcut
    youtube.content.ts    runs on youtube.com: ties the player, state machine and overlay together
    popup/                toolbar popup: on/off, camera, sliders for T and B, developer options
    camera/               camera permission page, live landmark preview, calibration
                          (calibrate.ts runs the 5-dot routine)

  shared/                 the core logic, pure TypeScript (no browser APIs), so it's unit-tested
    attention.ts          MediaPipe output → head pose + eye direction → gaze → "on screen or away",
                          with blink filtering and hysteresis so it doesn't flicker
    calibration.ts        turns the 5 calibration dots into a personal on-screen box; the two-step
                          mode also fits per-user eye gains
    gazeController.ts     the state machine: WATCHING → AWAY (countdown) → PAUSED → resume
                          with rewind; never overrides a pause you made yourself
    playback.ts           YouTube URL parsing, rewind maths, tells our pauses apart from yours
    settings.ts           T, B, D and the other options, stored in chrome.storage
    messages.ts           types for the messages passed between the parts above
    faceTracker.ts        loads MediaPipe (GPU, falls back to CPU)
    evalLog.ts            log format and cue schedule for the evaluation recorder

  youtube/                UI the content script puts on YouTube
    player.ts             finds YouTube's <video> (survives page navigation, Shorts, ads)
                          and pauses/seeks/plays it
    overlay.ts            countdown ring, "paused because you looked away" card, rewind toast
    trackingPreview.ts    optional live camera preview with the face mesh (for demos)
    debugPanel.ts         optional developer panel (player state, attention, settings)
    evalRecorder.ts       evaluation recorder: speaks cues, logs attention, downloads a JSON log

eval/                     evaluation (parameter tuning)
  analyze.ts              replays logs through the real state machine for many T / D values
  tune.mjs                command-line script: prints the sweep, picks T, B, D
  calibration.ts/.mjs     calibration comparison: applies every calibration to every test session
  results/                tuning.csv, tuning.svg (chart) and TUNING_RESULTS.md (write-up)

tests/                    Vitest unit tests for everything in shared/ and eval/
scripts/setup-mediapipe.mjs   bundles MediaPipe into public/ (extensions can't load remote code)
wxt.config.ts             manifest: permissions, keyboard shortcut, CSP for WebAssembly
```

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
in the repo, the results are in `eval/results/`.
