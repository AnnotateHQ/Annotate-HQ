import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useTracking } from './useTracking';
import { useTrackingStore } from '../stores/editor/trackingStore';
import { usePlaybackStore } from '../stores/editor';

const api = vi.hoisted(() => ({
  sample: vi.fn(),
  frames: vi.fn(),
  shapes: vi.fn(),
}));
vi.mock('../api/tracking', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  fetchSampleTracking: () => api.sample(),
  fetchTrackedFrames: () => api.frames(),
  fetchTrackedShapes: (...a: unknown[]) => api.shapes(...a),
}));

/** The block requests in the order they were made. Each resolves only when its `answer` is
 *  called. */
let asked: { start: number; end: number; answer: () => void }[] = [];

function Editor() {
  useTracking('s1', []);
  return null;
}

function open() {
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <Editor />
    </QueryClientProvider>,
  );
}

// Each block of tracked shapes is requested once, even when the hook re-renders before the
// response arrives, so that opening the editor stays within the per-minute request limit.
describe('useTracking: blocks of tracked shapes', () => {
  beforeEach(() => {
    asked = [];
    useTrackingStore.getState().reset();
    usePlaybackStore.setState({ currentFrame: 0 });
    api.sample.mockResolvedValue({
      runs: [],
      objects: [{ id: 'o1', end_frame: null, tracked_frames: 10, first_frame: 0, last_frame: 900 }],
    });
    api.frames.mockResolvedValue({});
    api.shapes.mockImplementation(
      (_sample: string, start: number, end: number) =>
        new Promise((resolve) =>
          asked.push({
            start,
            end,
            answer: () =>
              resolve([
                { object_id: 'o1', frame: start + 10, rings: [] },
                { object_id: 'o1', frame: end - 10, rings: [] },
              ]),
          }),
        ),
    );
  });

  it('fetches the first two blocks once, in one request, and the next ones when reached', async () => {
    open();
    await waitFor(() => expect(asked.map((a) => [a.start, a.end])).toEqual([[0, 599]]));
    await act(async () => asked[0]!.answer());
    await waitFor(() => expect(useTrackingStore.getState().blocks.size).toBe(2));
    // Each block contains only its own frames.
    expect([...useTrackingStore.getState().blocks.get(0)!.keys()]).toEqual([10]);
    expect([...useTrackingStore.getState().blocks.get(1)!.keys()]).toEqual([589]);
    act(() => usePlaybackStore.setState({ currentFrame: 650 }));
    await waitFor(() => expect(asked).toHaveLength(2));
    expect([asked[1]!.start, asked[1]!.end]).toEqual([600, 1199]);
  });

  // After one network error, the shapes stayed missing on up to 600 frames until the user
  // left the blocks, since nothing else asked for them again.
  it('asks again a few seconds after a failed request, without the user moving', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      api.shapes.mockClear();
      api.shapes.mockRejectedValueOnce(new Error('Network Error'));
      open();
      await waitFor(() => expect(api.shapes).toHaveBeenCalledTimes(1));
      await act(() => vi.advanceTimersByTimeAsync(1000));
      expect(api.shapes).toHaveBeenCalledTimes(1);
      await act(() => vi.advanceTimersByTimeAsync(5000));
      await waitFor(() => expect(api.shapes).toHaveBeenCalledTimes(2));
      expect(asked.map((a) => [a.start, a.end])).toEqual([[0, 599]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('requests a block again when it is dropped while its request is in flight', async () => {
    open();
    await waitFor(() => expect(asked).toHaveLength(1));
    // A run writes to the block while the request is in flight, so the response is out of date.
    act(() => useTrackingStore.getState().forgetBlocks(0));
    await act(async () => asked[0]!.answer());
    await waitFor(() => expect(asked).toHaveLength(2));
    expect(useTrackingStore.getState().blocks.size).toBe(0);
    await act(async () => asked[1]!.answer());
    await waitFor(() => expect(useTrackingStore.getState().blocks.size).toBe(2));
    expect(asked).toHaveLength(2);
  });
});
