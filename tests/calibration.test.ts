import { beforeEach, describe, expect, it } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { DEFAULT_ATTENTION_CONFIG, classifyFrame, rawGaze, type FaceFeatures } from '@/shared/attention';
import {
  CALIBRATION_RULES,
  attentionConfigFor,
  clearCalibration,
  computeCalibration,
  computeTwoStepCalibration,
  fitEyeGain,
  toGaze,
  type FeatureSample,
  type FeatureSamples,
  getCalibration,
  median,
  normalizeCalibration,
  saveCalibration,
  type CalibrationSamples,
  type GazeSample,
} from '@/shared/calibration';

/** n samples around (yaw, pitch) with a little deterministic jitter. */
function around(yaw: number, pitch: number, n = 20, jitter = 0.5): GazeSample[] {
  return Array.from({ length: n }, (_, i) => ({
    yaw: yaw + jitter * Math.sin(i * 1.7),
    pitch: pitch + jitter * Math.cos(i * 2.3),
  }));
}

/**
 * A typical laptop: the camera sits above the screen, so looking at the centre reads as
 * ~12° down and a little to one side. The screen spans about ±18° wide and ±11° tall.
 */
function laptopSamples(): CalibrationSamples {
  const cy = 3, cp = -12;
  return {
    center: around(cy, cp),
    'top-left': around(cy + 18, cp + 11),
    'top-right': around(cy - 18, cp + 11),
    'bottom-right': around(cy - 18, cp - 11),
    'bottom-left': around(cy + 18, cp - 11),
  };
}

const face = (headYaw: number, headPitch: number): FaceFeatures => ({
  faceFound: true,
  headYaw,
  headPitch,
  headRoll: 0,
  eyeX: 0,
  eyeY: 0,
  eyeClosed: 0,
});

describe('median', () => {
  it('handles odd, even and unsorted input', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNaN();
  });
});

