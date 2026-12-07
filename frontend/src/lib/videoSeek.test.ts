import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { framePictureShown, seekToFrame, seekToTime, showsFrame } from './videoSeek';

/** Minimal video element stand-in: records currentTime sets, fires 'seeked'. */
function fakeVideo(behaviour: { fireAfterMs: (number | null)[] }) {
  const listeners = new Set<() => void>();
  let call = 0;
  const el = {
    currentTime: 0,
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
  };
  Object.defineProperty(el, 'currentTime', {
    get: () => 0,
    set: () => {
      const delay = behaviour.fireAfterMs[Math.min(call, behaviour.fireAfterMs.length - 1)];
      call += 1;
      if (delay != null) {
        setTimeout(() => listeners.forEach((fn) => fn()), delay);
      }
    },
  });
  return el as unknown as HTMLVideoElement;
}

describe('seekToTime', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('resolves when seeked fires within the deadline', async () => {
    const video = fakeVideo({ fireAfterMs: [100] });
    const p = seekToTime(video, 1.5, 5000);
    await vi.advanceTimersByTimeAsync(150);
    await expect(p).resolves.toBeUndefined();
  });

  it('retries once after a stalled seek and succeeds on the second attempt', async () => {
    // First set never fires seeked (stalled fragment); retry fires quickly.
    const video = fakeVideo({ fireAfterMs: [null, 50] });
    const p = seekToTime(video, 1.5, 1000);
    await vi.advanceTimersByTimeAsync(1100);
    await expect(p).resolves.toBeUndefined();
  });

  it('rejects when both attempts stall', async () => {
    const video = fakeVideo({ fireAfterMs: [null, null] });
    const p = seekToTime(video, 1.5, 1000).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(2100);
    const err = await p;
    expect(err).toBeInstanceOf(Error);
  });
});

describe('showsFrame', () => {
  const at = (t: number) => ({ currentTime: t }) as HTMLVideoElement;

  it('accepts the middle of the frame and anything within half a frame of it', () => {
    expect(showsFrame(at(10.5 / 30), 10, 30)).toBe(true);
    expect(showsFrame(at(10.1 / 30), 10, 30)).toBe(true);
  });

  it('refuses a neighbouring frame', () => {
    expect(showsFrame(at(11.5 / 30), 10, 30)).toBe(false);
    expect(showsFrame(at(9.5 / 30), 10, 30)).toBe(false);
  });
});

/** A player that fires 'seeked' at once and paints the frames listed, one
 *  per seek (null: reports nothing about what it paints). With `asked`, it
 *  reports the time the seek asked for instead of the picture's start, as
 *  Firefox does. */
function paintingVideo(paints: (number | null)[], fps = 30, asked = false) {
  const listeners = new Set<() => void>();
  const callbacks = new Map<number, (now: number, meta: { mediaTime: number }) => void>();
  let next = 1;
  let seeks = 0;
  const el = {
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
    requestVideoFrameCallback: (fn: (now: number, meta: { mediaTime: number }) => void) => {
      callbacks.set(next, fn);
      return next++;
    },
    cancelVideoFrameCallback: (id: number) => callbacks.delete(id),
  };
  Object.defineProperty(el, 'currentTime', {
    get: () => 0,
    set: (t: number) => {
      const painted = paints[Math.min(seeks, paints.length - 1)];
      seeks += 1;
      setTimeout(() => {
        if (painted != null) {
          const waiting = [...callbacks.values()];
          callbacks.clear();
          waiting.forEach((fn) => fn(0, { mediaTime: asked ? t : painted / fps }));
        }
        listeners.forEach((fn) => fn());
      }, 10);
    },
  });
  return { video: el as unknown as HTMLVideoElement, seeks: () => seeks };
}

describe('seekToFrame', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }));
  afterEach(() => vi.useRealTimers());

  it("resolves once the frame's own picture is painted", async () => {
    const { video, seeks } = paintingVideo([15]);
    const p = seekToFrame(video, 15, 30);
    await vi.advanceTimersByTimeAsync(50);
    await expect(p).resolves.toBeUndefined();
    expect(seeks()).toBe(1);
  });

  // After a rung change, the first seek can paint frame 4's picture for frame 15.
  it("seeks again when another frame's picture was painted", async () => {
    const { video, seeks } = paintingVideo([4, 15]);
    const p = seekToFrame(video, 15, 30);
    await vi.advanceTimersByTimeAsync(1200);
    await expect(p).resolves.toBeUndefined();
    expect(seeks()).toBe(2);
  });

  it('fails rather than pair a frame with another picture', async () => {
    const { video } = paintingVideo([4, 4]);
    const p = seekToFrame(video, 15, 30).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(2500);
    expect(await p).toBeInstanceOf(Error);
  });

  // Firefox reports the time asked for, the middle of the frame. Rounded, that
  // would read as the next frame and make every capture fail.
  it('takes the report of a browser that gives the time asked for (Firefox)', async () => {
    const { video, seeks } = paintingVideo([15], 30, true);
    const p = seekToFrame(video, 15, 30);
    await vi.advanceTimersByTimeAsync(50);
    await expect(p).resolves.toBeUndefined();
    expect(seeks()).toBe(1);
  });

  it('trusts the seek when the browser reports nothing about what it paints', async () => {
    const { video } = paintingVideo([null]);
    const p = seekToFrame(video, 15, 30);
    await vi.advanceTimersByTimeAsync(1100);
    await expect(p).resolves.toBeUndefined();
  });
});

describe('framePictureShown', () => {
  const settled = (t: number) =>
    ({ currentTime: t, seeking: false, readyState: 4, duration: 100 }) as HTMLVideoElement;

  it("takes Chromium's report of the picture's start", () => {
    expect(framePictureShown(settled(100.5 / 25), 100, 25, 100 / 25)).toBe(true);
    expect(framePictureShown(settled(100.5 / 25), 100, 25, 99 / 25)).toBe(false);
  });

  // In Firefox, frame 100 of a 25 fps video on screen must count as shown.
  it("takes Firefox's report of the time asked for, the frame's middle", () => {
    expect(framePictureShown(settled(100.5 / 25), 100, 25, 100.5 / 25)).toBe(true);
    expect(framePictureShown(settled(200.5 / 29.97), 200, 29.97, 200.5 / 29.97)).toBe(true);
    expect(framePictureShown(settled(100.5 / 25), 100, 25, 99.5 / 25)).toBe(false);
  });
});
