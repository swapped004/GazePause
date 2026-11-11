/**
 * Messages passed between extension parts (popup, background, content script).
 * Every message has a `type` string so handlers can switch on it.
 */

/** Popup → content script: "are you running on this tab?" */
export interface PingMessage {
  type: 'gp:ping';
}

export interface PingResponse {
  ok: true;
  /** True if a <video> element is currently on the page. */
  hasVideo: boolean;
  url: string;
}

export type Message = PingMessage;

export function isMessage(value: unknown): value is Message {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as { type?: unknown }).type === 'string' &&
    (value as { type: string }).type.startsWith('gp:')
  );
}
