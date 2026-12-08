import type { AttentionConfig, AttentionResult, AwayReason, FaceFeatures } from './attention';
import type { PlayerSnapshot } from './playback';

/**
 * Messages passed between extension parts. Every message has a `type` string starting with
 * "gp:" so handlers can switch on it and ignore anything else.
 *
 * Who talks to whom (M1):
 *   popup / camera page ──gp:camera-start|stop|status──▶ background
 *   background ──gp:offscreen-start|stop|status──▶ offscreen document (camera + MediaPipe)
 *   offscreen ──gp:camera-state, gp:face-frame──▶ everyone listening (broadcast)
 *   camera page ──gp:preview-heartbeat──▶ offscreen ("send me landmarks, I'm drawing them")
 *   popup ──gp:ping──▶ YouTube content script
 *
 * Added in M3:
 *   background ──gp:attention──▶ YouTube tab (attention result for each frame, forwarded)
 *   popup ──gp:player-command──▶ YouTube tab (manual pause/play/rewind for testing)
 *
 * Added in M5:
 *   background ──gp:offscreen-start {config}, gp:attention-config──▶ offscreen (calibrated
 *   classifier settings; the offscreen document can't read extension storage itself)
 */

// ---------- Camera state ----------

export type CameraStatus = 'off' | 'starting' | 'running' | 'error';

export type CameraErrorCode =
  | 'permission' // camera access not granted to the extension yet (or blocked)
  | 'no-camera' // no camera device found
  | 'in-use' // camera busy / couldn't be opened
  | 'model' // MediaPipe failed to load
  | 'disabled' // GazePause is switched off in settings
  | 'unknown';

export interface CameraState {
  status: CameraStatus;
  error?: CameraErrorCode;
  /** Human-readable detail for errors. */
  message?: string;
  /** Which MediaPipe backend is in use once running. */
  delegate?: 'GPU' | 'CPU';
}

// ---------- Per-frame tracking output ----------

export interface FaceFrame {
  /** performance.now() in the offscreen document when the frame was processed. */
  t: number;
  faceFound: boolean;
  /** Smoothed processed-frames-per-second. */
  fps: number;
  /** Time MediaPipe took for this frame, in ms. */
  inferenceMs: number;
  /** Camera frame size in pixels (needed to draw landmarks with the right aspect ratio). */
  width: number;
  height: number;
  /** Head pose, eye direction and eye closure for this frame (M2). */
  features: FaceFeatures;
  /** Attention decision for this frame (M2). `attention.attending` is the filtered result. */
  attention: AttentionResult;
  /**
   * Flat [x0, y0, x1, y1, …] normalized (0–1) landmark coordinates, 478 points.
   * Only included while a preview page is open (see gp:preview-heartbeat) to keep messages small.
   */
  landmarks?: number[];
  /**
   * Small JPEG of the camera frame plus face contours, for the on-YouTube tracking preview
   * (M5+, developer/demo feature). Only included while that preview is switched on.
   */
  preview?: PreviewImage;
}

export interface PreviewImage {
  /** data:image/jpeg URL, ~320 px wide, not mirrored. */
  image: string;
  /** Face outline, eyes, eyebrows, lips as flat line segments [x1, y1, x2, y2, …], normalized 0–1. */
  outline: number[];
  /** Iris outlines, same format. */
  irises: number[];
}

// ---------- Message types ----------

export interface PingMessage {
  type: 'gp:ping';
}
export interface PingResponse {
  ok: true;
  url: string;
  player: PlayerSnapshot;
}

/** Compact attention result, forwarded by the background to the active YouTube tab. */
export interface AttentionUpdate {
  attending: boolean;
  awayReason: AwayReason | null;
  faceFound: boolean;
  /** Instant per-frame verdict before filtering, and why it's off-screen (for eval logs, M6). */
  onScreen: boolean;
  reason: AwayReason | null;
  /** Raw head/eye features of the frame (for eval logs, M6). */
  features: FaceFeatures;
  /** Date.now() when the background forwarded it; lets the tab notice stale data. */
  sentAt: number;
}

export interface AttentionMessage {
  type: 'gp:attention';
  update: AttentionUpdate;
}

export type PlayerCommand = { command: 'pause' } | { command: 'play' } | { command: 'rewind'; seconds: number };

/** Popup → YouTube tab. Response: PlayerSnapshot. */
export type PlayerCommandMessage = { type: 'gp:player-command' } & PlayerCommand;

/** To background. Response: CameraState. */
export interface CameraCommandMessage {
  type: 'gp:camera-start' | 'gp:camera-stop' | 'gp:camera-status';
}

/** Background → offscreen. Response: CameraState. */
export interface OffscreenCommandMessage {
  type: 'gp:offscreen-stop' | 'gp:offscreen-status';
}

/** Background → offscreen: start the camera with this classifier config. Response: CameraState. */
export interface OffscreenStartMessage {
  type: 'gp:offscreen-start';
  config: AttentionConfig;
}

/** Background → offscreen: calibration changed, use this classifier config from now on. */
export interface AttentionConfigMessage {
  type: 'gp:attention-config';
  config: AttentionConfig;
}

/** Broadcast whenever the camera state changes. */
export interface CameraStateMessage {
  type: 'gp:camera-state';
  state: CameraState;
}

/** Broadcast for every processed camera frame. */
export interface FaceFrameMessage {
  type: 'gp:face-frame';
  frame: FaceFrame;
}

/**
 * Sent ~1/s by whoever is showing a preview, so the offscreen doc includes extra data:
 * the camera page asks for landmarks; the YouTube tracking preview asks for `video` (image + contours).
 */
export interface PreviewHeartbeatMessage {
  type: 'gp:preview-heartbeat';
  video?: boolean;
}

/** Background → YouTube tab: a frame for the tracking preview (only while it's switched on). */
export interface PreviewFrameMessage {
  type: 'gp:preview-frame';
  frame: FaceFrame;
}

export type Message =
  | PingMessage
  | CameraCommandMessage
  | OffscreenCommandMessage
  | OffscreenStartMessage
  | AttentionConfigMessage
  | CameraStateMessage
  | FaceFrameMessage
  | PreviewHeartbeatMessage
  | PreviewFrameMessage
  | AttentionMessage
  | PlayerCommandMessage;

export function isMessage(value: unknown): value is Message {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as { type?: unknown }).type === 'string' &&
    (value as { type: string }).type.startsWith('gp:')
  );
}

/**
 * runtime.sendMessage that doesn't throw when nobody is listening
 * (e.g. broadcasting while the popup and camera page are closed).
 */
export async function sendQuiet<R = unknown>(
  send: (msg: Message) => Promise<R>,
  msg: Message,
): Promise<R | undefined> {
  try {
    return await send(msg);
  } catch {
    return undefined;
  }
}

export function describeCameraState(s: CameraState): string {
  switch (s.status) {
    case 'off':
      return s.error === 'disabled' ? 'Off (GazePause is switched off)' : 'Camera off';
    case 'starting':
      return 'Starting camera…';
    case 'running':
      return `Tracking${s.delegate ? ` (${s.delegate})` : ''}`;
    case 'error':
      switch (s.error) {
        case 'permission':
          return 'Camera access needed';
        case 'no-camera':
          return 'No camera found';
        case 'in-use':
          return 'Camera is busy or unavailable';
        case 'model':
          return 'Face tracker failed to load';
        default:
          return `Error${s.message ? `: ${s.message}` : ''}`;
      }
  }
}
