import { browser } from 'wxt/browser';
import { FaceLandmarker } from '@mediapipe/tasks-vision';
import {
  describeCameraState,
  isMessage,
  sendQuiet,
  type CameraState,
  type FaceFrame,
  type Message,
} from '@/shared/messages';
import { type AttentionConfig, type AwayReason } from '@/shared/attention';
import {
  attentionConfigFor,
  clearCalibration,
  describeCalibration,
  getCalibration,
  saveCalibration,
  watchCalibration,
  type Calibration,
} from '@/shared/calibration';
import { CalibrationRun } from './calibrate';

/**
 * Camera page: (1) asks for camera permission on the extension's origin, which the hidden
 * offscreen document then reuses, and (2) shows a live preview with the tracker's landmarks
 * drawn on top, for checking that the M1 pipeline works, (3) runs calibration (M5), and
 * (4) shows the attention classifier's live readout (M2).
 */

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const send = (msg: Message) => browser.runtime.sendMessage(msg);

const permissionText = $<HTMLParagraphElement>('permission-text');
const allowBtn = $<HTMLButtonElement>('allow');
const permissionHelp = $<HTMLParagraphElement>('permission-help');
const previewCard = $<HTMLElement>('preview-card');
const toggleBtn = $<HTMLButtonElement>('toggle-tracking');
const trackingStatus = $<HTMLParagraphElement>('tracking-status');
const video = $<HTMLVideoElement>('preview');
const canvas = $<HTMLCanvasElement>('overlay');
const ctx = canvas.getContext('2d')!;

if (new URLSearchParams(location.search).has('welcome')) $('welcome').hidden = false;

// ---------- Step 1: permission ----------

let previewStream: MediaStream | null = null;

async function openPreview() {
  if (previewStream) return;
  try {
    previewStream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false,
    });
    video.srcObject = previewStream;
    showPermission('granted');
  } catch (err) {
    const name = err instanceof DOMException ? err.name : '';
    if (name === 'NotAllowedError') showPermission('denied');
    else permissionText.textContent = `Couldn't open the camera: ${err instanceof Error ? err.message : err}`;
  }
}

function showPermission(state: PermissionState) {
  allowBtn.hidden = state !== 'prompt';
  permissionHelp.hidden = state !== 'denied';
  previewCard.hidden = state !== 'granted';
  calibCard.hidden = state !== 'granted';
  permissionText.textContent =
    state === 'granted'
      ? '✓ Camera access granted.'
      : state === 'denied'
        ? 'Camera access is blocked.'
        : 'GazePause needs camera access. Chrome will ask you once.';
}

allowBtn.addEventListener('click', () => void openPreview());

async function initPermission() {
  try {
    const status = await navigator.permissions.query({ name: 'camera' as PermissionName });
    const apply = () => {
      showPermission(status.state);
      if (status.state === 'granted') void openPreview();
    };
    status.addEventListener('change', apply);
    apply();
  } catch {
    // Permissions API unavailable: just show the button.
    showPermission('prompt');
  }
}

// ---------- Step 2: tracking ----------

let cameraState: CameraState = { status: 'off' };

function renderState(s: CameraState) {
  cameraState = s;
  if (activeRun) {
    activeRun.setReady(s.status === 'running', s.status === 'error' ? describeCameraState(s) : '');
  }
  trackingStatus.textContent = describeCameraState(s);
  trackingStatus.dataset.state = s.status;
  const busy = s.status === 'starting';
  toggleBtn.disabled = busy || s.error === 'disabled';
  toggleBtn.textContent = s.status === 'running' || busy ? 'Stop tracking' : 'Start tracking';
  if (s.status !== 'running') {
    clearOverlay();
    setStats(null);
  }
}

toggleBtn.addEventListener('click', async () => {
  const running = cameraState.status === 'running';
  if (!running) renderState({ status: 'starting' });
  const res = (await sendQuiet(send, { type: running ? 'gp:camera-stop' : 'gp:camera-start' })) as
    | CameraState
    | undefined;
  if (res) renderState(res);
});

// Ask the offscreen tracker for landmarks while this page is visible.
setInterval(() => {
  if (document.visibilityState === 'visible' && cameraState.status === 'running') {
    void sendQuiet(send, { type: 'gp:preview-heartbeat' });
  }
}, 1000);

