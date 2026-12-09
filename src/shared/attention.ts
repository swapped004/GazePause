/**
 * Attention classifier (M2). Pure TypeScript, with no browser or MediaPipe imports, so it can
 * be unit-tested and reused later by the offline replay script.
 *
 * Pipeline, per camera frame:
 *   1. extractFeatures(): MediaPipe output → head pose (yaw/pitch/roll), eye direction, eye closure
 *   2. classifyFrame():   features → instant verdict "on screen" or "away" (+ reason)
 *   3. AttentionFilter:   instant verdicts over time → stable `attending` (blink filter,
 *                         hysteresis, short debounce)
 *
 * Sign conventions (all in the *subject's* frame, i.e. from the viewer's own point of view):
 *   yaw   > 0  → turned/looking to the viewer's LEFT
 *   pitch > 0  → looking UP
 */

// ------------------------------------------------------------------ types

/** The parts of a MediaPipe FaceLandmarkerResult we use (structural, so tests can fake it). */
export interface RawFaceResult {
  faceLandmarks: unknown[][];
  faceBlendshapes?: { categories: { categoryName: string; score: number }[] }[];
  facialTransformationMatrixes?: { data: number[] }[];
}

export interface FaceFeatures {
  faceFound: boolean;
  /** Head rotation in degrees (from the facial transformation matrix). */
  headYaw: number;
  headPitch: number;
  headRoll: number;
  /** Eye direction relative to the head, roughly −1…1 (from eyeLook* blendshapes). */
  eyeX: number; // + = looking to viewer's left
  eyeY: number; // + = looking up
  /** Eye closure 0 (open) … 1 (closed), average of both eyes. */
  eyeClosed: number;
}

export type AwayReason = 'no-face' | 'eyes-closed' | 'left' | 'right' | 'up' | 'down';

export interface FrameVerdict {
  /** On-screen right now, before any temporal filtering. */
  onScreen: boolean;
  reason: AwayReason | null;
  /** Estimated gaze direction (head + eyes) relative to neutral, in degrees. */
  gazeYaw: number;
  gazePitch: number;
  eyesClosed: boolean;
}

export interface AttentionResult extends FrameVerdict {
  /** Final, filtered decision. This is what playback control will use. */
  attending: boolean;
  /** Why the filtered decision is "away" (null while attending). */
  awayReason: AwayReason | null;
}

export interface AttentionConfig {
  /** Gaze direction that counts as "looking at the screen centre" (set by calibration in M5). */
  neutralYaw: number;
  neutralPitch: number;
  /** How far gaze may move from neutral and still be on screen, in degrees. */
  yawLimit: number;
  pitchUpLimit: number;
  /** Negative: how far down gaze may go (e.g. −25°). */
  pitchDownLimit: number;
  /** Degrees of gaze shift per unit of eye blendshape movement. */
  eyeYawGain: number;
  eyePitchGain: number;
  /** eyeClosed above this = eyes closed. */
  closedThreshold: number;
  /** Eye closures shorter than this are treated as blinks and ignored (ms). */
  blinkMaxMs: number;
  /** Once away, gaze must come back this many degrees *inside* the limit (hysteresis). */
  hysteresisDeg: number;
  /** The instant verdict must hold this long before the filtered state flips (ms). */
  minFlipMs: number;
  /** Count long eye closure (drowsiness) as not attending. */
  eyesClosedIsAway: boolean;
}

export const DEFAULT_ATTENTION_CONFIG: AttentionConfig = {
  neutralYaw: 0,
  neutralPitch: 0,
  yawLimit: 25,
  pitchUpLimit: 20,
  pitchDownLimit: -25,
  eyeYawGain: 30,
  eyePitchGain: 25,
  closedThreshold: 0.55,
  blinkMaxMs: 400,
  hysteresisDeg: 3,
  minFlipMs: 100,
  eyesClosedIsAway: true,
};

// ------------------------------------------------------------------ 1. features

const RAD2DEG = 180 / Math.PI;

