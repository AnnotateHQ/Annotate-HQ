/** Seek helper shared by the frame-capture flows (propagation, fine-tune). */

import { presentedFrame } from './frameConfirm';

/**
 * Seeks the element to `time` and resolves once the frame has actually landed
 * ('seeked'). It retries once without telling the caller: a seek into an
 * unbuffered region can stall past the deadline while the segment downloads
 * (a cold buffer or a busy network), and by the time the first wait expires
 * the data is usually buffered, so issuing the seek again lands at once. The
 * retry moves the target by half a millisecond (less than a frame, so the same
 * decoded frame) because setting an identical currentTime again is not
 * guaranteed to fire 'seeked' in every browser.
 */
export async function seekToTime(
  video: HTMLVideoElement,
  time: number,
  timeoutMs = 5000,
): Promise<void> {
  const attempt = (target: number) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        video.removeEventListener('seeked', onSeeked);
        reject(new Error('seek timeout'));
      }, timeoutMs);
      const onSeeked = () => {
        clearTimeout(timer);
        video.removeEventListener('seeked', onSeeked);
        resolve();
      };
      video.addEventListener('seeked', onSeeked);
      video.currentTime = target;
    });
  try {
    await attempt(time);
  } catch {
    await attempt(time + 0.0005);
  }
}

/** How long a capture waits for a frame's picture once the seek has landed. */
const PAINT_WAIT_MS = 1000;
/** A capture's wait for a seek. On a loaded server a segment can take 10 to
 *  30 s to arrive, and a five-second limit would fail whole training sets. */
const CAPTURE_SEEK_MS = 15_000;

/**
 * Seeks to the middle of `frame` and resolves once its picture is the one
 * painted. 'seeked' alone can come early on the first seek after the stream
 * changes rung: the picture is then that of a frame a few after the previous
 * keyframe (frame 4 for frame 15, for example), which would be paired with
 * frame 15's shapes. requestVideoFrameCallback reports which picture the
 * browser paints. If it is another frame's, the seek is tried once more, then
 * an error is thrown. When the callback reports nothing (the frame was already
 * on screen, or the browser cannot tell), the seek is trusted.
 */
export async function seekToFrame(
  video: HTMLVideoElement,
  frame: number,
  fps: number,
  timeoutMs = CAPTURE_SEEK_MS,
): Promise<void> {
  const target = (frame + 0.5) / fps;
  if (typeof video.requestVideoFrameCallback !== 'function') {
    return seekToTime(video, target, timeoutMs);
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    let painted: number | null = null;
    let handle = 0;
    const watch = () => {
      handle = video.requestVideoFrameCallback((_now, meta) => {
        painted = presentedFrame(meta.mediaTime, fps);
        if (painted !== frame) watch();
      });
    };
    watch();
    try {
      await seekToTime(video, target + attempt * 0.0005, timeoutMs);
      const until = performance.now() + PAINT_WAIT_MS;
      while (painted !== frame && performance.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    } finally {
      video.cancelVideoFrameCallback(handle);
    }
    if (painted === null || painted === frame) return;
  }
  throw new Error(`The video showed another picture than frame ${frame}.`);
}

/**
 * Whether the element shows `frame` (at `fps`): its time is within half a
 * frame of the frame's middle, where the capture flows seek. If something else
 * (a key press, the player) seeks the element in between, this is false.
 */
export function showsFrame(video: HTMLVideoElement, frame: number, fps: number): boolean {
  return Math.abs(video.currentTime - (frame + 0.5) / fps) < 0.5 / fps;
}

/**
 * Whether the picture on screen is `frame`'s, for something aimed at that
 * picture (an AI Segment click). The counter moves to a new frame at once,
 * the picture only once the video has loaded and painted it.
 *
 * `presentedTime` is the media time of the last picture the element put on
 * screen, as requestVideoFrameCallback reports it, or null when the browser
 * has not reported one (or cannot). Chromium reports the picture's start,
 * Firefox the playhead in its middle, and presentedFrame handles both. The
 * element's own state (seeking, readyState) shows whether it is still getting
 * there.
 */
export function framePictureShown(
  video: HTMLVideoElement,
  frame: number,
  fps: number,
  presentedTime: number | null,
): boolean {
  // HAVE_CURRENT_DATA (2): the frame at the playhead can be shown.
  if (video.seeking || video.readyState < 2) return false;
  // Past the stream's end (which can stop a frame or two before the frame
  // count measured from the source), the video stays on its last picture, and
  // that picture is the one these frames always show.
  const streamLast =
    Number.isFinite(video.duration) && video.duration > 0
      ? Math.round(video.duration * fps) - 1
      : Infinity;
  if (frame > streamLast) return true;
  // The playhead, mapped to a frame as the player maps it.
  if (Math.floor(video.currentTime * fps + 1e-6) !== frame) return false;
  return presentedTime === null || presentedFrame(presentedTime, fps) === frame;
}