browser.runtime.onMessage.addListener((msg: unknown) => {
  if (!isMessage(msg)) return;
  if (msg.type === 'gp:camera-state') renderState(msg.state);
  if (msg.type === 'gp:face-frame') onFrame(msg.frame);
});

// ---------- Drawing ----------

type Connection = (typeof FaceLandmarker.FACE_LANDMARKS_FACE_OVAL)[number];

const CONTOURS: { lines: Connection[]; color: string; width: number }[] = [
  { lines: FaceLandmarker.FACE_LANDMARKS_FACE_OVAL, color: 'rgba(61, 220, 132, 0.9)', width: 2 },
  { lines: FaceLandmarker.FACE_LANDMARKS_LEFT_EYE, color: 'rgba(61, 220, 132, 0.9)', width: 1.5 },
  { lines: FaceLandmarker.FACE_LANDMARKS_RIGHT_EYE, color: 'rgba(61, 220, 132, 0.9)', width: 1.5 },
  { lines: FaceLandmarker.FACE_LANDMARKS_LEFT_IRIS, color: 'rgba(255, 196, 0, 1)', width: 2 },
  { lines: FaceLandmarker.FACE_LANDMARKS_RIGHT_IRIS, color: 'rgba(255, 196, 0, 1)', width: 2 },
];

function clearOverlay() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
}

function onFrame(f: FaceFrame) {
  if (cameraState.status !== 'running') renderState({ status: 'running' });
  activeRun?.onFrame(f);
  setStats(f);

  if (canvas.width !== f.width || canvas.height !== f.height) {
    canvas.width = f.width;
    canvas.height = f.height;
  }
  clearOverlay();
  const pts = f.landmarks;
  if (!pts) return;

  const x = (i: number) => (pts[i * 2] ?? 0) * canvas.width;
  const y = (i: number) => (pts[i * 2 + 1] ?? 0) * canvas.height;
  for (const { lines, color, width } of CONTOURS) {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    for (const { start, end } of lines) {
      ctx.moveTo(x(start), y(start));
      ctx.lineTo(x(end), y(end));
    }
    ctx.stroke();
  }
}

// ---------- Attention readout (M2) ----------

const attentionCard = $<HTMLElement>('attention-card');
const verdictEl = $<HTMLElement>('verdict');
const verdictReasonEl = $<HTMLElement>('verdict-reason');
const plot = $<HTMLCanvasElement>('gaze-plot');
const plotCtx = plot.getContext('2d')!;

const REASON_TEXT: Record<AwayReason, string> = {
  'no-face': 'No face in view',
  'eyes-closed': 'Eyes closed',
  left: 'Looking to your left',
  right: 'Looking to your right',
  up: 'Looking up',
  down: 'Looking down',
};

const deg = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(0)}°`;
const num = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}`;

function renderAttention(f: FaceFrame | null) {
  attentionCard.hidden = !f;
  if (!f) return;
  const a = f.attention;
  const ft = f.features;

  verdictEl.textContent = a.attending ? 'Attending' : 'Away';
  verdictEl.dataset.state = a.attending ? 'on' : 'away';
  verdictReasonEl.textContent = a.awayReason ? REASON_TEXT[a.awayReason] : 'Looking at the screen';

  const set = (id: string, text: string) => ($(id).textContent = text);
  if (ft.faceFound) {
    set('n-head-yaw', deg(ft.headYaw));
    set('n-head-pitch', deg(ft.headPitch));
    set('n-head-roll', deg(ft.headRoll));
    set('n-eye-x', num(ft.eyeX));
    set('n-eye-y', num(ft.eyeY));
    set('n-eye-closed', ft.eyeClosed.toFixed(2));
    set('n-gaze-yaw', deg(a.gazeYaw));
    set('n-gaze-pitch', deg(a.gazePitch));
  } else {
    for (const id of ['n-head-yaw', 'n-head-pitch', 'n-head-roll', 'n-eye-x', 'n-eye-y', 'n-eye-closed', 'n-gaze-yaw', 'n-gaze-pitch'])
      set(id, '—');
  }
  set('n-raw', a.onScreen ? 'on screen' : (a.reason ? REASON_TEXT[a.reason] : 'away'));
  $('n-raw').dataset.ok = String(a.onScreen);

  drawGazePlot(f);
}

