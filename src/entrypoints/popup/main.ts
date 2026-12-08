import { browser } from 'wxt/browser';
import {
  RANGES,
  getSettings,
  resetSettings,
  rewindAmount,
  updateSettings,
  watchSettings,
  type Settings,
} from '@/shared/settings';
import {
  describeCameraState,
  isMessage,
  sendQuiet,
  type CameraState,
  type Message,
  type PingResponse,
  type PlayerCommand,
} from '@/shared/messages';
import { formatTime, isYouTubeUrl, type PlayerSnapshot } from '@/shared/playback';
import { describeCalibration, getCalibration } from '@/shared/calibration';

type NumericKey = keyof typeof RANGES;
const NUMERIC_KEYS = Object.keys(RANGES) as NumericKey[];

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const enabledEl = $<HTMLInputElement>('enabled');
const overlayEl = $<HTMLInputElement>('showOverlay');
const debugPanelEl = $<HTMLInputElement>('debugPanel');
const trackingPreviewEl = $<HTMLInputElement>('trackingPreview');
const previewPositionEl = $<HTMLSelectElement>('previewPosition');
const evalModeEl = $<HTMLInputElement>('evalMode');
const controlsEl = $<HTMLElement>('controls');
const rewindTotalEl = $<HTMLElement>('rewind-total');
const tabStatusEl = $<HTMLElement>('tab-status');

/** Put the settings values into the form. */
function render(s: Settings) {
  enabledEl.checked = s.enabled;
  overlayEl.checked = s.showOverlay;
  debugPanelEl.checked = s.debugPanel;
  trackingPreviewEl.checked = s.trackingPreview;
  previewPositionEl.value = s.previewPosition;
  evalModeEl.checked = s.evalMode;
  previewPositionEl.disabled = !s.trackingPreview;
  $('previewPosition-row').setAttribute('aria-disabled', String(!s.trackingPreview));
  controlsEl.classList.toggle('disabled', !s.enabled);
  for (const key of NUMERIC_KEYS) {
    $<HTMLInputElement>(key).value = String(s[key]);
    $<HTMLOutputElement>(`${key}-out`).textContent = `${s[key].toFixed(2).replace(/0$/, '')} s`;
  }
  rewindTotalEl.textContent = `${rewindAmount(s)} s`;
  rewindBtnEl.textContent = `⟲ ${rewindAmount(s)} s`;
  currentSettings = s;
}

async function save(patch: Partial<Settings>) {
  render(await updateSettings(patch));
}

// ---------- Active YouTube tab ----------

const testControlsEl = $<HTMLElement>('test-controls');
const rewindBtnEl = $<HTMLButtonElement>('test-rewind');
let currentSettings: Settings | null = null;
let youTubeTabId: number | null = null;

function describePlayer(p: PlayerSnapshot): string {
  if (!p.found) return 'Running on this tab · no video on this page';
  if (p.ad) return 'Ad playing · GazePause waits for it to end';
  const time = p.live ? 'live' : `${formatTime(p.currentTime)} / ${formatTime(p.duration)}`;
  if (p.playing) return `Video playing · ${time}`;
  const by = p.pausedBy === 'gazepause' ? 'by GazePause' : p.pausedBy === 'ended' ? '(ended)' : 'by you';
  return `Video paused ${by} · ${time}`;
}

function renderPlayer(p: PlayerSnapshot) {
  tabStatusEl.textContent = describePlayer(p);
  tabStatusEl.dataset.state = 'ok';
  testControlsEl.hidden = !p.found;
}

/** Ask the content script on the active tab whether it is running, and what the player is doing. */
async function checkActiveTab() {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (tab?.id === undefined || !isYouTubeUrl(tab.url)) {
    youTubeTabId = null;
    tabStatusEl.textContent = 'Open a YouTube video to use GazePause.';
    tabStatusEl.dataset.state = 'idle';
    testControlsEl.hidden = true;
    return;
  }
  youTubeTabId = tab.id;
  try {
    const res = (await browser.tabs.sendMessage(tab.id, { type: 'gp:ping' })) as PingResponse | undefined;
    if (res) renderPlayer(res.player);
  } catch {
    // Content script isn't there, usually because the tab was open before the extension loaded.
    tabStatusEl.textContent = 'Not running on this tab yet. Reload the page.';
    tabStatusEl.dataset.state = 'warn';
    testControlsEl.hidden = true;
  }
}

/** Manual player test buttons (M3). */
async function sendPlayerCommand(cmd: PlayerCommand) {
  if (youTubeTabId === null) return;
  try {
    const snap = (await browser.tabs.sendMessage(youTubeTabId, {
      type: 'gp:player-command',
      ...cmd,
    } satisfies Message)) as PlayerSnapshot | undefined;
    if (snap) renderPlayer(snap);
  } catch {
    await checkActiveTab();
  }
}

