import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useFrameLoading } from './useFrameLoading';
import { usePlaybackStore } from '../../stores/editor';

/** A fake video element with only the fields the hook reads. */
function video(state: { seeking: boolean; readyState: number }) {
  return state as unknown as HTMLVideoElement;
}

/**
 * The counter and the canvas move to a frame at once, but the picture changes
 * only once the video has loaded the frame. During a stalled load the old
 * picture stays on screen, and a box drawn on it would be saved on the new
 * frame.
 */
describe('useFrameLoading', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    usePlaybackStore.setState({
      currentFrame: 3000,
      isSeeking: false,
      frameUnconfirmed: false,
      videoElement: video({ seeking: false, readyState: 4 }),
    });
  });
  afterEach(() => vi.useRealTimers());

  // The picture is known to show a different frame from the counter (for example a
  // seek near the end of a video segment showed the next frame), so drawing is
  // blocked at once.
  it('reports the frame at once while the picture is known to be wrong, until corrected', () => {
    const { result } = renderHook(() => useFrameLoading());
    act(() => usePlaybackStore.setState({ isSeeking: true, frameUnconfirmed: true }));
    expect(result.current).toBe(3000);
    act(() => usePlaybackStore.setState({ isSeeking: false, frameUnconfirmed: false }));
    expect(result.current).toBeNull();
  });

  // When another frame is requested during a stall, the new frame is reported at
  // once, not after the next check.
  it('reports the frame requested now, not the one a stall began on', () => {
    usePlaybackStore.setState({ videoElement: video({ seeking: true, readyState: 1 }) });
    const { result } = renderHook(() => useFrameLoading());
    act(() => usePlaybackStore.setState({ isSeeking: true }));
    act(() => {
      vi.advanceTimersByTime(350);
    });
    expect(result.current).toBe(3000);
    act(() => usePlaybackStore.setState({ currentFrame: 3010 }));
    expect(result.current).toBe(3010);
  });

  it('reports nothing for a seek that finishes quickly', () => {
    const { result } = renderHook(() => useFrameLoading());
    act(() => usePlaybackStore.setState({ isSeeking: true }));
    act(() => {
      vi.advanceTimersByTime(100);
    });
    act(() => usePlaybackStore.setState({ isSeeking: false }));
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(result.current).toBeNull();
  });

  it('reports the frame while the video is stalled loading it, until it is shown', () => {
    const stalled = video({ seeking: true, readyState: 1 });
    usePlaybackStore.setState({ videoElement: stalled });
    const { result } = renderHook(() => useFrameLoading());
    act(() => usePlaybackStore.setState({ isSeeking: true }));
    act(() => {
      vi.advanceTimersByTime(350);
    });
    expect(result.current).toBe(3000);
    act(() => usePlaybackStore.setState({ isSeeking: false }));
    expect(result.current).toBeNull();
  });

  it('clears once the element has the frame, even if no "seeked" event arrives', () => {
    const el = { seeking: true, readyState: 1 };
    usePlaybackStore.setState({ videoElement: video(el) });
    const { result } = renderHook(() => useFrameLoading());
    act(() => usePlaybackStore.setState({ isSeeking: true }));
    act(() => {
      vi.advanceTimersByTime(350);
    });
    expect(result.current).toBe(3000);
    el.seeking = false;
    el.readyState = 4;
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(result.current).toBeNull();
  });
});
