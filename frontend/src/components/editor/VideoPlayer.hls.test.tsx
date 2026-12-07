import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, waitFor, act } from '@testing-library/react';
import { useAuthStore } from '../../stores/authStore';
import { usePlaybackStore } from '../../stores/editor';

// A stand-in for hls.js that records the config and calls the player makes.
const { made, refreshAccessToken, currentAccessToken } = vi.hoisted(() => ({
  made: [] as {
    config: {
      xhrSetup: (xhr: XMLHttpRequest, url: string) => Promise<void> | void;
      autoStartLoad?: boolean;
    };
    handlers: Record<string, (event: string, data: unknown) => void>;
    stopLoad: ReturnType<typeof vi.fn>;
    startLoad: ReturnType<typeof vi.fn>;
    trigger: ReturnType<typeof vi.fn>;
    loadSource: ReturnType<typeof vi.fn>;
  }[],
  refreshAccessToken: vi.fn(),
  currentAccessToken: vi.fn(),
}));
vi.mock('hls.js', () => ({
  default: class {
    static isSupported() {
      return true;
    }
    static Events = {
      MANIFEST_PARSED: 'manifest',
      ERROR: 'error',
      BUFFER_FLUSHING: 'flushing',
      BUFFER_FLUSHED: 'flushed',
    };
    static ErrorTypes = { NETWORK_ERROR: 'network', MEDIA_ERROR: 'media' };
    static ErrorDetails = {
      MANIFEST_LOAD_ERROR: 'manifestLoadError',
      MANIFEST_LOAD_TIMEOUT: 'manifestLoadTimeOut',
    };
    config: unknown;
    handlers: Record<string, (event: string, data: unknown) => void> = {};
    stopLoad = vi.fn();
    startLoad = vi.fn();
    // A flush is reported done a moment later.
    trigger = vi.fn((event: string) => {
      if (event === 'flushing') {
        setTimeout(() => this.handlers.flushed?.('flushed', {}), 5);
      }
    });
    levels = [];
    constructor(config: unknown) {
      this.config = config;
      made.push(this as never);
    }
    loadSource = vi.fn();
    attachMedia() {}
    destroy() {}
    on(event: string, handler: (event: string, data: unknown) => void) {
      this.handlers[event] = handler;
    }
    off(event: string) {
      delete this.handlers[event];
    }
  },
}));
vi.mock('../../api/refreshAuth', () => ({
  refreshAccessToken: () => refreshAccessToken(),
  currentAccessToken: (margin?: number) => currentAccessToken(margin),
}));

import VideoPlayer from './VideoPlayer';
import { authorizeHlsRequest } from '../../lib/hls';

/** A token whose `exp` is this many seconds away. */
function tokenExpiringIn(seconds: number) {
  const payload = btoa(JSON.stringify({ sub: 'u1', exp: Math.floor(Date.now() / 1000) + seconds }));
  return `h.${payload.replace(/=+$/, '')}.s`;
}

function fakeXhr() {
  const headers: Record<string, string> = {};
  const xhr = {
    readyState: 0,
    open: vi.fn(() => {
      xhr.readyState = 1;
    }),
    setRequestHeader: vi.fn((k: string, v: string) => {
      if (xhr.readyState === 0) throw new Error('InvalidStateError');
      headers[k] = v;
    }),
  };
  return { xhr: xhr as unknown as XMLHttpRequest, headers, open: xhr.open };
}

beforeEach(() => {
  made.length = 0;
  refreshAccessToken.mockReset();
  currentAccessToken.mockReset();
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  usePlaybackStore.setState({
    fps: 30,
    currentFrame: 0,
    isPlaying: false,
    isSeeking: false,
    frameUnconfirmed: false,
    frameStuck: false,
  } as never);
});

/**
 * After about fifteen idle minutes the access token expires. hls.js would
 * retry each segment six times with the expired token, leaving the picture on
 * the old frame for over thirty seconds while the counter shows the new one.
 */
