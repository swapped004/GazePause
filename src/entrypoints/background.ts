import { defineBackground } from 'wxt/utils/define-background';
import { browser, type Browser } from 'wxt/browser';
import { getSettings, updateSettings, watchSettings, type Settings } from '@/shared/settings';
import { attentionConfigFor, getCalibration, watchCalibration } from '@/shared/calibration';
import {
  isMessage,
  sendQuiet,
  type AttentionUpdate,
  type CameraState,
  type FaceFrame,
  type Message,
} from '@/shared/messages';
import { isYouTubeUrl } from '@/shared/playback';

/**
 * Background service worker.
 * - Makes sure valid settings exist after install/update, and opens the camera page on first install.
 * - Creates/closes the offscreen document that owns the camera (M1).
 * - Forwards each frame's attention result to the active YouTube tab (M3).
 * - Passes the calibrated classifier config to the offscreen document, handles the on/off
 *   keyboard shortcut, and shows "off" on the toolbar icon while disabled (M5).
 */

/** Command name from the manifest (wxt.config.ts). */
const TOGGLE_COMMAND = 'toggle-gazepause';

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
  const config = attentionConfigFor(await getCalibration());
  return (await send({ type: 'gp:offscreen-start', config })) as CameraState;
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

// ---------- Forwarding attention to YouTube (M3) ----------

/** undefined = needs lookup, null = no YouTube tab active. */
let targetTab: number | null | undefined;

async function findTargetTab(): Promise<number | null> {
  const [tab] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
  return tab?.id !== undefined && isYouTubeUrl(tab.url) ? tab.id : null;
}

async function forwardAttention(update: AttentionUpdate) {
  if (targetTab === undefined) targetTab = await findTargetTab();
  if (targetTab === null) return;
  // Content scripts don't receive runtime broadcasts, so this goes to the tab directly.
  // Fails harmlessly if the tab has no content script (e.g. opened before the extension loaded).
  await browser.tabs.sendMessage(targetTab, { type: 'gp:attention', update } satisfies Message).catch(() => {});
}

// ---------- On/off (M5) ----------

function updateBadge(s: Settings) {
  void browser.action.setBadgeText({ text: s.enabled ? '' : 'off' });
  void browser.action.setBadgeBackgroundColor({ color: '#777777' });
}

/** Keyboard shortcut: flip GazePause on/off. Turning it on also starts the camera. */
async function toggleEnabled() {
  const { enabled } = await updateSettings({ enabled: !(await getSettings()).enabled });
  if (enabled) {
    const state = await startCamera().catch(() => null);
    if (state) void sendQuiet(send, { type: 'gp:camera-state', state });
  }
  // Turning off stops the camera via watchSettings below.
}

async function forwardPreview(frame: FaceFrame) {
  if (targetTab === undefined) targetTab = await findTargetTab();
  if (targetTab === null) return;
  await browser.tabs.sendMessage(targetTab, { type: 'gp:preview-frame', frame } satisfies Message).catch(() => {});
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
    updateBadge(s);
    if (!s.enabled) void stopCamera();
  });
  void getSettings().then(updateBadge);

  browser.commands.onCommand.addListener((command) => {
    if (command === TOGGLE_COMMAND) void toggleEnabled();
  });

  // New or cleared calibration: hand the new classifier config to the running tracker.
  watchCalibration(async (cal) => {
    if (await hasOffscreenDocument()) {
      void sendQuiet(send, { type: 'gp:attention-config', config: attentionConfigFor(cal) });
    }
  });

  // Which tab gets attention updates: the active tab of the last-focused window, if it's
  // YouTube. Cached, and forgotten whenever tabs/windows change so it's looked up again.
  browser.tabs.onActivated.addListener(() => (targetTab = undefined));
  browser.windows.onFocusChanged.addListener(() => (targetTab = undefined));
  browser.tabs.onUpdated.addListener((_id, info) => {
    if (info.url) targetTab = undefined;
  });

  browser.runtime.onMessage.addListener((msg: unknown, _sender, sendResponse) => {
    if (!isMessage(msg)) return;

    // Every processed camera frame: pass the attention result on to the YouTube tab.
    if (msg.type === 'gp:face-frame') {
      const { attention, faceFound, features } = msg.frame;
      void forwardAttention({
        attending: attention.attending,
        awayReason: attention.awayReason,
        faceFound,
        onScreen: attention.onScreen,
        reason: attention.reason,
        features,
        sentAt: Date.now(),
      });
      // Tracking preview on YouTube switched on: pass the picture along too.
      if (msg.frame.preview) void forwardPreview({ ...msg.frame, landmarks: undefined });
      return;
    }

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
