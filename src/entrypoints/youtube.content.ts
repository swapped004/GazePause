import { defineContentScript } from 'wxt/utils/define-content-script';
import { browser } from 'wxt/browser';
import { getSettings, rewindAmount, watchSettings, type Settings } from '@/shared/settings';
import { isMessage, type AttentionUpdate, type PingResponse } from '@/shared/messages';
import { formatTime, type PlayerSnapshot } from '@/shared/playback';
import { GazeController, type ControllerView, type StepResult } from '@/shared/gazeController';
import { YouTubePlayer } from '@/youtube/player';
import { createDebugPanel } from '@/youtube/debugPanel';
import { createOverlay } from '@/youtube/overlay';
import { createTrackingPreview } from '@/youtube/trackingPreview';
import { createEvalRecorder } from '@/youtube/evalRecorder';
import { attentionConfigFor, getCalibration, watchCalibration } from '@/shared/calibration';
import { sendQuiet } from '@/shared/messages';

/** Attention updates older than this are treated as "no data" (camera off / tab not targeted). */
const ATTENTION_STALE_MS = 1000;
/** How often the state machine runs between attention updates (keeps the countdown smooth). */
const TICK_MS = 50;

/**
 * Content script that runs on YouTube.
 *  - M3: finds and controls the <video>, tracks who paused it, receives attention updates.
 *  - M4: runs the GazeController state machine (look away ≥ T → pause; look back ≥ D →
 *        rewind T+B and play) and draws the countdown/paused overlay on the player.
 *  - M6: evaluation recorder (cued sessions, logs attention for tuning T, B, D offline).
 */
export default defineContentScript({
  matches: ['*://*.youtube.com/*'],
  runAt: 'document_idle',

  async main(ctx) {
    console.log('[GazePause] content script loaded on', location.href);

    let settings: Settings = await getSettings();
    let attention: AttentionUpdate | null = null;
    let lastView: ControllerView | null = null;

    const panel = createDebugPanel();
    const overlay = createOverlay();
    const preview = createTrackingPreview();
    const recorder = createEvalRecorder();
    let calibration: Awaited<ReturnType<typeof getCalibration>> = null;
    const player = new YouTubePlayer(() => tick());
    const controller = new GazeController();

    function freshAttention(): AttentionUpdate | null {
      return attention && Date.now() - attention.sentAt < ATTENTION_STALE_MS ? attention : null;
    }

    /** Runs the state machine once, applies its actions to the player, and redraws. */
    function tick() {
      const snap = player.snapshot();
      const result = controller.step({
        now: performance.now(),
        attending: freshAttention()?.attending ?? null,
        player: snap,
        settings,
      });
      applyActions(result);
      lastView = result.view;
      overlay.attach(player.container());
      overlay.render(result.view, settings.showOverlay);
      renderPanel(snap);
      preview.render({ stateLine: describeView(result.view) });
    }

    // ---- Tracking preview (developer/demo) ----
    function applyPreviewSettings() {
      preview.setVisible(settings.trackingPreview);
      preview.setPosition(settings.previewPosition);
      recorder.setContext(settings, calibration);
      recorder.setVisible(settings.evalMode);
    }
    const loadCalibration = (cal: Awaited<ReturnType<typeof getCalibration>>) => {
      calibration = cal;
      preview.setConfig(attentionConfigFor(cal), cal);
      recorder.setContext(settings, cal);
    };
    void getCalibration().then(loadCalibration);
    const unwatchCalibration = watchCalibration(loadCalibration);
    applyPreviewSettings();
    // Ask the tracker for pictures while the preview is on and this tab is visible.
    ctx.setInterval(() => {
      if (settings.trackingPreview && document.visibilityState === 'visible') {
        void sendQuiet((m) => browser.runtime.sendMessage(m), { type: 'gp:preview-heartbeat', video: true });
      }
    }, 1000);

    function applyActions({ actions, transition }: StepResult) {
      if (transition) console.log(`[GazePause] ${transition.from} → ${transition.to}`);
      for (const a of actions) {
        if (a.type === 'pause') player.pause();
        if (a.type === 'rewind') {
          const moved = player.rewind(a.seconds);
          if (settings.showOverlay) overlay.toast(`⟲ Rewound ${moved.toFixed(1)} s`);
        }
        if (a.type === 'play') void player.play();
      }
    }

    function renderPanel(snap: PlayerSnapshot) {
      panel.setVisible(settings.debugPanel);
      if (!settings.debugPanel) return;
      panel.update({
        settingsLine: settings.enabled
          ? `on · T ${settings.lookAwayThreshold}s · rewind ${rewindAmount(settings)}s · resume after ${settings.resumeDelay}s`
          : 'off',
        enabled: settings.enabled,
        playerLine: describePlayer(snap),
        controllerLine: lastView ? describeView(lastView) : '—',
        attention: freshAttention(),
      });
    }

    // Find the video now, after every YouTube navigation, and on a slow poll as a safety net
    // (YouTube sometimes swaps the element without a navigation event).
    player.refresh();
    const onNavigate = () => {
      player.refresh();
      tick();
    };
    window.addEventListener('yt-navigate-finish', onNavigate);
    ctx.setInterval(() => player.refresh(), 500);
    ctx.setInterval(tick, TICK_MS);

    const unwatch = watchSettings((s) => {
      // Feedback for the on/off switch (popup or keyboard shortcut), shown on the player.
      if (s.enabled !== settings.enabled) overlay.toast(s.enabled ? 'GazePause on' : 'GazePause off');
      settings = s;
      applyPreviewSettings();
      tick();
    });

    const onMessage = (msg: unknown, _sender: unknown, sendResponse: (r: unknown) => void) => {
      if (!isMessage(msg)) return;
      switch (msg.type) {
        case 'gp:ping':
          sendResponse({ ok: true, url: location.href, player: player.snapshot() } satisfies PingResponse);
          return;

        case 'gp:attention':
          attention = msg.update;
          recorder.attention(msg.update);
          tick();
          return;

        case 'gp:preview-frame':
          preview.frame(msg.frame);
          return;

        case 'gp:player-command': {
          // Manual test controls from the popup (they act like the user, not like GazePause's
          // automatic control, except that the pause is still attributed to GazePause).
          const done = async () => {
            if (msg.command === 'pause') player.pause();
            if (msg.command === 'play') await player.play();
            if (msg.command === 'rewind') player.rewind(msg.seconds);
            tick();
            sendResponse(player.snapshot());
          };
          void done();
          return true; // async response
        }
      }
    };
    browser.runtime.onMessage.addListener(onMessage);

    tick();

    // Clean up if the extension is reloaded/updated while the page stays open.
    ctx.onInvalidated(() => {
      unwatch();
      unwatchCalibration();
      preview.remove();
      recorder.remove();
      window.removeEventListener('yt-navigate-finish', onNavigate);
      browser.runtime.onMessage.removeListener(onMessage);
      player.destroy();
      panel.remove();
      overlay.remove();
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

function describeView(v: ControllerView): string {
  switch (v.state) {
    case 'idle':
      return 'idle (not playing / ad / off)';
    case 'watching':
      return 'watching';
    case 'away':
      return `away · pausing in ${(v.remainingMs / 1000).toFixed(1)} s`;
    case 'paused':
      return 'paused by gaze · waiting for you to look back';
    case 'resuming':
      return `resuming in ${(v.remainingMs / 1000).toFixed(1)} s`;
  }
}
