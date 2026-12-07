/**
 * Checks which frame a paused video element actually shows after a seek.
 *
 * After a seek into the last tenth of a second of an HLS segment, with the
 * next segment already buffered, the browser can show the first frame of the
 * next segment (one or two frames ahead) while the element's time, and so the
 * frame counter, reports the requested frame. Nothing in the element's state
 * reveals the difference, so a shape drawn at that moment would be saved on
 * the counter's frame.
 *
 * requestVideoFrameCallback does reveal it: its mediaTime is the time of the
 * frame sent to the screen (presentedFrame below converts it to a frame in
 * every browser). Each seek is checked with it, and a wrong frame is corrected
 * by seeking to a neighbouring frame and then back, which is what stepping one
 * frame does and always shows the right picture. Where the browser has no
 * requestVideoFrameCallback, nothing can be checked, and a seek counts as
 * finished once the element reports it.
 */

interface FrameMetadata {
  mediaTime: number;
}

/** The parts of a video element this module uses (tests pass a stand-in). */
export interface SeekableVideo {
  currentTime: number;
  /** True while a seek is under way (the element's own flag). */
  seeking?: boolean;
  addEventListener(type: 'seeked', listener: () => void): void;
  removeEventListener(type: 'seeked', listener: () => void): void;
  requestVideoFrameCallback?: (cb: (now: number, meta: FrameMetadata) => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
}

/** The result of a checked seek. */
export type SeekOutcome =
  /** The element presents the frame asked for. */
  | 'shown'
  /** No picture is known: none was presented after the seek, and none is
   *  known from before (or the page is hidden). */
  | 'unchecked'
  /** The element still presents another frame after every correction. */
  | 'mismatch'
  /** Another seek started in the meantime and takes precedence. */
  | 'superseded';

/** How long a presented picture may take to be reported once the seek is
 *  over. A paused element presents one within a frame or two. */
const PRESENT_WAIT_MS = 250;
/** Corrections tried before giving up on a wrong frame. */
const CORRECTIONS = 2;
/** Where in a frame a correction seeks when it has no neighbouring frame to
 *  use (for example a sample one frame long): another time within the same
 *  frame. */
const NUDGE_WITHIN_FRAME = 0.2;

export function canCheckFrames(video: SeekableVideo): boolean {
  return typeof video.requestVideoFrameCallback === 'function';
}

/**
 * The frame a presented picture belongs to, computed from the media time that
 * requestVideoFrameCallback reports for it.
 *
 * Chromium reports the picture's own start time (frame / fps). Firefox reports
 * the time the seek asked for, which is the middle of the frame, so plain
 * rounding would read frame N as N + 1 and reject frames that are correctly
 * shown. Any time from a quarter frame before a frame's start to three
 * quarters after it counts as that frame, which works in both browsers.
 */
export function presentedFrame(mediaTime: number, fps: number): number {
  return Math.floor(mediaTime * fps + 0.25);
}

/** How often to check on a seek that has not reported yet. */
const SEEK_POLL_MS = 1000;

/**
 * Resolves on the next 'seeked' event, or when a poll finds the element no
 * longer seeking (a missed event must not leave a check waiting forever).
 * There is no time limit otherwise: a seek into a part not loaded yet takes as
 * long as the load, and the editor's own stall handling covers that case.
 */
function seeked(video: SeekableVideo): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearInterval(poll);
      video.removeEventListener('seeked', done);
      resolve();
    };
    const poll = setInterval(() => {
      if (!video.seeking) done();
    }, SEEK_POLL_MS);
    video.addEventListener('seeked', done);
  });
}

/**
 * Seeks to the middle of `frame` and returns the frame the element presents
 * afterwards, or null when it presents none within PRESENT_WAIT_MS of the
 * seek ending.
 *
 * The callback is registered before the seek starts, so a presentation that
 * arrives before 'seeked' is not missed. A report of `stale` (the picture
 * shown before the seek) that arrives before the seek ends is a late report
 * of the old picture and is ignored. Otherwise it would start needless
 * corrections, which can show frames outside the sample.
 */
