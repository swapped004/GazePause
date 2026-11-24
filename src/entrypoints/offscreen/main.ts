import { browser } from 'wxt/browser';
import { FaceLandmarker } from '@mediapipe/tasks-vision';
import { loadFaceTracker } from '@/shared/faceTracker';
import { AttentionFilter, extractFeatures } from '@/shared/attention';
import {
  isMessage,
  sendQuiet,
  type CameraErrorCode,
  type CameraState,
  type FaceFrame,
  type Message,
  type PreviewImage,
} from '@/shared/messages';

/**
 * Offscreen document: owns the webcam and runs MediaPipe Face Landmarker.
 *
 * Frames are pulled with MediaStreamTrackProcessor (driven by the camera itself, so it isn't
 * slowed down by the timer throttling Chrome applies to hidden pages), drawn to a canvas, and
 * passed to MediaPipe at up to TARGET_FPS. Results are broadcast as gp:face-frame messages.
 * No frames are stored or sent anywhere.
 */

const TARGET_FPS = 15;
const MIN_FRAME_GAP_MS = 1000 / TARGET_FPS - 2; // small slack so 30fps cameras give a steady 15
const PREVIEW_TIMEOUT_MS = 2500;
/** Width of the JPEG sent to the YouTube tracking preview. */
const PREVIEW_WIDTH = 320;
const PREVIEW_JPEG_QUALITY = 0.7;

// MediaStreamTrackProcessor isn't in TypeScript's DOM types yet (Chrome-only API).
declare class MediaStreamTrackProcessor {
  constructor(init: { track: MediaStreamTrack });
  readonly readable: ReadableStream<VideoFrame>;
}

const canvas = document.getElementById('frame') as HTMLCanvasElement;
const ctx2d = canvas.getContext('2d', { willReadFrequently: false })!;

let state: CameraState = { status: 'off' };
let stream: MediaStream | null = null;
let reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
let landmarker: FaceLandmarker | null = null;
let delegate: 'GPU' | 'CPU' | undefined;
let lastPreviewHeartbeat = -Infinity;
let lastVideoHeartbeat = -Infinity;
const smallCanvas = document.createElement('canvas');
const smallCtx = smallCanvas.getContext('2d')!;

type Connection = (typeof FaceLandmarker.FACE_LANDMARKS_FACE_OVAL)[number];
const OUTLINE: Connection[] = [
  ...FaceLandmarker.FACE_LANDMARKS_FACE_OVAL,
  ...FaceLandmarker.FACE_LANDMARKS_LEFT_EYE,
  ...FaceLandmarker.FACE_LANDMARKS_RIGHT_EYE,
  ...FaceLandmarker.FACE_LANDMARKS_LEFT_EYEBROW,
  ...FaceLandmarker.FACE_LANDMARKS_RIGHT_EYEBROW,
  ...FaceLandmarker.FACE_LANDMARKS_LIPS,
];
const IRISES: Connection[] = [...FaceLandmarker.FACE_LANDMARKS_LEFT_IRIS, ...FaceLandmarker.FACE_LANDMARKS_RIGHT_IRIS];

const r4 = (v: number) => Math.round(v * 1e4) / 1e4;

/** Small JPEG of the current frame + contour segments, for the YouTube tracking preview. */
function previewImage(face: { x: number; y: number }[] | undefined, width: number, height: number): PreviewImage {
  const h = Math.round((PREVIEW_WIDTH * height) / width);
  if (smallCanvas.width !== PREVIEW_WIDTH || smallCanvas.height !== h) {
    smallCanvas.width = PREVIEW_WIDTH;
    smallCanvas.height = h;
  }
  smallCtx.drawImage(canvas, 0, 0, PREVIEW_WIDTH, h);
  const segments = (conns: Connection[]) =>
    !face
      ? []
      : conns.flatMap(({ start, end }) => {
          const a = face[start], b = face[end];
          return a && b ? [r4(a.x), r4(a.y), r4(b.x), r4(b.y)] : [];
        });
  return {
    image: smallCanvas.toDataURL('image/jpeg', PREVIEW_JPEG_QUALITY),
    outline: segments(OUTLINE),
    irises: segments(IRISES),
  };
}
const attentionFilter = new AttentionFilter();
/** Increments on every start/stop so an old frame loop knows to quit. */
let runId = 0;

const send = (msg: Message) => browser.runtime.sendMessage(msg);

function setState(next: CameraState) {
  state = next;
  void sendQuiet(send, { type: 'gp:camera-state', state });
}

function errorState(error: CameraErrorCode, message?: string): CameraState {
  return { status: 'error', error, message };
}

