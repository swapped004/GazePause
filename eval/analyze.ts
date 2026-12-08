/**
 * Offline parameter tuning (M6). Replays recorded attention logs through the *real* state
 * machine (src/shared/gazeController.ts) with many T / D values and scores each setting
 * against the spoken-cue ground truth. Pure: used by eval/tune.mjs and by the tests.
 *
 * Scoring, per scripted session (cue windows run from the cue to "back" + a grace period):
 *   false pause        a pause during a glance or plain watching (scripted sessions)
 *   corner pause       a pause while looking at a screen corner: reported separately, since it
 *                      means the calibrated box is too small (a calibration result, not a T one)
 *   missed pause       a "look away" cue with no pause
 *   accidental resume  the video resumes before "back" was spoken (viewer still looking away)
 *   unwatched time     pause time − moment gaze actually left the screen (raw verdict):
 *                      how long the video played unseen, so what T + B must cover
 * Free sessions have no ground truth (the viewer may really look away), so their pauses are
 * only counted (`freePauses`) for the viewer to judge, not scored as false.
 */

import { GazeController } from '../src/shared/gazeController.ts';
import { SCHEDULE, type EvalLog, type LoggedCue } from '../src/shared/evalLog.ts';

export const T_VALUES = [0.6, 0.8, 1.0, 1.2, 1.5, 2.0, 2.5];
export const D_VALUES = [0.1, 0.2, 0.3, 0.5];
/** Replay step, like the content script's tick (50 ms) but finer. */
const STEP_MS = 20;
/** Same as the content script: older attention = no data. */
const STALE_MS = 1000;
/** A cue's window ends this long after the viewer was told to come back. */
export const GRACE_MS = 1500;

// ------------------------------------------------------------------ replay

export interface ReplayResult {
  /** Times (log clock, ms) when the state machine paused / resumed. */
  pauses: number[];
  resumes: number[];
}

/** Runs the state machine over a log with a simulated player that is playing from the start. */
export function replay(log: EvalLog, T: number, D: number): ReplayResult {
  const frames = [...log.frames].sort((a, b) => a.t - b.t);
  const controller = new GazeController();
  const player = { playing: true, pausedBy: null as 'gazepause' | null };
  const pauses: number[] = [];
  const resumes: number[] = [];
  let i = 0;
  let latest: (typeof frames)[number] | null = null;

  for (let now = log.startedAt; now <= log.endedAt; now += STEP_MS) {
    while (i < frames.length && frames[i]!.t <= now) latest = frames[i++]!;
    const attending = latest && now - latest.t < STALE_MS ? latest.attending : null;
    const { actions } = controller.step({
      now,
      attending,
      player: { found: true, playing: player.playing, pausedBy: player.pausedBy, ad: false },
      settings: { enabled: true, lookAwayThreshold: T, rewindBuffer: 0, resumeDelay: D },
    });
    for (const a of actions) {
      if (a.type === 'pause') {
        player.playing = false;
        player.pausedBy = 'gazepause';
        pauses.push(now);
      }
      if (a.type === 'play') {
        player.playing = true;
        player.pausedBy = null;
        resumes.push(now);
      }
    }
  }
  return { pauses, resumes };
}

// ------------------------------------------------------------------ scoring

export interface Score {
  minutes: number;
  falsePauses: { glance: number; corner: number; watching: number };
  /** Pauses in free sessions (no ground truth). */
  freePauses: number;
  awayEvents: number;
  missed: number;
  accidentalResumes: number;
  /** Seconds the video played unseen before each correct pause. */
  unwatched: number[];
  /** Seconds from gaze actually returning to the video resuming. */
  resumeLatency: number[];
}

function emptyScore(): Score {
  return {
    minutes: 0,
    falsePauses: { glance: 0, corner: 0, watching: 0 },
    freePauses: 0,
    awayEvents: 0,
    missed: 0,
    accidentalResumes: 0,
    unwatched: [],
    resumeLatency: [],
  };
}

/** When the viewer was told to be back (glances are self-timed, so a fixed allowance). */
function returnTime(cue: LoggedCue): number {
  return cue.backAt ?? cue.cueAt + SCHEDULE.glanceMs;
}

