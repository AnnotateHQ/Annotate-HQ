import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import { render, act } from '@testing-library/react';
import { usePlaybackStore } from '../../stores/editor';

// Tests have no stream: hls.js reports itself unsupported, and jsdom's video
// element plays nothing.
vi.mock('hls.js', () => ({
  default: class {
    static isSupported() {
      return false;
    }
    static Events = {};
    static ErrorTypes = {};
  },
}));

import VideoPlayer from './VideoPlayer';

/** The rendered <video>, with a playhead the test can move. */
function renderPlayer() {
  const { container } = render(<VideoPlayer hlsUrl="/api/media/d1/hls/master.m3u8" />);
  const video = container.querySelector('video') as HTMLVideoElement;
  let time = 0;
  Object.defineProperty(video, 'currentTime', {
    configurable: true,
    get: () => time,
    set: (t: number) => {
      time = t;
    },
  });
  return video;
}

/** The video's pause(), watched in every test. */
let pause: MockInstance<() => void>;

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  // The per-frame counter loop is driven by hand here.
  vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
  usePlaybackStore.setState({
    fps: 30,
    totalFrames: 600,
    currentFrame: 0,
    isPlaying: false,
    isSeeking: false,
    frameUnconfirmed: false,
    frameStuck: false,
    rangeStart: 0,
    rangeEnd: null,
    startFrame: 0,
    endFrame: null,
    keyframes: null,
    clips: null,
  } as never);
});

// During playback the counter follows the playhead on every animation frame, and the loop
// ends with playback.
describe('VideoPlayer counter during playback', () => {
  it('follows the playhead on each animation frame until playback stops', () => {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      frames.push(cb);
      return frames.length;
    });
    const video = renderPlayer();
    act(() => usePlaybackStore.setState({ isPlaying: true }));
    expect(frames).toHaveLength(1);
    video.currentTime = 10.2 / 30;
    act(() => frames.shift()!(0));
    expect(usePlaybackStore.getState().currentFrame).toBe(10);
    // It asked for the next animation frame.
    expect(frames).toHaveLength(1);
    video.currentTime = 11.2 / 30;
    act(() => frames.shift()!(0));
    expect(usePlaybackStore.getState().currentFrame).toBe(11);
    act(() => usePlaybackStore.setState({ isPlaying: false }));
    // A frame already asked for runs once more and asks for no other.
    act(() => frames.shift()?.(0));
    expect(frames).toHaveLength(0);
  });
});

/**
 * Paused during playback, the element stops between two frames, after the
 * last counter update, so the counter and the picture can be a frame apart and
 * a shape drawn then would go on the counter's frame. A pause therefore lands
 * on the middle of the frame on screen, as every seek does.
 */
describe('VideoPlayer pause', () => {
  it('snaps to the middle of the frame on screen when playback stops', () => {
    const video = renderPlayer();
    act(() => usePlaybackStore.setState({ isPlaying: true }));
    // The counter's last update, on frame 43...
    video.currentTime = 43.2 / 30;
    act(() => {
      video.dispatchEvent(new Event('timeupdate'));
    });
    expect(usePlaybackStore.getState().currentFrame).toBe(43);
    // ...then stopped 0.7 of the way through frame 44 (1.49 s at 30 fps).
    video.currentTime = 1.49;
    act(() => usePlaybackStore.setState({ isPlaying: false }));
    expect(usePlaybackStore.getState().currentFrame).toBe(44);
    expect(video.currentTime).toBeCloseTo(44.5 / 30, 6);
  });

  it('counts a frame whose start the playhead sits exactly on as that frame', () => {
    const video = renderPlayer();
    act(() => usePlaybackStore.setState({ isPlaying: true }));
    // 0.1 * 30 is not exactly 3 in floating point: still frame 3.
    video.currentTime = 0.1;
    act(() => usePlaybackStore.setState({ isPlaying: false }));
    expect(usePlaybackStore.getState().currentFrame).toBe(3);
  });

  // A frame typed in during playback is where playback stops.
  it('stops on a frame asked for while playing, not the frame on screen', () => {
    const video = renderPlayer();
    act(() => usePlaybackStore.setState({ isPlaying: true }));
    video.currentTime = 43.2 / 30;
    act(() => {
      video.dispatchEvent(new Event('timeupdate'));
    });
    act(() => {
      usePlaybackStore.getState().setIsPlaying(false);
      usePlaybackStore.getState().setCurrentFrame(200);
    });
    expect(usePlaybackStore.getState().currentFrame).toBe(200);
    expect(video.currentTime).toBeCloseTo(200.5 / 30, 6);
  });

  it('does not move a playhead that was never playing', () => {
    const video = renderPlayer();
    video.currentTime = 5 / 30 + 0.5 / 30;
    act(() => usePlaybackStore.setState({ currentFrame: 5 }));
    const before = video.currentTime;
    act(() => usePlaybackStore.setState({ isPlaying: false }));
    expect(usePlaybackStore.getState().currentFrame).toBe(5);
    expect(video.currentTime).toBe(before);
  });
});

