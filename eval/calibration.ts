/**
 * Calibration comparison: scores calibrations on calibration-test sessions (see
 * makeCalibrationTestSchedule). Pure functions; the CLI is eval/calibration.mjs.
 *
 * Each test log stores the raw head/eye features of every frame and the calibration that was
 * active, so any calibration can be applied to any session ("cross-replay"). Every frame inside a
 * cue (after SETTLE_MS for the eyes to get there, until "back") is re-classified with the
 * extension's own classifyFrame():
 *   - on-screen target  → correct if classified on screen
 *   - off-screen target → correct if classified away
 * plus the *clearance*: how far (degrees) the gaze is on the correct side of the nearest box
 * edge. Positive = correct side, negative = wrong side.
 */
import { classifyFrame, DEFAULT_ATTENTION_CONFIG, type AttentionConfig, type FaceFeatures } from '../src/shared/attention.ts';
import type { Calibration } from '../src/shared/calibration.ts';
import type { EvalLog, LookStyle } from '../src/shared/evalLog.ts';

/**
 * Ignore the first part of each cue while the cue is spoken (~1 s) and the eyes/head move to the
 * target. In the recorded sessions gaze left the centre ~1.6 s after the cue started; results are
 * stable for any value from 1.5 s up (checked 0.8–2.0 s).
 */
export const SETTLE_MS = 1500;

/**
 * Same as attentionConfigFor() in src/shared/calibration.ts (that module imports browser storage,
 * so Node can't load it). A test checks the two agree.
 */