describe('computeCalibration', () => {
  it('uses the centre as the neutral point', () => {
    const r = computeCalibration(laptopSamples(), 1000);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.calibration.neutralYaw).toBeCloseTo(3, 0);
    expect(r.calibration.neutralPitch).toBeCloseTo(-12, 0);
    expect(r.calibration.createdAt).toBe(1000);
    expect(r.warnings).toEqual([]);
  });

  it('sizes the box to the measured screen plus the margin', () => {
    const r = computeCalibration(laptopSamples());
    if (!r.ok) throw new Error(r.error);
    const c = r.calibration;
    expect(c.measured.left).toBeCloseTo(18, 0);
    expect(c.measured.right).toBeCloseTo(18, 0);
    expect(c.measured.up).toBeCloseTo(11, 0);
    expect(c.measured.down).toBeCloseTo(11, 0);
    expect(c.yawLimit).toBeCloseTo(18 + CALIBRATION_RULES.marginDeg, 0);
    expect(c.pitchUpLimit).toBeCloseTo(11 + CALIBRATION_RULES.marginDeg, 0);
    expect(c.pitchDownLimit).toBeCloseTo(-(11 + CALIBRATION_RULES.marginDeg), 0);
  });

  it('ignores a few outlier frames (median)', () => {
    const s = laptopSamples();
    s.center = [...around(3, -12, 20), { yaw: 60, pitch: 40 }, { yaw: -50, pitch: -40 }, { yaw: 70, pitch: 0 }];
    const r = computeCalibration(s);
    if (!r.ok) throw new Error(r.error);
    expect(r.calibration.neutralYaw).toBeCloseTo(3, 0);
    expect(r.calibration.neutralPitch).toBeCloseTo(-12, 0);
  });

  it('fails (naming the dot) when a dot has too few face frames', () => {
    const s = laptopSamples();
    s['top-right'] = around(0, 0, CALIBRATION_RULES.minSamples - 1);
    const r = computeCalibration(s);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.target).toBe('top-right');
    expect(r.error).toMatch(/top-right/);
  });

  it('clamps a tiny screen to the minimum box and warns', () => {
    const s: CalibrationSamples = {
      center: around(0, 0),
      'top-left': around(1, 1),
      'top-right': around(-1, 1),
      'bottom-right': around(-1, -1),
      'bottom-left': around(1, -1),
    };
    const r = computeCalibration(s);
    if (!r.ok) throw new Error(r.error);
    expect(r.calibration.yawLimit).toBe(CALIBRATION_RULES.yawLimit.min);
    expect(r.calibration.pitchUpLimit).toBe(CALIBRATION_RULES.pitchUpLimit.min);
    expect(r.calibration.pitchDownLimit).toBe(-CALIBRATION_RULES.pitchDownLimit.min);
    expect(r.warnings.length).toBe(2); // width and height
  });

  it('clamps a huge screen to the maximum box', () => {
    const s: CalibrationSamples = {
      center: around(0, 0),
      'top-left': around(80, 70),
      'top-right': around(-80, 70),
      'bottom-right': around(-80, -70),
      'bottom-left': around(80, -70),
    };
    const r = computeCalibration(s);
    if (!r.ok) throw new Error(r.error);
    expect(r.calibration.yawLimit).toBe(CALIBRATION_RULES.yawLimit.max);
    expect(r.calibration.pitchUpLimit).toBe(CALIBRATION_RULES.pitchUpLimit.max);
    expect(r.calibration.pitchDownLimit).toBe(-CALIBRATION_RULES.pitchDownLimit.max);
  });

  it('detects reversed left/right (sign problem) and falls back to the default width', () => {
    const s = laptopSamples();
    // swap left and right corners
    [s['top-left'], s['top-right']] = [s['top-right'], s['top-left']];
    [s['bottom-left'], s['bottom-right']] = [s['bottom-right'], s['bottom-left']];
    const r = computeCalibration(s);
    if (!r.ok) throw new Error(r.error);
    expect(r.calibration.yawLimit).toBe(DEFAULT_ATTENTION_CONFIG.yawLimit);
    expect(r.warnings.some((w) => /reversed/.test(w))).toBe(true);
  });

  it('every corner ends up inside the box, even when the two corners of an edge differ', () => {
    // Like a real laptop: gaze reads further right at top-right than at bottom-right, and the
    // bottom-left corner barely reads below the centre.
    const s: CalibrationSamples = {
      center: around(0, -6),
      'top-left': around(9, 0),
      'top-right': around(-24, 0),
      'bottom-right': around(-12, -18),
      'bottom-left': around(10, -7),
    };
    const r = computeCalibration(s);
    if (!r.ok) throw new Error(r.error);
    const cfg = attentionConfigFor(r.calibration);
    for (const t of ['top-left', 'top-right', 'bottom-right', 'bottom-left'] as const) {
      const p = r.calibration.corners![t]!;
      expect(Math.abs(p.yaw)).toBeLessThanOrEqual(cfg.yawLimit - CALIBRATION_RULES.marginDeg + 0.5);
      expect(p.pitch).toBeLessThanOrEqual(cfg.pitchUpLimit);
      expect(p.pitch).toBeGreaterThanOrEqual(cfg.pitchDownLimit);
    }
    expect(r.calibration.measured.right).toBeCloseTo(24, 0); // top-right, not the average 18
    expect(r.calibration.measured.down).toBeCloseTo(12, 0); // bottom-right, not the average 6.5
  });

  it('raises the eyes-closed threshold above how closed the eyes look at the bottom dots', () => {
    const s = laptopSamples();
    const withClosed = (pts: GazeSample[], closed: number) => pts.map((p) => ({ ...p, closed }));
    s.center = withClosed(s.center!, 0.1);
    s['top-left'] = withClosed(s['top-left']!, 0.05);
    s['top-right'] = withClosed(s['top-right']!, 0.05);
    s['bottom-left'] = withClosed(s['bottom-left']!, 0.5); // eyelids lowered
    s['bottom-right'] = withClosed(s['bottom-right']!, 0.55);
    const r = computeCalibration(s);
    if (!r.ok) throw new Error(r.error);
    expect(r.calibration.closedThreshold).toBeCloseTo(0.75);
    expect(attentionConfigFor(r.calibration).closedThreshold).toBeCloseTo(0.75);
    // Looking at the bottom of the screen with lowered lids is no longer "eyes closed".
    const lowered = { ...face(3, -12 - 11), eyeClosed: 0.6 };
    expect(classifyFrame(lowered, attentionConfigFor(r.calibration)).onScreen).toBe(true);
    expect(classifyFrame(lowered, DEFAULT_ATTENTION_CONFIG).eyesClosed).toBe(true);
  });

  it('keeps the default eyes-closed threshold when the eyes stay open, and caps it', () => {
    const s = laptopSamples();
    for (const k of Object.keys(s) as (keyof CalibrationSamples)[]) s[k] = s[k]!.map((p) => ({ ...p, closed: 0.1 }));
    const r1 = computeCalibration(s);
    if (!r1.ok) throw new Error(r1.error);
    expect(r1.calibration.closedThreshold).toBe(DEFAULT_ATTENTION_CONFIG.closedThreshold);
    s['bottom-left'] = s['bottom-left']!.map((p) => ({ ...p, closed: 0.8 }));
    const r2 = computeCalibration(s);
    if (!r2.ok) throw new Error(r2.error);
    expect(r2.calibration.closedThreshold).toBe(CALIBRATION_RULES.closedMax);
  });

  it('warns when the gaze wobbled at the centre dot', () => {
    const s = laptopSamples();
    s.center = around(3, -12, 20, 12);
    const r = computeCalibration(s);
    if (!r.ok) throw new Error(r.error);
    expect(r.calibration.centerSpread).toBeGreaterThan(CALIBRATION_RULES.maxCenterSpread);
    expect(r.warnings.some((w) => /centre dot/.test(w))).toBe(true);
  });
});

