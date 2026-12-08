import { describe, expect, it } from 'vitest';
import { GazeController, type ControllerInput, type ControllerAction } from '@/shared/gazeController';

const SETTINGS = { enabled: true, lookAwayThreshold: 1.2, rewindBuffer: 1.0, resumeDelay: 0.3 };

/**
 * Small simulator: a fake player that obeys the controller's actions, stepped every 50 ms.
 * `attending(t)` decides attention at time t; `userActions` lets a test press pause/play.
 */
function simulate(opts: {
  ms: number;
  attending: (t: number) => boolean | null;
  settings?: Partial<typeof SETTINGS>;
  user?: (t: number, player: Player) => void;
  ad?: (t: number) => boolean;
}) {
  const c = new GazeController();
  const player: Player = { found: true, playing: true, pausedBy: null, ad: false, time: 100 };
  const log: { t: number; actions: ControllerAction[]; state: string }[] = [];
  const states = new Set<string>();
  for (let t = 0; t <= opts.ms; t += 50) {
    opts.user?.(t, player);
    player.ad = opts.ad?.(t) ?? false;
    const input: ControllerInput = {
      now: t,
      attending: opts.attending(t),
      player,
      settings: { ...SETTINGS, ...opts.settings },
    };
    const r = c.step(input);
    for (const a of r.actions) {
      if (a.type === 'pause') {
        player.playing = false;
        player.pausedBy = 'gazepause';
      }
      if (a.type === 'rewind') player.time -= a.seconds;
      if (a.type === 'play') {
        player.playing = true;
        player.pausedBy = null;
      }
    }
    if (player.playing) player.time += 0.05;
    if (r.actions.length) log.push({ t, actions: r.actions, state: r.view.state });
    states.add(r.view.state);
  }
  return { c, player, log, states };
}

interface Player {
  found: boolean;
  playing: boolean;
  pausedBy: 'gazepause' | 'user' | 'ended' | null;
  ad: boolean;
  time: number;
}