export function configFor(cal: Calibration | null): AttentionConfig {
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

export function modeOf(cal: Calibration | null): 'one-step' | 'two-step' | 'none' {
  if (!cal) return 'none';
  return cal.mode === 'two-step' ? 'two-step' : 'one-step';
}

/** Signed distance (degrees) from the gaze to the nearest box edge: + inside, − outside. */
export function boxMargin(gazeYaw: number, gazePitch: number, cfg: AttentionConfig): number {
  return Math.min(
    cfg.yawLimit - gazeYaw,
    cfg.yawLimit + gazeYaw,
    cfg.pitchUpLimit - gazePitch,
    gazePitch - cfg.pitchDownLimit,
  );
}

export interface CueResult {
  target: string;
  onScreen: boolean;
  style: LookStyle;
  /** Frames scored (no face counts as "away"). */
  frames: number;
  correct: number;
  /** Median clearance over frames with a face, degrees (NaN if none). */
  clearance: number;
}

export function median(values: number[]): number {
  if (!values.length) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

function features(f: number[]): FaceFeatures {
  const [headYaw, headPitch, headRoll, eyeX, eyeY, eyeClosed] = f as [number, number, number, number, number, number];
  return { faceFound: true, headYaw, headPitch, headRoll, eyeX, eyeY, eyeClosed };
}

/** Scores every target cue of a calibration-test session with the given classifier config. */
export function scoreCues(log: EvalLog, cfg: AttentionConfig): CueResult[] {
  const out: CueResult[] = [];
  for (const cue of log.cues) {
    if (cue.kind !== 'target' || cue.backAt === undefined || cue.onScreen === undefined) continue;
    const from = cue.cueAt + SETTLE_MS;
    let frames = 0;
    let correct = 0;
    const clear: number[] = [];
    for (const fr of log.frames) {
      if (fr.t < from || fr.t >= cue.backAt) continue;
      frames++;
      if (!fr.faceFound || !fr.f) {
        if (!cue.onScreen) correct++; // no face = away
        continue;
      }
      const v = classifyFrame(features(fr.f), cfg, false);
      if (v.onScreen === cue.onScreen) correct++;
      const m = boxMargin(v.gazeYaw, v.gazePitch, cfg);
      clear.push(cue.onScreen ? m : -m);
    }
    out.push({ target: cue.target ?? '?', onScreen: cue.onScreen, style: cue.style ?? 'natural', frames, correct, clearance: median(clear) });
  }
  return out;
}

export interface GroupScore {
  cues: number;
  frames: number;
  /** Fraction of frames classified correctly. */
  hitRate: number;
  /** Median of the cues' median clearance, degrees. */
  clearance: number;
  /** Lowest cue clearance (the worst target), degrees. */
  worstClearance: number;
}

export function group(results: CueResult[]): GroupScore {
  const frames = results.reduce((n, r) => n + r.frames, 0);
  const correct = results.reduce((n, r) => n + r.correct, 0);
  const clear = results.map((r) => r.clearance).filter(Number.isFinite);
  return {
    cues: results.length,
    frames,
    hitRate: frames ? correct / frames : NaN,
    clearance: median(clear),
    worstClearance: clear.length ? Math.min(...clear) : NaN,
  };
}

export interface Comparison {
  eyes: GroupScore; // on-screen targets, eyes only
  head: GroupScore; // on-screen targets, head turn
  off: GroupScore; // just off the screen
}

export function compare(results: CueResult[]): Comparison {
  return {
    eyes: group(results.filter((r) => r.onScreen && r.style === 'eyes')),
    head: group(results.filter((r) => r.onScreen && r.style === 'head')),
    off: group(results.filter((r) => !r.onScreen)),
  };
}

/** Grouped bar chart (hit rates by look type, one bar per calibration), in the paper's style. */
export function chartSvg(rows: { label: string; mode: string; c: Comparison }[]): string {
  const W = 560, H = 300, L = 60, R = 20, T = 40, B = 60;
  const groups: [keyof Comparison, string][] = [
    ['eyes', 'on screen, eyes'],
    ['head', 'on screen, head'],
    ['off', 'off screen'],
  ];
  const pw = W - L - R, ph = H - T - B;
  const gw = pw / groups.length;
  const bw = Math.min(40, (gw - 30) / rows.length);
  const greys = ['#9aa0a6', '#5f6368', '#3c3f43'];
  let grey = 0;
  const colour = rows.map((r) => (r.mode === 'two-step' ? '#1a73e8' : greys[grey++ % greys.length]));
  const y = (v: number) => T + ph * (1 - v);
  const parts: string[] = [];
  for (const v of [0, 0.25, 0.5, 0.75, 1]) {
    parts.push(`<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="#e3e5e8"/>`);
    parts.push(`<text x="${L - 8}" y="${y(v) + 4}" text-anchor="end">${Math.round(v * 100)}%</text>`);
  }
  groups.forEach(([key, name], gi) => {
    const x0 = L + gi * gw + (gw - bw * rows.length) / 2;
    rows.forEach((r, ri) => {
      const v = r.c[key].hitRate;
      if (!Number.isFinite(v)) return;
      const x = x0 + ri * bw;
      parts.push(`<rect x="${x + 3}" y="${y(v)}" width="${bw - 6}" height="${y(0) - y(v)}" fill="${colour[ri]}"/>`);
      parts.push(`<text x="${x + bw / 2}" y="${y(v) - 6}" text-anchor="middle" font-size="12">${Math.round(v * 100)}</text>`);
    });
    parts.push(`<text x="${L + gi * gw + gw / 2}" y="${H - B + 22}" text-anchor="middle">${name}</text>`);
  });
  const legend = rows
    .map((r, i) => `<rect x="${L + i * 170}" y="${H - 22}" width="14" height="14" fill="${colour[i]}"/><text x="${L + i * 170 + 20}" y="${H - 10}">${r.label}</text>`)
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="'Roboto Mono', Menlo, Consolas, monospace" font-size="13" fill="#3c3f43">
<rect width="${W}" height="${H}" fill="#fff"/>
<text x="${L}" y="20" font-weight="bold" fill="#202124">Frames classified correctly</text>
<line x1="${L}" x2="${W - R}" y1="${y(0)}" y2="${y(0)}" stroke="#9aa0a6"/>
${parts.join('\n')}
${legend}
</svg>
`;
}
