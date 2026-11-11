/**
 * Pure helpers for controlling YouTube playback (M3). No DOM or Chrome APIs, so they can be
 * unit-tested; the DOM side lives in src/youtube/player.ts.
 */

// ------------------------------------------------------------------ URLs

export function isYouTubeUrl(url: string | undefined): boolean {
  return !!url && /^https?:\/\/([^/]+\.)?youtube\.com\//.test(url);
}

export type PageKind = 'watch' | 'shorts' | 'other';

/** Works out which kind of YouTube page this is and the video id, if any. */
export function parseYouTubeUrl(url: string): { kind: PageKind; videoId: string | null } {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { kind: 'other', videoId: null };
  }
  if (u.pathname === '/watch') return { kind: 'watch', videoId: u.searchParams.get('v') };
  const shorts = /^\/shorts\/([^/?#]+)/.exec(u.pathname);
  if (shorts) return { kind: 'shorts', videoId: shorts[1] ?? null };
  return { kind: 'other', videoId: null };
}

// ------------------------------------------------------------------ seeking

/**
 * Where to seek to when rewinding `seconds` from `currentTime`.
 * Never goes before the start of what's seekable (0 for normal videos; the start of the
 * DVR window for live streams).
 */
export function rewindTarget(currentTime: number, seconds: number, seekableStart = 0): number {
  return Math.max(seekableStart, currentTime - Math.max(0, seconds));
}

// ------------------------------------------------------------------ who paused?

/** Who caused the current pause. Only 'gazepause' pauses may ever be auto-resumed. */
export type PauseOrigin = 'gazepause' | 'user' | 'ended';
export type PlayOrigin = 'gazepause' | 'user';

/**
 * Tells our own pause/play calls apart from the user's.
 *
 * The <video> element fires the same 'pause' event whether we called video.pause() or the
 * user pressed space. So right before calling pause()/play() we note "expect a pause/play
 * soon"; if the event arrives within `windowMs`, it was us, otherwise it was the user (or
 * YouTube itself, e.g. the "continue watching?" prompt; treated like the user, which is
 * the safe choice since we then never auto-resume).
 */
export class PauseOriginTracker {
  pausedBy: PauseOrigin | null = null;
  lastPlayBy: PlayOrigin | null = null;
  private expectPauseUntil = -Infinity;
  private expectPlayUntil = -Infinity;

  constructor(private windowMs = 750) {}

  /** Call right before our own video.pause(). */
  willPause(now: number) {
    this.expectPauseUntil = now + this.windowMs;
  }

  /** Call right before our own video.play(). */
  willPlay(now: number) {
    this.expectPlayUntil = now + this.windowMs;
  }

  /** True between our pause() call and its 'pause' event (the event arrives a moment later). */
  isPausePending(now: number): boolean {
    return now <= this.expectPauseUntil;
  }

  onPause(now: number, ended: boolean) {
    this.pausedBy = ended ? 'ended' : now <= this.expectPauseUntil ? 'gazepause' : 'user';
    this.expectPauseUntil = -Infinity;
  }

  onPlay(now: number) {
    this.lastPlayBy = now <= this.expectPlayUntil ? 'gazepause' : 'user';
    this.pausedBy = null;
    this.expectPlayUntil = -Infinity;
  }

  reset() {
    this.pausedBy = null;
    this.lastPlayBy = null;
    this.expectPauseUntil = -Infinity;
    this.expectPlayUntil = -Infinity;
  }
}

// ------------------------------------------------------------------ snapshot

/** Everything the rest of the extension needs to know about the player right now. */
export interface PlayerSnapshot {
  /** A video element was found on the page. */
  found: boolean;
  kind: PageKind;
  videoId: string | null;
  playing: boolean;
  /** Who caused the current pause (null while playing or if unknown). */
  pausedBy: PauseOrigin | null;
  lastPlayBy: PlayOrigin | null;
  /** An ad is playing; GazePause must not act. */
  ad: boolean;
  /** Live stream (no fixed duration). */
  live: boolean;
  currentTime: number;
  duration: number;
  /** The YouTube tab is the visible tab in its window. */
  tabVisible: boolean;
}

// ------------------------------------------------------------------ formatting

/** 83.4 → "1:23", 3725 → "1:02:05". */
export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds)) return 'live';
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}