describe('GazeController', () => {
  it('does nothing while the viewer keeps watching', () => {
    const { log, c } = simulate({ ms: 5000, attending: () => true });
    expect(log).toEqual([]);
    expect(c.state).toBe('watching');
  });

  it('ignores look-aways shorter than T', () => {
    const { log, states } = simulate({ ms: 4000, attending: (t) => !(t >= 1000 && t < 2000) }); // 1.0 s < 1.2 s
    expect(log).toEqual([]);
    expect(states.has('away')).toBe(true); // the countdown did start
    expect(states.has('paused')).toBe(false);
  });

  it('pauses after T of looking away', () => {
    const { log } = simulate({ ms: 3000, attending: (t) => t < 1000 });
    expect(log).toHaveLength(1);
    expect(log[0]!.actions).toEqual([{ type: 'pause' }]);
    // looked away at 1000 → state AWAY on that step → pause 1200 ms later
    expect(log[0]!.t).toBe(2200);
  });

  it('resumes D after looking back, rewinding T + B', () => {
    const { log, c, player } = simulate({ ms: 6000, attending: (t) => t < 1000 || t >= 4000 });
    expect(log.map((l) => l.actions)).toEqual([
      [{ type: 'pause' }],
      [{ type: 'rewind', seconds: 2.2 }, { type: 'play' }],
    ]);
    expect(log[1]!.t).toBe(4300); // back at 4000 + D (300 ms)
    expect(c.state).toBe('watching');
    expect(player.playing).toBe(true);
  });

  it('replays what was missed: resumes B seconds before the moment of looking away', () => {
    const { player } = simulate({ ms: 4400, attending: (t) => t < 1000 || t >= 4000 });
    // Video time 100 → looked away at ~101.0 → paused at ~102.2 → rewound 2.2 s → ~100.0,
    // i.e. B (1.0 s) before the look-away; then ~0.15 s played after resuming at 4300.
    const lookAwayAt = 100 + 1.0;
    expect(player.time).toBeCloseTo(lookAwayAt - SETTINGS.rewindBuffer + 0.15, 1);
  });

  it('a glance back shorter than D does not resume', () => {
    const { log } = simulate({
      ms: 6000,
      attending: (t) => t < 1000 || (t >= 3000 && t < 3200), // back for only 200 ms
    });
    expect(log.map((l) => l.actions)).toEqual([[{ type: 'pause' }]]);
  });

  it('never auto-resumes a pause the user made', () => {
    const { log, c } = simulate({
      ms: 5000,
      attending: (t) => t < 1000 || t >= 3000,
      user: (t, p) => {
        if (t === 500) {
          p.playing = false;
          p.pausedBy = 'user';
        }
      },
    });
    expect(log).toEqual([]);
    expect(c.state).toBe('idle');
  });

  it('a user pause during the countdown cancels it', () => {
    const { log, c } = simulate({
      ms: 4000,
      attending: (t) => t < 1000,
      user: (t, p) => {
        if (t === 1500) {
          p.playing = false;
          p.pausedBy = 'user';
        }
      },
    });
    expect(log).toEqual([]);
    expect(c.state).toBe('idle');
  });

  it('if the user presses play while paused by gaze, it hands control back', () => {
    const { log, c } = simulate({
      ms: 5000,
      attending: (t) => t < 1000, // never looks back
      user: (t, p) => {
        if (t === 3000) {
          p.playing = true;
          p.pausedBy = null;
        }
      },
    });
    expect(log.map((l) => l.actions)).toEqual([[{ type: 'pause' }], [{ type: 'pause' }]]);
    // second pause: still away after pressing play → counts down again and pauses at 3000 + 50 + 1200
    expect(log[1]!.t).toBe(4250);
    expect(c.state).toBe('paused');
  });

  it('no attention data (camera off) never pauses', () => {
    const { log } = simulate({ ms: 5000, attending: () => null });
    expect(log).toEqual([]);
  });

  it('stays paused if the camera stops while paused', () => {
    const { log, c } = simulate({ ms: 5000, attending: (t) => (t < 1000 ? true : t < 3000 ? false : null) });
    expect(log.map((l) => l.actions)).toEqual([[{ type: 'pause' }]]);
    expect(c.state).toBe('paused');
  });

  it('does nothing during ads', () => {
    const { log } = simulate({ ms: 4000, attending: (t) => t < 1000, ad: () => true });
    expect(log).toEqual([]);
  });

  it('does nothing when disabled', () => {
    const { log } = simulate({ ms: 4000, attending: (t) => t < 1000, settings: { enabled: false } });
    expect(log).toEqual([]);
  });

  it('a second pause right after its own resume (short T) still resumes later', () => {
    // T = 0.5 s, D = 0.1 s: away 1.0–2.0 s → pause, back → resume ~2.1 s, away again at once
    // → pause within the 750 ms play grace; must still resume when the viewer returns at 4 s.
    const { log, player } = simulate({
      ms: 6000,
      attending: (t) => !((t >= 1000 && t < 2000) || (t >= 2150 && t < 4000)),
      settings: { lookAwayThreshold: 0.5, resumeDelay: 0.1 },
    });
    expect(log.filter((e) => e.actions.some((a) => a.type === 'pause'))).toHaveLength(2);
    expect(log.filter((e) => e.actions.some((a) => a.type === 'play'))).toHaveLength(2);
    expect(player.playing).toBe(true);
  });

  it('uses the configured T', () => {
    const { log } = simulate({ ms: 5000, attending: (t) => t < 1000, settings: { lookAwayThreshold: 3 } });
    expect(log[0]!.t).toBe(4000);
  });

  it('reports countdown progress while away', () => {
    const c = new GazeController();
    const player = { found: true, playing: true, pausedBy: null, ad: false };
    const step = (now: number, attending: boolean) => c.step({ now, attending, player, settings: SETTINGS });
    step(0, true);
    step(100, true);
    step(200, false); // enters AWAY
    const v = step(800, false).view;
    expect(v.state).toBe('away');
    expect(v.progress).toBeCloseTo(0.5);
    expect(v.remainingMs).toBeCloseTo(600);
    expect(v.rewindSeconds).toBe(2.2);
  });
});
