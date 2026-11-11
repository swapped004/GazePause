import {
  PauseOriginTracker,
  parseYouTubeUrl,
  rewindTarget,
  type PlayerSnapshot,
} from '@/shared/playback';

const EMPTY: Omit<PlayerSnapshot, 'kind' | 'videoId' | 'tabVisible'> = {
  found: false,
  playing: false,
  pausedBy: null,
  lastPlayBy: null,
  ad: false,
  live: false,
  currentTime: 0,
  duration: 0,
};

const VIDEO_EVENTS = ['play', 'pause', 'ended', 'seeked', 'loadedmetadata', 'emptied'] as const;

/**
 * Finds YouTube's <video> element and controls it.
 *
 * YouTube is a single-page app: going to another video doesn't reload the page, and the
 * <video> element can be swapped (e.g. watch page ↔ Shorts). So the element is looked up
 * again on navigation and on a slow poll, and listeners are moved to the new element.
 */
export class YouTubePlayer {
  readonly origin = new PauseOriginTracker();
  private video: HTMLVideoElement | null = null;

  constructor(private onChange: () => void) {}

  /** Re-finds the active video element. Cheap; safe to call often. */
  refresh() {
    const next = findMainVideo();
    if (next === this.video) return;
    this.detach();
    this.video = next;
    this.origin.reset();
    for (const ev of VIDEO_EVENTS) next?.addEventListener(ev, this.handleEvent);
    this.onChange();
  }

  destroy() {
    this.detach();
    this.video = null;
  }

  /** Pauses the video on GazePause's behalf. Returns false if there was nothing to pause. */
  pause(): boolean {
    const v = this.current();
    if (!v || v.paused) return false;
    this.origin.willPause(performance.now());
    v.pause();
    return true;
  }

  /** Resumes playback on GazePause's behalf. */
  async play(): Promise<boolean> {
    const v = this.current();
    if (!v || !v.paused || v.ended) return false;
    this.origin.willPlay(performance.now());
    try {
      await v.play();
      return true;
    } catch (err) {
      console.warn('[GazePause] play() was blocked', err);
      return false;
    }
  }

  /** Jumps back `seconds` (not past the start). Returns how far it actually went back. */
  rewind(seconds: number): number {
    const v = this.current();
    if (!v) return 0;
    const start = v.seekable.length ? v.seekable.start(0) : 0;
    const target = rewindTarget(v.currentTime, seconds, start);
    const moved = v.currentTime - target;
    v.currentTime = target;
    return moved;
  }

  /** YouTube's player container around the video (where the overlay is mounted). */
  container(): HTMLElement | null {
    const v = this.current();
    return (v?.closest<HTMLElement>('.html5-video-player') ?? v?.parentElement) || null;
  }

  snapshot(): PlayerSnapshot {
    const { kind, videoId } = parseYouTubeUrl(location.href);
    const tabVisible = document.visibilityState === 'visible';
    const v = this.current();
    if (!v) return { ...EMPTY, kind, videoId, tabVisible };
    return {
      found: true,
      kind,
      videoId,
      playing: !v.paused && !v.ended,
      // Right after our own pause() the 'pause' event hasn't arrived yet; still report it as ours.
      pausedBy: v.paused
        ? (this.origin.pausedBy ?? (this.origin.isPausePending(performance.now()) ? 'gazepause' : null))
        : null,
      lastPlayBy: this.origin.lastPlayBy,
      ad: isAdShowing(v),
      live: v.duration === Infinity,
      currentTime: v.currentTime,
      duration: v.duration || 0,
      tabVisible,
    };
  }

  // ---------------------------------------------------------------- internals

  /** The tracked video, re-finding it if YouTube has removed it from the page. */
  private current(): HTMLVideoElement | null {
    if (!this.video?.isConnected) this.refresh();
    return this.video;
  }

  private detach() {
    for (const ev of VIDEO_EVENTS) this.video?.removeEventListener(ev, this.handleEvent);
  }

  private handleEvent = (e: Event) => {
    const v = e.target as HTMLVideoElement;
    const now = performance.now();
    if (e.type === 'pause' || e.type === 'ended') this.origin.onPause(now, v.ended);
    if (e.type === 'play') this.origin.onPlay(now);
    if (e.type === 'emptied' || e.type === 'loadedmetadata') this.origin.reset();
    this.onChange();
  };
}

/**
 * YouTube's main player video is `video.html5-main-video`. Shorts keeps several players in the
 * page, so pick the one that's actually visible on screen (largest visible area).
 */
function findMainVideo(): HTMLVideoElement | null {
  let candidates = [...document.querySelectorAll<HTMLVideoElement>('video.html5-main-video')];
  if (!candidates.length) candidates = [...document.querySelectorAll<HTMLVideoElement>('video')];

  let best: HTMLVideoElement | null = null;
  let bestArea = 0;
  for (const v of candidates) {
    const r = v.getBoundingClientRect();
    const w = Math.min(r.right, innerWidth) - Math.max(r.left, 0);
    const h = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
    const area = Math.max(0, w) * Math.max(0, h);
    if (area > bestArea) {
      best = v;
      bestArea = area;
    }
  }
  // Nothing visible (e.g. tab in background → zero-size layout): fall back to the first one.
  return best ?? candidates[0] ?? null;
}

/** YouTube adds the class `ad-showing` to the player container while an ad plays. */
function isAdShowing(v: HTMLVideoElement): boolean {
  return !!v.closest('.html5-video-player')?.classList.contains('ad-showing');
}
