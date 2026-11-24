import type { AttentionConfig, AwayReason } from '@/shared/attention';
import type { Calibration } from '@/shared/calibration';
import type { FaceFrame } from '@/shared/messages';
import type { PreviewPosition } from '@/shared/settings';

/**
 * Live camera + tracking preview drawn on YouTube (developer/demo feature, off by default;
 * "Developer → Show tracking preview" in the popup). Shows:
 *   - the camera picture (mirrored like a selfie) with the face outline, eyes and irises
 *   - the Attending / Away badge with its reason
 *   - a small gaze plot: the on-screen box (calibrated if available) and where you're looking
 *   - the GazePause state (watching / pausing in 0.6 s / paused / …)
 *
 * Privacy: the frames arrive as messages from the extension and are only drawn into a canvas
 * inside a *closed* Shadow DOM, so YouTube's own scripts can't reach them. Nothing is stored.
 */

const REASON: Record<AwayReason, string> = {
  'no-face': 'no face',
  'eyes-closed': 'eyes closed',
  left: 'looking left',
  right: 'looking right',
  up: 'looking up',
  down: 'looking down',
};

/** No frame for this long = camera off (or this tab isn't the one being tracked). */
const STALE_MS = 1500;

export interface PreviewStatus {
  /** e.g. "watching", "away · pausing in 0.6 s". */
  stateLine: string;
}

