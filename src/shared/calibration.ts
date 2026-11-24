import { storage } from 'wxt/utils/storage';
import { DEFAULT_ATTENTION_CONFIG, rawGaze, type AttentionConfig, type FaceFeatures } from './attention';

/**
 * Calibration (M5): fits the attention classifier to this person, camera and screen.
 *
 * The user looks at 5 dots on the (fullscreen) page: the centre, then the four corners. For each
 * dot we collect the *raw* gaze estimate (head + eyes, see rawGaze()) for about 1.5 s.
 *   - neutral  = median gaze at the centre dot. Removes the camera offset (a laptop camera sits
 *                above the screen, so watching the middle normally reads as "looking down").
 *   - box      = how far the corners are from the centre, plus a safety margin, so the
 *                "on screen" box matches the real size of *this* screen at *this* distance.
 *                Each edge uses the *more extreme* of its two corners, so every corner is inside
 *                (gaze often reads differently at top-right vs bottom-right).
 *   - eyes     = how closed the eyes look at each dot. Looking at the bottom of a laptop
 *                screen (camera on top) lowers the eyelids, which the tracker reads as "half
 *                closed"; the eyes-closed threshold is put above that so it isn't "away".
 *
 * Two-step mode (optional) also fits the *eye gains* (how many degrees one unit of eye
 * movement is worth, default 30° / 25°). Step 1: keep the head still and look at the 5 dots with
 * the eyes only. Step 2: point the head at the 4 corners and keep the eyes centred. Each corner is
 * the same place both times, so the gaze must be equal:
 *     head₁ + g·eye₁ = head₂ + g·eye₂   ⇒   g = (head₂ − head₁) / (eye₁ − eye₂)
 * fitted by least squares over the corners, separately for yaw and pitch (see fitEyeGain()).
 *
 * Medians are used everywhere so a few bad frames (a blink, a glance) don't skew the result.
 * Pure functions here; storage helpers at the bottom.
 */

export type CalibrationTarget = 'center' | 'top-left' | 'top-right' | 'bottom-right' | 'bottom-left';

/** Dots in the order they are shown. x/y are fractions of the screen (corners are inset by the UI). */
export const CALIBRATION_TARGETS: readonly { id: CalibrationTarget; x: number; y: number; label: string }[] = [
  { id: 'center', x: 0.5, y: 0.5, label: 'the centre' },
  { id: 'top-left', x: 0, y: 0, label: 'the top-left corner' },
  { id: 'top-right', x: 1, y: 0, label: 'the top-right corner' },
  { id: 'bottom-right', x: 1, y: 1, label: 'the bottom-right corner' },
  { id: 'bottom-left', x: 0, y: 1, label: 'the bottom-left corner' },
];

/** Raw gaze for one frame, in degrees (yaw + = viewer's left, pitch + = up). */
export interface GazeSample {
  yaw: number;
  pitch: number;
  /** Eye closure 0…1 for this frame (optional so plain gaze samples work too). */
  closed?: number;
}

export type CalibrationSamples = Partial<Record<CalibrationTarget, GazeSample[]>>;

/** One frame's raw tracker features (the gaze is computed later, once the gains are known). */
export type FeatureSample = Pick<FaceFeatures, 'headYaw' | 'headPitch' | 'eyeX' | 'eyeY' | 'eyeClosed'>;
export type FeatureSamples = Partial<Record<CalibrationTarget, FeatureSample[]>>;

/** Result of fitting one eye gain (two-step mode). */
export interface GainFit {
  /** Degrees per unit of eye movement that is now used. */
  gain: number;
  /** false = the fit was unreliable and the default gain is used instead. */
  fitted: boolean;
  /** RMS disagreement between the two steps after the fit, in degrees (lower = better). */
  residualDeg: number;
}