export function scoreSession(log: EvalLog, T: number, D: number): Score {
  const s = emptyScore();
  s.minutes = (log.endedAt - log.startedAt) / 60000;
  const { pauses, resumes } = replay(log, T, D);

  if (log.kind === 'free') {
    s.freePauses = pauses.length;
    return s;
  }

  const windows = log.cues.map((cue) => ({ cue, start: cue.cueAt, back: returnTime(cue), end: returnTime(cue) + GRACE_MS }));

  // Each pause: correct if inside a "look away" window, otherwise false.
  const hit = new Map<LoggedCue, number>();
  for (const p of pauses) {
    const w = windows.find((w) => p >= w.start && p <= w.end);
    if (!w) s.falsePauses.watching++;
    else if (w.cue.kind === 'glance') s.falsePauses.glance++;
    else if (w.cue.kind === 'corner') s.falsePauses.corner++;
    else if (!hit.has(w.cue)) hit.set(w.cue, p);
  }

  const frames = log.frames;
  for (const w of windows) {
    if (w.cue.kind !== 'away') continue;
    s.awayEvents++;
    const pause = hit.get(w.cue);
    if (pause === undefined) {
      s.missed++;
      continue;
    }
    // Gaze actually left: first raw off-screen frame after the cue.
    const left = frames.find((f) => f.t >= w.start && !f.onScreen)?.t ?? w.start;
    s.unwatched.push(Math.max(0, pause - left) / 1000);

    if (resumes.some((r) => r > pause && r < w.back)) s.accidentalResumes++;
    // Gaze actually returned: first raw on-screen frame after "back".
    const returned = frames.find((f) => f.t >= w.back && f.onScreen)?.t;
    const resume = resumes.find((r) => r >= w.back);
    if (returned !== undefined && resume !== undefined && resume >= returned) {
      s.resumeLatency.push((resume - returned) / 1000);
    }
  }
  return s;
}

export function mergeScores(scores: Score[]): Score {
  const m = emptyScore();
  for (const s of scores) {
    m.minutes += s.minutes;
    m.falsePauses.glance += s.falsePauses.glance;
    m.falsePauses.corner += s.falsePauses.corner;
    m.falsePauses.watching += s.falsePauses.watching;
    m.freePauses += s.freePauses;
    m.awayEvents += s.awayEvents;
    m.missed += s.missed;
    m.accidentalResumes += s.accidentalResumes;
    m.unwatched.push(...s.unwatched);
    m.resumeLatency.push(...s.resumeLatency);
  }
  return m;
}

// ------------------------------------------------------------------ sweep + choice

export interface SweepRow {
  T: number;
  D: number;
  /** Glance + watching false pauses (corners excluded, see header). */
  falsePauses: number;
  falseGlance: number;
  falseWatching: number;
  /** Pauses while looking at a screen corner (calibration problem). */
  cornerPauses: number;
  /** Pauses in free sessions (no ground truth). */
  freePauses: number;
  missed: number;
  awayEvents: number;
  accidentalResumes: number;
  /** 95th percentile of (unwatched − T): the extra rewind B needed on top of T. */
  bNeededP95: number;
  /** Median seconds from looking back to resuming. */
  resumeLatency: number;
}