async function seekAndRead(
  video: SeekableVideo,
  frame: number,
  fps: number,
  stale: number | null = null,
): Promise<number | null> {
  let presented: number | null = null;
  let landedYet = false;
  let reported: () => void = () => {};
  const presentation = new Promise<void>((resolve) => (reported = resolve));
  let handle = 0;
  const onFrame = (_now: number, meta: FrameMetadata) => {
    const seen = presentedFrame(meta.mediaTime, fps);
    if (!landedYet && stale !== null && seen === stale && seen !== frame) {
      handle = video.requestVideoFrameCallback!(onFrame);
      return;
    }
    presented = seen;
    reported();
  };
  handle = video.requestVideoFrameCallback!(onFrame);
  const landed = seeked(video);
  video.currentTime = (frame + 0.5) / fps;
  await landed;
  landedYet = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    presentation,
    new Promise<void>((resolve) => (timer = setTimeout(resolve, PRESENT_WAIT_MS))),
  ]);
  clearTimeout(timer);
  if (presented === null) video.cancelVideoFrameCallback?.(handle);
  return presented;
}

/** Options for a checked seek. */
export interface CheckOptions {
  /** Called when a correction starts, so drawing can be paused meanwhile. */
  onWrongFrame?: () => void;
  /** The frame the element last presented, when known (see below). */
  lastPresented?: () => number | null;
  /** The frames the element may show (those of a frame-range sample). A
   *  correction never seeks outside them. */
  bounds?: { first: number; last: number };
}

/**
 * Seeks the element to `frame` and makes sure it presents that frame.
 *
 * A wrong frame is corrected by seeking to the neighbouring frame (on the side
 * opposite the wrong picture, and never outside `bounds`) and back, up to
 * CORRECTIONS times. With no neighbour inside the bounds, the correction seeks
 * to another time within the frame itself. `isLatest` returns whether this is
 * still the current seek. Once it is not, this stops before any further seek
 * and without reporting. Use only for an element that can report its frames
 * (canCheckFrames).
 *
 * After a seek that presents no new picture, the previous picture stays on
 * screen, and `lastPresented` returns its frame when known. Assuming the
 * requested frame is shown in that case would let the same wrong picture,
 * presented again after a reload, pass as correct.
 */
export async function seekToFrameChecked(
  video: SeekableVideo,
  frame: number,
  fps: number,
  isLatest: () => boolean,
  { onWrongFrame, lastPresented, bounds }: CheckOptions = {},
): Promise<SeekOutcome> {
  const read = async () => {
    const seen = await seekAndRead(video, frame, fps, lastPresented?.() ?? null);
    return seen ?? lastPresented?.() ?? null;
  };
  const inside = (f: number) => f >= 0 && (!bounds || (f >= bounds.first && f <= bounds.last));
  let presented = await read();
  for (let attempt = 0; ; attempt++) {
    if (!isLatest()) return 'superseded';
    if (presented === null) return 'unchecked';
    if (presented === frame) return 'shown';
    if (attempt >= CORRECTIONS) return 'mismatch';
    if (attempt === 0) onWrongFrame?.();
    // Approach the frame from the side opposite the wrong picture: if the
    // wrong picture is ahead of the frame, come from the frame before it. The
    // second attempt comes from the other side, because approaching from the
    // same neighbour twice can alternate between two frames (190, 191, 190,
    // 191) without settling. Never seek outside the sample's frames, because
    // that frame would be shown, even if briefly. At the edge of the window,
    // another time within the frame itself is used instead.
    const before = presented > frame === (attempt === 0);
    const side = before ? frame - 1 : frame + 1;
    const neighbour = inside(side) ? side : undefined;
    const landed = seeked(video);
    video.currentTime =
      neighbour !== undefined ? (neighbour + 0.5) / fps : (frame + NUDGE_WITHIN_FRAME) / fps;
    await landed;
    if (!isLatest()) return 'superseded';
    presented = await read();
  }
}