describe('calibrated classifier', () => {
  const r = computeCalibration(laptopSamples());
  if (!r.ok) throw new Error(r.error);
  const cfg = attentionConfigFor(r.calibration);

  it('watching the centre of a laptop screen counts as on screen (but not with defaults)', () => {
    // Head turned to the centre of the screen, i.e. 12° below the camera, 3° to the left.
    const watching = face(3, -12);
    expect(classifyFrame(watching, cfg).onScreen).toBe(true);
    // With the defaults the dot sits off-centre: 12° down of a 25° allowance.
    expect(classifyFrame(watching, DEFAULT_ATTENTION_CONFIG).gazePitch).toBeCloseTo(-12);
    expect(classifyFrame(watching, cfg).gazePitch).toBeCloseTo(0, 0);
  });

  it('the screen corners are inside the box; a bit beyond the margin is away', () => {
    expect(classifyFrame(face(3 + 18, -12 - 11), cfg).onScreen).toBe(true);
    expect(classifyFrame(face(3 + 18 + 8, -12), cfg)).toMatchObject({ onScreen: false, reason: 'left' });
    expect(classifyFrame(face(3, -12 - 11 - 8), cfg)).toMatchObject({ onScreen: false, reason: 'down' });
  });

  it('rawGaze is head + gain · eyes', () => {
    const f = { ...face(10, -5), eyeX: 0.2, eyeY: -0.4 };
    expect(rawGaze(f, cfg)).toEqual({ yaw: 10 + cfg.eyeYawGain * 0.2, pitch: -5 + cfg.eyePitchGain * -0.4 });
  });

  it('no calibration means the defaults', () => {
    expect(attentionConfigFor(null)).toEqual(DEFAULT_ATTENTION_CONFIG);
  });
});

