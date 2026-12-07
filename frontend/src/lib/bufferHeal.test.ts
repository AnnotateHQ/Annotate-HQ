import { describe, it, expect, vi, afterEach } from 'vitest';
import Hls from 'hls.js';
import { flushVideoFrom, makeFlushLimiter, type FlushableHls } from './bufferHeal';

/** A stand-in for the flush part of hls.js. When `answers` is true it reports
 *  the flush finished a moment later; otherwise it never reports. */
function fakeHls(answers = true) {
  const listeners = new Set<() => void>();
  const triggered: unknown[] = [];
  const hls: FlushableHls = {
    trigger: (event, data) => {
      triggered.push([event, data]);
      if (answers) setTimeout(() => listeners.forEach((l) => l()), 10);
    },
    on: (_event, l) => listeners.add(l),
    off: (_event, l) => listeners.delete(l),
  };
  return { hls, triggered, listeners };
}

describe('flushVideoFrom', () => {
  afterEach(() => vi.useRealTimers());

  // The flush runs to the end of the buffer. If it stopped one piece after the
  // frame, the reloaded piece would be appended before the next piece still in
  // the buffer and cut that piece's first second.
  it('empties the video from the given time to the end, and waits for it', async () => {
    vi.useFakeTimers();
    const { hls, triggered, listeners } = fakeHls();
    let done = false;
    void flushVideoFrom(hls, 8.01).then(() => (done = true));
    expect(triggered).toEqual([
      [
        Hls.Events.BUFFER_FLUSHING,
        { startOffset: 8.01, endOffset: Number.POSITIVE_INFINITY, type: 'video' },
      ],
    ]);
    await vi.advanceTimersByTimeAsync(5);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(10);
    expect(done).toBe(true);
    expect(listeners.size).toBe(0);
  });

  it('never starts before the beginning of the video', () => {
    const { hls, triggered } = fakeHls();
    void flushVideoFrom(hls, -2.5);
    expect((triggered[0] as [string, { startOffset: number }])[1].startOffset).toBe(0);
  });

  it('goes on after a while if the flush never reports', async () => {
    vi.useFakeTimers();
    const { hls } = fakeHls(false);
    let done = false;
    void flushVideoFrom(hls, 10).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(3100);
    expect(done).toBe(true);
  });
});

describe('makeFlushLimiter', () => {
  it('flushes for a frame at most once in a few seconds', () => {
    const limiter = makeFlushLimiter(5000);
    expect(limiter.take(720, 0)).toBe(true);
    expect(limiter.take(720, 1000)).toBe(false);
    expect(limiter.take(740, 1000)).toBe(true);
    expect(limiter.take(720, 5000)).toBe(true);
  });
});
