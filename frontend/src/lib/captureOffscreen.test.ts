import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** A stand-in for hls.js. Each instance is recorded, and the test can raise
 *  its fatal error. */
const made = vi.hoisted(() => ({
  supported: true,
  players: [] as {
    config: { xhrSetup?: unknown };
    destroyed: boolean;
    media: HTMLVideoElement | null;
    fail: () => void;
  }[],
}));

vi.mock('hls.js', () => {
  class FakeHls {
    static Events = { MANIFEST_PARSED: 'parsed', ERROR: 'error' };
    static isSupported = () => made.supported;
    handlers = new Map<string, (e: unknown, data: unknown) => void>();
    destroyed = false;
    media: HTMLVideoElement | null = null;
    constructor(public config: { xhrSetup?: unknown }) {
      made.players.push(this);
    }
    on(event: string, fn: (e: unknown, data: unknown) => void) {
      this.handlers.set(event, fn);
    }
    loadSource() {}
    attachMedia(el: HTMLVideoElement) {
      this.media = el;
    }
    destroy() {
      this.destroyed = true;
    }
    fail() {
      this.handlers.get('error')?.('error', { fatal: true });
    }
  }
  return { default: FakeHls };
});

vi.mock('../api/datasets', () => ({ fetchDataset: vi.fn(async () => ({ id: 'ds1' })) }));

import { captureOffscreen, onScreenTimer } from './finetuneCapture';
import { authorizeHlsRequest } from './hls';

const video = { datasetId: 'ds1', datasetName: 'Clip one', fps: 25 };

describe('capturing a video off-screen', () => {
  beforeEach(() => {
    made.supported = true;
    made.players.length = 0;
  });

  it('destroys the player when the video fails to load', async () => {
    const run = captureOffscreen(video, [0], () => {});
    await vi.waitFor(() => expect(made.players).toHaveLength(1));
    made.players[0]!.fail();
    await expect(run).rejects.toThrow('Could not load Clip one');
    expect(made.players[0]!.destroyed).toBe(true);
    expect(document.querySelector('video')).toBeNull();
  });

  it('loads the stream with the session token on each request', async () => {
    const run = captureOffscreen(video, [0], () => {});
    await vi.waitFor(() => expect(made.players).toHaveLength(1));
    expect(made.players[0]!.config.xhrSetup).toBe(authorizeHlsRequest);
    made.players[0]!.fail();
    await run.catch(() => {});
  });

  // Once a page has played a video, Chrome loads the next ones even while
  // the page is hidden.
  it('plays the video for a moment once it has loaded, then pauses it', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    try {
      const run = captureOffscreen(video, [], () => {});
      await vi.waitFor(() => expect(made.players[0]?.media).toBeTruthy());
      made.players[0]!.media!.dispatchEvent(new Event('loadedmetadata'));
      await run;
      expect(play).toHaveBeenCalledTimes(1);
      expect(pause).toHaveBeenCalledTimes(1);
      expect(play.mock.invocationCallOrder[0]!).toBeLessThan(pause.mock.invocationCallOrder[0]!);
    } finally {
      play.mockRestore();
      pause.mockRestore();
    }
  });

  it('goes on with the capture when the browser refuses to play', async () => {
    const play = vi
      .spyOn(HTMLMediaElement.prototype, 'play')
      .mockRejectedValue(new DOMException('not allowed', 'NotAllowedError'));
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    try {
      const run = captureOffscreen(video, [], () => {});
      await vi.waitFor(() => expect(made.players[0]?.media).toBeTruthy());
      made.players[0]!.media!.dispatchEvent(new Event('loadedmetadata'));
      await expect(run).resolves.toBeUndefined();
      expect(made.players[0]!.destroyed).toBe(true);
    } finally {
      play.mockRestore();
      pause.mockRestore();
    }
  });

  it('names the video when it does not start loading in 30 seconds on screen', async () => {
    vi.useFakeTimers();
    try {
      const run = captureOffscreen(video, [0], () => {});
      const failed = expect(run).rejects.toThrow('Could not load Clip one in 30 seconds.');
      await vi.advanceTimersByTimeAsync(30_000);
      await failed;
      expect(made.players[0]!.destroyed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for a video that starts while the page is hidden, then goes on', async () => {
    let state: DocumentVisibilityState = 'hidden';
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => state);
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      let settled = false;
      const run = captureOffscreen(video, [], () => {}).finally(() => (settled = true));
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(settled).toBe(false);
      state = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(100);
      made.players[0]!.media!.dispatchEvent(new Event('loadedmetadata'));
      await expect(run).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
      visibility.mockRestore();
      play.mockRestore();
      pause.mockRestore();
    }
  });

  it('throws a clear error when the browser cannot load the stream with a token', async () => {
    made.supported = false;
    await expect(captureOffscreen(video, [0], () => {})).rejects.toThrow(/cannot load the video/);
    expect(made.players).toHaveLength(0);
    expect(document.querySelector('video')).toBeNull();
  });
});