$('test-pause').addEventListener('click', () => sendPlayerCommand({ command: 'pause' }));
$('test-play').addEventListener('click', () => sendPlayerCommand({ command: 'play' }));
rewindBtnEl.addEventListener('click', () =>
  sendPlayerCommand({ command: 'rewind', seconds: currentSettings ? rewindAmount(currentSettings) : 2.2 }),
);

// ---------- Camera ----------

const cameraStatusEl = $<HTMLElement>('camera-status');
const cameraToggleEl = $<HTMLButtonElement>('camera-toggle');
let cameraState: CameraState = { status: 'off' };
const send = (msg: Message) => browser.runtime.sendMessage(msg);

function renderCamera(s: CameraState) {
  cameraState = s;
  cameraStatusEl.textContent = describeCameraState(s);
  cameraStatusEl.dataset.state = s.status;
  const needsPermission = s.error === 'permission';
  cameraToggleEl.disabled = s.status === 'starting' || s.error === 'disabled';
  cameraToggleEl.textContent = needsPermission
    ? 'Allow…'
    : s.status === 'running' || s.status === 'starting'
      ? 'Stop'
      : 'Start';
}

function openCameraPage(hash = '') {
  void browser.tabs.create({ url: browser.runtime.getURL('/camera.html') + hash });
  window.close();
}

cameraToggleEl.addEventListener('click', async () => {
  // Permission can't be requested from the popup, so send the user to the camera page.
  if (cameraState.error === 'permission') return openCameraPage();
  const running = cameraState.status === 'running';
  if (!running) renderCamera({ status: 'starting' });
  const res = (await sendQuiet(send, { type: running ? 'gp:camera-stop' : 'gp:camera-start' })) as
    | CameraState
    | undefined;
  if (res) renderCamera(res);
});

$('open-camera-page').addEventListener('click', (e) => {
  e.preventDefault();
  openCameraPage();
});

// ---------- Calibration + shortcut (M5) ----------

async function renderCalibration() {
  const cal = await getCalibration();
  const el = $('calib-status');
  el.textContent = cal ? `✓ ${describeCalibration(cal)}` : 'Not calibrated: using defaults';
  el.dataset.state = cal ? 'ok' : 'none';
  $('calibrate-link').textContent = cal ? 'Recalibrate' : 'Calibrate';
}

$('calibrate-link').addEventListener('click', (e) => {
  e.preventDefault();
  openCameraPage('#calibrate');
});

async function renderShortcut() {
  const cmd = (await browser.commands.getAll()).find((c) => c.name === 'toggle-gazepause');
  $('shortcut').textContent = cmd?.shortcut || 'not set';
}

$('change-shortcut').addEventListener('click', (e) => {
  e.preventDefault();
  void browser.tabs.create({ url: 'chrome://extensions/shortcuts' });
  window.close();
});

browser.runtime.onMessage.addListener((msg: unknown) => {
  if (isMessage(msg) && msg.type === 'gp:camera-state') renderCamera(msg.state);
});

async function refreshCamera() {
  const s = (await sendQuiet(send, { type: 'gp:camera-status' })) as CameraState | undefined;
  if (s) renderCamera(s);
}

async function init() {
  for (const key of NUMERIC_KEYS) {
    const input = $<HTMLInputElement>(key);
    const { min, max, step } = RANGES[key];
    Object.assign(input, { min: String(min), max: String(max), step: String(step) });
    // 'input' fires while dragging, so the label and stored value update live.
    input.addEventListener('input', () => save({ [key]: Number(input.value) }));
  }
  enabledEl.addEventListener('change', async () => {
    await save({ enabled: enabledEl.checked });
    await refreshCamera();
  });
  overlayEl.addEventListener('change', () => save({ showOverlay: overlayEl.checked }));
  debugPanelEl.addEventListener('change', () => save({ debugPanel: debugPanelEl.checked }));
  evalModeEl.addEventListener('change', () => save({ evalMode: evalModeEl.checked }));
  trackingPreviewEl.addEventListener('change', () => save({ trackingPreview: trackingPreviewEl.checked }));
  previewPositionEl.addEventListener('change', () =>
    save({ previewPosition: previewPositionEl.value as Settings['previewPosition'] }),
  );
  $<HTMLButtonElement>('reset').addEventListener('click', async () => render(await resetSettings()));

  render(await getSettings());
  watchSettings(render); // e.g. toggled with the keyboard shortcut while the popup is open
  await Promise.all([checkActiveTab(), refreshCamera(), renderCalibration(), renderShortcut()]);
  // Keep the player line (time, paused/playing) fresh while the popup is open.
  setInterval(() => void checkActiveTab(), 1000);
}

void init();
