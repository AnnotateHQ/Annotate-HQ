import Hls, { type BufferFlushingData } from 'hls.js';

/**
 * Restores the video buffer to a state where every frame can be shown.
 *
 * At 59.94 fps a frame lasts 1501.5 ticks of the 90 kHz clock, so two
 * consecutive 4 s pieces of the stream overlap by one tick. When the pieces
 * are appended in order, this is harmless. When a piece is appended after the
 * piece that follows it (a sample reopened mid-video can load pieces 0, 3, 4,
 * 1, 2), the browser drops the following piece's first keyframe and roughly
 * its first second with it. Those frames can then never be shown, and the
 * picture stays on the frame before them. The same can happen at 25 fps while
 * scrubbing.
 *
 * When a frame is still wrong after the seek corrections (lib/frameConfirm),
 * the video buffer is emptied from one piece before the frame to the end, and
 * hls.js loads the pieces again from the frame onwards, in order. If only a
 * range ending one piece after the frame were emptied, the reloaded piece
 * would be appended before the next piece still in the buffer and cut that
 * piece's first second in turn.
 */

/** The length of one piece of the stream (the transcode's HLS segments). */
export const PIECE_SECONDS = 4;

/** The buffer is flushed at most once per frame in this period, so a frame
 *  that can never be shown does not keep the buffer reloading. */
const FLUSH_EVERY_MS = 5000;

/** How long to wait for the flush to finish before continuing anyway. */
const FLUSH_WAIT_MS = 3000;

/** The parts of an hls.js instance this module uses (tests pass a stand-in). */
export interface FlushableHls {
  trigger(event: typeof Hls.Events.BUFFER_FLUSHING, data: BufferFlushingData): unknown;
  on(event: typeof Hls.Events.BUFFER_FLUSHED, listener: () => void): void;
  off(event: typeof Hls.Events.BUFFER_FLUSHED, listener: () => void): void;
}

/** Limits flushes per frame by remembering when each frame last caused one. */
export function makeFlushLimiter(everyMs = FLUSH_EVERY_MS) {
  const lastFlush = new Map<number, number>();
  return {
    /** Whether a flush for `frame` is allowed now. If it is, the flush is recorded. */
    take(frame: number, now = Date.now()): boolean {
      const last = lastFlush.get(frame);
      if (last !== undefined && now - last < everyMs) return false;
      lastFlush.set(frame, now);
      return true;
    },
  };
}

/**
 * Empties the video buffer from `fromSeconds` to its end.
 *
 * Resolves when hls.js reports that the flush is finished, or after
 * FLUSH_WAIT_MS, so a flush that never reports does not block the editor.
 */
export function flushVideoFrom(hls: FlushableHls, fromSeconds: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      hls.off(Hls.Events.BUFFER_FLUSHED, done);
      resolve();
    };
    const timer = setTimeout(done, FLUSH_WAIT_MS);
    hls.on(Hls.Events.BUFFER_FLUSHED, done);
    hls.trigger(Hls.Events.BUFFER_FLUSHING, {
      startOffset: Math.max(0, fromSeconds),
      endOffset: Number.POSITIVE_INFINITY,
      type: 'video',
    });
  });
}
