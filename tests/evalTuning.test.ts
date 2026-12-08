import { describe, expect, it } from 'vitest';
import { makeSchedule, scheduleLength, seededRandom, logFileName, type EvalLog, type LoggedCue } from '@/shared/evalLog';
import { DEFAULT_ATTENTION_CONFIG } from '@/shared/attention';
import { choose, quantile, replay, scoreSession, sweep } from '../eval/analyze.ts';

const FRAME_MS = 66;

/**
 * Builds a fake log: `away(t)` says whether gaze is off-screen at time t (ms from start).
 * The filtered `attending` follows the raw verdict 100 ms later (like the real filter).
 */
function fakeLog(cues: LoggedCue[], durationMs: number, away: (t: number) => boolean, kind: EvalLog['kind'] = 'scripted'): EvalLog {
  const frames = [];
  for (let t = 0; t <= durationMs; t += FRAME_MS) {
    frames.push({ t, attending: !away(t - 100), onScreen: !away(t), reason: null, faceFound: true });
  }
  return {
    version: 1,
    kind,
    createdAt: '2026-12-06T14:32:00.000Z',
    startedAt: 0,
    endedAt: durationMs,
    complete: true,
    settings: { lookAwayThreshold: 1.2, rewindBuffer: 1, resumeDelay: 0.3 },
    calibration: null,
    attentionConfig: DEFAULT_ATTENTION_CONFIG,
    cues,
    frames,
  };
}

const glance = (at: number): LoggedCue => ({ kind: 'glance', say: 'glance', at, cueAt: at });
const awayCue = (at: number, hold: number): LoggedCue => ({ kind: 'away', say: 'look away', at, holdMs: hold, cueAt: at, backAt: at + hold });
const corner = (at: number): LoggedCue => ({ kind: 'corner', say: 'top left', at, holdMs: 3000, cueAt: at, backAt: at + 3000 });

// Session: glance at 5 s (gaze off 0.5–1.2 s after the cue = 0.7 s), look away at 15 s for 4 s
// (gaze off from +0.6 s to back +0.5 s, with a 250 ms flicker back to the screen at +2.5 s),
// corner at 30 s (stays on screen).
const cues = [glance(5000), awayCue(15000, 4000), corner(30000)];
const inRange = (t: number, a: number, b: number) => t >= a && t < b;
const log = fakeLog(cues, 40000, (t) => {
  if (inRange(t, 5500, 6200)) return true;
  if (inRange(t, 17500, 17750)) return false; // flicker
  return inRange(t, 15600, 19500);
});

describe('schedule', () => {
  it('has 8 of each cue kind, in time order, about 5 minutes long', () => {
    const plan = makeSchedule(seededRandom(42));
    expect(plan).toHaveLength(24);
    for (const k of ['glance', 'away', 'corner']) expect(plan.filter((c) => c.kind === k)).toHaveLength(8);
    for (let i = 1; i < plan.length; i++) expect(plan[i]!.at).toBeGreaterThan(plan[i - 1]!.at);
    const min = scheduleLength(plan) / 60000;
    expect(min).toBeGreaterThan(4);
    expect(min).toBeLessThan(6.5);
  });

  it('is reproducible from its seed', () => {
    expect(makeSchedule(seededRandom(7))).toEqual(makeSchedule(seededRandom(7)));
  });

  it('names log files by kind and local time', () => {
    expect(logFileName({ kind: 'free', createdAt: new Date(2026, 11, 6, 9, 5).toISOString() })).toBe(
      'gazepause-free-2026-12-06-0905.json',
    );
  });
});

describe('replay and scoring', () => {
  it('a short T pauses on the glance (false pause); a longer T does not', () => {
    expect(scoreSession(log, 0.6, 0.3).falsePauses.glance).toBe(1);
    const s = scoreSession(log, 1.2, 0.3);
    expect(s.falsePauses).toEqual({ glance: 0, corner: 0, watching: 0 });
    expect(s.missed).toBe(0);
    expect(s.awayEvents).toBe(1);
  });

  it('a T longer than the look-away misses it', () => {
    const long = fakeLog([awayCue(5000, 3000)], 15000, (t) => inRange(t, 5600, 8500));
    expect(scoreSession(long, 2.5, 0.3).missed).toBe(0); // gaze off 2.9 s > 2.5 s
    const short = fakeLog([awayCue(5000, 3000)], 15000, (t) => inRange(t, 5600, 7400));
    expect(scoreSession(short, 2.5, 0.3).missed).toBe(1);
  });

  it('a short D resumes on the flicker (accidental resume); a longer D does not', () => {
    expect(scoreSession(log, 1.2, 0.1).accidentalResumes).toBe(1);
    expect(scoreSession(log, 1.2, 0.3).accidentalResumes).toBe(0);
  });

  it('measures unwatched time from when gaze actually left', () => {
    const [u] = scoreSession(log, 1.2, 0.3).unwatched;
    // gaze left at ~15.6 s, filtered 100 ms later, pause T = 1.2 s after that
    expect(u).toBeGreaterThan(1.25);
    expect(u).toBeLessThan(1.5);
  });

  it('free-session pauses are counted, not scored as false (no ground truth)', () => {
    const free = fakeLog([], 20000, (t) => inRange(t, 5000, 8000), 'free');
    const s = scoreSession(free, 1.2, 0.3);
    expect(s.freePauses).toBe(1);
    expect(s.falsePauses.watching).toBe(0);
    expect(replay(free, 1.2, 0.3).resumes).toHaveLength(1);
  });
});

describe('choice', () => {
  it('picks the smallest T without false pauses, the smallest safe D, and B from the unwatched time', () => {
    const c = choose(sweep([log]));
    expect(c.T).toBe(0.8);
    expect(c.D).toBe(0.3);
    expect(c.B).toBe(0.5);
  });

  it('quantile interpolates', () => {
    expect(quantile([1, 2, 3, 4, 5], 0.5)).toBe(3);
    expect(quantile([0, 10], 0.95)).toBeCloseTo(9.5);
    expect(quantile([], 0.5)).toBeNaN();
  });
});
