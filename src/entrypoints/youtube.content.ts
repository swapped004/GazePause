import { defineContentScript } from 'wxt/utils/define-content-script';
import { browser } from 'wxt/browser';
import { getSettings, rewindAmount, watchSettings, type Settings } from '@/shared/settings';
import { isMessage, type PingResponse } from '@/shared/messages';

/**
 * Content script that runs on YouTube.
 * M0: proves the script loads, reads settings, and reacts live when they change.
 * It shows a small temporary "dev badge" in the corner so this is visible.
 * Later milestones: video control, look-away state machine, countdown overlay.
 */
export default defineContentScript({
  matches: ['*://*.youtube.com/*'],
  runAt: 'document_idle',

  async main(ctx) {
    console.log('[GazePause] content script loaded on', location.href);

    const badge = createDevBadge();
    const render = (s: Settings) => badge.update(s);

    render(await getSettings());
    const unwatch = watchSettings((s) => {
      console.log('[GazePause] settings changed', s);
      render(s);
    });

    // Answer the popup's "are you there?" check.
    const onMessage = (msg: unknown, _sender: unknown, sendResponse: (r: PingResponse) => void) => {
      if (!isMessage(msg)) return;
      if (msg.type === 'gp:ping') {
        sendResponse({ ok: true, hasVideo: !!document.querySelector('video'), url: location.href });
      }
    };
    browser.runtime.onMessage.addListener(onMessage);

    // Clean up if the extension is reloaded/updated while the page stays open.
    ctx.onInvalidated(() => {
      unwatch();
      browser.runtime.onMessage.removeListener(onMessage);
      badge.remove();
    });
  },
});

/** Small fixed badge in a Shadow DOM so YouTube's CSS can't affect it. Temporary (M0 only). */
function createDevBadge() {
  const host = document.createElement('div');
  host.id = 'gazepause-dev-badge';
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      .badge {
        position: fixed; bottom: 16px; left: 16px; z-index: 2147483647;
        font: 12px/1.4 system-ui, sans-serif; color: #fff;
        background: rgba(20, 20, 20, 0.85); border-radius: 999px;
        padding: 6px 12px; pointer-events: none; display: flex; gap: 8px; align-items: center;
      }
      .dot { width: 8px; height: 8px; border-radius: 50%; }
      .on  { background: #3ddc84; }
      .off { background: #888; }
    </style>
    <div class="badge"><span class="dot"></span><span class="text"></span></div>
  `;
  document.documentElement.appendChild(host);
  const dot = shadow.querySelector<HTMLSpanElement>('.dot')!;
  const text = shadow.querySelector<HTMLSpanElement>('.text')!;

  return {
    update(s: Settings) {
      dot.className = `dot ${s.enabled ? 'on' : 'off'}`;
      text.textContent = s.enabled
        ? `GazePause on · T ${s.lookAwayThreshold}s · rewind ${rewindAmount(s)}s · resume after ${s.resumeDelay}s`
        : 'GazePause off';
    },
    remove() {
      host.remove();
    },
  };
}
