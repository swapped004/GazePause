import type { ControllerView } from '@/shared/gazeController';

const RING_R = 30;
const RING_C = 2 * Math.PI * RING_R;
const TOAST_MS = 1800;

/**
 * The overlay drawn on top of the YouTube player (M4):
 *   AWAY      → countdown ring "pausing in 0.8 s"
 *   PAUSED    → card "Paused: you looked away · look back to resume (rewinds 2.2 s)"
 *   RESUMING  → "Welcome back" while the short resume delay runs
 *   resumed   → brief toast "⟲ Rewound 2.2 s"
 *
 * It's mounted *inside* YouTube's player container (not on the page body) so it also shows in
 * fullscreen, and lives in a Shadow DOM so YouTube's CSS can't affect it. It never takes
 * clicks (pointer-events: none), so YouTube's controls keep working.
 */
export function createOverlay() {
  const host = document.createElement('div');
  host.id = 'gazepause-overlay';
  // The host covers the player; positioned by the player container (which is position: relative).
  host.style.cssText = 'position:absolute;inset:0;z-index:1000;pointer-events:none;';
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      :host { all: initial; }
      .wrap {
        position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
        font: 14px/1.4 "Roboto", system-ui, sans-serif; color: #fff;
      }
      .box {
        display: none; flex-direction: column; align-items: center; gap: 8px;
        background: rgba(15, 15, 15, 0.78); border-radius: 16px; padding: 16px 22px;
        box-shadow: 0 4px 24px rgba(0, 0, 0, 0.4); text-align: center;
        animation: pop 0.15s ease-out;
      }
      .box.show { display: flex; }
      @keyframes pop { from { transform: scale(0.92); opacity: 0; } to { transform: none; opacity: 1; } }

      .ring { position: relative; width: 76px; height: 76px; }
      .ring svg { width: 76px; height: 76px; transform: rotate(-90deg); }
      .ring circle { fill: none; stroke-width: 6; }
      .ring .track { stroke: rgba(255, 255, 255, 0.2); }
      .ring .bar { stroke: #ffb020; stroke-linecap: round; transition: stroke-dashoffset 0.06s linear; }
      .ring .num {
        position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
        font-size: 18px; font-weight: 700; font-variant-numeric: tabular-nums;
      }
      .title { font-size: 16px; font-weight: 600; }
      .sub { font-size: 13px; color: rgba(255, 255, 255, 0.75); }
      .icon { font-size: 28px; line-height: 1; }

      .toast {
        position: absolute; left: 50%; bottom: 72px; transform: translateX(-50%);
        background: rgba(15, 15, 15, 0.82); border-radius: 999px; padding: 6px 14px;
        font-size: 13px; font-weight: 600; opacity: 0; transition: opacity 0.25s;
      }
      .toast.show { opacity: 1; }
    </style>
    <div class="wrap">
      <div class="box" id="away">
        <div class="ring">
          <svg viewBox="0 0 76 76">
            <circle class="track" cx="38" cy="38" r="${RING_R}"></circle>
            <circle class="bar" id="bar" cx="38" cy="38" r="${RING_R}"
              stroke-dasharray="${RING_C}" stroke-dashoffset="${RING_C}"></circle>
          </svg>
          <div class="num" id="num"></div>
        </div>
        <div class="sub">Looking away… pausing</div>
      </div>

      <div class="box" id="paused">
        <div class="icon">⏸</div>
        <div class="title">Paused: you looked away</div>
        <div class="sub" id="paused-sub"></div>
      </div>

      <div class="box" id="resuming">
        <div class="icon">👀</div>
        <div class="title">Welcome back</div>
        <div class="sub" id="resuming-sub"></div>
      </div>
    </div>
    <div class="toast" id="toast"></div>
  `;
  const el = (id: string) => shadow.getElementById(id)!;
  const boxes = { away: el('away'), paused: el('paused'), resuming: el('resuming') };
  let toastTimer: ReturnType<typeof setTimeout> | undefined;

  function show(which: keyof typeof boxes | null) {
    for (const [name, box] of Object.entries(boxes)) box.classList.toggle('show', name === which);
  }

  return {
    /** Make sure the overlay sits inside the current player container (it can change on navigation). */
    attach(container: HTMLElement | null) {
      if (container && host.parentElement !== container) container.appendChild(host);
      if (!container) host.remove();
    },

    render(view: ControllerView, enabled: boolean) {
      if (!enabled) return show(null);
      switch (view.state) {
        case 'away':
          el('bar').setAttribute('stroke-dashoffset', String(RING_C * (1 - view.progress)));
          el('num').textContent = (view.remainingMs / 1000).toFixed(1);
          return show('away');
        case 'paused':
          el('paused-sub').textContent = `Look back at the screen to resume (rewinds ${view.rewindSeconds} s)`;
          return show('paused');
        case 'resuming':
          el('resuming-sub').textContent = `Rewinding ${view.rewindSeconds} s and resuming…`;
          return show('resuming');
        default:
          return show(null);
      }
    },

    toast(text: string) {
      const t = el('toast');
      t.textContent = text;
      t.classList.add('show');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => t.classList.remove('show'), TOAST_MS);
    },

    remove() {
      clearTimeout(toastTimer);
      host.remove();
    },
  };
}
