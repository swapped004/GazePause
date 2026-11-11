import { defineContentScript } from 'wxt/utils/define-content-script';
import { browser } from 'wxt/browser';
import { getSettings, rewindAmount, watchSettings, type Settings } from '@/shared/settings';
import { isMessage, type AttentionUpdate, type PingResponse } from '@/shared/messages';
import { formatTime, type PlayerSnapshot } from '@/shared/playback';
import { YouTubePlayer } from '@/youtube/player';
import { createDebugPanel } from '@/youtube/debugPanel';

/** Attention updates older than this are treated as "no data" (camera off / tab not targeted). */
const ATTENTION_STALE_MS = 1000;

/**
 * Content script that runs on YouTube.
 * M3: finds and controls the <video> (pause / play / rewind), tracks who paused it, receives
 * attention updates from the background, and shows a debug panel.
 * M4 adds the look-away state machine and countdown overlay on top of this.
 */
export default defineContentScript({
  matches: ['*://*.youtube.com/*'],
  runAt: 'document_idle',

  async main(ctx) {
    console.log('[GazePause] content script loaded on', location.href);

    let settings: Settings = await getSettings();
    let attention: AttentionUpdate | null = null;

    const panel = createDebugPanel();
    const player = new YouTubePlayer(() => render());

    function freshAttention(): AttentionUpdate | null {
      return attention && Date.now() - attention.sentAt < ATTENTION_STALE_MS ? attention : null;
    }

    function render() {
      panel.setVisible(settings.debugPanel);
      if (!settings.debugPanel) return;
      panel.update({
        settingsLine: settings.enabled
          ? `on · T ${settings.lookAwayThreshold}s · rewind ${rewindAmount(settings)}s · resume after ${settings.resumeDelay}s`
          : 'off',
        enabled: settings.enabled,
        playerLine: describePlayer(player.snapshot()),
        attention: freshAttention(),
      });
    }

    // Find the video now, after every YouTube navigation, and on a slow poll as a safety net
    // (YouTube sometimes swaps the element without a navigation event).
    player.refresh();
    const onNavigate = () => {
      player.refresh();
      render();
    };
    window.addEventListener('yt-navigate-finish', onNavigate);
    ctx.setInterval(onNavigate, 500);

    const unwatch = watchSettings((s) => {
      settings = s;
      render();
    });

    const onMessage = (msg: unknown, _sender: unknown, sendResponse: (r: unknown) => void) => {
      if (!isMessage(msg)) return;
      switch (msg.type) {
        case 'gp:ping':
          sendResponse({ ok: true, url: location.href, player: player.snapshot() } satisfies PingResponse);
          return;

        case 'gp:attention':
          attention = msg.update;
          render();
          return;

        case 'gp:player-command': {
          // Manual test controls from the popup. M4 will call the same player methods.
          const done = async () => {
            if (msg.command === 'pause') player.pause();
            if (msg.command === 'play') await player.play();
            if (msg.command === 'rewind') player.rewind(msg.seconds);
            render();
            sendResponse(player.snapshot());
          };
          void done();
          return true; // async response
        }
      }
    };
    browser.runtime.onMessage.addListener(onMessage);

    render();

    // Clean up if the extension is reloaded/updated while the page stays open.
    ctx.onInvalidated(() => {
      unwatch();
      window.removeEventListener('yt-navigate-finish', onNavigate);
      browser.runtime.onMessage.removeListener(onMessage);
      player.destroy();
      panel.remove();
    });
  },
});

function describePlayer(p: PlayerSnapshot): string {
  if (!p.found) return p.kind === 'other' ? 'no video on this page' : 'looking for video…';
  if (p.ad) return 'ad playing (GazePause waits)';
  const time = p.live ? 'live' : `${formatTime(p.currentTime)} / ${formatTime(p.duration)}`;
  const kind = p.kind === 'shorts' ? ' · Shorts' : '';
  if (p.playing) return `▶ playing ${time}${kind}`;
  const by = p.pausedBy === 'gazepause' ? 'by GazePause' : p.pausedBy === 'ended' ? '(ended)' : 'by you';
  return `⏸ paused ${by} ${time}${kind}`;
}
