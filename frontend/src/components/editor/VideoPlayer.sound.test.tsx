import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import { render, act, waitFor } from '@testing-library/react';
import { usePlaybackStore } from '../../stores/editor';

// Tests have no stream: hls.js reports itself unsupported.
vi.mock('hls.js', () => ({
  default: class {
    static isSupported() {
      return false;
    }
    static Events = {};
    static ErrorTypes = {};
  },
}));

const fetchVideoSound = vi.fn();
vi.mock('../../api/media', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/media')>()),
  fetchVideoSound: (id: string, signal?: AbortSignal) => fetchVideoSound(id, signal),
}));

import VideoPlayer from './VideoPlayer';

/** Each media element's playhead, state, speed and length, set by the test
 *  (jsdom's media elements play nothing). */
interface MediaState {
  time: number;
  paused: boolean;
  seeking: boolean;
  rate: number;
  duration: number;
}
const states = new WeakMap<HTMLMediaElement, MediaState>();
function state(el: HTMLMediaElement): MediaState {
  let s = states.get(el);
  if (!s) {
    s = { time: 0, paused: true, seeking: false, rate: 1, duration: NaN };
    states.set(el, s);
  }
  return s;
}

/** play() of every media element, watched. */
let playSpy: MockInstance<() => Promise<void>>;

/** The object URLs let go of. */
const revoke = vi.fn();

const PROPS = ['currentTime', 'paused', 'seeking', 'playbackRate', 'duration'] as const;
const saved = new Map<string, PropertyDescriptor | undefined>();

beforeEach(() => {
  const proto = HTMLMediaElement.prototype;
  for (const p of PROPS) saved.set(p, Object.getOwnPropertyDescriptor(proto, p));
  const field = {
    currentTime: 'time',
    paused: 'paused',
    seeking: 'seeking',
    playbackRate: 'rate',
    duration: 'duration',
  } as const;
  for (const p of PROPS) {
    Object.defineProperty(proto, p, {
      configurable: true,
      get(this: HTMLMediaElement) {
        return state(this)[field[p]];
      },
      set(this: HTMLMediaElement, v: never) {
        (state(this) as unknown as Record<string, unknown>)[field[p]] = v;
      },
    });
  }
  playSpy = vi.spyOn(proto, 'play').mockImplementation(function (this: HTMLMediaElement) {
    state(this).paused = false;
    return Promise.resolve();
  });
  vi.spyOn(proto, 'pause').mockImplementation(function (this: HTMLMediaElement) {
    state(this).paused = true;
  });
  vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
  // jsdom has no object URLs.
  URL.createObjectURL = vi.fn(() => 'blob:the-sound');
  URL.revokeObjectURL = revoke;
  revoke.mockClear();
  fetchVideoSound.mockReset().mockResolvedValue(new Blob(['m4a'], { type: 'audio/mp4' }));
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
    keyframes: null,
    keptOnly: false,
    clips: null,
    playbackSpeed: 1,
    soundAvailable: false,
    soundMuted: false,
    soundVolume: 1,
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const p of PROPS) {
    const d = saved.get(p);
    if (d) Object.defineProperty(HTMLMediaElement.prototype, p, d);
    else delete (HTMLMediaElement.prototype as unknown as Record<string, unknown>)[p];
  }
});

async function renderWithSound(soundDatasetId: string | null = 'd1') {
  const view = render(
    <VideoPlayer hlsUrl="/api/media/d1/hls/master.m3u8" soundDatasetId={soundDatasetId} />,
  );
  const video = view.container.querySelector('video') as HTMLVideoElement;
  const audio = () => view.container.querySelector('audio');
  if (soundDatasetId) await waitFor(() => expect(audio()).not.toBeNull());
  // The sound follows the pictures from an effect run after the audio element
  // appears: let it run before the test moves the pictures.
  await act(async () => {});
  return { ...view, video, audio: audio() as HTMLAudioElement };
}

/** The pictures start playing at `time` seconds, as the browser reports it. */
function playing(video: HTMLVideoElement, time: number) {
  state(video).time = time;
  state(video).paused = false;
  act(() => {
    video.dispatchEvent(new Event('playing'));
  });
}