export const NO_FACE: FaceFeatures = {
  faceFound: false,
  headYaw: 0,
  headPitch: 0,
  headRoll: 0,
  eyeX: 0,
  eyeY: 0,
  eyeClosed: 0,
};

/**
 * Head yaw/pitch/roll from MediaPipe's 4×4 facial transformation matrix.
 *
 * MediaPipe's metric space: x → right of the camera image, y → up, z → towards the camera.
 * The face model looks along +z, so the face's "forward" direction is the matrix's third
 * rotation column. The camera image isn't mirrored, so the subject's left is image-right (+x).
 */
export function headPoseFromMatrix(data: number[]): { yaw: number; pitch: number; roll: number } {
  // Element (row r, column c) for either storage order. Column-major puts the translation
  // in data[12..14]; row-major puts it in data[3], [7], [11]. The face is always tens of cm
  // from the camera, so the translation is the larger set.
  const colMajor =
    Math.abs(data[12] ?? 0) + Math.abs(data[13] ?? 0) + Math.abs(data[14] ?? 0) >=
    Math.abs(data[3] ?? 0) + Math.abs(data[7] ?? 0) + Math.abs(data[11] ?? 0);
  const m = (r: number, c: number) => (colMajor ? data[c * 4 + r] : data[r * 4 + c]) ?? 0;

  // Forward vector f = R · (0, 0, 1) and up vector u = R · (0, 1, 0).
  const fx = m(0, 2), fy = m(1, 2), fz = m(2, 2);
  const ux = m(0, 1), uy = m(1, 1);

  const yaw = Math.atan2(fx, fz) * RAD2DEG;
  const pitch = Math.atan2(fy, Math.hypot(fx, fz)) * RAD2DEG;
  // Head tilt (ear towards shoulder). Shown for debugging only; not used for the decision.
  const roll = Math.atan2(-ux, uy) * RAD2DEG;
  return { yaw, pitch, roll };
}

export function extractFeatures(res: RawFaceResult): FaceFeatures {
  if (!res.faceLandmarks.length) return NO_FACE;

  const pose = res.facialTransformationMatrixes?.[0]
    ? headPoseFromMatrix(res.facialTransformationMatrixes[0].data)
    : { yaw: 0, pitch: 0, roll: 0 };

  const bs: Record<string, number> = {};
  for (const c of res.faceBlendshapes?.[0]?.categories ?? []) bs[c.categoryName] = c.score;
  const b = (name: string) => bs[name] ?? 0;

  // Blendshape "Left"/"Right" refer to the subject's own eyes. Looking to the subject's left
  // = left eye looks *out* and right eye looks *in*.
  const lookLeft = (b('eyeLookOutLeft') + b('eyeLookInRight')) / 2;
  const lookRight = (b('eyeLookInLeft') + b('eyeLookOutRight')) / 2;
  const lookUp = (b('eyeLookUpLeft') + b('eyeLookUpRight')) / 2;
  const lookDown = (b('eyeLookDownLeft') + b('eyeLookDownRight')) / 2;

  return {
    faceFound: true,
    headYaw: pose.yaw,
    headPitch: pose.pitch,
    headRoll: pose.roll,
    eyeX: lookLeft - lookRight,
    eyeY: lookUp - lookDown,
    eyeClosed: (b('eyeBlinkLeft') + b('eyeBlinkRight')) / 2,
  };
}

// ------------------------------------------------------------------ 2. per-frame verdict

/**
 * Gaze direction in degrees *before* subtracting the neutral point: head direction plus eye
 * direction. When you turn your head but keep your eyes on the screen, the two cancel out.
 * Calibration (M5) collects these values while you look at known points on the screen.
 */
export function rawGaze(
  f: FaceFeatures,
  cfg: Pick<AttentionConfig, 'eyeYawGain' | 'eyePitchGain'>,
): { yaw: number; pitch: number } {
  return { yaw: f.headYaw + cfg.eyeYawGain * f.eyeX, pitch: f.headPitch + cfg.eyePitchGain * f.eyeY };
}

