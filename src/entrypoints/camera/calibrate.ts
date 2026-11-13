import { rawGaze, type AttentionConfig } from '@/shared/attention';
import {
  CALIBRATION_RULES,
  CALIBRATION_TARGETS,
  computeCalibration,
  type CalibrationOutcome,
  type CalibrationSamples,
  type GazeSample,
} from '@/shared/calibration';
import type { FaceFrame } from '@/shared/messages';

/**
 * The fullscreen dot routine (M5). Shows an intro, then one dot at a time (centre, then the four
 * corners). For each dot it waits SETTLE_MS for the eyes to get there, then collects raw gaze
 * samples from the tracker until the ring is full. The maths is in shared/calibration.ts.
 */

/** Time to move the eyes to a new dot before samples count. */
const SETTLE_MS = 900;
/** Time spent collecting at each dot. */
const COLLECT_MS = 1500;
/** If the face is lost, keep trying this long before giving up on a dot. */
const MAX_COLLECT_MS = 4500;

export type RunResult = CalibrationOutcome | { ok: false; cancelled: true; error: string };

const CANCELLED: RunResult = { ok: false, cancelled: true, error: 'Calibration cancelled.' };

export class CalibrationRun {
  private collecting: GazeSample[] | null = null;
  private faceVisible = false;
  private cancelled = false;
  private wake: (() => void) | null = null;
  private readonly dot: HTMLElement;
  private readonly msg: HTMLElement;
  private readonly intro: HTMLElement;
  private readonly beginBtn: HTMLButtonElement;

  constructor(
    private readonly stage: HTMLElement,
    private readonly cfg: AttentionConfig,
  ) {
    const q = <T extends HTMLElement>(sel: string) => stage.querySelector(sel) as T;
    this.dot = q('.calib-dot');
    this.msg = q('.calib-msg');
    this.intro = q('.calib-intro');
    this.beginBtn = q('.calib-begin');
  }

  /** Feed every tracker frame here while the run is active. */
  onFrame(f: FaceFrame) {
    this.faceVisible = f.features.faceFound;
    if (!this.collecting || !f.features.faceFound) return;
    // Every face frame counts, even "half closed" eyes: looking at the bottom of a laptop screen
    // lowers the eyelids, and those are exactly the frames we need. Blinks are short, and the
    // medians in computeCalibration ignore them.
    this.collecting.push({ ...rawGaze(f.features, this.cfg), closed: f.features.eyeClosed });
  }

  cancel() {
    this.cancelled = true;
    this.wake?.();
  }

  /** Lets the Begin button work (disabled while the camera is still starting). */
  setReady(ready: boolean, note = '') {
    this.beginBtn.disabled = !ready;
    this.beginBtn.textContent = ready ? 'Begin' : note || 'Starting camera…';
  }

  async run(): Promise<RunResult> {
    this.intro.hidden = false;
    this.dot.hidden = true;
    this.msg.textContent = '';
    if (!(await this.waitForBegin())) return CANCELLED;
    this.intro.hidden = true;
    this.dot.hidden = false;

    const samples: CalibrationSamples = {};
    for (const [i, target] of CALIBRATION_TARGETS.entries()) {
      this.moveDot(target.x, target.y);
      this.setProgress(0);
      this.msg.textContent = `Look at the dot · ${i + 1} of ${CALIBRATION_TARGETS.length}`;
      if (!(await this.sleep(SETTLE_MS))) return CANCELLED;

      this.collecting = [];
      const start = performance.now();
      for (;;) {
        if (this.cancelled) return CANCELLED;
        const elapsed = performance.now() - start;
        const n = this.collecting.length;
        if (elapsed >= COLLECT_MS && n >= CALIBRATION_RULES.minSamples) break;
        if (elapsed >= MAX_COLLECT_MS) break;
        this.setProgress(Math.min(1, elapsed / COLLECT_MS));
        this.msg.textContent = this.faceVisible
          ? `Look at the dot · ${i + 1} of ${CALIBRATION_TARGETS.length}`
          : "Can't see your face. Keep it in view of the camera.";
        await this.sleep(30);
      }
      this.setProgress(1);
      samples[target.id] = this.collecting;
      this.collecting = null;
      // Face lost for this whole dot: stop now (computeCalibration explains which dot failed).
      if ((samples[target.id]?.length ?? 0) < CALIBRATION_RULES.minSamples) break;
    }
    return computeCalibration(samples);
  }

  // ---- helpers ----

  private moveDot(x: number, y: number) {
    this.dot.dataset.x = String(x);
    this.dot.dataset.y = String(y);
    // Corners are inset so the whole dot is visible.
    this.dot.style.left = `calc(40px + (100% - 80px) * ${x})`;
    this.dot.style.top = `calc(40px + (100% - 80px) * ${y})`;
  }

  private setProgress(p: number) {
    this.dot.style.setProperty('--p', String(p));
  }

  /** Resolves false if cancelled meanwhile. */
  private sleep(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.wake = null;
        resolve(!this.cancelled);
      }, ms);
      this.wake = () => {
        clearTimeout(timer);
        resolve(false);
      };
    });
  }

  private waitForBegin(): Promise<boolean> {
    return new Promise((resolve) => {
      const go = () => {
        if (this.beginBtn.disabled) return;
        cleanup();
        resolve(true);
      };
      const onKey = (e: KeyboardEvent) => {
        if (e.key === ' ' || e.key === 'Enter') {
          e.preventDefault();
          go();
        }
      };
      const cleanup = () => {
        this.beginBtn.removeEventListener('click', go);
        document.removeEventListener('keydown', onKey);
        this.wake = null;
      };
      this.beginBtn.addEventListener('click', go);
      document.addEventListener('keydown', onKey);
      this.wake = () => {
        cleanup();
        resolve(false);
      };
    });
  }
}