/**
 * Small chart of gaze direction. Drawn from the viewer's own perspective: looking to your left
 * moves the dot left. The rectangle is the on-screen region from the classifier config.
 */
function drawGazePlot(f: FaceFrame) {
  const cfg = attentionCfg;
  const W = plot.width, H = plot.height;
  const RANGE_YAW = 60, RANGE_PITCH = 50; // degrees shown from centre to edge
  const px = (yaw: number) => W / 2 - (yaw / RANGE_YAW) * (W / 2); // + yaw = left
  const py = (pitch: number) => H / 2 - (pitch / RANGE_PITCH) * (H / 2); // + pitch = up
  const style = getComputedStyle(document.documentElement);

  plotCtx.clearRect(0, 0, W, H);
  // Axes
  plotCtx.strokeStyle = style.getPropertyValue('--border');
  plotCtx.lineWidth = 1;
  plotCtx.beginPath();
  plotCtx.moveTo(W / 2, 0); plotCtx.lineTo(W / 2, H);
  plotCtx.moveTo(0, H / 2); plotCtx.lineTo(W, H / 2);
  plotCtx.stroke();
  // On-screen box
  plotCtx.strokeStyle = style.getPropertyValue('--ok');
  plotCtx.lineWidth = 2;
  const x0 = px(cfg.yawLimit), x1 = px(-cfg.yawLimit);
  const y0 = py(cfg.pitchUpLimit), y1 = py(cfg.pitchDownLimit);
  plotCtx.strokeRect(x0, y0, x1 - x0, y1 - y0);
  // Measured screen (calibration, before the margin), dashed.
  if (calibration) {
    const m = calibration.measured;
    plotCtx.setLineDash([4, 4]);
    plotCtx.lineWidth = 1;
    const sx0 = px(m.left), sx1 = px(-m.right), sy0 = py(m.up), sy1 = py(-m.down);
    plotCtx.strokeRect(sx0, sy0, sx1 - sx0, sy1 - sy0);
    plotCtx.setLineDash([]);
    // Where each corner dot actually measured.
    plotCtx.strokeStyle = style.getPropertyValue('--fg');
    plotCtx.lineWidth = 1.5;
    for (const p of Object.values(calibration.corners ?? {})) {
      const cx = px(p.yaw), cy = py(p.pitch);
      plotCtx.beginPath();
      plotCtx.moveTo(cx - 4, cy - 4); plotCtx.lineTo(cx + 4, cy + 4);
      plotCtx.moveTo(cx + 4, cy - 4); plotCtx.lineTo(cx - 4, cy + 4);
      plotCtx.stroke();
    }
  }

  if (!f.features.faceFound) return;
  const clampX = (x: number) => Math.min(W - 4, Math.max(4, x));
  const clampY = (y: number) => Math.min(H - 4, Math.max(4, y));
  const dot = (x: number, y: number, r: number, color: string) => {
    plotCtx.fillStyle = color;
    plotCtx.beginPath();
    plotCtx.arc(clampX(x), clampY(y), r, 0, Math.PI * 2);
    plotCtx.fill();
  };
  // Head only (no eyes), then the combined gaze estimate.
  dot(px(f.features.headYaw - cfg.neutralYaw), py(f.features.headPitch - cfg.neutralPitch), 4, style.getPropertyValue('--muted'));
  dot(px(f.attention.gazeYaw), py(f.attention.gazePitch), 7, f.attention.attending ? style.getPropertyValue('--accent') : style.getPropertyValue('--err'));
}

function setStats(f: FaceFrame | null) {
  renderAttention(f);
  $('stat-face').textContent = f ? (f.faceFound ? 'Detected' : 'Not detected') : '—';
  $('stat-face').dataset.ok = f ? String(f.faceFound) : '';
  $('stat-fps').textContent = f ? `${f.fps.toFixed(1)} fps` : '—';
  $('stat-ms').textContent = f ? `${f.inferenceMs.toFixed(1)} ms` : '—';
  $('stat-size').textContent = f ? `${f.width}×${f.height}` : '—';
}

// ---------- Calibration (M5) ----------

const calibCard = $<HTMLElement>('calib-card');
const calibStage = $<HTMLElement>('calib-stage');
const calibStartBtn = $<HTMLButtonElement>('calib-start');
const calibResetBtn = $<HTMLButtonElement>('calib-reset');
const calibErrorEl = $<HTMLElement>('calib-error');
const calibWarningsEl = $<HTMLElement>('calib-warnings');
const calibTwoStepEl = $<HTMLInputElement>('calib-two-step');