describe('normalizeCalibration + storage', () => {
  beforeEach(() => fakeBrowser.reset());
  const r = computeCalibration(laptopSamples());
  if (!r.ok) throw new Error(r.error);
  const cal = r.calibration;

  it('accepts a valid calibration and rejects malformed data', () => {
    expect(normalizeCalibration(cal)).toEqual(cal);
    expect(normalizeCalibration(null)).toBeNull();
    expect(normalizeCalibration({ ...cal, version: 2 })).toBeNull();
    expect(normalizeCalibration({ ...cal, yawLimit: NaN })).toBeNull();
    expect(normalizeCalibration({ ...cal, pitchDownLimit: 5 })).toBeNull();
    expect(normalizeCalibration({ ...cal, measured: undefined })).toBeNull();
    expect(normalizeCalibration({ ...cal, closedThreshold: 3 })).toBeNull();
    const { closedThreshold: _, corners: __, ...older } = cal; // calibrations saved before these fields
    expect(normalizeCalibration(older)).toEqual(older);
  });

  it('saves, loads and clears', async () => {
    expect(await getCalibration()).toBeNull();
    await saveCalibration(cal);
    expect(await getCalibration()).toEqual(cal);
    await clearCalibration();
    expect(await getCalibration()).toBeNull();
  });
});

// ------------------------------------------------------------------ two-step (eye gain fit)

/**
 * Simulated person whose eyes are really worth `gain` degrees per unit (not the default 30/25).
 * Laptop: centre of screen at (yaw 3, pitch −12) from the camera; corners ±18° / ±11° around it.
 */
function twoStepPerson(gain: { yaw: number; pitch: number }, n = 20) {
  const centre = { yaw: 3, pitch: -12 };
  const target: Record<string, { yaw: number; pitch: number }> = {
    center: centre,
    'top-left': { yaw: centre.yaw + 18, pitch: centre.pitch + 11 },
    'top-right': { yaw: centre.yaw - 18, pitch: centre.pitch + 11 },
    'bottom-right': { yaw: centre.yaw - 18, pitch: centre.pitch - 11 },
    'bottom-left': { yaw: centre.yaw + 18, pitch: centre.pitch - 11 },
  };
  const jitter = (i: number) => 0.3 * Math.sin(i * 1.7);
  const make = (id: string, headShare: number): FeatureSample[] =>
    Array.from({ length: n }, (_, i) => {
      const t = target[id]!;
      // headShare of the movement (from the screen centre) is done by the head, the rest by the eyes
      const headYaw = centre.yaw + headShare * (t.yaw - centre.yaw) + jitter(i);
      const headPitch = centre.pitch + headShare * (t.pitch - centre.pitch) + jitter(i + 3);
      return {
        headYaw,
        headPitch,
        eyeX: (t.yaw - headYaw) / gain.yaw,
        eyeY: (t.pitch - headPitch) / gain.pitch,
        eyeClosed: 0.1,
      };
    });
  const eyesStep: FeatureSamples = {};
  const headStep: FeatureSamples = {};
  for (const id of Object.keys(target)) {
    eyesStep[id as keyof FeatureSamples] = make(id, 0.1); // head mostly still
    if (id !== 'center') headStep[id as keyof FeatureSamples] = make(id, 0.85); // head does most of it
  }
  return { eyesStep, headStep };
}

describe('fitEyeGain', () => {
  it('recovers the gain from exact data', () => {
    // Δhead = g · Δeye with g = 40
    const fit = fitEyeGain([16, -16, 8, -8], [0.4, -0.4, 0.2, -0.2], 30);
    expect(fit).toEqual({ gain: 40, fitted: true, residualDeg: 0 });
  });

  it('falls back to the default when both steps were done the same way', () => {
    const fit = fitEyeGain([1, -1, 0.5, -0.5], [0.02, -0.01, 0.01, 0], 30);
    expect(fit.fitted).toBe(false);
    expect(fit.gain).toBe(30);
  });

  it('falls back when the result is implausible (negative or huge)', () => {
    expect(fitEyeGain([16, -16], [-0.4, 0.4], 30).fitted).toBe(false); // negative
    expect(fitEyeGain([60, -60], [0.15, -0.15], 30).fitted).toBe(false); // 400°/unit
  });
});

