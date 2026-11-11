// Copies MediaPipe's WASM runtime out of node_modules and downloads the face model into
// public/mediapipe/, so they're bundled inside the extension (MV3 can't load remote code).
// Runs automatically on `npm install` (postinstall). Safe to re-run.
import { copyFile, mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'public', 'mediapipe');
const wasmSrc = join(root, 'node_modules', '@mediapipe', 'tasks-vision', 'wasm');
const wasmFiles = ['vision_wasm_internal.js', 'vision_wasm_internal.wasm'];

const MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';
const modelPath = join(outDir, 'face_landmarker.task');

async function exists(p) {
  try {
    return (await stat(p)).size > 0;
  } catch {
    return false;
  }
}

await mkdir(join(outDir, 'wasm'), { recursive: true });
for (const f of wasmFiles) {
  await copyFile(join(wasmSrc, f), join(outDir, 'wasm', f));
}
console.log(`[setup-mediapipe] copied ${wasmFiles.length} wasm files`);

if (await exists(modelPath)) {
  console.log('[setup-mediapipe] model already present');
} else {
  console.log('[setup-mediapipe] downloading face_landmarker.task …');
  const res = await fetch(MODEL_URL);
  if (!res.ok) throw new Error(`model download failed: HTTP ${res.status}`);
  await writeFile(modelPath, Buffer.from(await res.arrayBuffer()));
  console.log('[setup-mediapipe] model saved');
}
