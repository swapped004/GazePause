import { describe, expect, it } from 'vitest';
import {
  AttentionFilter,
  DEFAULT_ATTENTION_CONFIG as CFG,
  NO_FACE,
  classifyFrame,
  extractFeatures,
  headPoseFromMatrix,
  type FaceFeatures,
} from '@/shared/attention';

// ---------- helpers ----------

const DEG = Math.PI / 180;

/** 4×4 rotation (yaw about y, then pitch about x) + translation, column-major like MediaPipe. */
function poseMatrix(yawDeg: number, pitchDeg: number, colMajor = true): number[] {
  const cy = Math.cos(yawDeg * DEG), sy = Math.sin(yawDeg * DEG);
  const cp = Math.cos(pitchDeg * DEG), sp = Math.sin(pitchDeg * DEG);
  // R = Ry(yaw) · Rx(-pitch): forward (0,0,1) → (sy·cp, sp, cy·cp)
  const R = [
    [cy, -sy * sp, sy * cp],
    [0, cp, sp],
    [-sy, -cy * sp, cy * cp],
  ];
  const t = [2, -3, -45]; // face ~45 cm in front of the camera
  const rows = [
    [...R[0]!, t[0]!],
    [...R[1]!, t[1]!],
    [...R[2]!, t[2]!],
    [0, 0, 0, 1],
  ];
  const out: number[] = [];
  for (let i = 0; i < 4; i++)
    for (let j = 0; j < 4; j++) out.push(colMajor ? rows[j]![i]! : rows[i]![j]!);
  return out;
}

const face = (over: Partial<FaceFeatures> = {}): FaceFeatures => ({
  faceFound: true,
  headYaw: 0,
  headPitch: 0,
  headRoll: 0,
  eyeX: 0,
  eyeY: 0,
  eyeClosed: 0.05,
  ...over,
});

/** Feeds `features` to the filter every 66 ms (15 fps) for `ms`, returns the last result. */
function run(filter: AttentionFilter, features: FaceFeatures, ms: number, start: number) {
  let t = start;
  let res = filter.update(features, t);
  while (t < start + ms) {
    t += 66;
    res = filter.update(features, t);
  }
  return { res, t };
}

// ---------- head pose ----------

describe('headPoseFromMatrix', () => {
  it('reads yaw and pitch from a column-major matrix', () => {
    const p = headPoseFromMatrix(poseMatrix(30, -10));
    expect(p.yaw).toBeCloseTo(30, 1);
    expect(p.pitch).toBeCloseTo(-10, 1);
  });

  it('gives the same answer for a row-major matrix', () => {
    const p = headPoseFromMatrix(poseMatrix(-20, 15, false));
    expect(p.yaw).toBeCloseTo(-20, 1);
    expect(p.pitch).toBeCloseTo(15, 1);
  });

  it('is ~0 when facing the camera', () => {
    const p = headPoseFromMatrix(poseMatrix(0, 0));
    expect(Math.abs(p.yaw)).toBeLessThan(0.01);
    expect(Math.abs(p.pitch)).toBeLessThan(0.01);
    expect(Math.abs(p.roll)).toBeLessThan(0.01);
  });
});

// ---------- features ----------

describe('extractFeatures', () => {
  it('returns NO_FACE when there are no landmarks', () => {
    expect(extractFeatures({ faceLandmarks: [] })).toEqual(NO_FACE);
  });

  it('maps eye blendshapes to subject-frame directions', () => {
    const f = extractFeatures({
      faceLandmarks: [[{}]],
      faceBlendshapes: [
        {
          categories: [
            // Looking to the subject's left and down, eyes half closed.
            { categoryName: 'eyeLookOutLeft', score: 0.8 },
            { categoryName: 'eyeLookInRight', score: 0.6 },
            { categoryName: 'eyeLookDownLeft', score: 0.5 },
            { categoryName: 'eyeLookDownRight', score: 0.5 },
            { categoryName: 'eyeBlinkLeft', score: 0.4 },
            { categoryName: 'eyeBlinkRight', score: 0.6 },
          ],
        },
      ],
      facialTransformationMatrixes: [{ data: poseMatrix(10, 0) }],
    });
    expect(f.faceFound).toBe(true);
    expect(f.eyeX).toBeCloseTo(0.7); // + = left
    expect(f.eyeY).toBeCloseTo(-0.5); // − = down
    expect(f.eyeClosed).toBeCloseTo(0.5);
    expect(f.headYaw).toBeCloseTo(10, 1);
  });
});