describe('computeTwoStepCalibration', () => {
  it("fits this person's eye gains (not the defaults)", () => {
    const { eyesStep, headStep } = twoStepPerson({ yaw: 40, pitch: 45 });
    const r = computeTwoStepCalibration(eyesStep, headStep, 5);
    if (!r.ok) throw new Error(r.error);
    expect(r.calibration.mode).toBe('two-step');
    expect(r.calibration.eyeGains!.yaw.fitted).toBe(true);
    expect(r.calibration.eyeGains!.yaw.gain).toBeCloseTo(40, 0);
    expect(r.calibration.eyeGains!.pitch.gain).toBeCloseTo(45, 0);
    expect(r.calibration.eyeGains!.yaw.residualDeg).toBeLessThan(1);
    const cfg = attentionConfigFor(r.calibration);
    expect(cfg.eyeYawGain).toBeCloseTo(40, 0);
    expect(cfg.eyePitchGain).toBeCloseTo(45, 0);
  });

  it('with fitted gains, the screen comes out at its real size, and both steps agree', () => {
    const { eyesStep, headStep } = twoStepPerson({ yaw: 40, pitch: 45 });
    const r = computeTwoStepCalibration(eyesStep, headStep);
    if (!r.ok) throw new Error(r.error);
    const m = r.calibration.measured;
    expect(m.left).toBeCloseTo(18, 0);
    expect(m.right).toBeCloseTo(18, 0);
    expect(m.up).toBeCloseTo(11, 0);
    expect(m.down).toBeCloseTo(11, 0);
    expect(r.calibration.neutralPitch).toBeCloseTo(-12, 0);
  });

  it('the default gains would have mis-measured the same person (why fitting helps)', () => {
    const { eyesStep, headStep } = twoStepPerson({ yaw: 40, pitch: 45 });
    // one-step with default gains on the eyes-only data: the screen looks much smaller
    const oneStep = computeCalibration(toGaze(eyesStep, { yaw: 30, pitch: 25 }));
    if (!oneStep.ok) throw new Error(oneStep.error);
    expect(oneStep.calibration.measured.up).toBeLessThan(8); // real: 11
    // and the two steps disagree: same corner, different gaze with default gains
    const a = toGaze(eyesStep, { yaw: 30, pitch: 25 })['top-left']!;
    const b = toGaze(headStep, { yaw: 30, pitch: 25 })['top-left']!;
    expect(Math.abs(median(a.map((p) => p.pitch)) - median(b.map((p) => p.pitch)))).toBeGreaterThan(3);
  });

  it('falls back to default gains (with a warning) if step 2 was done like step 1', () => {
    const { eyesStep } = twoStepPerson({ yaw: 40, pitch: 45 });
    const sameAgain: FeatureSamples = { ...eyesStep };
    delete sameAgain.center;
    const r = computeTwoStepCalibration(eyesStep, sameAgain);
    if (!r.ok) throw new Error(r.error);
    expect(r.calibration.eyeGains!.yaw).toMatchObject({ fitted: false, gain: 30 });
    expect(r.warnings.some((w) => /Couldn't fit the left\/right eye gain/.test(w))).toBe(true);
  });

  it('reports which step and dot lost the face', () => {
    const { eyesStep, headStep } = twoStepPerson({ yaw: 40, pitch: 45 });
    headStep['bottom-left'] = headStep['bottom-left']!.slice(0, 2);
    const r = computeTwoStepCalibration(eyesStep, headStep);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/Step 2.*bottom-left/);
  });

  it('stored two-step calibrations validate; bad gains are rejected', () => {
    const { eyesStep, headStep } = twoStepPerson({ yaw: 40, pitch: 45 });
    const r = computeTwoStepCalibration(eyesStep, headStep);
    if (!r.ok) throw new Error(r.error);
    expect(normalizeCalibration(r.calibration)).toEqual(r.calibration);
    const bad = { ...r.calibration, eyeGains: { ...r.calibration.eyeGains!, yaw: { gain: 500, fitted: true, residualDeg: 0 } } };
    expect(normalizeCalibration(bad)).toBeNull();
  });
});
