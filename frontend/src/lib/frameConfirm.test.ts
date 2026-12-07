import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  canCheckFrames,
  presentedFrame,
  seekToFrameChecked,
  type SeekableVideo,
} from './frameConfirm';

const FPS = 25;

/**
 * A stand-in for a paused video element, for seeking only. Setting
 * currentTime fires 'seeked' a moment later, and the picture presented then
 * is reported to requestVideoFrameCallback. `shows` decides which frame a seek
 * to a given time presents (the browser's choice, right or wrong). When it
 * returns null, nothing new is presented.
 */
function fakeVideo(shows: (time: number, from: number) => number | null) {
  const seekedListeners = new Set<() => void>();
  const frameCallbacks = new Map<number, (now: number, meta: { mediaTime: number }) => void>();
  let next = 1;
  let time = 0;
  const seeks: number[] = [];
  const video: SeekableVideo = {
    get currentTime() {
      return time;
    },
    set currentTime(t: number) {
      const from = time;
      time = t;
      seeks.push(t);
      setTimeout(() => {
        const frame = shows(t, from);
        if (frame !== null) {
          const callbacks = [...frameCallbacks.values()];
          frameCallbacks.clear();
          for (const cb of callbacks) cb(0, { mediaTime: frame / FPS });
        }
        for (const l of [...seekedListeners]) l();
      }, 5);
    },
    addEventListener: (_type, l) => seekedListeners.add(l),
    removeEventListener: (_type, l) => seekedListeners.delete(l),
    requestVideoFrameCallback: (cb) => {
      frameCallbacks.set(next, cb);
      return next++;
    },
    cancelVideoFrameCallback: (h) => frameCallbacks.delete(h),
  };
  return { video, seeks };
}

const frameAt = (t: number) => Math.floor(t * FPS + 1e-6);

