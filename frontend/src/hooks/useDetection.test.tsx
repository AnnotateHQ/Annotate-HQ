import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { DetectionRun } from '../api/detection';
import { detectionKey, useDetection } from './useDetection';
import { flushPending } from '@/test/render';

const fetchRun = vi.fn();
vi.mock('../api/detection', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  fetchSampleDetection: (...a: unknown[]) => fetchRun(...a),
}));

function run(over: Partial<DetectionRun> = {}): DetectionRun {
  return {
    id: 'r1',
    sample_id: 's1',
    created_by_id: 'me',
    status: 'running',
    model_id: 'm1',
    model_name: 'Cars',
    classes: [{ class: 0, label_id: 'l1' }],
    start_frame: 0,
    end_frame: 99,
    step: 1,
    confidence: 0.5,
    frontier: 49,
    frames_total: 100,
    frames_done: 50,
    boxes: 12,
    seconds_detecting: 10,
    stop_requested: false,
    error: null,
    waiting_for: null,
    created_at: '2026-11-04T00:00:00Z',
    started_at: null,
    finished_at: null,
    ...over,
  };
}

let client: QueryClient;

function watch(onEnded: (r: DetectionRun) => void) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(({ id }) => useDetection(id, onEnded), {
    wrapper,
    initialProps: { id: 's1' },
  });
}

/** Makes the server return `answer` and refetches the run. */
async function next(answer: DetectionRun | null) {
  fetchRun.mockResolvedValue(answer);
  await act(() => client.refetchQueries({ queryKey: detectionKey('s1') }));
  // The new data reaches the hook in a later tick, not when the refetch promise resolves.
  await flushPending();
}

describe('useDetection', () => {
  beforeEach(() => vi.clearAllMocks());

  it('polls every 2 s while a run is active and every 30 s otherwise', async () => {
    fetchRun.mockResolvedValue(run());
    const view = watch(vi.fn());
    await waitFor(() => expect(view.result.current?.id).toBe('r1'));
    const query = client.getQueryCache().find({ queryKey: detectionKey('s1') })!;
    const every = (query.options as { refetchInterval: (q: unknown) => number }).refetchInterval;
    expect(every(query)).toBe(2000);
    await next(run({ status: 'done' }));
    expect(every(query)).toBe(30_000);
  });

  it('calls onEnded once when an active run ends with boxes', async () => {
    fetchRun.mockResolvedValue(run());
    const onEnded = vi.fn();
    const view = watch(onEnded);
    await waitFor(() => expect(view.result.current?.status).toBe('running'));
    expect(onEnded).not.toHaveBeenCalled();
    await next(run({ status: 'done', boxes: 30 }));
    expect(onEnded).toHaveBeenCalledTimes(1);
    expect(onEnded.mock.calls[0]![0].boxes).toBe(30);
    await next(run({ status: 'done', boxes: 30 }));
    expect(onEnded).toHaveBeenCalledTimes(1);
  });

  it('calls onEnded for a stopped or failed run too, since the boxes found so far are kept', async () => {
    fetchRun.mockResolvedValue(run());
    const onEnded = vi.fn();
    const view = watch(onEnded);
    await waitFor(() => expect(view.result.current?.status).toBe('running'));
    await next(run({ status: 'stopped' }));
    expect(onEnded).toHaveBeenCalledTimes(1);
  });

  it('does not call onEnded for a run that found no box', async () => {
    fetchRun.mockResolvedValue(run({ boxes: 0 }));
    const onEnded = vi.fn();
    const view = watch(onEnded);
    await waitFor(() => expect(view.result.current?.status).toBe('running'));
    await next(run({ status: 'done', boxes: 0 }));
    expect(onEnded).not.toHaveBeenCalled();
  });

  it('does not call onEnded for a run that ended before the page opened', async () => {
    fetchRun.mockResolvedValue(run({ status: 'done' }));
    const onEnded = vi.fn();
    const view = watch(onEnded);
    await waitFor(() => expect(view.result.current?.status).toBe('done'));
    await next(run({ status: 'done' }));
    expect(onEnded).not.toHaveBeenCalled();
  });

  it('takes a run that ended while the page was on another sample as already loaded', async () => {
    fetchRun.mockImplementation(async (id: string) =>
      id === 's1' ? run({ status: 'done' }) : null,
    );
    const onEnded = vi.fn();
    const view = watch(onEnded);
    await waitFor(() => expect(view.result.current?.status).toBe('done'));
    view.rerender({ id: 's2' });
    await waitFor(() => expect(view.result.current).toBeNull());
    fetchRun.mockImplementation(async (id: string) =>
      id === 's1' ? run({ id: 'r2', status: 'done' }) : null,
    );
    view.rerender({ id: 's1' });
    await waitFor(() => expect(view.result.current?.id).toBe('r2'));
    expect(onEnded).not.toHaveBeenCalled();
  });

  it('calls onEnded for a run started elsewhere that ended between two polls', async () => {
    fetchRun.mockResolvedValue(null);
    const onEnded = vi.fn();
    const view = watch(onEnded);
    await waitFor(() => expect(view.result.current).toBeNull());
    await next(run({ id: 'r2', status: 'done' }));
    expect(onEnded).toHaveBeenCalledTimes(1);
  });
});
