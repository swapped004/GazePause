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

/**
 * Camera page: (1) asks for camera permission on the extension's origin, which the hidden
 * offscreen document then reuses, and (2) shows a live preview with the tracker's landmarks
 * drawn on top, for checking that the M1 pipeline works.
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

function setStats(f: FaceFrame | null) {
  $('stat-face').textContent = f ? (f.faceFound ? 'Detected' : 'Not detected') : '—';
  $('stat-face').dataset.ok = f ? String(f.faceFound) : '';
  $('stat-fps').textContent = f ? `${f.fps.toFixed(1)} fps` : '—';
  $('stat-ms').textContent = f ? `${f.inferenceMs.toFixed(1)} ms` : '—';
  $('stat-size').textContent = f ? `${f.width}×${f.height}` : '—';
}

// ---------- Init ----------

void initPermission();
void sendQuiet(send, { type: 'gp:camera-status' }).then((s) => s && renderState(s as CameraState));