/**
 * A frame-range sample (frames 300 to 539 of a 540-frame video). Playback
 * stays inside the sample, so that the counter and the picture always agree
 * and a shape is saved on the frame that is on screen.
 */
describe('VideoPlayer inside a frame-range sample', () => {
  beforeEach(() => {
    usePlaybackStore.setState({ totalFrames: 540, rangeStart: 300, rangeEnd: 539 } as never);
  });

  it('plays from the sample start when started at its end', () => {
    const video = renderPlayer();
    act(() => usePlaybackStore.setState({ currentFrame: 539 }));
    video.currentTime = 539.5 / 30;
    act(() => usePlaybackStore.getState().togglePlayback());
    expect(usePlaybackStore.getState().currentFrame).toBe(300);
    expect(video.currentTime).toBeCloseTo(300.5 / 30, 6);
  });

  it('brings playback that ran before the sample back into it', () => {
    const video = renderPlayer();
    act(() => usePlaybackStore.setState({ currentFrame: 300, isPlaying: true }));
    // The browser restarted the ended video from 0.
    video.currentTime = 0.4;
    act(() => {
      video.dispatchEvent(new Event('timeupdate'));
    });
    expect(video.currentTime).toBeCloseTo(300.5 / 30, 6);
    expect(usePlaybackStore.getState().currentFrame).toBe(300);
  });

  // Playback stops when the picture of the last frame is presented, so the
  // frame after the range never shows.
  it('stops on the sample last frame as it is presented, before the next can show', () => {
    const callbacks: ((n: number, m: { mediaTime: number }) => void)[] = [];
    const proto = HTMLVideoElement.prototype as unknown as Record<string, unknown>;
    proto.requestVideoFrameCallback = (cb: (n: number, m: { mediaTime: number }) => void) =>
      callbacks.push(cb);
    proto.cancelVideoFrameCallback = () => {};
    try {
      renderPlayer();
      act(() => usePlaybackStore.setState({ currentFrame: 530, isPlaying: true }));
      pause.mockClear();
      act(() => {
        for (const cb of callbacks.splice(0)) cb(0, { mediaTime: 538 / 30 });
      });
      expect(usePlaybackStore.getState().isPlaying).toBe(true);
      act(() => {
        for (const cb of callbacks.splice(0)) cb(0, { mediaTime: 539 / 30 });
      });
      expect(pause).toHaveBeenCalled();
      expect(usePlaybackStore.getState().isPlaying).toBe(false);
      expect(usePlaybackStore.getState().currentFrame).toBe(539);
    } finally {
      delete proto.requestVideoFrameCallback;
      delete proto.cancelVideoFrameCallback;
    }
  });

  // At 59.94 fps the player skips frames, so stopping only once the last frame
  // is reached would sometimes show the frame after it.
  it('stops while the next picture would still be inside the sample', () => {
    const callbacks: ((n: number, m: { mediaTime: number }) => void)[] = [];
    const proto = HTMLVideoElement.prototype as unknown as Record<string, unknown>;
    proto.requestVideoFrameCallback = (cb: (n: number, m: { mediaTime: number }) => void) =>
      callbacks.push(cb);
    proto.cancelVideoFrameCallback = () => {};
    try {
      renderPlayer();
      act(() => usePlaybackStore.setState({ currentFrame: 530, isPlaying: true }));
      const present = (frame: number) =>
        act(() => {
          for (const cb of callbacks.splice(0)) cb(0, { mediaTime: frame / 30 });
        });
      present(534);
      present(536);
      expect(usePlaybackStore.getState().isPlaying).toBe(true);
      // Two frames a picture: the next would be 540, past 539.
      present(538);
      expect(usePlaybackStore.getState().isPlaying).toBe(false);
      expect(usePlaybackStore.getState().currentFrame).toBe(539);
    } finally {
      delete proto.requestVideoFrameCallback;
      delete proto.cancelVideoFrameCallback;
    }
  });

  it('stops playback at the sample end', () => {
    const video = renderPlayer();
    act(() => usePlaybackStore.setState({ currentFrame: 500, isPlaying: true }));
    video.currentTime = 541 / 30;
    act(() => {
      video.dispatchEvent(new Event('timeupdate'));
    });
    expect(usePlaybackStore.getState().isPlaying).toBe(false);
    expect(usePlaybackStore.getState().currentFrame).toBe(539);
  });
});

/**
 * After a seek near a segment's end, the picture can be the next frame while
 * the element's time points at the requested one. Where the browser reports
 * presented frames, a seek ends only once the picture is the requested frame.
 */
