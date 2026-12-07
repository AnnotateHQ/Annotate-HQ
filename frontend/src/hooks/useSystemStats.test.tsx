import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useSystemStats } from './useSystemStats';
import { useAuthStore } from '@/stores/authStore';

const getSystemStats = vi.fn();
vi.mock('@/api/ai', () => ({ getSystemStats: () => getSystemStats() }));

const READING = { device: 'cuda', model_loaded: true, video_model_loaded: false };

/** Makes the tab hidden or visible, as the browser reports it. */
function tabHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
}

describe('useSystemStats', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    getSystemStats.mockResolvedValue(READING);
    useAuthStore.setState({ status: 'authenticated' });
    tabHidden(false);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    tabHidden(false);
    useAuthStore.setState({ status: 'booting' });
  });

  it('gives the reading, looks again every few seconds, and stops once unmounted', async () => {
    const { result, unmount } = renderHook(() => useSystemStats());
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(result.current).toEqual(READING);
    expect(getSystemStats).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(getSystemStats).toHaveBeenCalledTimes(2);
    unmount();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(getSystemStats).toHaveBeenCalledTimes(2);
  });

  it('asks nothing while the tab is hidden, and asks again once it shows', async () => {
    tabHidden(true);
    const { result } = renderHook(() => useSystemStats());
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(getSystemStats).not.toHaveBeenCalled();
    expect(result.current).toBeNull();
    tabHidden(false);
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(getSystemStats).toHaveBeenCalledTimes(1);
    expect(result.current).toEqual(READING);
  });

  it('asks nothing while nobody is signed in', async () => {
    useAuthStore.setState({ status: 'anonymous' });
    renderHook(() => useSystemStats());
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(getSystemStats).not.toHaveBeenCalled();
  });

  it('follows a change in the reading', async () => {
    const { result } = renderHook(() => useSystemStats());
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(result.current?.device).toBe('cuda');
    getSystemStats.mockResolvedValue({ ...READING, device: 'cpu' });
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(result.current?.device).toBe('cpu');
  });
});
