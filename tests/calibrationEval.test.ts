import { describe, expect, it } from 'vitest';
import { CAL_TEST, makeCalibrationTestSchedule, scheduleLength, seededRandom, type EvalLog, type LoggedCue } from '@/shared/evalLog';
import { attentionConfigFor, type Calibration } from '@/shared/calibration';
import { DEFAULT_ATTENTION_CONFIG } from '@/shared/attention';
import { boxMargin, compare, configFor, modeOf, scoreCues, SETTLE_MS } from '../eval/calibration.ts';

const cal = (over: Partial<Calibration> = {}): Calibration => ({
  version: 1,
  neutralYaw: 2,
  neutralPitch: -10,
  yawLimit: 20,
  pitchUpLimit: 12,
  pitchDownLimit: -15,
  measured: { left: 15, right: 14, up: 7, down: 10 },
  closedThreshold: 0.7,
  centerSpread: 0.5,
  createdAt: 0,
  ...over,
});
const twoStep = cal({
  mode: 'two-step',
  eyeGains: { yaw: { gain: 20, fitted: true, residualDeg: 1 }, pitch: { gain: 18, fitted: true, residualDeg: 1 } },
});

describe('calibration test schedule', () => {
  it('has every on-screen point with eyes and head, plus the off-screen targets, about 2 minutes', () => {
    const plan = makeCalibrationTestSchedule(seededRandom(1));
    expect(plan).toHaveLength(CAL_TEST.onScreen.length * 2 + CAL_TEST.offScreen.length);
    for (const t of CAL_TEST.onScreen) {
      expect(plan.filter((c) => c.target === t).map((c) => c.style).sort()).toEqual(['eyes', 'head']);
    }
    expect(plan.filter((c) => !c.onScreen)).toHaveLength(CAL_TEST.offScreen.length);
    const min = scheduleLength(plan) / 60000;
    expect(min).toBeGreaterThan(1.5);
    expect(min).toBeLessThan(2.5);
  });
});

describe('calibration comparison', () => {
  it('builds the same classifier config as the extension', () => {
    for (const c of [null, cal(), twoStep]) expect(configFor(c)).toEqual(attentionConfigFor(c));
    expect(modeOf(twoStep)).toBe('two-step');
    expect(modeOf(cal())).toBe('one-step');
    expect(modeOf(null)).toBe('none');
  });

  it('box margin is positive inside, negative outside', () => {
    const c = configFor(cal());
    expect(boxMargin(0, 0, c)).toBe(12);
    expect(boxMargin(25, 0, c)).toBe(-5);
    expect(boxMargin(0, -18, c)).toBe(-3);
  });

  it('scores frames after the settle time, and the eye gain decides eyes-only targets', () => {
    // Eyes-only look to the left: head still, eyeX 0.8. Default gain 30 → 24° (outside a 20° box,
    // after the 2° neutral: 22°); fitted gain 20 → 16 − 2 = 14° (inside).
    const eyes: LoggedCue = { kind: 'target', say: 'eyes, left', target: 'left', onScreen: true, style: 'eyes', at: 0, holdMs: 3000, cueAt: 1000, backAt: 4000 };
    // Off-screen look: head turned 35° (outside for both).
    const off: LoggedCue = { kind: 'target', say: 'left of the screen', target: 'left of the screen', onScreen: false, style: 'natural', at: 0, holdMs: 3000, cueAt: 5000, backAt: 8000 };
    const frames = [];
    for (let t = 0; t < 9000; t += 100) {
      const inEyes = t >= 1000 && t < 4000;
      const inOff = t >= 5000 && t < 8000;
      const f = inEyes ? [0, -10, 0, 0.8, 0, 0] : inOff ? [35, -10, 0, 0, 0, 0] : [2, -10, 0, 0, 0, 0];
      frames.push({ t, attending: true, onScreen: true, reason: null, faceFound: true, f });
    }
    const log = { kind: 'calibration', cues: [eyes, off], frames } as unknown as EvalLog;

    const one = scoreCues(log, configFor(cal()));
    const expectedFrames = (3000 - SETTLE_MS) / 100;
    expect(one[0]).toMatchObject({ frames: expectedFrames, correct: 0 });
    expect(one[0]!.clearance).toBeCloseTo(-2);
    expect(one[1]).toMatchObject({ correct: expectedFrames });
    expect(one[1]!.clearance).toBeCloseTo(13);

    const two = compare(scoreCues(log, configFor(twoStep)));
    expect(two.eyes.hitRate).toBe(1);
    expect(two.eyes.clearance).toBeCloseTo(6);
    expect(two.off.hitRate).toBe(1);
    expect(two.head.cues).toBe(0);
  });

  it('counts frames without a face as away', () => {
    const cue: LoggedCue = { kind: 'target', say: 'keyboard', target: 'keyboard', onScreen: false, style: 'natural', at: 0, holdMs: 3000, cueAt: 0, backAt: 3000 };
    const frames = [{ t: 2000, attending: false, onScreen: false, reason: 'no-face', faceFound: false }];
    const [r] = scoreCues({ kind: 'calibration', cues: [cue], frames } as unknown as EvalLog, DEFAULT_ATTENTION_CONFIG);
    expect(r).toMatchObject({ frames: 1, correct: 1 });
    expect(r!.clearance).toBeNaN();
  });
});