describe('VideoPlayer and the first picture', () => {
  it('marks the first picture as shown during playback, when no seek will end to do it', () => {
    const callbacks: ((n: number, m: { mediaTime: number }) => void)[] = [];
    const proto = HTMLVideoElement.prototype as unknown as Record<string, unknown>;
    proto.requestVideoFrameCallback = (cb: (n: number, m: { mediaTime: number }) => void) =>
      callbacks.push(cb);
    proto.cancelVideoFrameCallback = () => {};
    try {
      renderPlayer();
      act(() => usePlaybackStore.setState({ pictureShown: false, isPlaying: true }));
      act(() => {
        for (const cb of callbacks.splice(0)) cb(0, { mediaTime: 3 / 30 });
      });
      expect(usePlaybackStore.getState().pictureShown).toBe(true);
    } finally {
      delete proto.requestVideoFrameCallback;
      delete proto.cancelVideoFrameCallback;
    }
  });
});

describe('VideoPlayer on a sample of clips', () => {
  const callbacks: ((n: number, m: { mediaTime: number }) => void)[] = [];
  const proto = HTMLVideoElement.prototype as unknown as Record<string, unknown>;

  beforeEach(() => {
    callbacks.length = 0;
    proto.requestVideoFrameCallback = (cb: (n: number, m: { mediaTime: number }) => void) =>
      callbacks.push(cb);
    proto.cancelVideoFrameCallback = () => {};
    usePlaybackStore.setState({
      totalFrames: 1000,
      rangeStart: 100,
      rangeEnd: 449,
      clips: [
        [100, 199],
        [400, 449],
      ],
    } as never);
  });
  afterEach(() => {
    delete proto.requestVideoFrameCallback;
    delete proto.cancelVideoFrameCallback;
  });
  const present = (frame: number) =>
    act(() => {
      for (const cb of callbacks.splice(0)) cb(0, { mediaTime: frame / 30 });
    });

  it('goes on to the next clip before anything between them can show', () => {
    const video = renderPlayer();
    act(() => usePlaybackStore.setState({ currentFrame: 190, isPlaying: true }));
    present(198);
    expect(usePlaybackStore.getState().currentFrame).toBe(190);
    present(199);
    expect(usePlaybackStore.getState().currentFrame).toBe(400);
    expect(video.currentTime).toBeCloseTo(400.5 / 30, 6);
    expect(usePlaybackStore.getState().isPlaying).toBe(true);
  });

  it('catches playback that ran past a clip on the element clock', () => {
    const video = renderPlayer();
    act(() => usePlaybackStore.setState({ currentFrame: 190, isPlaying: true }));
    video.currentTime = 205.5 / 30;
    act(() => {
      video.dispatchEvent(new Event('timeupdate'));
    });
    expect(usePlaybackStore.getState().currentFrame).toBe(400);
    expect(video.currentTime).toBeCloseTo(400.5 / 30, 6);
  });

  it('does not count the jump to the next clip as a playback step', () => {
    const video = renderPlayer();
    act(() => usePlaybackStore.setState({ currentFrame: 190, isPlaying: true }));
    present(198);
    video.currentTime = 205.5 / 30;
    act(() => {
      video.dispatchEvent(new Event('timeupdate'));
    });
    // Picture 400 after 198 is not a step of 202 frames, so playback continues.
    present(400);
    expect(usePlaybackStore.getState().isPlaying).toBe(true);
    expect(usePlaybackStore.getState().currentFrame).toBe(400);
  });

  it('jumps as soon as the next picture would be between two clips, however far it moves', () => {
    const video = renderPlayer();
    act(() => usePlaybackStore.setState({ currentFrame: 190, isPlaying: true }));
    present(194);
    present(198);
    expect(usePlaybackStore.getState().currentFrame).toBe(400);
    expect(video.currentTime).toBeCloseTo(400.5 / 30, 6);
  });

  it('stops in time when pictures move on unevenly, as they do at high speed', () => {
    renderPlayer();
    act(() => usePlaybackStore.setState({ currentFrame: 420, isPlaying: true }));
    present(425);
    present(435);
    present(437);
    expect(usePlaybackStore.getState().isPlaying).toBe(true);
    // This step is 5 frames, but a recent one was 10, so the next picture may be past 449.
    present(442);
    expect(usePlaybackStore.getState().isPlaying).toBe(false);
    expect(usePlaybackStore.getState().currentFrame).toBe(449);
  });

  it('stops at the end of the last clip', () => {
    renderPlayer();
    act(() => usePlaybackStore.setState({ currentFrame: 440, isPlaying: true }));
    present(449);
    expect(usePlaybackStore.getState().isPlaying).toBe(false);
    expect(usePlaybackStore.getState().currentFrame).toBe(449);
  });
});

