import type { AttentionConfig, AwayReason } from './attention';
import type { Calibration } from './calibration';

/**
 * Evaluation logs (M6, parameter tuning). Pure: no browser APIs, so the offline replay script
 * (eval/tune.mjs) and the tests can use the same types and schedule.
 *
 * A *scripted* session plays spoken cues on a random schedule; the cue times are the ground
 * truth for what the viewer was doing. A *free* session has no cues: the viewer just watches,
 * so its pauses are only counted. A *calibration* test session (eval/calibration.mjs) asks the
 * viewer to look at points on and just off the screen, to compare calibrations.
 */

export type SessionKind = 'scripted' | 'free' | 'calibration';

/**
 *  glance: quick look at the phone and straight back (self-timed)   → should NOT pause
 *  away:   look at the phone until the "back" cue (3–6 s)           → SHOULD pause, then rewind
 *  corner: look at a screen corner until "back" (3 s)               → should NOT pause
 */
export type CueKind = 'glance' | 'away' | 'corner' | 'target';

/** Calibration test: how to look at the target. */
export type LookStyle = 'eyes' | 'head' | 'natural';

export interface PlannedCue {
  kind: CueKind;
  /** What is spoken, e.g. "look away", "top left". */
  say: string;
  /** When to speak it, ms after the session starts. */
  at: number;
  /** For away/corner/target: how long until "back" is spoken, ms. */
  holdMs?: number;
  /** Calibration test only: target name, whether it is on the screen, and how to look at it. */
  target?: string;
  onScreen?: boolean;
  style?: LookStyle;
}

export interface LoggedCue extends PlannedCue {
  /** performance.now() when the cue was actually spoken (content-script clock). */
  cueAt: number;
  /** performance.now() when "back" was spoken (away/corner only). */
  backAt?: number;
}

export interface EvalFrame {
  /** performance.now() when the attention update arrived in the YouTube tab. */
  t: number;
  /** Filtered decision (what the state machine uses). */
  attending: boolean;
  /** Instant per-frame verdict, before filtering. */
  onScreen: boolean;
  reason: AwayReason | null;
  faceFound: boolean;
  /** Raw features [headYaw, headPitch, headRoll, eyeX, eyeY, eyeClosed], for re-classifying offline. */
  f?: number[];
}

export interface EvalLog {
  version: 1;
  kind: SessionKind;
  /** ISO date, for the file name and the report. */
  createdAt: string;
  /** performance.now() at start / end of recording. */
  startedAt: number;
  endedAt: number;
  /** false if the session was stopped before the last cue. */
  complete: boolean;
  /** Live settings during recording (the replay tries other values). */
  settings: { lookAwayThreshold: number; rewindBuffer: number; resumeDelay: number };
  calibration: Calibration | null;
  attentionConfig: AttentionConfig;
  cues: LoggedCue[];
  frames: EvalFrame[];
}

// ------------------------------------------------------------------ schedule

/** Small seeded random generator (mulberry32), so a schedule can be reproduced from its seed. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const SCHEDULE = {
  /** Watching time before the first cue and after the last one. */
  leadMs: 5000,
  tailMs: 5000,
  /** Watching time between cues (after "back" / after a glance). */
  gapMinMs: 6000,
  gapMaxMs: 11000,
  /** A glance (cue → look → back) is assumed over within this time. */
  glanceMs: 2500,
  awayHoldsMs: [3000, 4000, 5000, 6000, 3000, 4000, 5000, 6000],
  cornerHoldMs: 3000,
  corners: ['top left', 'top right', 'bottom left', 'bottom right'],
  perKind: 8,
} as const;

/**
 * 24 cues (8 glances, 8 look-aways, 8 corners) in random order with random watching gaps.
 * About 5 minutes long.
 */
export function makeSchedule(rand: () => number): PlannedCue[] {
  const S = SCHEDULE;
  const items: Omit<PlannedCue, 'at'>[] = [];
  for (let i = 0; i < S.perKind; i++) {
    items.push({ kind: 'glance', say: 'glance' });
    items.push({ kind: 'away', say: 'look away', holdMs: S.awayHoldsMs[i % S.awayHoldsMs.length] });
    items.push({ kind: 'corner', say: S.corners[i % S.corners.length]!, holdMs: S.cornerHoldMs });
  }
  // Fisher–Yates shuffle.
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [items[i], items[j]] = [items[j]!, items[i]!];
  }
  let at = S.leadMs;
  return items.map((item) => {
    const cue = { ...item, at };
    at += (item.holdMs ?? S.glanceMs) + S.gapMinMs + rand() * (S.gapMaxMs - S.gapMinMs);
    return cue;
  });
}

/** Total length of a schedule, ms. */
export function scheduleLength(cues: PlannedCue[]): number {
  const last = cues[cues.length - 1];
  return last ? last.at + (last.holdMs ?? SCHEDULE.glanceMs) + SCHEDULE.tailMs : SCHEDULE.tailMs;
}

/** File name for a downloaded log, e.g. gazepause-scripted-2026-12-06-1432.json */
export function logFileName(log: Pick<EvalLog, 'kind' | 'createdAt'>): string {
  const d = new Date(log.createdAt);
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
  return `gazepause-${log.kind}-${stamp}.json`;
}

// ------------------------------------------------------------------ calibration test

export const CAL_TEST = {
  leadMs: 4000,
  /** Looking at the target, until "back". */
  holdMs: 3000,
  /** Back at the video centre between targets. */
  gapMs: 2500,
  /** On-screen targets, each looked at twice: eyes only, then (elsewhere in the order) head turn. */
  onScreen: ['top left', 'top', 'top right', 'right', 'bottom right', 'bottom', 'bottom left', 'left'],
  /** Just off the screen: looked at naturally. */
  offScreen: ['keyboard', 'left of the screen', 'right of the screen', 'above the screen'],
} as const;

/**
 * Calibration test: 16 on-screen cues (8 points × eyes only / head turn) and 4 just-off-screen
 * cues, shuffled. About 2 minutes.
 */
export function makeCalibrationTestSchedule(rand: () => number): PlannedCue[] {
  const C = CAL_TEST;
  const items: Omit<PlannedCue, 'at'>[] = [];
  for (const target of C.onScreen) {
    items.push({ kind: 'target', target, onScreen: true, style: 'eyes', say: `eyes, ${target}`, holdMs: C.holdMs });
    items.push({ kind: 'target', target, onScreen: true, style: 'head', say: `head, ${target}`, holdMs: C.holdMs });
  }
  for (const target of C.offScreen) {
    items.push({ kind: 'target', target, onScreen: false, style: 'natural', say: target, holdMs: C.holdMs });
  }
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [items[i], items[j]] = [items[j]!, items[i]!];
  }
  let at = C.leadMs;
  return items.map((item) => {
    const cue = { ...item, at };
    at += C.holdMs + C.gapMs;
    return cue;
  });
}