export function quantile(values: number[], q: number): number {
  if (!values.length) return NaN;
  const v = [...values].sort((a, b) => a - b);
  const pos = (v.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return v[lo]! + (v[hi]! - v[lo]!) * (pos - lo);
}

export function sweep(logs: EvalLog[], tValues = T_VALUES, dValues = D_VALUES): SweepRow[] {
  const rows: SweepRow[] = [];
  for (const T of tValues) {
    for (const D of dValues) {
      const s = mergeScores(logs.map((log) => scoreSession(log, T, D)));
      const fp = s.falsePauses;
      rows.push({
        T,
        D,
        falsePauses: fp.glance + fp.watching,
        falseGlance: fp.glance,
        falseWatching: fp.watching,
        cornerPauses: fp.corner,
        freePauses: s.freePauses,
        missed: s.missed,
        awayEvents: s.awayEvents,
        accidentalResumes: s.accidentalResumes,
        bNeededP95: quantile(
          s.unwatched.map((u) => u - T),
          0.95,
        ),
        resumeLatency: quantile(s.resumeLatency, 0.5),
      });
    }
  }
  return rows;
}

export interface Choice {
  T: number;
  D: number;
  B: number;
  notes: string[];
}

/**
 * Picks the defaults, false pauses first:
 *   T = smallest value with no false pauses (at any D); if none, fewest false pauses, then
 *       fewest missed pauses.
 *   D = smallest value with no accidental resumes at that T (else fewest).
 *   B = 95th percentile of the extra rewind needed, rounded up to 0.5 s, at least 0.5 s.
 */
export function choose(rows: SweepRow[]): Choice {
  const notes: string[] = [];
  const ts = [...new Set(rows.map((r) => r.T))].sort((a, b) => a - b);
  const worst = (T: number, key: 'falsePauses' | 'missed') =>
    Math.max(...rows.filter((r) => r.T === T).map((r) => r[key]));

  let T = ts.find((t) => worst(t, 'falsePauses') === 0);
  if (T === undefined) {
    T = [...ts].sort((a, b) => worst(a, 'falsePauses') - worst(b, 'falsePauses') || worst(a, 'missed') - worst(b, 'missed') || a - b)[0]!;
    notes.push(`No T is free of false pauses; T = ${T} s has the fewest (${worst(T, 'falsePauses')}).`);
  }
  if (worst(T, 'missed') > 0) notes.push(`T = ${T} s still misses ${worst(T, 'missed')} look-away(s).`);

  const atT = rows.filter((r) => r.T === T).sort((a, b) => a.D - b.D);
  let row = atT.find((r) => r.accidentalResumes === 0);
  if (!row) {
    row = [...atT].sort((a, b) => a.accidentalResumes - b.accidentalResumes || a.D - b.D)[0]!;
    notes.push(`Every D has accidental resumes at T = ${T} s; D = ${row.D} s has the fewest.`);
  }

  const need = row.bNeededP95;
  const B = Number.isFinite(need) ? Math.max(0.5, Math.ceil(need / 0.5 - 1e-9) * 0.5) : 1;
  if (!Number.isFinite(need)) notes.push('No correct pauses to measure the rewind from; B left at 1 s.');
  return { T, D: row.D, B, notes };
}

// ------------------------------------------------------------------ chart

/** False and missed pauses against T (at one D), with the chosen T marked. Plain SVG. */
export function chartSvg(rows: SweepRow[], D: number, chosenT: number): string {
  const pts = rows.filter((r) => r.D === D).sort((a, b) => a.T - b.T);
  const W = 640, H = 360, L = 56, R = 24, Tp = 40, Bm = 56;
  const tMin = pts[0]?.T ?? 0, tMax = pts[pts.length - 1]?.T ?? 1;
  const yMax = Math.max(1, ...pts.map((p) => Math.max(p.falsePauses, p.missed)));
  const x = (t: number) => L + ((t - tMin) / (tMax - tMin || 1)) * (W - L - R);
  const y = (v: number) => H - Bm - (v / yMax) * (H - Tp - Bm);
  const line = (key: 'falsePauses' | 'missed') => pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.T).toFixed(1)} ${y(p[key]).toFixed(1)}`).join(' ');
  const yTicks = [...new Set([0, Math.round(yMax / 2), yMax])];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="system-ui, sans-serif" font-size="13">
<rect width="${W}" height="${H}" fill="#fff"/>
<text x="${L}" y="22" font-size="15" font-weight="600" fill="#202124">Pauses vs look-away time T (D = ${D} s)</text>
<path d="M${L} ${Tp} L${L} ${H - Bm} L${W - R} ${H - Bm}" fill="none" stroke="#80868b"/>
${pts.map((p) => `<text x="${x(p.T)}" y="${H - Bm + 18}" text-anchor="middle" fill="#5f6368">${p.T}</text>`).join('\n')}
<text x="${(L + W - R) / 2}" y="${H - 14}" text-anchor="middle" fill="#5f6368">T (s)</text>
${yTicks.map((v) => `<text x="${L - 8}" y="${y(v) + 4}" text-anchor="end" fill="#5f6368">${v}</text>`).join('\n')}
<line x1="${x(chosenT)}" y1="${Tp}" x2="${x(chosenT)}" y2="${H - Bm}" stroke="#1e8e3e" stroke-dasharray="4 4"/>
<text x="${x(chosenT) + 6}" y="${Tp + 14}" fill="#1e8e3e" font-weight="600">chosen T = ${chosenT} s</text>
<path d="${line('falsePauses')}" fill="none" stroke="#1a73e8" stroke-width="3"/>
<path d="${line('missed')}" fill="none" stroke="#3c4043" stroke-width="3" stroke-dasharray="8 6"/>
<line x1="${W - 190}" y1="${Tp + 34}" x2="${W - 160}" y2="${Tp + 34}" stroke="#1a73e8" stroke-width="3"/>
<text x="${W - 152}" y="${Tp + 38}" fill="#202124">false pauses</text>
<line x1="${W - 190}" y1="${Tp + 56}" x2="${W - 160}" y2="${Tp + 56}" stroke="#3c4043" stroke-width="3" stroke-dasharray="8 6"/>
<text x="${W - 152}" y="${Tp + 60}" fill="#202124">missed pauses</text>
</svg>
`;
}