export interface Calibration {
  version: 1;
  /** Gaze at the screen centre (subtracted from every frame). */
  neutralYaw: number;
  neutralPitch: number;
  /** On-screen box relative to neutral, margin included. Same meaning as in AttentionConfig. */
  yawLimit: number;
  pitchUpLimit: number;
  /** Negative. */
  pitchDownLimit: number;
  /** Measured screen edges relative to neutral, before the margin (all positive), for display. */
  measured: { left: number; right: number; up: number; down: number };
  /** Each corner's gaze relative to neutral (for the plot). Missing in older calibrations. */
  corners?: Partial<Record<CalibrationTarget, { yaw: number; pitch: number }>>;
  /** Personal eyes-closed threshold (see header). Missing = default. */
  closedThreshold?: number;
  /** 'two-step' = eye gains were fitted too. Missing = one-step. */
  mode?: 'one-step' | 'two-step';
  /** Fitted eye gains (two-step mode only). Missing = defaults. */
  eyeGains?: { yaw: GainFit; pitch: GainFit };
  /** How much the gaze wobbled while looking at the centre (degrees, median absolute deviation). */
  centerSpread: number;
  /** Date.now() when it was made. */
  createdAt: number;
}

export const CALIBRATION_RULES = {
  /** Degrees added outside the measured screen edges (looking at the very edge is still "on screen"). */
  marginDeg: 5,
  /** Allowed box sizes (degrees from neutral). Measurements outside are clamped. */
  yawLimit: { min: 10, max: 45 },
  pitchUpLimit: { min: 8, max: 40 },
  pitchDownLimit: { min: 10, max: 45 }, // magnitude; stored negative
  /** Face frames needed per dot. */
  minSamples: 6,
  /** Centre wobble above this gets a "hold still" warning. */
  maxCenterSpread: 4,
  /** Corners closer than this to the centre on some axis get a warning (tracking barely moved). */
  minSpanDeg: 4,
  /** Eyes-closed threshold = (most closed-looking dot) + this, within [default, max]. */
  closedMargin: 0.2,
  closedMax: 0.85,
  /** Fitted eye gains are kept within this range (degrees per unit); outside = unreliable. */
  eyeGain: { min: 12, max: 70 },
  /**
   * The two steps must differ by at least this much eye movement (RMS over the corners, in
   * blendshape units) for a gain to be fitted. Otherwise both steps were done the same way.
   */
  minEyeDifference: 0.12,
} as const;

export type CalibrationOutcome =
  | { ok: true; calibration: Calibration; warnings: string[] }
  | { ok: false; error: string; target?: CalibrationTarget };

