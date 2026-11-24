import { beforeEach, describe, expect, it } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import {
  DEFAULT_SETTINGS,
  getSettings,
  normalizeSettings,
  resetSettings,
  rewindAmount,
  updateSettings,
} from '@/shared/settings';

describe('normalizeSettings', () => {
  it('returns defaults for missing or invalid data', () => {
    expect(normalizeSettings(undefined)).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings('garbage')).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings({ lookAwayThreshold: 'abc', enabled: 'yes' })).toEqual(DEFAULT_SETTINGS);
  });

  it('keeps valid values and fills in missing ones', () => {
    const s = normalizeSettings({ lookAwayThreshold: 2, enabled: false });
    expect(s).toEqual({ ...DEFAULT_SETTINGS, lookAwayThreshold: 2, enabled: false });
  });

  it('clamps numbers to their allowed ranges', () => {
    const s = normalizeSettings({ lookAwayThreshold: 99, rewindBuffer: -3, resumeDelay: 0 });
    expect(s.lookAwayThreshold).toBe(5);
    expect(s.rewindBuffer).toBe(0);
    expect(s.resumeDelay).toBe(0.1);
  });

  it('validates the tracking preview options', () => {
    expect(normalizeSettings({ trackingPreview: true, previewPosition: 'top-right' })).toMatchObject({
      trackingPreview: true,
      previewPosition: 'top-right',
    });
    expect(normalizeSettings({ previewPosition: 'middle' }).previewPosition).toBe('bottom-right');
    expect(DEFAULT_SETTINGS.trackingPreview).toBe(false);
  });

  it('rounds away floating-point noise', () => {
    expect(normalizeSettings({ lookAwayThreshold: 1.2000000001 }).lookAwayThreshold).toBe(1.2);
  });
});

describe('rewindAmount', () => {
  it('is T + B', () => {
    expect(rewindAmount(DEFAULT_SETTINGS)).toBe(2.2);
    expect(rewindAmount({ ...DEFAULT_SETTINGS, lookAwayThreshold: 0.7, rewindBuffer: 0.1 })).toBe(0.8);
  });
});

describe('settings storage', () => {
  beforeEach(() => fakeBrowser.reset());

  it('falls back to defaults when nothing is stored', async () => {
    expect(await getSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it('persists updates and resets', async () => {
    await updateSettings({ lookAwayThreshold: 3 });
    expect((await getSettings()).lookAwayThreshold).toBe(3);
    await resetSettings();
    expect(await getSettings()).toEqual(DEFAULT_SETTINGS);
  });
});
