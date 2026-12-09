import type { AttentionUpdate } from '@/shared/messages';
import type { Settings } from '@/shared/settings';
import { attentionConfigFor, type Calibration } from '@/shared/calibration';
import {
  logFileName,
  makeCalibrationTestSchedule,
  makeSchedule,
  scheduleLength,
  seededRandom,
  type EvalFrame,
  type EvalLog,
  type LoggedCue,
  type PlannedCue,
  type SessionKind,
} from '@/shared/evalLog';

/** No attention update for this long while recording = warn that the camera isn't sending data. */
const NO_DATA_MS = 1000;
const LOOP_MS = 50;

const INSTRUCTIONS: Record<Exclude<PlannedCue['kind'], 'target'>, string> = {
  glance: 'Glance at your phone and straight back',
  away: 'Look at your phone until you hear “back”',
  corner: 'Look at that screen corner until “back”',
};

function instruction(cue: PlannedCue): string {
  if (cue.kind !== 'target') return INSTRUCTIONS[cue.kind];
  if (cue.style === 'eyes') return `Head still, eyes only: ${cue.target}`;
  if (cue.style === 'head') return `Turn your head to face: ${cue.target}`;
  return `Look naturally: ${cue.target}`;
}

const START_SPEECH: Record<SessionKind, string> = {
  scripted: 'Starting. Watch the video.',
  free: 'Recording. Watch normally.',
  calibration: 'Starting. Look at the centre of the video.',
};

const r3 = (v: number) => Math.round(v * 1000) / 1000;

/**
 * Evaluation recorder (M6), shown on YouTube while "Evaluation recorder" is on in the popup.
 *
 *  - Scripted session (~5 min): speaks 24 cues ("glance", "look away" … "back", "top left" …
 *    "back") on a random schedule and logs every attention update next to the cue times.
 *  - Free session: no cues, just watch normally; stop it yourself.
 *  - Calibration test (~2 min): speaks 20 targets on and just off the screen ("eyes, top left",
 *    "head, bottom", "keyboard" … "back"), with whatever calibration is active.
 *
 * When a session ends the log is downloaded as JSON; put it in eval/logs/ and run
 * `node eval/tune.mjs` (scripted/free) or `node eval/calibration.mjs` (calibration test).
 * Nothing is sent anywhere.
 */