describe('VideoPlayer and an expiring token', () => {
  it('sends each load with the token renewed half a minute before it expires', async () => {
    currentAccessToken.mockResolvedValue('fresh-token');
    render(<VideoPlayer hlsUrl="/api/media/d1/hls/master.m3u8" />);
    expect(made[0]!.config.xhrSetup).toBe(authorizeHlsRequest);
    const { xhr, headers, open } = fakeXhr();
    await made[0]!.config.xhrSetup(xhr, '/api/media/d1/hls/720p/seg1.ts');
    expect(currentAccessToken).toHaveBeenCalledWith(30);
    expect(open).toHaveBeenCalledWith('GET', '/api/media/d1/hls/720p/seg1.ts', true);
    expect(headers.Authorization).toBe('Bearer fresh-token');
  });

  it('refreshes on the first 401, not only a fatal one, and loads again at once', async () => {
    useAuthStore.setState({ accessToken: tokenExpiringIn(600) });
    refreshAccessToken.mockResolvedValue('fresh-token');
    render(<VideoPlayer hlsUrl="/api/media/d1/hls/master.m3u8" />);
    const hls = made[0]!;
    const refused = { type: 'network', fatal: false, response: { code: 401 } };
    hls.handlers.error!('error', refused);
    // A second refusal while the refresh runs asks for no second refresh.
    hls.handlers.error!('error', refused);
    await waitFor(() => expect(hls.startLoad).toHaveBeenCalled());
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(hls.stopLoad).toHaveBeenCalled();
  });

  it('ends the session when the refresh is refused', async () => {
    useAuthStore.setState({ status: 'authenticated', accessToken: tokenExpiringIn(600) });
    const endSession = vi.spyOn(useAuthStore.getState(), 'endSession');
    refreshAccessToken.mockResolvedValue(null);
    render(<VideoPlayer hlsUrl="/api/media/d1/hls/master.m3u8" />);
    made[0]!.handlers.error!('error', { type: 'network', fatal: false, response: { code: 401 } });
    await waitFor(() => expect(endSession).toHaveBeenCalled());
    expect(made[0]!.startLoad).not.toHaveBeenCalled();
  });
});

/**
 * A sample reopened in the middle of the video. If hls.js started loading
 * before the editor restored the frame, it would load the first segment, then
 * the frame's segment, then the ones in between, each appended after the
 * segment it precedes, and about a second of frames after each could never be
 * shown.
 */
describe('VideoPlayer loading from the frame left on', () => {
  it('starts loading only once the manifest is parsed, from the restored frame', () => {
    render(<VideoPlayer hlsUrl="/api/media/d1/hls/master.m3u8" />);
    const hls = made[0]!;
    expect(hls.config.autoStartLoad).toBe(false);
    // The editor has restored the frame by the time the manifest is parsed.
    usePlaybackStore.setState({ currentFrame: 751, fps: 59.94 } as never);
    hls.handlers.manifest!('manifest', {});
    expect(hls.startLoad).toHaveBeenCalledWith(751.5 / 59.94);
  });

  // Here the picture stays on the frame before the lost second, whatever seek
  // is tried, until the buffer is flushed and loaded again.
  it('flushes the buffer before a frame that will not show, and seeks again', async () => {
    vi.useFakeTimers();
    const { container } = render(<VideoPlayer hlsUrl="/api/media/d1/hls/master.m3u8" />);
    const hls = made[0]!;
    const video = container.querySelector('video') as Omit<
      HTMLVideoElement,
      'requestVideoFrameCallback'
    > & {
      requestVideoFrameCallback: (cb: (n: number, m: { mediaTime: number }) => void) => number;
    };
    let time = 0;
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
          // Until the buffer is loaded again, frames 240-269 show 239.
          const flushed = hls.trigger.mock.calls.length > 0;
          if (!flushed && frame >= 240 && frame < 270) frame = 239;
          for (const cb of callbacks.splice(0)) cb(0, { mediaTime: frame / 30 });
          video.dispatchEvent(new Event('seeked'));
        }, 5);
      },
    });
    act(() => usePlaybackStore.setState({ currentFrame: 250 }));
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(hls.trigger).toHaveBeenCalledTimes(1);
    const [event, data] = hls.trigger.mock.calls[0] as [string, Record<string, number | string>];
    expect(event).toBe('flushing');
    expect(data).toEqual({
      startOffset: 250 / 30 - 4,
      endOffset: Number.POSITIVE_INFINITY,
      type: 'video',
    });
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(usePlaybackStore.getState().frameStuck).toBe(false);
    expect(usePlaybackStore.getState().frameUnconfirmed).toBe(false);
    expect(usePlaybackStore.getState().isSeeking).toBe(false);
    vi.useRealTimers();
  });

  // After a flush, the same wrong picture can come back with no new picture
  // reported. It must not be taken as correct, and "could not show" must not be
  // reported while the segments are still loading again.
  it('accepts no frame after a flush until it is seen, and shows no error meanwhile', async () => {
    vi.useFakeTimers();
    const callbacks: ((n: number, m: { mediaTime: number }) => void)[] = [];
    const proto = HTMLVideoElement.prototype as unknown as Record<string, unknown>;
    proto.requestVideoFrameCallback = (cb: (n: number, m: { mediaTime: number }) => void) =>
      callbacks.push(cb);
    proto.cancelVideoFrameCallback = () => {};
    try {
      const { container } = render(<VideoPlayer hlsUrl="/api/media/d1/hls/master.m3u8" />);
      const hls = made[0]!;
      const video = container.querySelector('video') as HTMLVideoElement;
      let time = 0;
      let seeksSinceFlush = 0;
      let onScreen = 0;
      const present = (frame: number) => {
        onScreen = frame;
        for (const cb of callbacks.splice(0)) cb(0, { mediaTime: frame / 30 });
      };
      // Loaded: a picture can be shown, so seeks are checked.
      Object.defineProperty(video, 'readyState', { configurable: true, get: () => 4 });
      Object.defineProperty(video, 'currentTime', {
        configurable: true,
        get: () => time,
        set: (t: number) => {
          time = t;
          setTimeout(() => {
            const frame = Math.floor(t * 30 + 1e-6);
            const flushed = hls.trigger.mock.calls.length > 0;
            if (flushed) seeksSinceFlush += 1;
            if (!flushed && frame >= 240 && frame < 270) present(239);
            // Just after the flush the same wrong picture is back, with no
            // new picture reported; the next check shows the frame.
            else if (flushed && seeksSinceFlush === 1) {
              /* nothing presented: the picture there stays */
            } else present(frame);
            video.dispatchEvent(new Event('seeked'));
          }, 5);
        },
      });
      // Whenever the frame is neither seeking nor unconfirmed, the picture
      // must match the counter, and "could not show" must never be reported
      // while the buffer is being repaired.
      const wrongWhileFree: number[] = [];
      let saidStuck = false;
      // Watch from the move on (its seek starts as it renders).
      act(() => usePlaybackStore.setState({ currentFrame: 250 }));
      expect(usePlaybackStore.getState().isSeeking).toBe(true);
      const stop = usePlaybackStore.subscribe((state) => {
        if (state.frameStuck) saidStuck = true;
        if (!state.isSeeking && !state.frameUnconfirmed && onScreen !== state.currentFrame) {
          wrongWhileFree.push(onScreen);
        }
      });
      await act(() => vi.advanceTimersByTimeAsync(2000));
      stop();
      expect(hls.trigger).toHaveBeenCalledTimes(1);
      expect(wrongWhileFree).toEqual([]);
      expect(saidStuck).toBe(false);
      expect(onScreen).toBe(250);
      expect(usePlaybackStore.getState().isSeeking).toBe(false);
    } finally {
      delete proto.requestVideoFrameCallback;
      delete proto.cancelVideoFrameCallback;
      vi.useRealTimers();
    }
  });
});