describe('the sound of a video in the editor', () => {
  it('is fetched once and plays with the pictures, from where they are', async () => {
    const { video, audio } = await renderWithSound();
    expect(fetchVideoSound).toHaveBeenCalledTimes(1);
    expect(fetchVideoSound.mock.calls[0]?.[0]).toBe('d1');
    expect(audio.getAttribute('src')).toBe('blob:the-sound');
    expect(usePlaybackStore.getState().soundAvailable).toBe(true);
    expect(state(audio).paused).toBe(true);

    playing(video, 2.5);
    expect(state(audio).paused).toBe(false);
    expect(state(audio).time).toBe(2.5);

    state(video).paused = true;
    act(() => {
      video.dispatchEvent(new Event('pause'));
    });
    expect(state(audio).paused).toBe(true);
  });

  it('stops while the pictures wait for data, and starts again with them', async () => {
    const { video, audio } = await renderWithSound();
    playing(video, 1);
    act(() => {
      video.dispatchEvent(new Event('waiting'));
    });
    expect(state(audio).paused).toBe(true);
    playing(video, 1.2);
    expect(state(audio).paused).toBe(false);
    expect(state(audio).time).toBe(1.2);
  });

  it('moves with the pictures, and plays on only if they do', async () => {
    const { video, audio } = await renderWithSound();
    // A frame step while paused: the sound moves there and stays silent.
    state(video).seeking = true;
    act(() => {
      video.dispatchEvent(new Event('seeking'));
    });
    state(video).seeking = false;
    state(video).time = 5;
    act(() => {
      video.dispatchEvent(new Event('seeked'));
    });
    expect(state(audio).time).toBe(5);
    expect(state(audio).paused).toBe(true);

    // A jump while playing (the next clip of a sample of clips).
    playing(video, 6);
    state(video).seeking = true;
    act(() => {
      video.dispatchEvent(new Event('seeking'));
    });
    expect(state(audio).paused).toBe(true);
    state(video).seeking = false;
    state(video).time = 12;
    act(() => {
      video.dispatchEvent(new Event('seeked'));
    });
    expect(state(audio).time).toBe(12);
    expect(state(audio).paused).toBe(false);
  });

  it('plays at the speed of the pictures', async () => {
    const { video, audio } = await renderWithSound();
    state(video).rate = 2;
    act(() => {
      video.dispatchEvent(new Event('ratechange'));
    });
    expect(state(audio).rate).toBe(2);
  });

  it('catches up by playing a little faster or slower, and jumps when far off', async () => {
    const { video, audio } = await renderWithSound();
    playing(video, 10);
    const tick = (v: number, a: number) => {
      state(video).time = v;
      state(audio).time = a;
      act(() => {
        video.dispatchEvent(new Event('timeupdate'));
      });
    };
    // Close enough: the speed of the pictures, and no move.
    tick(10.5, 10.49);
    expect(state(audio).rate).toBe(1);
    expect(state(audio).time).toBe(10.49);
    // 40 ms behind: 6% faster, no move (a move is a break in the sound).
    tick(11, 10.96);
    expect(state(audio).rate).toBeCloseTo(1.06);
    expect(state(audio).time).toBe(10.96);
    // 30 ms ahead: 4.5% slower.
    tick(11.5, 11.53);
    expect(state(audio).rate).toBeCloseTo(0.955);
    // 200 ms behind: 10% faster at most.
    tick(11.7, 11.5);
    expect(state(audio).rate).toBeCloseTo(1.1);
    expect(state(audio).time).toBe(11.5);
    // Back in step: the pictures' speed again.
    tick(12, 12.01);
    expect(state(audio).rate).toBe(1);
    // At 2x the nudge is on top of the pictures' speed.
    state(video).rate = 2;
    tick(12.5, 12.46);
    expect(state(audio).rate).toBeCloseTo(2.12);
    // Far off: a jump to the pictures.
    state(video).rate = 1;
    tick(13, 12.6);
    expect(state(audio).time).toBe(13);
    expect(state(audio).rate).toBe(1);
  });

  it('does not start again past its end', async () => {
    const { video, audio } = await renderWithSound();
    state(audio).duration = 4;
    playing(video, 4.5);
    expect(state(audio).paused).toBe(true);
  });

  it('follows the mute and volume chosen', async () => {
    const { audio } = await renderWithSound();
    expect(audio.muted).toBe(false);
    act(() => usePlaybackStore.getState().setSoundVolume(0.4));
    expect(audio.volume).toBeCloseTo(0.4);
    act(() => usePlaybackStore.getState().setSoundMuted(true));
    expect(audio.muted).toBe(true);
  });

  it('plays on a sample at a reduced frame rate, on the time of its playback', async () => {
    usePlaybackStore.setState({ keptOnly: true, keyframes: [0, 30, 60, 90, 120] } as never);
    const { audio } = await renderWithSound();
    state(audio).duration = 20;
    expect(usePlaybackStore.getState().soundAvailable).toBe(true);
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    });
    try {
      const wait = (ms: number) =>
        act(() => {
          vi.advanceTimersByTime(ms);
        });
      act(() => usePlaybackStore.setState({ isPlaying: true }));
      wait(20);
      expect(state(audio).paused).toBe(false);
      expect(state(audio).time).toBeCloseTo(0, 1);
      expect(state(audio).rate).toBe(1);
      // jsdom plays nothing: the sound stands still while the time goes on,
      // so it is moved to the time once it is more than 0.25 s away.
      wait(1000);
      expect(state(audio).time).toBeGreaterThan(0.75);
      expect(usePlaybackStore.getState().currentFrame).toBe(30);
      // A little behind: it plays slightly faster to catch up. The sound is
      // checked every 250 ms; it is set 0.1 s behind the time of the next
      // check, at 1.25 s.
      state(audio).time = 1.15;
      wait(250);
      expect(state(audio).rate).toBeGreaterThan(1);
      expect(state(audio).rate).toBeLessThanOrEqual(1.1);
      // At 2x, it plays at 2x.
      act(() => usePlaybackStore.setState({ playbackSpeed: 2 } as never));
      wait(250);
      expect(state(audio).rate).toBeGreaterThan(1.8);
      act(() => usePlaybackStore.setState({ isPlaying: false }));
      expect(state(audio).paused).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is not fetched for a video without sound', async () => {
    const { container } = await renderWithSound(null);
    expect(fetchVideoSound).not.toHaveBeenCalled();
    expect(container.querySelector('audio')).toBeNull();
    expect(usePlaybackStore.getState().soundAvailable).toBe(false);
  });

  it('leaves the pictures alone when the sound cannot be fetched', async () => {
    fetchVideoSound.mockRejectedValue(new Error('404'));
    const view = render(<VideoPlayer hlsUrl="/api/media/d1/hls/master.m3u8" soundDatasetId="d1" />);
    await waitFor(() => expect(fetchVideoSound).toHaveBeenCalled());
    await act(async () => {});
    expect(view.container.querySelector('audio')).toBeNull();
    expect(usePlaybackStore.getState().soundAvailable).toBe(false);
  });

  it('is started and stopped at once by the first key or click, for Safari', async () => {
    const { audio } = await renderWithSound();
    playSpy.mockClear();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
    });
    expect(playSpy.mock.contexts).toEqual([audio]);
    expect(state(audio).paused).toBe(true);
    // Only the first time.
    act(() => {
      window.dispatchEvent(new Event('pointerdown'));
    });
    expect(playSpy).toHaveBeenCalledTimes(1);
  });

  it('joins pictures already playing at the first key or click', async () => {
    const { video, audio } = await renderWithSound();
    playing(video, 4);
    // Refused by the browser at that point (Safari).
    state(audio).paused = true;
    state(audio).time = 0;
    state(video).time = 5;
    act(() => {
      window.dispatchEvent(new Event('pointerdown'));
    });
    expect(state(audio).paused).toBe(false);
    expect(state(audio).time).toBe(5);
  });

  it('lets go of the sound when the editor closes', async () => {
    const { unmount } = await renderWithSound();
    const signal = fetchVideoSound.mock.calls[0]?.[1] as AbortSignal;
    unmount();
    expect(revoke).toHaveBeenCalledWith('blob:the-sound');
    expect(signal.aborted).toBe(true);
    expect(usePlaybackStore.getState().soundAvailable).toBe(false);
  });
});