// ---------- per-frame classification ----------

describe('classifyFrame', () => {
  it('looking straight at the screen is on screen', () => {
    expect(classifyFrame(face(), CFG)).toMatchObject({ onScreen: true, reason: null });
  });

  it('no face is away', () => {
    expect(classifyFrame(NO_FACE, CFG)).toMatchObject({ onScreen: false, reason: 'no-face' });
  });

  it('turning the head far to either side is away', () => {
    expect(classifyFrame(face({ headYaw: 45 }), CFG).reason).toBe('left');
    expect(classifyFrame(face({ headYaw: -45 }), CFG).reason).toBe('right');
  });

  it('looking down at a phone (head + eyes) is away', () => {
    expect(classifyFrame(face({ headPitch: -20, eyeY: -0.5 }), CFG).reason).toBe('down');
  });

  it('eyes alone can take gaze off screen with the head still', () => {
    expect(classifyFrame(face({ headYaw: 10, eyeX: 0.7 }), CFG).reason).toBe('left');
  });

  it('turning the head but keeping the eyes on the screen stays on screen', () => {
    // Head 30° left, eyes compensate 0.6 × 30° = 18° right → gaze 12°
    expect(classifyFrame(face({ headYaw: 30, eyeX: -0.6 }), CFG).onScreen).toBe(true);
  });

  it('respects the calibrated neutral direction', () => {
    const cfg = { ...CFG, neutralPitch: -15 };
    // Webcam above the screen: looking at the screen means head pitched down a bit.
    expect(classifyFrame(face({ headPitch: -30 }), cfg).onScreen).toBe(true);
    expect(classifyFrame(face({ headPitch: -30 }), CFG).onScreen).toBe(false);
  });

  it('tightens the limits while away (hysteresis)', () => {
    const f = face({ headYaw: CFG.yawLimit - 1 });
    expect(classifyFrame(f, CFG, false).onScreen).toBe(true);
    expect(classifyFrame(f, CFG, true).onScreen).toBe(false);
  });

  it('closed eyes are flagged', () => {
    expect(classifyFrame(face({ eyeClosed: 0.9 }), CFG)).toMatchObject({ onScreen: false, reason: 'eyes-closed' });
  });
});

// ---------- temporal filter ----------

describe('AttentionFilter', () => {
  it('starts attending', () => {
    expect(new AttentionFilter().update(face(), 0).attending).toBe(true);
  });

  it('ignores blinks', () => {
    const f = new AttentionFilter();
    run(f, face(), 500, 0);
    const { res } = run(f, face({ eyeClosed: 0.95 }), 250, 600);
    expect(res.attending).toBe(true);
  });

  it('long eye closure becomes away', () => {
    const f = new AttentionFilter();
    run(f, face(), 500, 0);
    const { res } = run(f, face({ eyeClosed: 0.95 }), 700, 600);
    expect(res).toMatchObject({ attending: false, awayReason: 'eyes-closed' });
  });

  it('ignores a single-frame glitch (debounce)', () => {
    const f = new AttentionFilter();
    run(f, face(), 500, 0);
    expect(f.update(NO_FACE, 566).attending).toBe(true);
    expect(f.update(face(), 632).attending).toBe(true);
  });

  it('goes away after the verdict holds, and comes back', () => {
    const f = new AttentionFilter();
    const a = run(f, face(), 300, 0);
    const b = run(f, face({ headYaw: 50 }), 200, a.t + 66);
    expect(b.res).toMatchObject({ attending: false, awayReason: 'left' });
    const c = run(f, face(), 200, b.t + 66);
    expect(c.res).toMatchObject({ attending: true, awayReason: null });
  });

  it('reset() goes back to attending', () => {
    const f = new AttentionFilter();
    run(f, NO_FACE, 500, 0);
    f.reset();
    expect(f.update(face(), 1000).attending).toBe(true);
  });
});
