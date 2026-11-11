import { defineBackground } from 'wxt/utils/define-background';
import { browser } from 'wxt/browser';
import { getSettings, updateSettings } from '@/shared/settings';

/**
 * Background service worker.
 * M0: only makes sure valid settings exist after install/update.
 * Later milestones: manages the offscreen camera document and routes attention messages.
 */
export default defineBackground(() => {
  browser.runtime.onInstalled.addListener(async ({ reason }) => {
    // Re-saving normalizes any old/partial settings from a previous version.
    const settings = await updateSettings(await getSettings());
    console.log(`[GazePause] ${reason}: settings`, settings);
  });
});
