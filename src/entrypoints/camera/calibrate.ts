import { DEFAULT_ATTENTION_CONFIG } from '@/shared/attention';
import {
  CALIBRATION_RULES,
  CALIBRATION_TARGETS,
  computeCalibration,
  computeTwoStepCalibration,
  toGaze,
  type CalibrationOutcome,
  type CalibrationTarget,
  type FeatureSample,
  type FeatureSamples,
} from '@/shared/calibration';
import type { FaceFrame } from '@/shared/messages';

/**
 * The fullscreen dot routine (M5). Shows an intro, then one dot at a time (centre, then the four
 * corners). For each dot it waits SETTLE_MS for the eyes to get there, then collects raw gaze
 * samples from the tracker until the ring is full. The maths is in shared/calibration.ts.
 *
 * Two-step mode: step 1 = all 5 dots with the head still (eyes only), step 2 = the 4 corners
 * turning the head (eyes centred). Live hints appear if a step is being done the other way.
 */

export type CalibrationMode = 'one-step' | 'two-step';

/** Step 1 hint: head moved more than this from where it was at the centre dot. */
const HEAD_STILL_DEG = 8;
/** Step 2 hint: eyes turned more than this (blendshape units) instead of the head. */
const EYES_CENTRED_MAX = 0.3;
/** Turning the head takes longer than moving the eyes. */
const HEAD_SETTLE_MS = 1300;

/** Time to move the eyes to a new dot before samples count. */
const SETTLE_MS = 900;
/** Time spent collecting at each dot. */
const COLLECT_MS = 1500;
/** If the face is lost, keep trying this long before giving up on a dot. */
const MAX_COLLECT_MS = 4500;

export type RunResult = CalibrationOutcome | { ok: false; cancelled: true; error: string };

const CANCELLED: RunResult = { ok: false, cancelled: true, error: 'Calibration cancelled.' };

const INTRO: Record<CalibrationMode | 'step2', string> = {
  'one-step':
    'Sit the way you normally watch videos. A dot appears in the centre, then in each corner of the screen. Look at each dot until its ring fills up. Move your eyes and head naturally.',
  'two-step':
    'Two steps, about 25 seconds. Step 1: keep your head still, facing the centre of the screen, and look at each dot by moving ONLY your eyes. Step 2 follows after.',
  step2:
    'Step 2 of 2: now TURN YOUR HEAD so your nose points at each corner dot, and keep your eyes looking straight ahead (centred in your face).',
};

export class CalibrationRun {
  private collecting: FeatureSample[] | null = null;
  private faceVisible = false;
  private last: FeatureSample | null = null;
  private cancelled = false;
  private wake: (() => void) | null = null;
  private readonly dot: HTMLElement;
  private readonly msg: HTMLElement;
  private readonly intro: HTMLElement;
  private readonly beginBtn: HTMLButtonElement;

  constructor(
    private readonly stage: HTMLElement,
    private readonly mode: CalibrationMode = 'one-step',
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
    if (!f.features.faceFound) return;
    const { headYaw, headPitch, eyeX, eyeY, eyeClosed } = f.features;
    this.last = { headYaw, headPitch, eyeX, eyeY, eyeClosed };
    // Every face frame counts, even "half closed" eyes: looking at the bottom of a laptop screen
    // lowers the eyelids, and those are exactly the frames we need. Blinks are short, and the
    // medians in computeCalibration ignore them. Raw features are kept (not gaze) because in
    // two-step mode the eye gains are only known at the end.
    this.collecting?.push(this.last);
  }

  cancel() {
    this.cancelled = true;
    this.wake?.();
  }

  /** Lets the Begin button work (disabled while the camera is still starting). */
  setReady(ready: boolean, note = '') {
    this.beginBtn.disabled = !ready;
    this.beginBtn.textContent = ready ? this.beginLabel : note || 'Starting camera…';
  }
  private beginLabel = 'Begin';

