import { storage } from 'wxt/utils/storage';
import { DEFAULT_ATTENTION_CONFIG, type AttentionConfig } from './attention';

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

export function computeCalibration(samples: CalibrationSamples, now = Date.now()): CalibrationOutcome {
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

  // Distance of each screen edge from the centre (positive = in the expected direction),
  // using the more extreme corner of each edge so both corners end up inside the box.
  const measured = {
    left: Math.max(tl.yaw, bl.yaw) - c.yaw,
    right: c.yaw - Math.min(tr.yaw, br.yaw),
    up: Math.max(tl.pitch, tr.pitch) - c.pitch,
    down: c.pitch - Math.min(bl.pitch, br.pitch),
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
    median(samples[t.id]!.flatMap((p) => (p.closed === undefined ? [] : [p.closed]))),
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
    (r.closedThreshold === undefined || (finite(r.closedThreshold) && r.closedThreshold > 0 && r.closedThreshold < 1));
  return ok ? (raw as Calibration) : null;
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
