import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

const fetchThumbnailBlob = vi.fn();
vi.mock('@/api/media', () => ({ fetchThumbnailBlob: (id: string) => fetchThumbnailBlob(id) }));

import { useThumbnail } from './useThumbnail';

const notFound = Object.assign(new Error('404'), { response: { status: 404 } });

describe('useThumbnail', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    fetchThumbnailBlob.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it('asks once more for a thumbnail not made yet', async () => {
    fetchThumbnailBlob.mockRejectedValueOnce(notFound).mockResolvedValueOnce('blob:thumb');
    const { result } = renderHook(() => useThumbnail('ds1'));
    await act(async () => {});
    expect(result.current).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(20_000);
    });
    expect(fetchThumbnailBlob).toHaveBeenCalledTimes(2);
    expect(result.current).toBe('blob:thumb');
  });

  it('asks only once more, and not after another failure', async () => {
    fetchThumbnailBlob.mockRejectedValue(notFound);
    renderHook(() => useThumbnail('ds1'));
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        vi.advanceTimersByTime(20_000);
      });
    }
    expect(fetchThumbnailBlob).toHaveBeenCalledTimes(2);
  });

  it('does not retry a refusal that is not a 404', async () => {
    fetchThumbnailBlob.mockRejectedValue(
      Object.assign(new Error('403'), { response: { status: 403 } }),
    );
    renderHook(() => useThumbnail('ds1'));
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(fetchThumbnailBlob).toHaveBeenCalledTimes(1);
  });
});
