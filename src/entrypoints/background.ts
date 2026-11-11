import { defineBackground } from 'wxt/utils/define-background';
import { browser, type Browser } from 'wxt/browser';
import { getSettings, updateSettings, watchSettings } from '@/shared/settings';
import { isMessage, sendQuiet, type CameraState, type Message } from '@/shared/messages';

/**
 * Background service worker.
 * - Makes sure valid settings exist after install/update, and opens the camera page on first install.
 * - Creates/closes the offscreen document that owns the camera (M1).
 * Later milestones: forwards attention results to the active YouTube tab.
 */

const OFFSCREEN_PATH = '/offscreen.html';
const OFFSCREEN_URL = browser.runtime.getURL(OFFSCREEN_PATH);

const send = (msg: Message) => browser.runtime.sendMessage(msg);

async function hasOffscreenDocument(): Promise<boolean> {
  const contexts = await browser.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT' as Browser.runtime.ContextType],
    documentUrls: [OFFSCREEN_URL],
  });
  return contexts.length > 0;
}

let creating: Promise<void> | null = null;

/** Creates the offscreen document if it doesn't exist (only one is allowed per extension). */
async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) return;
  creating ??= browser.offscreen
    .createDocument({
      url: OFFSCREEN_PATH,
      reasons: ['USER_MEDIA' as Browser.offscreen.Reason],
      justification: 'Reads the webcam to detect whether the viewer is looking at the screen.',
    })
    .finally(() => {
      creating = null;
    });
  await creating;
}

async function startCamera(): Promise<CameraState> {
  if (!(await getSettings()).enabled) return { status: 'off', error: 'disabled' };
  await ensureOffscreenDocument();
  return (await send({ type: 'gp:offscreen-start' })) as CameraState;
}

async function stopCamera(): Promise<CameraState> {
  if (await hasOffscreenDocument()) {
    await sendQuiet(send, { type: 'gp:offscreen-stop' });
    // Closing the document frees the camera and MediaPipe's memory.
    await browser.offscreen.closeDocument();
  }
  const state: CameraState = { status: 'off' };
  void sendQuiet(send, { type: 'gp:camera-state', state });
  return state;
}

async function cameraStatus(): Promise<CameraState> {
  if (!(await getSettings()).enabled) return { status: 'off', error: 'disabled' };
  if (!(await hasOffscreenDocument())) return { status: 'off' };
  return ((await sendQuiet(send, { type: 'gp:offscreen-status' })) as CameraState | undefined) ?? { status: 'off' };
}

export default defineBackground(() => {
  browser.runtime.onInstalled.addListener(async ({ reason }) => {
    // Re-saving normalizes any old/partial settings from a previous version.
    const settings = await updateSettings(await getSettings());
    console.log(`[GazePause] ${reason}: settings`, settings);
    // First install: open the camera page so the user can grant camera access.
    if (reason === 'install') {
      await browser.tabs.create({ url: browser.runtime.getURL('/camera.html') + '?welcome=1' });
    }
  });

  // Turning GazePause off releases the camera.
  watchSettings((s) => {
    if (!s.enabled) void stopCamera();
  });

  browser.runtime.onMessage.addListener((msg: unknown, _sender, sendResponse) => {
    if (!isMessage(msg)) return;
    const handlers: Partial<Record<Message['type'], () => Promise<CameraState>>> = {
      'gp:camera-start': startCamera,
      'gp:camera-stop': stopCamera,
      'gp:camera-status': cameraStatus,
    };
    const handler = handlers[msg.type];
    if (!handler) return; // not for us (e.g. broadcasts, offscreen commands)
    handler()
      .then(sendResponse)
      .catch((err: unknown) =>
        sendResponse({ status: 'error', error: 'unknown', message: String(err) } satisfies CameraState),
      );
    return true; // async response
  });
});
