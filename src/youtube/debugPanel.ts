import type { AttentionUpdate } from '@/shared/messages';
import type { AwayReason } from '@/shared/attention';

export interface DebugPanelData {
  settingsLine: string;
  enabled: boolean;
  playerLine: string;
  /** GazePause state machine state, e.g. "away · pausing in 0.6 s" (M4). */
  controllerLine: string;
  /** null = no recent attention data (camera off, or this isn't the active tab). */
  attention: AttentionUpdate | null;
}

const REASON: Record<AwayReason, string> = {
  'no-face': 'no face',
  'eyes-closed': 'eyes closed',
  left: 'looking left',
  right: 'looking right',
  up: 'looking up',
  down: 'looking down',
};

/**
 * Small developer panel in the bottom-left corner of YouTube, showing settings, player state
 * and attention. Lives in a Shadow DOM so YouTube's CSS can't affect it. Toggle it with the
 * "Show debug panel" option in the popup.
 */
export function createDebugPanel() {
  const host = document.createElement('div');
  host.id = 'gazepause-debug-panel';
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      .panel {
        position: fixed; bottom: 16px; left: 16px; z-index: 2147483647;
        font: 12px/1.5 system-ui, sans-serif; color: #fff;
        background: rgba(20, 20, 20, 0.88); border-radius: 10px;
        padding: 8px 12px; pointer-events: none; min-width: 240px;
        box-shadow: 0 2px 12px rgba(0, 0, 0, 0.35);
      }
      .row { display: flex; gap: 8px; align-items: center; }
      .label { color: #9a9a9a; width: 64px; flex: none; }
      .title { font-weight: 700; margin-bottom: 2px; }
      .dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: #888; }
      .on { background: #3ddc84; }
      .away { background: #ff6b6b; }
    </style>
    <div class="panel">
      <div class="row title"><span class="dot" id="d-enabled"></span>GazePause <span id="settings"></span></div>
      <div class="row"><span class="label">Player</span><span id="player"></span></div>
      <div class="row"><span class="label">State</span><span id="controller"></span></div>
      <div class="row"><span class="label">Attention</span><span class="dot" id="d-att"></span><span id="attention"></span></div>
    </div>
  `;
  document.documentElement.appendChild(host);
  const el = (id: string) => shadow.getElementById(id)!;

  return {
    update(d: DebugPanelData) {
      el('d-enabled').className = `dot ${d.enabled ? 'on' : ''}`;
      el('settings').textContent = d.settingsLine;
      el('player').textContent = d.playerLine;
      el('controller').textContent = d.controllerLine;
      const a = d.attention;
      el('d-att').className = `dot ${a ? (a.attending ? 'on' : 'away') : ''}`;
      el('attention').textContent = !a
        ? 'no data (camera off?)'
        : a.attending
          ? 'attending'
          : `away: ${a.awayReason ? REASON[a.awayReason] : '?'}`;
    },
    setVisible(visible: boolean) {
      host.style.display = visible ? '' : 'none';
    },
    remove() {
      host.remove();
    },
  };
}