let calibration: Calibration | null = null;
let attentionCfg: AttentionConfig = attentionConfigFor(null);
let activeRun: CalibrationRun | null = null;

function renderCalibration(cal: Calibration | null) {
  calibration = cal;
  attentionCfg = attentionConfigFor(cal);
  const status = $('calib-status');
  status.textContent = describeCalibration(cal);
  status.dataset.state = cal ? 'ok' : '';
  calibStartBtn.textContent = cal ? 'Recalibrate' : 'Calibrate';
  calibResetBtn.hidden = !cal;
  $('calib-result').hidden = !cal;
  if (!cal) return;
  const m = cal.measured;
  $('c-neutral').textContent = `yaw ${deg(cal.neutralYaw)}, pitch ${deg(cal.neutralPitch)}`;
  $('c-measured').textContent = `${m.left}° left · ${m.right}° right · ${m.up}° up · ${m.down}° down`;
  $('c-box').textContent = `±${cal.yawLimit}° wide · +${cal.pitchUpLimit}° / ${cal.pitchDownLimit}° tall`;
  $('c-spread').textContent = `${cal.centerSpread}° wobble`;
  $('c-closed').textContent = (cal.closedThreshold ?? attentionCfg.closedThreshold).toFixed(2);
  const g = cal.eyeGains;
  const gain = (f: NonNullable<typeof g>['yaw']) =>
    f.fitted ? `${f.gain}° (fitted, ±${f.residualDeg}°)` : `${f.gain}° (default)`;
  $('c-gains').textContent = g
    ? `left/right ${gain(g.yaw)} · up/down ${gain(g.pitch)}`
    : `left/right ${attentionCfg.eyeYawGain}° · up/down ${attentionCfg.eyePitchGain}° (default, one-step)`;
}

function showCalibMessages(warnings: string[], error: string | null) {
  calibWarningsEl.replaceChildren(
    ...warnings.map((w) => Object.assign(document.createElement('li'), { textContent: w })),
  );
  calibErrorEl.hidden = !error;
  calibErrorEl.textContent = error ?? '';
}

async function startCalibration() {
  if (activeRun) return;
  showCalibMessages([], null);
  calibStage.hidden = false;
  // Fullscreen so the corner dots are the real screen corners. Needs the click's user gesture,
  // so it happens before any await. If it's refused, the page area is used instead.
  await calibStage.requestFullscreen().catch(() => {});

  const run = new CalibrationRun(calibStage, calibTwoStepEl.checked ? 'two-step' : 'one-step');
  activeRun = run;
  run.setReady(cameraState.status === 'running');
  const onFullscreenExit = () => {
    if (!document.fullscreenElement) run.cancel();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') run.cancel();
  };
  document.addEventListener('fullscreenchange', onFullscreenExit);
  document.addEventListener('keydown', onKey);

  // Calibration needs the tracker running.
  if (cameraState.status !== 'running') {
    const res = (await sendQuiet(send, { type: 'gp:camera-start' })) as CameraState | undefined;
    if (res) renderState(res);
  }

  const result = await run.run();

  document.removeEventListener('fullscreenchange', onFullscreenExit);
  document.removeEventListener('keydown', onKey);
  activeRun = null;
  if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
  calibStage.hidden = true;

  if (result.ok) {
    await saveCalibration(result.calibration);
    renderCalibration(result.calibration);
    showCalibMessages(result.warnings, null);
  } else {
    showCalibMessages([], result.error);
  }
}

calibStartBtn.addEventListener('click', () => void startCalibration());
calibResetBtn.addEventListener('click', async () => {
  await clearCalibration();
  renderCalibration(null);
  showCalibMessages([], null);
});
watchCalibration(renderCalibration);
void getCalibration().then(renderCalibration);

// Opened from the popup's "Calibrate" link: point at the calibration card.
if (location.hash === '#calibrate') {
  calibCard.classList.add('highlight');
  setTimeout(() => calibCard.scrollIntoView({ behavior: 'smooth', block: 'center' }), 300);
}

// ---------- Init ----------

void initPermission();
void sendQuiet(send, { type: 'gp:camera-status' }).then((s) => s && renderState(s as CameraState));