export function createTrackingPreview() {
  const host = document.createElement('div');
  host.id = 'gazepause-tracking-preview';
  const shadow = host.attachShadow({ mode: 'closed' });
  shadow.innerHTML = `
    <style>
      :host { all: initial; }
      .panel {
        position: fixed; right: 16px; z-index: 2147483647; width: 280px;
        font: 12px/1.4 "Roboto", system-ui, sans-serif; color: #fff;
        background: rgba(18, 18, 18, 0.9); border-radius: 12px; overflow: hidden;
        box-shadow: 0 4px 20px rgba(0, 0, 0, 0.45); pointer-events: none;
      }
      .panel.bottom-right { bottom: 16px; }
      .panel.top-right { top: 72px; }           /* below YouTube's top bar */
      :host(.fullscreen) .panel.top-right { top: 16px; }
      .head { display: flex; align-items: center; justify-content: space-between; padding: 7px 10px; }
      .title { font-weight: 700; }
      .badge { font-weight: 700; padding: 2px 9px; border-radius: 999px; background: #555; }
      .badge.on { background: #1e8e3e; }
      .badge.away { background: #d93025; }
      .cam { position: relative; background: #000; aspect-ratio: 4 / 3; }
      .cam canvas { display: block; width: 100%; height: 100%; transform: scaleX(-1); }
      .cam .off {
        position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
        text-align: center; padding: 0 20px; color: #bbb;
      }
      .foot { display: flex; gap: 10px; padding: 8px 10px; align-items: center; }
      .plot { width: 96px; height: 72px; flex: none; border-radius: 6px; background: rgba(255,255,255,0.06); }
      .lines { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
      .reason { font-weight: 600; }
      .muted { color: #a8a8a8; }
    </style>
    <div class="panel bottom-right" id="panel">
      <div class="head">
        <span class="title">GazePause · tracking</span>
        <span class="badge" id="badge">—</span>
      </div>
      <div class="cam">
        <canvas id="cam"></canvas>
        <div class="off" id="off">Camera off. Start it from the GazePause popup.</div>
      </div>
      <div class="foot">
        <canvas class="plot" id="plot" width="192" height="144"></canvas>
        <div class="lines">
          <span class="reason" id="reason">—</span>
          <span id="state">—</span>
          <span class="muted" id="meta">—</span>
        </div>
      </div>
    </div>
  `;
  const el = <T extends HTMLElement>(id: string) => shadow.getElementById(id) as T;
  const panel = el('panel');
  const cam = el<HTMLCanvasElement>('cam');
  const camCtx = cam.getContext('2d')!;
  const plot = el<HTMLCanvasElement>('plot');
  const plotCtx = plot.getContext('2d')!;

  let visible = false;
  let lastFrameAt = -Infinity;
  let lastFrame: FaceFrame | null = null;
  let cfg: AttentionConfig | null = null;
  let calibration: Calibration | null = null;
  let calibrated = false;
  /** Decoding is async; only draw the newest frame. */
  let drawSeq = 0;

  /** Keep the panel inside the fullscreen element when there is one (otherwise it's hidden). */
  function mount() {
    const parent = document.fullscreenElement ?? document.documentElement;
    if (host.parentNode !== parent) parent.appendChild(host);
    host.classList.toggle('fullscreen', !!document.fullscreenElement);
  }
  document.addEventListener('fullscreenchange', mount);

  function drawCamera(f: FaceFrame) {
    const p = f.preview;
    if (!p) return;
    const seq = ++drawSeq;
    const img = new Image();
    img.onload = () => {
      if (seq !== drawSeq) return;
      if (cam.width !== img.width || cam.height !== img.height) {
        cam.width = img.width;
        cam.height = img.height;
      }
      camCtx.drawImage(img, 0, 0);
      const W = cam.width, H = cam.height;
      const stroke = (segs: number[], color: string, width: number) => {
        camCtx.strokeStyle = color;
        camCtx.lineWidth = width;
        camCtx.beginPath();
        for (let i = 0; i + 3 < segs.length; i += 4) {
          camCtx.moveTo(segs[i]! * W, segs[i + 1]! * H);
          camCtx.lineTo(segs[i + 2]! * W, segs[i + 3]! * H);
        }
        camCtx.stroke();
      };
      const color = f.attention.attending ? 'rgba(61, 220, 132, 0.95)' : 'rgba(255, 107, 107, 0.95)';
      stroke(p.outline, color, 1.5);
      stroke(p.irises, 'rgba(255, 196, 0, 1)', 1.5);
    };
    img.src = p.image;
  }

  /** Gaze plot from the viewer's point of view: looking left moves the dot left. */
  function drawPlot(f: FaceFrame | null) {
    const W = plot.width, H = plot.height;
    const RANGE_YAW = 50, RANGE_PITCH = 40;
    const px = (yaw: number) => W / 2 - (yaw / RANGE_YAW) * (W / 2);
    const py = (pitch: number) => H / 2 - (pitch / RANGE_PITCH) * (H / 2);
    plotCtx.clearRect(0, 0, W, H);
    plotCtx.strokeStyle = 'rgba(255,255,255,0.15)';
    plotCtx.lineWidth = 1;
    plotCtx.beginPath();
    plotCtx.moveTo(W / 2, 0); plotCtx.lineTo(W / 2, H);
    plotCtx.moveTo(0, H / 2); plotCtx.lineTo(W, H / 2);
    plotCtx.stroke();
    if (!cfg) return;
    // On-screen box
    plotCtx.strokeStyle = '#5bd17b';
    plotCtx.lineWidth = 3;
    const x0 = px(cfg.yawLimit), x1 = px(-cfg.yawLimit), y0 = py(cfg.pitchUpLimit), y1 = py(cfg.pitchDownLimit);
    plotCtx.strokeRect(x0, y0, x1 - x0, y1 - y0);
    // Measured screen (dashed), if calibrated
    if (calibration) {
      const m = calibration.measured;
      plotCtx.setLineDash([6, 6]);
      plotCtx.lineWidth = 2;
      plotCtx.strokeRect(px(m.left), py(m.up), px(-m.right) - px(m.left), py(-m.down) - py(m.up));
      plotCtx.setLineDash([]);
    }
    if (!f?.features.faceFound) return;
    const clampX = (x: number) => Math.min(W - 8, Math.max(8, x));
    const clampY = (y: number) => Math.min(H - 8, Math.max(8, y));
    plotCtx.fillStyle = f.attention.attending ? '#7c9dff' : '#ff6b6b';
    plotCtx.beginPath();
    plotCtx.arc(clampX(px(f.attention.gazeYaw)), clampY(py(f.attention.gazePitch)), 10, 0, Math.PI * 2);
    plotCtx.fill();
  }

  return {
    setVisible(v: boolean) {
      visible = v;
      if (v) mount();
      else host.remove();
    },

    setPosition(pos: PreviewPosition) {
      panel.classList.toggle('top-right', pos === 'top-right');
      panel.classList.toggle('bottom-right', pos === 'bottom-right');
    },

    /** Classifier config (for the plot's box) and whether it comes from a calibration. */
    setConfig(c: AttentionConfig, cal: Calibration | null) {
      cfg = c;
      calibration = cal;
      calibrated = !!cal;
    },

    /** A new camera frame from the tracker. */
    frame(f: FaceFrame) {
      lastFrame = f;
      lastFrameAt = performance.now();
      if (visible) drawCamera(f);
    },

    /** Redraw the text and plot (called on the content script's regular tick). */
    render(status: PreviewStatus) {
      if (!visible) return;
      mount();
      const live = performance.now() - lastFrameAt < STALE_MS;
      const f = live ? lastFrame : null;
      el('off').style.display = f ? 'none' : 'flex';
      if (!f) camCtx.clearRect(0, 0, cam.width, cam.height);

      const badge = el('badge');
      badge.className = `badge ${f ? (f.attention.attending ? 'on' : 'away') : ''}`;
      badge.textContent = f ? (f.attention.attending ? 'Attending' : 'Away') : '—';
      el('reason').textContent = !f
        ? 'no tracking data'
        : f.attention.awayReason
          ? REASON[f.attention.awayReason]
          : 'looking at the screen';
      el('state').textContent = status.stateLine;
      el('meta').textContent = f
        ? `${f.fps.toFixed(0)} fps · ${calibrated ? 'calibrated' : 'default box'}`
        : calibrated ? 'calibrated' : 'default box';
      drawPlot(f);
    },

    remove() {
      document.removeEventListener('fullscreenchange', mount);
      host.remove();
    },
  };
}