export function createEvalRecorder() {
  const host = document.createElement('div');
  host.id = 'gazepause-eval';
  const shadow = host.attachShadow({ mode: 'closed' });
  shadow.innerHTML = `
    <style>
      .panel {
        position: fixed; top: 72px; left: 16px; z-index: 2147483647; width: 300px;
        font: 13px/1.45 system-ui, sans-serif; color: #fff;
        background: rgba(20, 20, 20, 0.92); border-radius: 12px; padding: 12px 14px;
        box-shadow: 0 2px 12px rgba(0, 0, 0, 0.35);
      }
      .title { font-weight: 700; margin-bottom: 6px; }
      .now { font-size: 16px; font-weight: 600; margin: 6px 0; min-height: 22px; }
      .meta { color: #aaa; font-size: 12px; }
      .warn { color: #ff8a80; font-size: 12px; }
      .help { color: #ccc; font-size: 12px; margin: 0 0 8px; padding-left: 16px; }
      .help li { margin: 2px 0; }
      .row { display: flex; gap: 6px; margin-top: 8px; flex-wrap: wrap; }
      button {
        font: inherit; font-size: 12px; border: 0; border-radius: 6px; padding: 5px 10px;
        background: #3c4043; color: #fff; cursor: pointer;
      }
      button.primary { background: #1a73e8; }
      button:disabled { opacity: 0.4; cursor: default; }
      [hidden] { display: none !important; }
    </style>
    <div class="panel">
      <div class="title">GazePause · evaluation recorder</div>
      <ul class="help" id="help">
        <li>Play a long video, sit as usual, turn the sound on.</li>
        <li><b>Scripted</b> (~5 min): follow the spoken cues. “glance” = quick look at the phone
          and back; “look away” = phone until “back”; “top left” etc. = that screen corner until “back”.</li>
        <li><b>Free</b>: just watch normally (lean, sip, shift), then press Stop.</li>
        <li><b>Calibration test</b> (~2 min, uses the active calibration): “eyes, top left” = keep
          your head still and move only your eyes; “head, top left” = turn your head to face it;
          “keyboard”, “left of the screen” etc. = look just past the screen. “back” = video centre.</li>
      </ul>
      <div class="now" id="now"></div>
      <div class="meta" id="meta"></div>
      <div class="warn" id="warn" hidden>No camera data. Is the camera on and this tab active?</div>
      <div class="row">
        <button class="primary" id="scripted">Scripted session</button>
        <button id="free">Free session</button>
        <button id="caltest">Calibration test</button>
        <button id="stop" disabled>Stop &amp; save</button>
      </div>
    </div>
  `;
  document.documentElement.appendChild(host);
  const el = (id: string) => shadow.getElementById(id)!;
  const btn = (id: string) => el(id) as HTMLButtonElement;

  let settings: Settings | null = null;
  let calibration: Calibration | null = null;

  // ---- current session ----
  let kind: SessionKind | null = null;
  let t0 = 0;
  let plan: PlannedCue[] = [];
  let logged: LoggedCue[] = [];
  let frames: EvalFrame[] = [];
  let nextCue = 0;
  /** Cue waiting for its "back" (away/corner). */
  let pendingBack: LoggedCue | null = null;
  let lastFrameAt = -Infinity;
  let createdAt = '';
  let loop: number | undefined;

  function speak(text: string, onStart?: (t: number) => void) {
    const u = new SpeechSynthesisUtterance(text);
    u.rate = 1.1;
    let started = false;
    const mark = () => {
      if (!started) onStart?.(performance.now());
      started = true;
    };
    u.onstart = mark;
    speechSynthesis.speak(u);
    // If speech is slow to start (or onstart never fires), don't lose the time completely.
    setTimeout(mark, 400);
  }

  function start(k: SessionKind) {
    if (kind) return;
    kind = k;
    t0 = performance.now();
    createdAt = new Date().toISOString();
    const rand = seededRandom(Date.now());
    plan = k === 'scripted' ? makeSchedule(rand) : k === 'calibration' ? makeCalibrationTestSchedule(rand) : [];
    logged = [];
    frames = [];
    nextCue = 0;
    pendingBack = null;
    lastFrameAt = -Infinity;
    speechSynthesis.cancel();
    speak(START_SPEECH[k]);
    loop = window.setInterval(step, LOOP_MS);
    render();
  }

  /** Fires due cues and "back"s, ends the scripted session on time, updates the panel. */
  function step() {
    if (!kind) return;
    const now = performance.now();
    const elapsed = now - t0;

    if (pendingBack?.holdMs !== undefined && pendingBack.backAt === undefined) {
      const cue = pendingBack;
      if (now >= cue.cueAt + cue.holdMs!) {
        cue.backAt = now; // replaced by the speech start time below
        speak('back', (t) => (cue.backAt = t));
        pendingBack = null;
      }
    }

    const due = plan[nextCue];
    if (due && elapsed >= due.at && !pendingBack) {
      const cue: LoggedCue = { ...due, cueAt: now };
      logged.push(cue);
      speak(due.say, (t) => (cue.cueAt = t));
      if (due.holdMs !== undefined) pendingBack = cue;
      nextCue++;
    }

    if (kind !== 'free' && elapsed >= scheduleLength(plan) && !pendingBack) {
      finish(true);
      return;
    }
    render();
  }

  function finish(complete: boolean) {
    if (!kind || !settings) return;
    window.clearInterval(loop);
    const log: EvalLog = {
      version: 1,
      kind,
      createdAt,
      startedAt: t0,
      endedAt: performance.now(),
      complete,
      settings: {
        lookAwayThreshold: settings.lookAwayThreshold,
        rewindBuffer: settings.rewindBuffer,
        resumeDelay: settings.resumeDelay,
      },
      calibration,
      attentionConfig: attentionConfigFor(calibration),
      cues: logged,
      frames,
    };
    kind = null;
    speechSynthesis.cancel();
    speak('Done.');
    download(log);
    el('now').textContent = `Saved ${frames.length} frames${complete ? '' : ' (stopped early)'}.`;
    render();
  }

  function download(log: EvalLog) {
    const url = URL.createObjectURL(new Blob([JSON.stringify(log)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = logFileName(log);
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  function render() {
    const recording = kind !== null;
    btn('scripted').disabled = recording;
    btn('free').disabled = recording;
    btn('caltest').disabled = recording;
    btn('stop').disabled = !recording;
    el('help').hidden = recording;
    el('warn').hidden = !recording || performance.now() - lastFrameAt < NO_DATA_MS;
    if (!recording) return;

    const elapsed = (performance.now() - t0) / 1000;
    if (kind === 'free') {
      el('now').textContent = 'Watch normally';
      el('meta').textContent = `Free session · ${fmt(elapsed)} · ${frames.length} frames`;
      return;
    }
    const current = pendingBack ?? logged[logged.length - 1];
    const active =
      current && (pendingBack || performance.now() - current.cueAt < 2500)
        ? instruction(current)
        : kind === 'calibration'
          ? 'Look at the centre of the video'
          : 'Watch the video';
    el('now').textContent = active;
    const left = Math.max(0, scheduleLength(plan) / 1000 - elapsed);
    el('meta').textContent = `Cue ${logged.length}/${plan.length} · ${fmt(left)} left · ${frames.length} frames`;
  }

  btn('scripted').addEventListener('click', () => start('scripted'));
  btn('free').addEventListener('click', () => start('free'));
  btn('caltest').addEventListener('click', () => start('calibration'));
  btn('stop').addEventListener('click', () => finish(kind === 'free'));

  return {
    /** Every attention update from the tracker (call for all of them; ignored when not recording). */
    attention(u: AttentionUpdate) {
      if (!kind) return;
      const now = performance.now();
      lastFrameAt = now;
      const f = u.features;
      frames.push({
        t: r3(now),
        attending: u.attending,
        onScreen: u.onScreen,
        reason: u.reason,
        faceFound: u.faceFound,
        f: u.faceFound ? [f.headYaw, f.headPitch, f.headRoll, f.eyeX, f.eyeY, f.eyeClosed].map(r3) : undefined,
      });
    },
    setContext(s: Settings, cal: Calibration | null) {
      settings = s;
      calibration = cal;
    },
    setVisible(visible: boolean) {
      if (!visible && kind) finish(kind === 'free');
      host.style.display = visible ? '' : 'none';
    },
    remove() {
      if (kind) finish(kind === 'free');
      host.remove();
    },
  };
}

function fmt(seconds: number): string {
  const s = Math.round(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
