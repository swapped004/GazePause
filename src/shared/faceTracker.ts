import { FaceLandmarker, FilesetResolver } from '@mediapipe/tasks-vision';
import { browser } from 'wxt/browser';

/** Extension URL for a file under public/ (typed loosely because directories aren't in WXT's path list). */
const extUrl = (path: string) => (browser.runtime.getURL as (p: string) => string)(path);

export interface LoadedTracker {
  landmarker: FaceLandmarker;
  delegate: 'GPU' | 'CPU';
}

/**
 * Loads MediaPipe Face Landmarker from the files bundled in public/mediapipe/.
 * Tries the GPU (WebGL) backend first and falls back to CPU (WASM) if that fails.
 */
export async function loadFaceTracker(): Promise<LoadedTracker> {
  const fileset = await FilesetResolver.forVisionTasks(extUrl('/mediapipe/wasm'));
  const modelAssetPath = extUrl('/mediapipe/face_landmarker.task');

  const create = (delegate: 'GPU' | 'CPU') =>
    FaceLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath, delegate },
      runningMode: 'VIDEO',
      numFaces: 1,
      // Needed in M2: blink scores and head pose.
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: true,
    });

  try {
    return { landmarker: await create('GPU'), delegate: 'GPU' };
  } catch (err) {
    console.warn('[GazePause] GPU delegate failed, falling back to CPU', err);
    return { landmarker: await create('CPU'), delegate: 'CPU' };
  }
}
