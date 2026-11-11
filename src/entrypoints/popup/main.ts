import { browser } from 'wxt/browser';
import {
  RANGES,
  getSettings,
  resetSettings,
  rewindAmount,
  updateSettings,
  type Settings,
} from '@/shared/settings';
import type { PingResponse } from '@/shared/messages';

type NumericKey = keyof typeof RANGES;
const NUMERIC_KEYS = Object.keys(RANGES) as NumericKey[];

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const enabledEl = $<HTMLInputElement>('enabled');
const overlayEl = $<HTMLInputElement>('showOverlay');
const controlsEl = $<HTMLElement>('controls');
const rewindTotalEl = $<HTMLElement>('rewind-total');
const tabStatusEl = $<HTMLElement>('tab-status');

/** Put the settings values into the form. */
function render(s: Settings) {
  enabledEl.checked = s.enabled;
  overlayEl.checked = s.showOverlay;
  controlsEl.classList.toggle('disabled', !s.enabled);
  for (const key of NUMERIC_KEYS) {
    $<HTMLInputElement>(key).value = String(s[key]);
    $<HTMLOutputElement>(`${key}-out`).textContent = `${s[key].toFixed(2).replace(/0$/, '')} s`;
  }
  rewindTotalEl.textContent = `${rewindAmount(s)} s`;
}

async function save(patch: Partial<Settings>) {
  render(await updateSettings(patch));
}

/** Ask the content script on the active tab whether it is running. */
async function checkActiveTab() {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  const isYouTube = !!tab?.url && /^https?:\/\/([^/]+\.)?youtube\.com\//.test(tab.url);
  if (!tab?.id || !isYouTube) {
    tabStatusEl.textContent = 'Open a YouTube video to use GazePause.';
    tabStatusEl.dataset.state = 'idle';
    return;
  }
  try {
    const res = (await browser.tabs.sendMessage(tab.id, { type: 'gp:ping' })) as PingResponse | undefined;
    tabStatusEl.textContent = res?.hasVideo
      ? 'Running on this tab · video found'
      : 'Running on this tab · no video on this page';
    tabStatusEl.dataset.state = 'ok';
  } catch {
    // Content script isn't there, usually because the tab was open before the extension loaded.
    tabStatusEl.textContent = 'Not running on this tab yet. Reload the page.';
    tabStatusEl.dataset.state = 'warn';
  }
}

async function init() {
  for (const key of NUMERIC_KEYS) {
    const input = $<HTMLInputElement>(key);
    const { min, max, step } = RANGES[key];
    Object.assign(input, { min: String(min), max: String(max), step: String(step) });
    // 'input' fires while dragging, so the label and stored value update live.
    input.addEventListener('input', () => save({ [key]: Number(input.value) }));
  }
  enabledEl.addEventListener('change', () => save({ enabled: enabledEl.checked }));
  overlayEl.addEventListener('change', () => save({ showOverlay: overlayEl.checked }));
  $<HTMLButtonElement>('reset').addEventListener('click', async () => render(await resetSettings()));

  render(await getSettings());
  await checkActiveTab();
}

void init();
