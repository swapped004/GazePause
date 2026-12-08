import { storage } from 'wxt/utils/storage';

/**
 * User-configurable settings. All times are in seconds.
 * See PLAN.md §1 for what each parameter means.
 */
export interface Settings {
  /** Master on/off switch. */
  enabled: boolean;
  /** T: how long gaze must be off-screen before the video pauses. */
  lookAwayThreshold: number;
  /** B: extra seconds rewound on top of T when resuming. */
  rewindBuffer: number;
  /** D: how long gaze must be back on-screen before resuming. */
  resumeDelay: number;
  /** Show the countdown/paused overlay on the player. */
  showOverlay: boolean;
  /** Show the developer debug panel on YouTube (player + attention state). */
  debugPanel: boolean;
  /** Show a live camera + tracking preview on YouTube (developer/demo feature). */
  trackingPreview: boolean;
  /** Which corner of the screen the tracking preview sits in. */
  previewPosition: PreviewPosition;
  /** Show the evaluation recorder on YouTube (M6: cued sessions for tuning T, B, D). */
  evalMode: boolean;
}

export type PreviewPosition = 'top-right' | 'bottom-right';
export const PREVIEW_POSITIONS: readonly PreviewPosition[] = ['top-right', 'bottom-right'];

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  lookAwayThreshold: 1.2,
  rewindBuffer: 0.5,
  resumeDelay: 0.3,
  showOverlay: true,
  debugPanel: true,
  trackingPreview: false,
  previewPosition: 'bottom-right',
  evalMode: false,
};

/** Allowed range and slider step for each numeric setting. */
export const RANGES = {
  lookAwayThreshold: { min: 0.5, max: 5, step: 0.1 },
  rewindBuffer: { min: 0, max: 5, step: 0.1 },
  resumeDelay: { min: 0.1, max: 1, step: 0.05 },
} as const;

type NumericKey = keyof typeof RANGES;

function clampNumber(value: unknown, key: NumericKey): number {
  const { min, max } = RANGES[key];
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return DEFAULT_SETTINGS[key];
  // Round to 2 decimals so slider float noise (1.2000000002) doesn't leak into storage.
  return Math.round(Math.min(max, Math.max(min, n)) * 100) / 100;
}

/**
 * Turns anything (old/partial/corrupt stored data) into a valid Settings object.
 * Pure function: no browser APIs, so it's unit-testable.
 */
export function normalizeSettings(raw: unknown): Settings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof Settings, unknown>>;
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : DEFAULT_SETTINGS.enabled,
    lookAwayThreshold: clampNumber(r.lookAwayThreshold ?? DEFAULT_SETTINGS.lookAwayThreshold, 'lookAwayThreshold'),
    rewindBuffer: clampNumber(r.rewindBuffer ?? DEFAULT_SETTINGS.rewindBuffer, 'rewindBuffer'),
    resumeDelay: clampNumber(r.resumeDelay ?? DEFAULT_SETTINGS.resumeDelay, 'resumeDelay'),
    showOverlay: typeof r.showOverlay === 'boolean' ? r.showOverlay : DEFAULT_SETTINGS.showOverlay,
    debugPanel: typeof r.debugPanel === 'boolean' ? r.debugPanel : DEFAULT_SETTINGS.debugPanel,
    trackingPreview: typeof r.trackingPreview === 'boolean' ? r.trackingPreview : DEFAULT_SETTINGS.trackingPreview,
    previewPosition: PREVIEW_POSITIONS.includes(r.previewPosition as PreviewPosition)
      ? (r.previewPosition as PreviewPosition)
      : DEFAULT_SETTINGS.previewPosition,
    evalMode: typeof r.evalMode === 'boolean' ? r.evalMode : DEFAULT_SETTINGS.evalMode,
  };
}

/** Total seconds rewound when playback resumes (T + B). */
export function rewindAmount(s: Settings): number {
  return Math.round((s.lookAwayThreshold + s.rewindBuffer) * 100) / 100;
}

// ---- Storage (chrome.storage.sync, so settings follow the user's Chrome profile) ----

const settingsItem = storage.defineItem<Settings>('sync:settings', {
  fallback: DEFAULT_SETTINGS,
});

export async function getSettings(): Promise<Settings> {
  return normalizeSettings(await settingsItem.getValue());
}

export async function updateSettings(patch: Partial<Settings>): Promise<Settings> {
  const next = normalizeSettings({ ...(await getSettings()), ...patch });
  await settingsItem.setValue(next);
  return next;
}

export async function resetSettings(): Promise<Settings> {
  await settingsItem.setValue(DEFAULT_SETTINGS);
  return DEFAULT_SETTINGS;
}

/** Calls `cb` whenever settings change in any part of the extension. Returns an unsubscribe fn. */
export function watchSettings(cb: (s: Settings) => void): () => void {
  return settingsItem.watch((value) => cb(normalizeSettings(value)));
}