describe('seekToFrameChecked', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  async function run(promise: Promise<unknown>) {
    await vi.advanceTimersByTimeAsync(2000);
    return promise;
  }

  it('returns shown when the element presents the frame asked for', async () => {
    const { video, seeks } = fakeVideo((t) => frameAt(t));
    expect(await run(seekToFrameChecked(video, 599, FPS, () => true))).toBe('shown');
    expect(seeks).toEqual([599.5 / FPS]);
  });

  // From frame 698, a seek to 599 (the last frame of a 4 s segment) shows 600,
  // the first frame of the next segment, and stays there.
  it('corrects a picture ahead of the frame by coming at it from the frame before', async () => {
    const { video, seeks } = fakeVideo((t, from) =>
      // Only a jump from far away lands on the wrong frame. Stepping lands right.
      Math.abs(from - t) > 1 && frameAt(t) === 599 ? 600 : frameAt(t),
    );
    const wrong = vi.fn();
    video.currentTime = 698.5 / FPS;
    await vi.advanceTimersByTimeAsync(10);
    seeks.length = 0;
    expect(
      await run(seekToFrameChecked(video, 599, FPS, () => true, { onWrongFrame: wrong })),
    ).toBe('shown');
    expect(seeks).toEqual([599.5 / FPS, 598.5 / FPS, 599.5 / FPS]);
    expect(wrong).toHaveBeenCalledTimes(1);
  });

  it('gives up after its corrections and reports that the frame still differs', async () => {
    const { video } = fakeVideo((t) => frameAt(t) + 1);
    expect(await run(seekToFrameChecked(video, 10, FPS, () => true))).toBe('mismatch');
  });

  it('returns unchecked when no new picture is presented', async () => {
    const { video } = fakeVideo(() => null);
    expect(await run(seekToFrameChecked(video, 10, FPS, () => true))).toBe('unchecked');
  });

  it('stops once another seek takes precedence', async () => {
    let latest = true;
    const { video, seeks } = fakeVideo((t) => frameAt(t) + 1);
    const outcome = seekToFrameChecked(video, 10, FPS, () => latest);
    latest = false;
    expect(await run(outcome)).toBe('superseded');
    expect(seeks).toHaveLength(1);
  });

  // In a frame-range sample (100 to 191), a correction must not go to frame
  // 192, which would then be shown, even if briefly.
  it('never corrects through a frame outside the sample', async () => {
    const { video, seeks } = fakeVideo((t) => (frameAt(t) === 191 ? 192 : frameAt(t)));
    const outcome = await run(
      seekToFrameChecked(video, 191, FPS, () => true, { bounds: { first: 100, last: 191 } }),
    );
    expect(outcome).toBe('mismatch');
    for (const t of seeks) {
      expect(frameAt(t)).toBeGreaterThanOrEqual(100);
      expect(frameAt(t)).toBeLessThanOrEqual(191);
    }
  });

  // A sample ending on 191: coming from 190 each time would show 192 again
  // (190, 191, 190, 191), so the second correction seeks within the frame.
  it('at the edge of the sample, corrects the second time within the frame itself', async () => {
    // Coming at 191 from anywhere but inside it shows 192.
    const { video, seeks } = fakeVideo((t, from) =>
      frameAt(t) === 191 && frameAt(from) !== 191 ? 192 : frameAt(t),
    );
    const outcome = await run(
      seekToFrameChecked(video, 191, FPS, () => true, { bounds: { first: 100, last: 191 } }),
    );
    expect(outcome).toBe('shown');
    expect(seeks).toEqual([191.5 / FPS, 190.5 / FPS, 191.5 / FPS, 191.2 / FPS, 191.5 / FPS]);
  });

  it('corrects within the frame itself in a sample one frame long', async () => {
    const { video, seeks } = fakeVideo((t) => (frameAt(t) === 50 ? 51 : frameAt(t)));
    await run(seekToFrameChecked(video, 50, FPS, () => true, { bounds: { first: 50, last: 50 } }));
    expect(seeks.every((t) => frameAt(t) === 50)).toBe(true);
    expect(seeks).toContain(50.2 / FPS);
  });

  // After a pause, a late report of the picture shown during playback can
  // arrive first. Acting on it would start corrections that show frames
  // outside the sample.
  it('ignores a late report of the previous picture', async () => {
    const seekedListeners = new Set<() => void>();
    const callbacks: ((now: number, meta: { mediaTime: number }) => void)[] = [];
    const seeks: number[] = [];
    const video = {
      currentTime: 0,
      addEventListener: (_type: 'seeked', l: () => void) => seekedListeners.add(l),
      removeEventListener: (_type: 'seeked', l: () => void) => seekedListeners.delete(l),
      requestVideoFrameCallback: (cb: (now: number, meta: { mediaTime: number }) => void) =>
        callbacks.push(cb),
      cancelVideoFrameCallback: () => {},
    };
    Object.defineProperty(video, 'currentTime', {
      get: () => seeks[seeks.length - 1] ?? 0,
      set: (t: number) => {
        seeks.push(t);
        setTimeout(() => {
          // The old picture's report arrives first, then the seek lands and
          // its own picture is reported.
          for (const cb of callbacks.splice(0)) cb(0, { mediaTime: 192 / FPS });
          for (const l of [...seekedListeners]) l();
          setTimeout(() => {
            for (const cb of callbacks.splice(0)) cb(0, { mediaTime: frameAt(t) / FPS });
          }, 1);
        }, 5);
      },
    });
    const outcome = await run(
      seekToFrameChecked(video, 191, FPS, () => true, { lastPresented: () => 192 }),
    );
    expect(outcome).toBe('shown');
    expect(seeks).toEqual([191.5 / FPS]);
  });

  // Firefox reports the time the seek asked for (the frame's middle), not the
  // picture's start. Plain rounding would read frame 10 as 11 and reject a
  // frame that is on screen.
  it('returns shown in a browser that reports the time asked for, as Firefox does', async () => {
    const { video, seeks } = fakeVideo((t) => frameAt(t));
    const reported: number[] = [];
    const request = video.requestVideoFrameCallback!;
    video.requestVideoFrameCallback = (cb) =>
      request((now) => {
        reported.push(video.currentTime);
        cb(now, { mediaTime: video.currentTime });
      });
    const wrong = vi.fn();
    expect(await run(seekToFrameChecked(video, 10, FPS, () => true, { onWrongFrame: wrong }))).toBe(
      'shown',
    );
    expect(seeks).toEqual([10.5 / FPS]);
    expect(reported).toEqual([10.5 / FPS]);
    expect(wrong).not.toHaveBeenCalled();
  });

  it('can check only where the browser reports presented frames', () => {
    expect(canCheckFrames(fakeVideo(() => 0).video)).toBe(true);
    expect(
      canCheckFrames({ ...fakeVideo(() => 0).video, requestVideoFrameCallback: undefined }),
    ).toBe(false);
  });
});

describe('presentedFrame', () => {
  const rates = [24, 25, 30, 60, 30000 / 1001, 60000 / 1001];

  it("reads Chromium's report, the picture's start, as that frame", () => {
    for (const fps of rates) {
      for (let frame = 0; frame < 3000; frame++) {
        expect(presentedFrame(frame / fps, fps)).toBe(frame);
      }
    }
  });

  it("reads Firefox's report, the middle of the frame a seek asked for, as that frame", () => {
    for (const fps of rates) {
      for (let frame = 0; frame < 3000; frame++) {
        expect(presentedFrame((frame + 0.5) / fps, fps)).toBe(frame);
      }
    }
  });

  it('reads a time from a quarter frame before a start to three quarters after it as that frame', () => {
    expect(presentedFrame(99.76 / 25, 25)).toBe(100);
    expect(presentedFrame(100.74 / 25, 25)).toBe(100);
    expect(presentedFrame(99.74 / 25, 25)).toBe(99);
    expect(presentedFrame(100.76 / 25, 25)).toBe(101);
  });
});