export function median(values: number[]): number {
  if (!values.length) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Median absolute deviation: a spread measure that ignores a few outliers. */
function mad(values: number[]): number {
  const m = median(values);
  return median(values.map((v) => Math.abs(v - m)));
}

const clamp = (v: number, { min, max }: { min: number; max: number }) => Math.min(max, Math.max(min, v));
const round1 = (v: number) => Math.round(v * 10) / 10;

/**
 * @param samples gaze samples for all 5 dots (the only ones in one-step mode; the eyes-only
 *                step in two-step mode).
 * @param extra   two-step mode: the head-turn step's samples for the corners. Each box edge then
 *                covers the more extreme of both steps, so both ways of looking are "on screen".
 */
export function computeCalibration(
  samples: CalibrationSamples,
  now = Date.now(),
  extra: CalibrationSamples = {},
): CalibrationOutcome {
  const R = CALIBRATION_RULES;

  for (const t of CALIBRATION_TARGETS) {
    if ((samples[t.id]?.length ?? 0) < R.minSamples) {
      return {
        ok: false,
        target: t.id,
        error: `Couldn't see your face well enough while you looked at ${t.label}. Make sure your face is lit and in view, then try again.`,
      };
    }
  }

  const at = (id: CalibrationTarget) => {
    const s = samples[id]!;
    return { yaw: median(s.map((p) => p.yaw)), pitch: median(s.map((p) => p.pitch)) };
  };
  const c = at('center');
  const tl = at('top-left'), tr = at('top-right'), br = at('bottom-right'), bl = at('bottom-left');

  // All measured positions of each corner (one per step).
  const med = (s: GazeSample[]) => ({ yaw: median(s.map((p) => p.yaw)), pitch: median(s.map((p) => p.pitch)) });
  const all = (id: CalibrationTarget) => [at(id), ...((extra[id]?.length ?? 0) >= R.minSamples ? [med(extra[id]!)] : [])];
  const yaws = (...ids: CalibrationTarget[]) => ids.flatMap((id) => all(id).map((p) => p.yaw));
  const pitches = (...ids: CalibrationTarget[]) => ids.flatMap((id) => all(id).map((p) => p.pitch));

  // Distance of each screen edge from the centre (positive = in the expected direction),
  // using the most extreme corner of each edge so every corner ends up inside the box.
  const measured = {
    left: Math.max(...yaws('top-left', 'bottom-left')) - c.yaw,
    right: c.yaw - Math.min(...yaws('top-right', 'bottom-right')),
    up: Math.max(...pitches('top-left', 'top-right')) - c.pitch,
    down: c.pitch - Math.min(...pitches('bottom-left', 'bottom-right')),
  };
  // Reversal is judged on the averages (is the left side to the left at all?).
  const reversedYaw = (tl.yaw + bl.yaw) / 2 < c.yaw && (tr.yaw + br.yaw) / 2 > c.yaw;
  const reversedPitch = (tl.pitch + tr.pitch) / 2 < c.pitch && (bl.pitch + br.pitch) / 2 > c.pitch;

  const warnings: string[] = [];
  if (reversedYaw) {
    warnings.push('Left and right came out reversed. This looks like a tracking problem; the default width is used.');
  } else if (measured.left < R.minSpanDeg || measured.right < R.minSpanDeg) {
    warnings.push("Your gaze barely changed between the centre and a left/right corner, so the width is a guess. Try moving your eyes (or head) fully to each dot.");
  }
  if (reversedPitch) {
    warnings.push('Up and down came out reversed. This looks like a tracking problem; the default height is used.');
  } else if (measured.up < R.minSpanDeg || measured.down < R.minSpanDeg) {
    warnings.push("Your gaze barely changed between the centre and a top/bottom corner, so the height is a guess. Try looking fully at each dot.");
  }

  const yawLimit = reversedYaw
    ? DEFAULT_ATTENTION_CONFIG.yawLimit
    : clamp(Math.max(measured.left, measured.right) + R.marginDeg, R.yawLimit);
  const pitchUpLimit = reversedPitch
    ? DEFAULT_ATTENTION_CONFIG.pitchUpLimit
    : clamp(measured.up + R.marginDeg, R.pitchUpLimit);
  const pitchDownLimit = reversedPitch
    ? DEFAULT_ATTENTION_CONFIG.pitchDownLimit
    : -clamp(measured.down + R.marginDeg, R.pitchDownLimit);

  // Eyes-closed threshold: above how closed the eyes look at the most "closed-looking" dot.
  let closedThreshold: number | undefined;
  const closedMedians = CALIBRATION_TARGETS.map((t) =>
    median([...samples[t.id]!, ...(extra[t.id] ?? [])].flatMap((p) => (p.closed === undefined ? [] : [p.closed]))),
  ).filter(Number.isFinite);
  if (closedMedians.length === CALIBRATION_TARGETS.length) {
    closedThreshold = Math.round(
      Math.min(R.closedMax, Math.max(DEFAULT_ATTENTION_CONFIG.closedThreshold, Math.max(...closedMedians) + R.closedMargin)) * 100,
    ) / 100;
  }

  const centre = samples.center!;
  const centerSpread = Math.hypot(mad(centre.map((p) => p.yaw)), mad(centre.map((p) => p.pitch)));
  if (centerSpread > R.maxCenterSpread) {
    warnings.push('Your gaze moved quite a bit while looking at the centre dot. For a better result, recalibrate and hold your gaze on each dot.');
  }

  return {
    ok: true,
    warnings,
    calibration: {
      version: 1,
      neutralYaw: round1(c.yaw),
      neutralPitch: round1(c.pitch),
      yawLimit: round1(yawLimit),
      pitchUpLimit: round1(pitchUpLimit),
      pitchDownLimit: round1(pitchDownLimit),
      measured: {
        left: round1(measured.left),
        right: round1(measured.right),
        up: round1(measured.up),
        down: round1(measured.down),
      },
      corners: Object.fromEntries(
        CALIBRATION_TARGETS.filter((t) => t.id !== 'center').map((t) => {
          const p = at(t.id);
          return [t.id, { yaw: round1(p.yaw - c.yaw), pitch: round1(p.pitch - c.pitch) }];
        }),
      ),
      ...(closedThreshold !== undefined ? { closedThreshold } : {}),
      centerSpread: round1(centerSpread),
      createdAt: now,
    },
  };
}

const CORNERS: CalibrationTarget[] = ['top-left', 'top-right', 'bottom-right', 'bottom-left'];

/** Gaze samples from feature samples, with the given eye gains. */
export function toGaze(samples: FeatureSamples, gains: { yaw: number; pitch: number }): CalibrationSamples {
  const out: CalibrationSamples = {};
  for (const [id, list] of Object.entries(samples) as [CalibrationTarget, FeatureSample[]][]) {
    out[id] = list.map((f) => ({
      ...rawGaze({ ...f, faceFound: true, headRoll: 0 }, { eyeYawGain: gains.yaw, eyePitchGain: gains.pitch }),
      closed: f.eyeClosed,
    }));
  }
  return out;
}

/**
 * Least-squares eye gain for one axis from the two steps.
 * For corner i: Δhead_i = head₂ − head₁ and Δeye_i = eye₁ − eye₂; the gain g minimises
 * Σ (Δhead_i − g·Δeye_i)², i.e. g = Σ Δhead·Δeye / Σ Δeye².
 */
export function fitEyeGain(dHead: number[], dEye: number[], fallback: number): GainFit {
  const R = CALIBRATION_RULES;
  const n = dHead.length;
  const sxy = dHead.reduce((acc, h, i) => acc + h * dEye[i]!, 0);
  const sxx = dEye.reduce((acc, e) => acc + e * e, 0);
  const rmsEye = Math.sqrt(sxx / Math.max(1, n));
  const residual = (g: number) =>
    Math.sqrt(dHead.reduce((acc, h, i) => acc + (h - g * dEye[i]!) ** 2, 0) / Math.max(1, n));
  const g = sxx > 0 ? sxy / sxx : NaN;
  const ok = rmsEye >= R.minEyeDifference && Number.isFinite(g) && g >= R.eyeGain.min && g <= R.eyeGain.max;
  const gain = ok ? g : fallback;
  return { gain: round1(gain), fitted: ok, residualDeg: round1(residual(gain)) };
}

/**
 * Two-step calibration: fit the eye gains from both steps, then build the box as usual from
 * gaze computed with those gains (both steps' corners included).
 * @param eyesStep step 1 (head still, eyes move): all 5 dots
 * @param headStep step 2 (head turns, eyes centred): the 4 corners
 */
export function computeTwoStepCalibration(
  eyesStep: FeatureSamples,
  headStep: FeatureSamples,
  now = Date.now(),
): CalibrationOutcome {
  const R = CALIBRATION_RULES;
  for (const t of CALIBRATION_TARGETS) {
    if ((eyesStep[t.id]?.length ?? 0) < R.minSamples) {
      return { ok: false, target: t.id, error: `Step 1: couldn't see your face well enough at ${t.label}. Try again.` };
    }
  }
  for (const t of CALIBRATION_TARGETS.filter((x) => x.id !== 'center')) {
    if ((headStep[t.id]?.length ?? 0) < R.minSamples) {
      return { ok: false, target: t.id, error: `Step 2: couldn't see your face well enough at ${t.label}. Try again.` };
    }
  }

  const m = (list: FeatureSample[], k: keyof FeatureSample) => median(list.map((f) => f[k]));
  const dHeadYaw: number[] = [], dEyeX: number[] = [], dHeadPitch: number[] = [], dEyeY: number[] = [];
  for (const id of CORNERS) {
    const a = eyesStep[id]!, b = headStep[id]!;
    dHeadYaw.push(m(b, 'headYaw') - m(a, 'headYaw'));
    dEyeX.push(m(a, 'eyeX') - m(b, 'eyeX'));
    dHeadPitch.push(m(b, 'headPitch') - m(a, 'headPitch'));
    dEyeY.push(m(a, 'eyeY') - m(b, 'eyeY'));
  }
  const yaw = fitEyeGain(dHeadYaw, dEyeX, DEFAULT_ATTENTION_CONFIG.eyeYawGain);
  const pitch = fitEyeGain(dHeadPitch, dEyeY, DEFAULT_ATTENTION_CONFIG.eyePitchGain);

  const gains = { yaw: yaw.gain, pitch: pitch.gain };
  const res = computeCalibration(toGaze(eyesStep, gains), now, toGaze(headStep, gains));
  if (!res.ok) return res;

  const warnings = [...res.warnings];
  const explain = (axis: string, fit: GainFit) => {
    if (!fit.fitted) {
      warnings.push(
        `Couldn't fit the ${axis} eye gain (the two steps looked too similar, or the result was implausible), so the default is used. In step 1 move only your eyes; in step 2 turn your head and keep your eyes centred.`,
      );
    }
  };
  explain('left/right', yaw);
  explain('up/down', pitch);
  return {
    ok: true,
    warnings,
    calibration: { ...res.calibration, mode: 'two-step', eyeGains: { yaw, pitch } },
  };
}

/** The classifier config to use: defaults, with the calibrated neutral point and box if there is one. */
export function attentionConfigFor(cal: Calibration | null): AttentionConfig {
  if (!cal) return { ...DEFAULT_ATTENTION_CONFIG };
  return {
    ...DEFAULT_ATTENTION_CONFIG,
    neutralYaw: cal.neutralYaw,
    neutralPitch: cal.neutralPitch,
    yawLimit: cal.yawLimit,
    pitchUpLimit: cal.pitchUpLimit,
    pitchDownLimit: cal.pitchDownLimit,
    closedThreshold: cal.closedThreshold ?? DEFAULT_ATTENTION_CONFIG.closedThreshold,
    eyeYawGain: cal.eyeGains?.yaw.gain ?? DEFAULT_ATTENTION_CONFIG.eyeYawGain,
    eyePitchGain: cal.eyeGains?.pitch.gain ?? DEFAULT_ATTENTION_CONFIG.eyePitchGain,
  };
}

/** Validates stored data. Anything malformed means "not calibrated". */
export function normalizeCalibration(raw: unknown): Calibration | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  const m = r.measured as Record<string, unknown> | undefined;
  const ok =
    r.version === 1 &&
    ['neutralYaw', 'neutralPitch', 'yawLimit', 'pitchUpLimit', 'pitchDownLimit', 'centerSpread', 'createdAt'].every((k) =>
      finite(r[k]),
    ) &&
    !!m &&
    ['left', 'right', 'up', 'down'].every((k) => finite(m[k])) &&
    (r.yawLimit as number) > 0 &&
    (r.pitchUpLimit as number) > 0 &&
    (r.pitchDownLimit as number) < 0 &&
    (r.closedThreshold === undefined || (finite(r.closedThreshold) && r.closedThreshold > 0 && r.closedThreshold < 1)) &&
    (r.eyeGains === undefined || validGains(r.eyeGains));
  return ok ? (raw as Calibration) : null;
}