/**
 * Instant on-screen / away decision for one frame.
 * @param wasAway previous filtered state, used for hysteresis (limits shrink while away,
 *                so the verdict doesn't flicker right at the boundary).
 */
export function classifyFrame(f: FaceFeatures, cfg: AttentionConfig, wasAway = false): FrameVerdict {
  if (!f.faceFound) {
    return { onScreen: false, reason: 'no-face', gazeYaw: 0, gazePitch: 0, eyesClosed: false };
  }

  const raw = rawGaze(f, cfg);
  const gazeYaw = raw.yaw - cfg.neutralYaw;
  const gazePitch = raw.pitch - cfg.neutralPitch;
  const eyesClosed = f.eyeClosed > cfg.closedThreshold;

  const shrink = wasAway ? cfg.hysteresisDeg : 0;
  const yawLim = cfg.yawLimit - shrink;
  const upLim = cfg.pitchUpLimit - shrink;
  const downLim = cfg.pitchDownLimit + shrink;

  // Pick the direction that is furthest outside its limit as the reason.
  const over: [AwayReason, number][] = [
    ['left', gazeYaw - yawLim],
    ['right', -gazeYaw - yawLim],
    ['up', gazePitch - upLim],
    ['down', downLim - gazePitch],
  ];
  const worst = over.reduce((a, b) => (b[1] > a[1] ? b : a));
  if (worst[1] > 0) return { onScreen: false, reason: worst[0], gazeYaw, gazePitch, eyesClosed };

  if (eyesClosed && cfg.eyesClosedIsAway) {
    return { onScreen: false, reason: 'eyes-closed', gazeYaw, gazePitch, eyesClosed };
  }
  return { onScreen: true, reason: null, gazeYaw, gazePitch, eyesClosed };
}

// ------------------------------------------------------------------ 3. temporal filter

/**
 * Turns per-frame verdicts into a stable `attending` signal.
 *   - Blinks: eyes-closed only counts as away after `blinkMaxMs` of continuous closure.
 *   - Debounce: the verdict must stay the same for `minFlipMs` before the state flips.
 *   - Hysteresis: while away, the on-screen limits are a little tighter.
 * Call `update()` once per frame with a monotonic timestamp in ms.
 */
export class AttentionFilter {
  private attending = true;
  private awayReason: AwayReason | null = null;
  /** When the current disagreeing verdict started (null = verdict agrees with state). */
  private pendingSince: number | null = null;
  private closedSince: number | null = null;

  cfg: AttentionConfig;

  // A plain field rather than a parameter property, so Node can run this file directly (eval/).
  constructor(cfg: AttentionConfig = DEFAULT_ATTENTION_CONFIG) {
    this.cfg = cfg;
  }

  reset() {
    this.attending = true;
    this.awayReason = null;
    this.pendingSince = null;
    this.closedSince = null;
  }

  update(features: FaceFeatures, now: number): AttentionResult {
    const v = classifyFrame(features, this.cfg, !this.attending);

    // Blink filter: a short closure is treated as "still looking".
    let onScreen = v.onScreen;
    let reason = v.reason;
    if (v.reason === 'eyes-closed') {
      this.closedSince ??= now;
      if (now - this.closedSince < this.cfg.blinkMaxMs) {
        onScreen = this.attending; // hold the current state during a blink
        reason = this.attending ? null : this.awayReason;
      }
    } else {
      this.closedSince = null;
    }

    // Debounce: flip only after the new verdict has held for minFlipMs.
    if (onScreen === this.attending) {
      this.pendingSince = null;
      if (!this.attending && reason) this.awayReason = reason; // keep the reason current
    } else {
      this.pendingSince ??= now;
      if (now - this.pendingSince >= this.cfg.minFlipMs) {
        this.attending = onScreen;
        this.awayReason = onScreen ? null : reason;
        this.pendingSince = null;
      }
    }

    return { ...v, attending: this.attending, awayReason: this.attending ? null : this.awayReason };
  }
}