describe('onScreenTimer: time while the page is hidden does not count', () => {
  let state: DocumentVisibilityState = 'visible';
  const show = (next: DocumentVisibilityState) => {
    state = next;
    document.dispatchEvent(new Event('visibilitychange'));
  };
  beforeEach(() => {
    state = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => state);
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('fires after the time on screen', () => {
    const fire = vi.fn();
    onScreenTimer(30_000, fire);
    vi.advanceTimersByTime(29_999);
    expect(fire).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fire).toHaveBeenCalledTimes(1);
  });

  it('starts counting only when a hidden page is shown', () => {
    state = 'hidden';
    const fire = vi.fn();
    onScreenTimer(30_000, fire);
    vi.advanceTimersByTime(10 * 60_000);
    expect(fire).not.toHaveBeenCalled();
    show('visible');
    vi.advanceTimersByTime(29_999);
    expect(fire).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fire).toHaveBeenCalledTimes(1);
  });

  it('adds up the stretches on screen around a hidden one', () => {
    const fire = vi.fn();
    onScreenTimer(30_000, fire);
    vi.advanceTimersByTime(20_000);
    show('hidden');
    vi.advanceTimersByTime(5 * 60_000);
    show('visible');
    vi.advanceTimersByTime(9_999);
    expect(fire).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fire).toHaveBeenCalledTimes(1);
  });

  it('never fires once cancelled, even when the page is shown again', () => {
    const fire = vi.fn();
    const cancel = onScreenTimer(30_000, fire);
    show('hidden');
    cancel();
    show('visible');
    vi.advanceTimersByTime(60_000);
    expect(fire).not.toHaveBeenCalled();
  });
});

describe('authorizeHlsRequest', () => {
  afterEach(async () => {
    const { useAuthStore } = await import('../stores/authStore');
    useAuthStore.setState({ accessToken: null });
  });

  it('opens the request and puts the session token on it', async () => {
    const { useAuthStore } = await import('../stores/authStore');
    useAuthStore.setState({ accessToken: 'tok' });
    const xhr = { readyState: 0, open: vi.fn(), setRequestHeader: vi.fn() };
    await authorizeHlsRequest(xhr as unknown as XMLHttpRequest, '/api/media/ds1/hls/master.m3u8');
    expect(xhr.open).toHaveBeenCalledWith('GET', '/api/media/ds1/hls/master.m3u8', true);
    expect(xhr.setRequestHeader).toHaveBeenCalledWith('Authorization', 'Bearer tok');
  });

  it('leaves an opened request open and sends no header without a token', async () => {
    const xhr = { readyState: 1, open: vi.fn(), setRequestHeader: vi.fn() };
    await authorizeHlsRequest(xhr as unknown as XMLHttpRequest, '/x');
    expect(xhr.open).not.toHaveBeenCalled();
    expect(xhr.setRequestHeader).not.toHaveBeenCalled();
  });
});
