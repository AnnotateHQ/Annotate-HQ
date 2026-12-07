/**
 * Makes the axial view's canvas behave, for the editor's tools, the way the
 * video element behaves for a video.
 *
 * SAM2 (a click, Propagate), YOLO training and the frame checks all work on
 * "the video element" that the player puts in the playback store: they set its
 * currentTime and wait for 'seeked', use requestVideoFrameCallback to find
 * which frame is on screen, and draw it into a canvas to send it. A scan's
 * frames are its axial slices, drawn here on a canvas, so the canvas is given
 * the few properties those tools read. Setting currentTime draws that slice at
 * once; 'seeked' and the frame callbacks follow on the next turn of the event
 * loop, as they would for a video. At the nominal rate of a scan (1 slice a
 * second), slice k covers the time k to k+1.
 */

type FrameCallback = (now: number, meta: { mediaTime: number; presentedFrames: number }) => void;

export interface ScanPicture {
  /** The canvas, typed as the video element the tools expect. */
  element: HTMLVideoElement;
  /** Shows a slice the editor moved to. No 'seeked' event follows, since no seek was made. */
  showFrame: (frame: number) => void;
  /** The slice on screen. */
  shown: () => number;
}

export function makeScanPicture(
  canvas: HTMLCanvasElement,
  options: { frames: number; fps: number; draw: (frame: number) => void },
): ScanPicture {
  const { frames, fps, draw } = options;
  let time = 0;
  let seeking = false;
  let shownFrame = 0;
  let presented = 0;
  let paused = true;
  let rate = 1;
  let nextHandle = 1;
  const watchers = new Map<number, FrameCallback>();

  const clamp = (f: number) => Math.min(frames - 1, Math.max(0, f));
  const present = () => {
    presented += 1;
    const now = performance.now();
    const due = [...watchers.values()];
    watchers.clear();
    // The time a frame starts at, as a browser reports a presented frame.
    for (const cb of due) cb(now, { mediaTime: shownFrame / fps, presentedFrames: presented });
  };
  const show = (frame: number) => {
    shownFrame = clamp(frame);
    draw(shownFrame);
  };

  Object.defineProperties(canvas, {
    currentTime: {
      configurable: true,
      get: () => time,
      set: (t: number) => {
        time = Math.max(0, t);
        seeking = true;
        show(Math.floor(time * fps + 1e-6));
        setTimeout(() => {
          seeking = false;
          canvas.dispatchEvent(new Event('seeked'));
          present();
        }, 0);
      },
    },
    seeking: { configurable: true, get: () => seeking },
    // HAVE_ENOUGH_DATA: the whole scan is loaded.
    readyState: { configurable: true, get: () => 4 },
    videoWidth: { configurable: true, get: () => canvas.width },
    videoHeight: { configurable: true, get: () => canvas.height },
    duration: { configurable: true, get: () => frames / fps },
    paused: { configurable: true, get: () => paused },
    playbackRate: {
      configurable: true,
      get: () => rate,
      set: (r: number) => {
        rate = r;
      },
    },
    pause: {
      configurable: true,
      value: () => {
        paused = true;
      },
    },
    play: {
      configurable: true,
      value: () => {
        paused = false;
        return Promise.resolve();
      },
    },
    requestVideoFrameCallback: {
      configurable: true,
      value: (cb: FrameCallback) => {
        const handle = nextHandle++;
        watchers.set(handle, cb);
        return handle;
      },
    },
    cancelVideoFrameCallback: {
      configurable: true,
      value: (handle: number) => {
        watchers.delete(handle);
      },
    },
  });

  return {
    element: canvas as unknown as HTMLVideoElement,
    showFrame: (frame: number) => {
      time = (clamp(frame) + 0.5) / fps;
      show(frame);
      present();
    },
    shown: () => shownFrame,
  };
}