// A browser with no MediaSource (for hls.js): the editor is told it cannot play the video.
describe('VideoPlayer in a browser that cannot play the stream', () => {
  it('reports that it cannot play when hls.js cannot run, and clears it on unmount', () => {
    const { unmount } = render(<VideoPlayer hlsUrl="/api/media/d1/hls/master.m3u8" />);
    expect(usePlaybackStore.getState().cannotPlay).toBe(true);
    unmount();
    expect(usePlaybackStore.getState().cannotPlay).toBe(false);
  });

  // The browser's built-in HLS player cannot send the sign-in token the stream
  // needs.
  it('reports it too when the browser can play HLS only with its built-in player', () => {
    const plays = vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockReturnValue('maybe');
    try {
      const { unmount } = render(<VideoPlayer hlsUrl="/api/media/d1/hls/master.m3u8" />);
      expect(usePlaybackStore.getState().cannotPlay).toBe(true);
      unmount();
    } finally {
      plays.mockRestore();
    }
  });
});

describe('VideoPlayer frame check', () => {
  it('keeps the seek open and corrects it while the picture is another frame', async () => {
    vi.useFakeTimers();
    const { container } = render(<VideoPlayer hlsUrl="/api/media/d1/hls/master.m3u8" />);
    const video = container.querySelector('video') as Omit<
      HTMLVideoElement,
      'requestVideoFrameCallback'
    > & {
      requestVideoFrameCallback: (cb: (n: number, m: { mediaTime: number }) => void) => number;
    };
    let time = 0;
    const callbacks: ((n: number, m: { mediaTime: number }) => void)[] = [];
    let jumps = 0;
    video.requestVideoFrameCallback = (cb) => callbacks.push(cb);
    // Loaded: a picture can be shown, so seeks are checked.
    Object.defineProperty(video, 'readyState', { configurable: true, get: () => 4 });
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => time,
      set: (t: number) => {
        const far = Math.abs(t - time) > 1;
        time = t;
        setTimeout(() => {
          let frame = Math.floor(t * 30 + 1e-6);
          // The first long jump shows the next frame, as some streams do.
          if (far && jumps++ === 0) frame += 1;
          for (const cb of callbacks.splice(0)) cb(0, { mediaTime: frame / 30 });
          video.dispatchEvent(new Event('seeked'));
        }, 5);
      },
    });
    act(() => usePlaybackStore.setState({ currentFrame: 119 }));
    expect(usePlaybackStore.getState().isSeeking).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(6));
    // The picture is seen to be frame 120, so drawing is blocked while the
    // seek is corrected.
    expect(usePlaybackStore.getState().frameUnconfirmed).toBe(true);
    expect(usePlaybackStore.getState().isSeeking).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(usePlaybackStore.getState().frameUnconfirmed).toBe(false);
    expect(usePlaybackStore.getState().isSeeking).toBe(false);
    expect(time).toBeCloseTo(119.5 / 30, 6);
    vi.useRealTimers();
  });

  // If the seek were released after the corrections failed, shapes would be
  // drawn on a picture known to be another frame.
  it('keeps drawing blocked on a frame the video will not show, and tries again', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { container } = render(<VideoPlayer hlsUrl="/api/media/d1/hls/master.m3u8" />);
    const video = container.querySelector('video') as Omit<
      HTMLVideoElement,
      'requestVideoFrameCallback'
    > & {
      requestVideoFrameCallback: (cb: (n: number, m: { mediaTime: number }) => void) => number;
    };
    let time = 0;
    let broken = true;
    const callbacks: ((n: number, m: { mediaTime: number }) => void)[] = [];
    video.requestVideoFrameCallback = (cb) => callbacks.push(cb);
    // Loaded: a picture can be shown, so seeks are checked.
    Object.defineProperty(video, 'readyState', { configurable: true, get: () => 4 });
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => time,
      set: (t: number) => {
        time = t;
        setTimeout(() => {
          let frame = Math.floor(t * 30 + 1e-6);
          if (broken && frame === 119) frame = 120;
          for (const cb of callbacks.splice(0)) cb(0, { mediaTime: frame / 30 });
          video.dispatchEvent(new Event('seeked'));
        }, 5);
      },
    });
    act(() => usePlaybackStore.setState({ currentFrame: 119 }));
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(usePlaybackStore.getState().frameStuck).toBe(true);
    expect(usePlaybackStore.getState().frameUnconfirmed).toBe(true);
    expect(usePlaybackStore.getState().isSeeking).toBe(true);
    broken = false;
    await act(() => vi.advanceTimersByTimeAsync(1600));
    expect(usePlaybackStore.getState().frameStuck).toBe(false);
    expect(usePlaybackStore.getState().frameUnconfirmed).toBe(false);
    expect(usePlaybackStore.getState().isSeeking).toBe(false);
    vi.useRealTimers();
  });

  // With a step key kept pressed, the next move can come while a correction
  // for the previous frame has put the element on the very frame moved to.
  // That move must start its own seek and check. Otherwise the old check
  // returns to its own frame and reports it shown, leaving the counter on 99
  // and the picture on 100.
  it('gives a frame moved to during a correction its own check, and ends the old one', async () => {
    vi.useFakeTimers();
    const { container } = render(<VideoPlayer hlsUrl="/api/media/d1/hls/master.m3u8" />);
    const video = container.querySelector('video') as Omit<
      HTMLVideoElement,
      'requestVideoFrameCallback'
    > & {
      requestVideoFrameCallback: (cb: (n: number, m: { mediaTime: number }) => void) => number;
    };
    let time = 0;
    let shown = 0;
    const callbacks: ((n: number, m: { mediaTime: number }) => void)[] = [];
    video.requestVideoFrameCallback = (cb) => callbacks.push(cb);
    // Loaded: a picture can be shown, so seeks are checked.
    Object.defineProperty(video, 'readyState', { configurable: true, get: () => 4 });
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => time,
      set: (t: number) => {
        const far = Math.abs(t - time) > 1;
        time = t;
        setTimeout(() => {
          // Only the latest seek lands, as in the browser.
          if (time !== t) return;
          let frame = Math.floor(t * 30 + 1e-6);
          if (far && frame === 100) frame = 101;
          shown = frame;
          for (const cb of callbacks.splice(0)) cb(0, { mediaTime: frame / 30 });
          video.dispatchEvent(new Event('seeked'));
        }, 5);
      },
    });
    act(() => usePlaybackStore.setState({ currentFrame: 100 }));
    // The first check shows 101: a correction goes to 99 and back...
    await act(() => vi.advanceTimersByTimeAsync(6));
    expect(time).toBeCloseTo(99.5 / 30, 6);
    // ...and the key moves the counter to 99 meanwhile.
    act(() => usePlaybackStore.setState({ currentFrame: 99 }));
    await act(() => vi.advanceTimersByTimeAsync(400));
    expect(usePlaybackStore.getState().currentFrame).toBe(99);
    expect(Math.floor(time * 30 + 1e-6)).toBe(99);
    expect(shown).toBe(99);
    expect(usePlaybackStore.getState().isSeeking).toBe(false);
    expect(usePlaybackStore.getState().frameUnconfirmed).toBe(false);
    vi.useRealTimers();
  });

  // Firefox reports the time a seek requested (the middle of the frame) as the
  // picture's time. Rounding would read it as the next frame, so correct frames
  // on screen would be blocked, corrected and flushed from the buffer, and some
  // would end with "The video could not show frame N".
  it('blocks nothing in a browser that reports the requested time (Firefox)', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { container } = render(<VideoPlayer hlsUrl="/api/media/d1/hls/master.m3u8" />);
    const video = container.querySelector('video') as Omit<
      HTMLVideoElement,
      'requestVideoFrameCallback'
    > & {
      requestVideoFrameCallback: (cb: (n: number, m: { mediaTime: number }) => void) => number;
    };
    let time = 0;
    const callbacks: ((n: number, m: { mediaTime: number }) => void)[] = [];
    const seeks: number[] = [];
    video.requestVideoFrameCallback = (cb) => callbacks.push(cb);
    Object.defineProperty(video, 'readyState', { configurable: true, get: () => 4 });
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => time,
      set: (t: number) => {
        time = t;
        seeks.push(t);
        setTimeout(() => {
          for (const cb of callbacks.splice(0)) cb(0, { mediaTime: t });
          video.dispatchEvent(new Event('seeked'));
        }, 5);
      },
    });
    let held = 0;
    try {
      for (let frame = 300; frame <= 320; frame++) {
        seeks.length = 0;
        act(() => usePlaybackStore.setState({ currentFrame: frame }));
        await act(() => vi.advanceTimersByTimeAsync(6));
        if (usePlaybackStore.getState().frameUnconfirmed) held += 1;
        await act(() => vi.advanceTimersByTimeAsync(400));
        expect(usePlaybackStore.getState().isSeeking).toBe(false);
        expect(seeks).toEqual([(frame + 0.5) / 30]);
      }
      expect(held).toBe(0);
      expect(usePlaybackStore.getState().frameStuck).toBe(false);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

// A late report of another frame must not make the player report "The video
// could not show frame 120" while the latest picture is frame 120.
describe('VideoPlayer and a misleading report', () => {
  it('reports no stuck frame when the picture on screen is the requested frame', async () => {
    vi.useFakeTimers();
    const callbacks: ((n: number, m: { mediaTime: number }) => void)[] = [];
    const proto = HTMLVideoElement.prototype as unknown as Record<string, unknown>;
    proto.requestVideoFrameCallback = (cb: (n: number, m: { mediaTime: number }) => void) =>
      callbacks.push(cb);
    proto.cancelVideoFrameCallback = () => {};
    try {
      const { container } = render(<VideoPlayer hlsUrl="/api/media/d1/hls/master.m3u8" />);
      const video = container.querySelector('video') as HTMLVideoElement;
      let time = 0;
      Object.defineProperty(video, 'readyState', { configurable: true, get: () => 4 });
      Object.defineProperty(video, 'currentTime', {
        configurable: true,
        get: () => time,
        set: (t: number) => {
          time = t;
          setTimeout(() => {
            const frame = Math.floor(t * 30 + 1e-6);
            // On frame 120, a stray report of 125 comes first, then 120's own.
            const reports = frame === 120 ? [125, 120] : [frame];
            for (const r of reports) {
              for (const cb of callbacks.splice(0)) cb(0, { mediaTime: r / 30 });
            }
            video.dispatchEvent(new Event('seeked'));
          }, 5);
        },
      });
      let saidStuck = false;
      const stop = usePlaybackStore.subscribe((state) => {
        if (state.frameStuck) saidStuck = true;
      });
      act(() => usePlaybackStore.setState({ currentFrame: 120 }));
      await act(() => vi.advanceTimersByTimeAsync(2000));
      stop();
      expect(saidStuck).toBe(false);
      expect(usePlaybackStore.getState().isSeeking).toBe(false);
      expect(usePlaybackStore.getState().frameUnconfirmed).toBe(false);
    } finally {
      delete proto.requestVideoFrameCallback;
      delete proto.cancelVideoFrameCallback;
      vi.useRealTimers();
    }
  });
});

// The frame flags clear as soon as the picture on screen is the requested
// frame, so "The video could not show frame 191" never stays up with frame 191
// on screen.
describe('VideoPlayer and the frame it is showing', () => {
  function playerShowing(wrong: (frame: number) => number) {
    const callbacks: ((n: number, m: { mediaTime: number }) => void)[] = [];
    const proto = HTMLVideoElement.prototype as unknown as Record<string, unknown>;
    proto.requestVideoFrameCallback = (cb: (n: number, m: { mediaTime: number }) => void) =>
      callbacks.push(cb);
    proto.cancelVideoFrameCallback = () => {};
    const { container } = render(<VideoPlayer hlsUrl="/api/media/d1/hls/master.m3u8" />);
    const video = container.querySelector('video') as HTMLVideoElement;
    let time = 0;
    const seekTimes: number[] = [];
    Object.defineProperty(video, 'readyState', { configurable: true, get: () => 4 });
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => time,
      set: (t: number) => {
        time = t;
        seekTimes.push(t);
        setTimeout(() => {
          const frame = wrong(Math.floor(t * 30 + 1e-6));
          for (const cb of callbacks.splice(0)) cb(0, { mediaTime: frame / 30 });
          video.dispatchEvent(new Event('seeked'));
        }, 5);
      },
    });
    const present = (frame: number) => {
      for (const cb of callbacks.splice(0)) cb(0, { mediaTime: frame / 30 });
    };
    const cleanup = () => {
      delete proto.requestVideoFrameCallback;
      delete proto.cancelVideoFrameCallback;
    };
    return { present, cleanup, seeks: () => seekTimes };
  }

  // With keys kept pressed, a late report of the frame can arrive while its
  // correction is on the neighbouring frame. The correction must finish:
  // stopping there would leave the picture one frame away from the counter,
  // with new shapes going on the counter's frame.
  it('finishes a correction when a late report of the frame comes meanwhile', async () => {
    vi.useFakeTimers();
    let jumps = 0;
    const { present, cleanup, seeks } = playerShowing((f) => (jumps++ === 0 ? f + 1 : f));
    try {
      act(() => usePlaybackStore.setState({ currentFrame: 100 }));
      // The first check shows 101, so the correction goes to 99.
      await act(() => vi.advanceTimersByTimeAsync(6));
      expect(usePlaybackStore.getState().frameUnconfirmed).toBe(true);
      expect(seeks()).toEqual([100.5 / 30, 99.5 / 30]);
      act(() => present(100));
      // Nothing is released while the correction is on its way back.
      expect(usePlaybackStore.getState().frameUnconfirmed).toBe(true);
      expect(usePlaybackStore.getState().isSeeking).toBe(true);
      await act(() => vi.advanceTimersByTimeAsync(400));
      expect(seeks().at(-1)).toBeCloseTo(100.5 / 30, 6);
      expect(usePlaybackStore.getState()).toMatchObject({
        currentFrame: 100,
        frameStuck: false,
        frameUnconfirmed: false,
        isSeeking: false,
      });
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('releases a stuck frame as soon as the picture on screen is that frame', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { present, cleanup } = playerShowing((f) => (f === 191 ? 192 : f));
    try {
      act(() => usePlaybackStore.setState({ currentFrame: 191 }));
      await act(() => vi.advanceTimersByTimeAsync(300));
      expect(usePlaybackStore.getState().frameStuck).toBe(true);
      expect(usePlaybackStore.getState().pictureShown).toBe(false);
      // The browser presents 191 after all.
      act(() => present(191));
      expect(usePlaybackStore.getState()).toMatchObject({
        frameStuck: false,
        frameUnconfirmed: false,
        isSeeking: false,
        pictureShown: true,
      });
      // The retry that would have shown 192 again is cancelled.
      await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(usePlaybackStore.getState().frameStuck).toBe(false);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  // The page waits for pictureShown before allowing drawing, so that no shape
  // is drawn before the first picture is on screen.
  it('sets pictureShown once the requested frame is shown on a new stream', async () => {
    vi.useFakeTimers();
    usePlaybackStore.setState({ pictureShown: true });
    const { cleanup } = playerShowing((f) => f);
    try {
      expect(usePlaybackStore.getState().pictureShown).toBe(false);
      act(() => usePlaybackStore.setState({ currentFrame: 10 }));
      await act(() => vi.advanceTimersByTimeAsync(300));
      expect(usePlaybackStore.getState().pictureShown).toBe(true);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });
});

/**
 * When no picture is ever reported (a dataset with no video, or a browser that
 * reports no picture for a paused video), the seek must still be released,
 * otherwise the editor would show "Loading frame 0" forever. An unknown
 * picture is not a wrong one.
 */
describe('VideoPlayer with no picture reported', () => {
  function playerWith(opts: { readyState: number; time?: number; seeks?: boolean }) {
    const proto = HTMLVideoElement.prototype as unknown as Record<string, unknown>;
    // The browser offers requestVideoFrameCallback, but it never calls back.
    proto.requestVideoFrameCallback = () => 1;
    proto.cancelVideoFrameCallback = () => {};
    const { container } = render(<VideoPlayer hlsUrl="/api/media/d1/hls/master.m3u8" />);
    const video = container.querySelector('video') as HTMLVideoElement;
    let time = opts.time ?? 0;
    let readyState = opts.readyState;
    Object.defineProperty(video, 'readyState', { configurable: true, get: () => readyState });
    Object.defineProperty(video, 'currentTime', {
      configurable: true,
      get: () => time,
      set: (t: number) => {
        time = t;
        if (opts.seeks === false || readyState === 0) return;
        setTimeout(() => video.dispatchEvent(new Event('seeked')), 5);
      },
    });
    return {
      video,
      load: () => {
        readyState = 4;
        video.dispatchEvent(new Event('loadeddata'));
      },
      restore: () => {
        delete proto.requestVideoFrameCallback;
        delete proto.cancelVideoFrameCallback;
      },
    };
  }

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('blocks nothing on a sample whose video has not loaded (or does not exist)', async () => {
    const p = playerWith({ readyState: 0 });
    try {
      await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(usePlaybackStore.getState().isSeeking).toBe(false);
      // A step on it blocks nothing either: there is no picture to wait for.
      act(() => usePlaybackStore.setState({ currentFrame: 5 }));
      await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(usePlaybackStore.getState().isSeeking).toBe(false);
      expect(usePlaybackStore.getState().frameUnconfirmed).toBe(false);
    } finally {
      p.restore();
    }
  });

  it('releases the seek once loaded on frame 0 when no picture is ever reported', async () => {
    const p = playerWith({ readyState: 0 });
    try {
      act(() => p.load());
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(usePlaybackStore.getState().isSeeking).toBe(false);
      expect(usePlaybackStore.getState().frameUnconfirmed).toBe(false);
    } finally {
      p.restore();
    }
  });

  it('opens on a frame already presented without blocking anything', async () => {
    usePlaybackStore.setState({ currentFrame: 120 });
    const p = playerWith({ readyState: 4, time: 120.5 / 30 });
    try {
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(usePlaybackStore.getState().isSeeking).toBe(false);
    } finally {
      p.restore();
    }
  });

  it('releases a step judged by the element when no picture is reported', async () => {
    const p = playerWith({ readyState: 4 });
    try {
      act(() => usePlaybackStore.setState({ currentFrame: 7 }));
      expect(usePlaybackStore.getState().isSeeking).toBe(true);
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(usePlaybackStore.getState().isSeeking).toBe(false);
      expect(usePlaybackStore.getState().frameUnconfirmed).toBe(false);
    } finally {
      p.restore();
    }
  });

  it('releases the seek when the seeked event is missed but seeking has ended', async () => {
    const p = playerWith({ readyState: 4, seeks: false });
    try {
      act(() => usePlaybackStore.setState({ currentFrame: 9 }));
      await act(() => vi.advanceTimersByTimeAsync(3000));
      expect(usePlaybackStore.getState().isSeeking).toBe(false);
    } finally {
      p.restore();
    }
  });
});

// A sample at a reduced frame rate plays in real time: each kept frame stays on
// screen for as long as it stands for in the video, up to the next kept frame.
describe('VideoPlayer on a sample at a reduced frame rate', () => {
  const proto = HTMLVideoElement.prototype as unknown as Record<string, unknown>;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
    usePlaybackStore.setState({
      totalFrames: 120,
      keyframes: [0, 30, 60, 90],
      keptOnly: true,
      playbackSpeed: 1,
    } as never);
  });
  afterEach(() => {
    vi.useRealTimers();
    delete proto.requestVideoFrameCallback;
  });
  const frame = () => usePlaybackStore.getState().currentFrame;
  const wait = (ms: number) =>
    act(() => {
      vi.advanceTimersByTime(ms);
    });

  it('shows each kept frame for its time: one a second at 1 fps of a 30 fps video', () => {
    renderPlayer();
    act(() => usePlaybackStore.setState({ isPlaying: true }));
    wait(950);
    expect(frame()).toBe(0);
    wait(100);
    expect(frame()).toBe(30);
    wait(1000);
    expect(frame()).toBe(60);
    wait(1000);
    expect(frame()).toBe(90);
    // The last kept frame stands for the video up to its end (frame 119, 4 s).
    wait(850);
    expect(usePlaybackStore.getState().isPlaying).toBe(true);
    wait(150);
    expect(usePlaybackStore.getState().isPlaying).toBe(false);
    expect(frame()).toBe(90);
  });

  it('goes slower or faster with the speed', () => {
    usePlaybackStore.setState({ playbackSpeed: 0.5 } as never);
    renderPlayer();
    act(() => usePlaybackStore.setState({ isPlaying: true }));
    wait(1950);
    expect(frame()).toBe(0);
    wait(100);
    expect(frame()).toBe(30);
    act(() => usePlaybackStore.setState({ playbackSpeed: 2 } as never));
    // At 2x, the next second of video takes half a second.
    wait(450);
    expect(frame()).toBe(30);
    wait(100);
    expect(frame()).toBe(60);
  });

  it('goes on from where it was paused, not from the start of the frame', () => {
    renderPlayer();
    act(() => usePlaybackStore.setState({ isPlaying: true }));
    wait(1500);
    expect(frame()).toBe(30);
    act(() => usePlaybackStore.setState({ isPlaying: false }));
    wait(5000);
    act(() => usePlaybackStore.setState({ isPlaying: true }));
    // 1.5 s was reached: frame 60 is due half a second later.
    wait(450);
    expect(frame()).toBe(30);
    wait(100);
    expect(frame()).toBe(60);
  });

  it('starts from the frame itself on another sample, though the frame is the same', () => {
    renderPlayer();
    act(() => usePlaybackStore.setState({ isPlaying: true }));
    wait(1500);
    act(() => usePlaybackStore.setState({ isPlaying: false }));
    // Another sample, also on frame 30.
    act(() => usePlaybackStore.setState({ keyframes: [0, 30, 60, 90] }));
    act(() => usePlaybackStore.setState({ isPlaying: true }));
    wait(950);
    expect(frame()).toBe(30);
    wait(100);
    expect(frame()).toBe(60);
  });

  it('goes on from a frame chosen while it plays', () => {
    renderPlayer();
    act(() => usePlaybackStore.setState({ isPlaying: true }));
    wait(200);
    act(() => usePlaybackStore.setState({ currentFrame: 60 }));
    wait(950);
    expect(frame()).toBe(60);
    wait(100);
    expect(frame()).toBe(90);
  });

  it('waits up to 2 seconds for a picture, then shows the frame due', () => {
    const shown: ((n: number, m: { mediaTime: number }) => void)[] = [];
    proto.requestVideoFrameCallback = (cb: (n: number, m: { mediaTime: number }) => void) =>
      shown.push(cb);
    usePlaybackStore.setState({ keyframes: [0, 15, 30, 45, 60, 75, 90, 105] } as never);
    renderPlayer();
    act(() => usePlaybackStore.setState({ isPlaying: true }));
    wait(520);
    expect(frame()).toBe(15);
    // Its picture is not on screen: frame 30, due at 1 s, waits for it.
    wait(600);
    expect(frame()).toBe(15);
    act(() => shown.splice(0).forEach((cb) => cb(0, { mediaTime: 15.5 / 30 })));
    wait(20);
    expect(frame()).toBe(30);
    // A picture that never comes is waited for 2 seconds; then the frame due
    // at that time is shown, the time having gone on meanwhile.
    wait(2000);
    expect(frame()).toBe(90);
  });
});

// A video whose frame rate was reduced at upload (10 fps of a 30 fps source)
// plays as a video, in real time.
describe('VideoPlayer on a video reduced at upload', () => {
  it('plays the video, not frame after frame', () => {
    usePlaybackStore.setState({ fps: 10, totalFrames: 50, keptOnly: false } as never);
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    renderPlayer();
    play.mockClear();
    act(() => usePlaybackStore.setState({ isPlaying: true }));
    expect(play).toHaveBeenCalledTimes(1);
    usePlaybackStore.setState({ fps: 30 } as never);
  });
});