  async run(): Promise<RunResult> {
    const twoStep = this.mode === 'two-step';
    if (!(await this.showIntro(INTRO[this.mode]))) return CANCELLED;

    // Step 1 (or the only step): all 5 dots.
    const step1 = await this.collectDots(CALIBRATION_TARGETS, {
      label: twoStep ? 'Step 1 · move only your eyes to the dot' : 'Look at the dot',
      settleMs: SETTLE_MS,
      hint: twoStep ? (f, centre) => this.headMovedHint(f, centre) : undefined,
    });
    if (!step1) return CANCELLED;
    const defaultGains = { yaw: DEFAULT_ATTENTION_CONFIG.eyeYawGain, pitch: DEFAULT_ATTENTION_CONFIG.eyePitchGain };
    if (!twoStep || !this.complete(step1, CALIBRATION_TARGETS.map((t) => t.id))) {
      return computeCalibration(toGaze(step1, defaultGains));
    }

    // Step 2: the corners, turning the head.
    if (!(await this.showIntro(INTRO.step2, 'Continue'))) return CANCELLED;
    const corners = CALIBRATION_TARGETS.filter((t) => t.id !== 'center');
    const step2 = await this.collectDots(corners, {
      label: 'Step 2 · point your nose at the dot',
      settleMs: HEAD_SETTLE_MS,
      hint: (f) => this.eyesTurnedHint(f),
    });
    if (!step2) return CANCELLED;
    return computeTwoStepCalibration(step1, step2);
  }

  /**
   * Shows each dot in turn and collects feature samples. Returns null if cancelled.
   * Stops early if the face is lost for a whole dot (the maths then reports which dot failed).
   */
  private async collectDots(
    targets: readonly { id: CalibrationTarget; x: number; y: number }[],
    opts: { label: string; settleMs: number; hint?: (f: FeatureSample, centre: FeatureSample | null) => string | null },
  ): Promise<FeatureSamples | null> {
    const samples: FeatureSamples = {};
    let centre: FeatureSample | null = null;
    for (const [i, target] of targets.entries()) {
      const label = `${opts.label} · ${i + 1} of ${targets.length}`;
      this.moveDot(target.x, target.y);
      this.setProgress(0);
      this.msg.textContent = label;
      if (!(await this.sleep(opts.settleMs))) return null;

      this.collecting = [];
      const start = performance.now();
      for (;;) {
        if (this.cancelled) return null;
        const elapsed = performance.now() - start;
        const n = this.collecting.length;
        if (elapsed >= COLLECT_MS && n >= CALIBRATION_RULES.minSamples) break;
        if (elapsed >= MAX_COLLECT_MS) break;
        this.setProgress(Math.min(1, elapsed / COLLECT_MS));
        const hint = this.last && opts.hint ? opts.hint(this.last, centre) : null;
        this.msg.textContent = !this.faceVisible ? "Can't see your face. Keep it in view of the camera." : (hint ?? label);
        this.msg.classList.toggle('hint', this.faceVisible && !!hint);
        await this.sleep(30);
      }
      this.msg.classList.remove('hint');
      this.setProgress(1);
      samples[target.id] = this.collecting;
      this.collecting = null;
      if (target.id === 'center') centre = medianFeatures(samples.center!);
      if ((samples[target.id]?.length ?? 0) < CALIBRATION_RULES.minSamples) break;
    }
    return samples;
  }

  private complete(s: FeatureSamples, ids: CalibrationTarget[]) {
    return ids.every((id) => (s[id]?.length ?? 0) >= CALIBRATION_RULES.minSamples);
  }

  private headMovedHint(f: FeatureSample, centre: FeatureSample | null): string | null {
    if (!centre) return null;
    const moved = Math.hypot(f.headYaw - centre.headYaw, f.headPitch - centre.headPitch);
    return moved > HEAD_STILL_DEG ? 'Keep your head still: move only your eyes' : null;
  }

  private eyesTurnedHint(f: FeatureSample): string | null {
    return Math.max(Math.abs(f.eyeX), Math.abs(f.eyeY)) > EYES_CENTRED_MAX
      ? 'Turn your head more: keep your eyes centred'
      : null;
  }

  private async showIntro(text: string, button = 'Begin'): Promise<boolean> {
    this.intro.querySelector('p')!.textContent = text;
    this.beginLabel = button;
    if (!this.beginBtn.disabled) this.beginBtn.textContent = button;
    this.intro.hidden = false;
    this.dot.hidden = true;
    this.msg.textContent = '';
    const ok = await this.waitForBegin();
    this.intro.hidden = true;
    this.dot.hidden = false;
    return ok;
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

function medianFeatures(list: FeatureSample[]): FeatureSample {
  const m = (k: keyof FeatureSample) => {
    const v = list.map((f) => f[k]).sort((a, b) => a - b);
    return v[v.length >> 1] ?? 0;
  };
  return { headYaw: m('headYaw'), headPitch: m('headPitch'), eyeX: m('eyeX'), eyeY: m('eyeY'), eyeClosed: m('eyeClosed') };
}