// When the editor opens while the stream is still being made, the playlist
// returns 404 and must be requested again.
describe('VideoPlayer and a playlist not there yet', () => {
  it('asks for it again a few times, further apart each time', async () => {
    vi.useFakeTimers();
    try {
      render(<VideoPlayer hlsUrl="/api/media/d1/hls/master.m3u8" />);
      const hls = made[0]!;
      const fail = () =>
        hls.handlers.error!('error', {
          type: 'network',
          fatal: true,
          details: 'manifestLoadError',
          response: { code: 404 },
        });
      const before = hls.loadSource.mock.calls.length;
      for (let i = 0; i < 7; i++) {
        fail();
        await act(() => vi.advanceTimersByTimeAsync(31_000));
      }
      // Five more tries, then it stops.
      expect(hls.loadSource.mock.calls.length - before).toBe(5);
      expect(hls.loadSource).toHaveBeenLastCalledWith('/api/media/d1/hls/master.m3u8');
    } finally {
      vi.useRealTimers();
    }
  });

  // Otherwise a video uploaded in the meantime would appear on a page still
  // showing "Frame 0 / 0" with drawing allowed.
  it('does not ask again on a dataset with no stream to expect', async () => {
    vi.useFakeTimers();
    try {
      render(<VideoPlayer hlsUrl="/api/media/d1/hls/master.m3u8" streamExpected={false} />);
      const hls = made[0]!;
      const before = hls.loadSource.mock.calls.length;
      hls.handlers.error!('error', {
        type: 'network',
        fatal: true,
        details: 'manifestLoadError',
        response: { code: 404 },
      });
      await act(() => vi.advanceTimersByTimeAsync(61_000));
      expect(hls.loadSource.mock.calls.length).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });
});

// A fatal error that is neither a network nor a media error cannot be
// recovered from: the player let go of hls.js but kept the dead instance and
// told nobody.
describe('VideoPlayer and an error it cannot recover from', () => {
  it('lets go of the stream and says so', () => {
    usePlaybackStore.setState({ streamFailed: false });
    const { unmount } = render(<VideoPlayer hlsUrl="/api/media/d1/hls/master.m3u8" />);
    const hls = made[0]!;
    expect(usePlaybackStore.getState().hlsInstance).toBe(hls);
    act(() => hls.handlers.error!('error', { type: 'other', fatal: true, details: 'internal' }));
    expect(usePlaybackStore.getState().hlsInstance).toBeNull();
    expect(usePlaybackStore.getState().streamFailed).toBe(true);
    // The next stream starts clean.
    unmount();
    expect(usePlaybackStore.getState().streamFailed).toBe(false);
  });
});
