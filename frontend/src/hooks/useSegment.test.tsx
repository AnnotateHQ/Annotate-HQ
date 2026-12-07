import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { SegmentRun } from '../api/segment';
import { useSegment } from './useSegment';

const fetchRun = vi.fn();
vi.mock('../api/segment', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  fetchSampleSegment: (...a: unknown[]) => fetchRun(...a),
}));

function run(over: Partial<SegmentRun> = {}): SegmentRun {
  return {
    id: 'r1',
    sample_id: 's1',
    created_by_id: 'me',
    status: 'running',
    structures: [{ structure: 'liver', label_id: 'l1' }],
    fast: true,
    start_frame: 0,
    end_frame: 99,
    stage: null,
    progress: 0.5,
    shapes: 4,
    seconds: 10,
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

function watch(onEnded: (r: SegmentRun) => void) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => useSegment('s1', onEnded), { wrapper });
}

async function next(answer: SegmentRun | null) {
  fetchRun.mockResolvedValue(answer);
  await act(async () => {
    await client.refetchQueries({ queryKey: ['segment', 's1'] });
  });
}

describe('useSegment', () => {
  beforeEach(() => vi.clearAllMocks());

  it('calls onEnded once when an active run ends with outlines', async () => {
    fetchRun.mockResolvedValue(run());
    const onEnded = vi.fn();
    const view = watch(onEnded);
    await waitFor(() => expect(view.result.current?.status).toBe('running'));
    await next(run({ status: 'done', shapes: 9 }));
    await waitFor(() => expect(onEnded).toHaveBeenCalledTimes(1));
    expect(onEnded.mock.calls[0]![0].shapes).toBe(9);
  });

  it('does not call onEnded for a run that wrote no outline', async () => {
    fetchRun.mockResolvedValue(run({ shapes: 0 }));
    const onEnded = vi.fn();
    const view = watch(onEnded);
    await waitFor(() => expect(view.result.current?.status).toBe('running'));
    await next(run({ status: 'done', shapes: 0 }));
    await waitFor(() => expect(view.result.current?.status).toBe('done'));
    expect(onEnded).not.toHaveBeenCalled();
  });
});