/** Maps getUserMedia errors to something the UI can explain. */
function cameraError(err: unknown): CameraState {
  const name = err instanceof DOMException ? err.name : '';
  const message = err instanceof Error ? err.message : String(err);
  if (name === 'NotAllowedError' || name === 'SecurityError') return errorState('permission', message);
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return errorState('no-camera', message);
  if (name === 'NotReadableError' || name === 'AbortError') return errorState('in-use', message);
  return errorState('unknown', message);
}

async function start(): Promise<CameraState> {
  if (state.status === 'running' || state.status === 'starting') return state;
  const myRun = ++runId;
  setState({ status: 'starting' });

  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } },
      audio: false,
    });
  } catch (err) {
    console.warn('[GazePause] getUserMedia failed', err);
    setState(cameraError(err));
    return state;
  }

  if (!landmarker) {
    try {
      ({ landmarker, delegate } = await loadFaceTracker());
    } catch (err) {
      console.error('[GazePause] failed to load MediaPipe', err);
      releaseCamera();
      setState(errorState('model', err instanceof Error ? err.message : String(err)));
      return state;
    }
  }

  // stop() may have been called while we were loading.
  if (myRun !== runId) return state;

  const track = stream.getVideoTracks()[0]!;
  track.addEventListener('ended', () => {
    if (myRun !== runId) return;
    releaseCamera();
    setState(errorState('in-use', 'Camera was disconnected or taken by another app'));
  });

  reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
  setState({ status: 'running', delegate });
  void frameLoop(myRun, reader);
  return state;
}

function releaseCamera() {
  void reader?.cancel().catch(() => {});
  reader = null;
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
}

function stop(): CameraState {
  runId++;
  releaseCamera();
  setState({ status: 'off' });
  return state;
}

async function frameLoop(myRun: number, r: ReadableStreamDefaultReader<VideoFrame>) {
  let lastProcessed = -Infinity;
  let fps = 0;
  attentionFilter.reset();

  while (myRun === runId) {
    let result: ReadableStreamReadResult<VideoFrame>;
    try {
      result = await r.read();
    } catch {
      break; // reader cancelled
    }
    if (result.done) break;
    const frame = result.value;

    const now = performance.now();
    // Every frame must be closed; skip (but still close) frames above the target rate.
    if (now - lastProcessed < MIN_FRAME_GAP_MS || !landmarker) {
      frame.close();
      continue;
    }

    const width = frame.displayWidth;
    const height = frame.displayHeight;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    ctx2d.drawImage(frame, 0, 0, width, height);
    frame.close();

    const t0 = performance.now();
    const res = landmarker.detectForVideo(canvas, t0);
    const inferenceMs = performance.now() - t0;

    if (lastProcessed > 0) {
      const instFps = 1000 / (now - lastProcessed);
      fps = fps === 0 ? instFps : fps * 0.9 + instFps * 0.1;
    }
    lastProcessed = now;

    const face = res.faceLandmarks[0];
    const features = extractFeatures(res);
    const out: FaceFrame = {
      t: now,
      faceFound: !!face,
      fps: Math.round(fps * 10) / 10,
      inferenceMs: Math.round(inferenceMs * 10) / 10,
      width,
      height,
      features,
      attention: attentionFilter.update(features, now),
    };
    // Only ship the 478 landmarks while a preview page is open and drawing them.
    if (face && now - lastPreviewHeartbeat < PREVIEW_TIMEOUT_MS) {
      out.landmarks = face.flatMap((p) => [r4(p.x), r4(p.y)]);
    }
    // The YouTube tracking preview (developer/demo) also gets a small picture.
    if (now - lastVideoHeartbeat < PREVIEW_TIMEOUT_MS) out.preview = previewImage(face, width, height);
    void sendQuiet(send, { type: 'gp:face-frame', frame: out });
  }
}

browser.runtime.onMessage.addListener((msg: unknown, _sender, sendResponse) => {
  if (!isMessage(msg)) return;
  switch (msg.type) {
    case 'gp:offscreen-start':
      attentionFilter.cfg = msg.config;
      start().then(sendResponse);
      return true; // async response
    case 'gp:attention-config':
      attentionFilter.cfg = msg.config; // new calibration: applies from the next frame
      attentionFilter.reset();
      return;
    case 'gp:offscreen-stop':
      sendResponse(stop());
      return;
    case 'gp:offscreen-status':
      sendResponse(state);
      return;
    case 'gp:preview-heartbeat':
      if (msg.video) lastVideoHeartbeat = performance.now();
      else lastPreviewHeartbeat = performance.now();
      return;
  }
});
