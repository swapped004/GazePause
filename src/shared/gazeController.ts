/**
 * The GazePause state machine (M4). Pure: no DOM, no Chrome APIs, so it is unit-tested and can
 * be replayed offline over logs in the evaluation.
 *
 *            not attending                 away ≥ T
 *  WATCHING ───────────────▶ AWAY ──────────────────▶ PAUSED ──(pause the video)
 *     ▲  ◀──── attending again (cancel) ──┘             │ attending
 *     │                                                 ▼
 *     └──── (rewind T+B, play) ◀──── back ≥ D ────── RESUMING ── not attending ──▶ PAUSED
 *
 *  IDLE: GazePause has nothing to do (switched off, no video, an ad, the video isn't playing,
 *  or the user paused it themselves). From IDLE it goes to WATCHING once the video plays.
 *
 * Call step() regularly (on every attention update and on a ~50 ms timer). It returns the
 * actions to perform on the player and a view for the overlay.
 */

import type { PlayerSnapshot } from './playback';

export type GazeState = 'idle' | 'watching' | 'away' | 'paused' | 'resuming';

export interface ControllerInput {
  /** Monotonic time in ms (performance.now()). */
  now: number;
  /** Latest filtered attention; null = no recent data (camera off / not this tab). */
  attending: boolean | null;
  player: Pick<PlayerSnapshot, 'found' | 'playing' | 'pausedBy' | 'ad'>;
  settings: {
    enabled: boolean;
    /** T, seconds. */
    lookAwayThreshold: number;
    /** B, seconds. */
    rewindBuffer: number;
    /** D, seconds. */
    resumeDelay: number;
  };
}

export type ControllerAction = { type: 'pause' } | { type: 'rewind'; seconds: number } | { type: 'play' };

export interface ControllerView {
  state: GazeState;
  /** 0…1 progress of the current timer (AWAY: towards pausing; RESUMING: towards resuming). */
  progress: number;
  /** ms left on the current timer. */
  remainingMs: number;
  /** Seconds that will be (or were just) rewound on resume: T + B. */
  rewindSeconds: number;
}

export interface StepResult {
  actions: ControllerAction[];
  view: ControllerView;
  /** Set when the state changed during this step. */
  transition?: { from: GazeState; to: GazeState };
}

/** After our own play(), the 'play' event arrives a moment later; don't treat that gap as "stopped". */
const PLAY_GRACE_MS = 750;

export class GazeController {
  state: GazeState = 'idle';
  /** When the current state was entered. */
  private since = 0;
  private playGraceUntil = -Infinity;

  reset() {
    this.state = 'idle';
    this.since = 0;
    this.playGraceUntil = -Infinity;
  }

  step(input: ControllerInput): StepResult {
    const { now, attending, player: p, settings: s } = input;
    const T = s.lookAwayThreshold * 1000;
    const D = s.resumeDelay * 1000;
    const rewindSeconds = Math.round((s.lookAwayThreshold + s.rewindBuffer) * 100) / 100;
    const from = this.state;
    const actions: ControllerAction[] = [];
    const go = (to: GazeState) => {
      if (to !== this.state) {
        this.state = to;
        this.since = now;
      }
    };

    // Treat "we just pressed play and the event hasn't arrived yet" as playing.
    const playing = p.playing || now < this.playGraceUntil;
    const ours = p.pausedBy === 'gazepause';

    if (!s.enabled || !p.found || p.ad) {
      go('idle');
    } else {
      switch (this.state) {
        case 'idle':
          if (playing) go('watching');
          break;

        case 'watching':
          if (!playing) go('idle'); // user paused, video ended, …
          else if (attending === false) go('away');
          break;

        case 'away':
          if (!playing) go('idle'); // user paused during the countdown: their call
          else if (attending !== false) go('watching'); // looked back in time (or data lost): cancel
          else if (now - this.since >= T) {
            actions.push({ type: 'pause' });
            // Pausing ends any play grace: otherwise a pause within PLAY_GRACE_MS of our own
            // resume (possible when T < 0.75 s) looks like "playing" and then like a user pause.
            this.playGraceUntil = -Infinity;
            go('paused');
          }
          break;

        case 'paused':
          if (playing) go('watching'); // user pressed play themselves: respect it
          else if (!ours) go('idle'); // something else took over the pause
          else if (attending === true) go('resuming');
          // attending === null (camera stopped): stay paused; the user can press play.
          break;

        case 'resuming':
          if (playing) go('watching');
          else if (!ours) go('idle');
          else if (attending !== true) go('paused'); // looked away again before D
          else if (now - this.since >= D) {
            actions.push({ type: 'rewind', seconds: rewindSeconds }, { type: 'play' });
            this.playGraceUntil = now + PLAY_GRACE_MS;
            go('watching');
          }
          break;
      }
    }

    const elapsed = now - this.since;
    const timer = this.state === 'away' ? T : this.state === 'resuming' ? D : 0;
    const view: ControllerView = {
      state: this.state,
      progress: timer ? Math.min(1, elapsed / timer) : 0,
      remainingMs: timer ? Math.max(0, timer - elapsed) : 0,
      rewindSeconds,
    };
    return { actions, view, transition: from !== this.state ? { from, to: this.state } : undefined };
  }
}
