import { describe, expect, it } from 'vitest';
import {
  PauseOriginTracker,
  formatTime,
  isYouTubeUrl,
  parseYouTubeUrl,
  rewindTarget,
} from '@/shared/playback';

describe('YouTube URLs', () => {
  it('recognises YouTube pages', () => {
    expect(isYouTubeUrl('https://www.youtube.com/watch?v=abc')).toBe(true);
    expect(isYouTubeUrl('https://m.youtube.com/')).toBe(true);
    expect(isYouTubeUrl('https://example.com/youtube.com/')).toBe(false);
    expect(isYouTubeUrl(undefined)).toBe(false);
  });

  it('parses watch and shorts pages', () => {
    expect(parseYouTubeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10')).toEqual({
      kind: 'watch',
      videoId: 'dQw4w9WgXcQ',
    });
    expect(parseYouTubeUrl('https://www.youtube.com/shorts/xyz123')).toEqual({ kind: 'shorts', videoId: 'xyz123' });
    expect(parseYouTubeUrl('https://www.youtube.com/')).toEqual({ kind: 'other', videoId: null });
    expect(parseYouTubeUrl('not a url')).toEqual({ kind: 'other', videoId: null });
  });
});

describe('rewindTarget', () => {
  it('goes back by the given amount', () => {
    expect(rewindTarget(100, 2.2)).toBeCloseTo(97.8);
  });
  it('never goes before the start', () => {
    expect(rewindTarget(1.5, 2.2)).toBe(0);
    expect(rewindTarget(305, 10, 300)).toBe(300); // live stream DVR window
  });
  it('ignores negative amounts', () => {
    expect(rewindTarget(50, -5)).toBe(50);
  });
});

describe('PauseOriginTracker', () => {
  it('attributes a pause right after willPause() to GazePause', () => {
    const t = new PauseOriginTracker();
    t.willPause(1000);
    t.onPause(1020, false);
    expect(t.pausedBy).toBe('gazepause');
  });

  it('reports a pending pause until its event arrives', () => {
    const t = new PauseOriginTracker(750);
    t.willPause(1000);
    expect(t.isPausePending(1010)).toBe(true);
    t.onPause(1020, false);
    expect(t.isPausePending(1030)).toBe(false);
    expect(t.isPausePending(5000)).toBe(false);
  });

  it('attributes an unexpected pause to the user', () => {
    const t = new PauseOriginTracker();
    t.onPause(1000, false);
    expect(t.pausedBy).toBe('user');
  });

  it('expires the expectation after the window', () => {
    const t = new PauseOriginTracker(750);
    t.willPause(1000);
    t.onPause(2000, false);
    expect(t.pausedBy).toBe('user');
  });

  it('only matches one pause per willPause()', () => {
    const t = new PauseOriginTracker();
    t.willPause(1000);
    t.onPause(1010, false);
    t.onPlay(1100);
    t.onPause(1200, false); // user pauses again quickly
    expect(t.pausedBy).toBe('user');
  });

  it('marks the end of the video separately', () => {
    const t = new PauseOriginTracker();
    t.onPause(1000, true);
    expect(t.pausedBy).toBe('ended');
  });

  it('tracks who started playback and clears pausedBy', () => {
    const t = new PauseOriginTracker();
    t.willPause(0);
    t.onPause(10, false);
    t.willPlay(500);
    t.onPlay(520);
    expect(t.pausedBy).toBeNull();
    expect(t.lastPlayBy).toBe('gazepause');
    t.onPause(900, false);
    t.onPlay(1000);
    expect(t.lastPlayBy).toBe('user');
  });
});

describe('formatTime', () => {
  it('formats durations', () => {
    expect(formatTime(0)).toBe('0:00');
    expect(formatTime(83.4)).toBe('1:23');
    expect(formatTime(3725)).toBe('1:02:05');
    expect(formatTime(Infinity)).toBe('live');
  });
});