function validGains(g: unknown): boolean {
  const R = CALIBRATION_RULES.eyeGain;
  const fit = (f: unknown) => {
    const x = f as Record<string, unknown> | undefined;
    return (
      !!x &&
      typeof x.gain === 'number' && x.gain >= R.min && x.gain <= R.max &&
      typeof x.fitted === 'boolean' &&
      typeof x.residualDeg === 'number' && Number.isFinite(x.residualDeg)
    );
  };
  const r = g as Record<string, unknown> | null;
  return !!r && fit(r.yaw) && fit(r.pitch);
}

export function describeCalibration(cal: Calibration | null): string {
  if (!cal) return 'Not calibrated (using defaults)';
  const date = new Date(cal.createdAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  return `Calibrated ${date}`;
}

// ---- Storage: chrome.storage.local (not sync), since it depends on this computer's camera and screen ----

const calibrationItem = storage.defineItem<Calibration | null>('local:calibration', { fallback: null });

export async function getCalibration(): Promise<Calibration | null> {
  return normalizeCalibration(await calibrationItem.getValue());
}

export async function saveCalibration(cal: Calibration): Promise<void> {
  await calibrationItem.setValue(cal);
}

export async function clearCalibration(): Promise<void> {
  await calibrationItem.removeValue();
}

export function watchCalibration(cb: (cal: Calibration | null) => void): () => void {
  return calibrationItem.watch((v) => cb(normalizeCalibration(v)));
}
