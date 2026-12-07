import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useStatusPrompt } from './useStatusPrompt';
import { useAnnotationStore } from '@/stores/editor';
import { useTrackingStore } from '@/stores/editor/trackingStore';
import type { Sample } from '@/types';
import type { TrackedObject } from '@/api/tracking';
import type { EditorAnnotation } from '@/stores/editor/types';

const updateSampleStatus = vi.fn();
vi.mock('@/api/samples', () => ({
  updateSampleStatus: (...args: unknown[]) => updateSampleStatus(...args) as unknown,
}));

const SAMPLE = { id: 's1', status: 'in_progress' } as Sample;

/** The user's object, tracked on frames 10 to 14. */
const OBJECT = { id: 'o1', label_id: 'car', owner_id: 'me' } as TrackedObject;

/** The user's shape of the object on `frame`: a frame they have seen. */
const seen = (frame: number) =>
  ({
    id: `t${frame}`,
    labelId: 'car',
    frameNumber: frame,
    type: 'polygon',
    geometry: [
      [0, 0],
      [5, 0],
      [5, 5],
    ],
    source: 'propagated',
    trackId: 'o1',
    createdById: 'me',
  }) as EditorAnnotation;

function setup(
  reviewer = false,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(
    () =>
      useStatusPrompt({
        sampleId: 's1',
        sample: reviewer ? { ...SAMPLE, status: 'review' } : SAMPLE,
        currentUserId: 'me',
        isAnnotator: !reviewer,
        isReviewer: reviewer,
        seesAllLayers: reviewer,
        assignmentsFetched: true,
        refetchSample: () => Promise.resolve({ data: SAMPLE, isError: false, error: null }),
        refetchAssignments: () => Promise.resolve({ data: [] }),
        handleSave: () => Promise.resolve(true),
        saveDone: () => Promise.resolve(),
        visitRef: { current: 1 },
        onAsk: () => {},
      }),
    { wrapper },
  );
}

// Tracked shapes become the person's own as they see their frames. Marking one's
// part complete before then would leave them out of the review, so it asks first.
describe('Mark Complete with tracked shapes not seen yet', () => {
  beforeEach(() => {
    updateSampleStatus.mockReset();
    updateSampleStatus.mockResolvedValue({ ...SAMPLE, status: 'completed' });
    useAnnotationStore.setState({ annotations: [seen(10)], isDirty: false });
    useTrackingStore.setState({
      objects: [OBJECT],
      frames: { o1: [[10, 14, 1]] },
      declined: new Set(),
    });
  });

  it('asks first, saying how many shapes are left, and marks complete on confirmation', async () => {
    const { result } = setup();
    await act(() => result.current.transition('completed'));
    expect(result.current.unseenTracked.count).toBe(4);
    expect(updateSampleStatus).not.toHaveBeenCalled();
    act(() => result.current.unseenTracked.complete());
    await waitFor(() => expect(updateSampleStatus).toHaveBeenCalledWith('s1', 'completed'));
    expect(result.current.unseenTracked.count).toBe(0);
  });

  it('changes nothing when the question is closed', async () => {
    const { result } = setup();
    await act(() => result.current.transition('completed'));
    act(() => result.current.unseenTracked.close());
    expect(result.current.unseenTracked.count).toBe(0);
    expect(updateSampleStatus).not.toHaveBeenCalled();
  });

  it('marks complete at once when every tracked shape is the person’s', async () => {
    useAnnotationStore.setState({ annotations: [10, 11, 12, 13, 14].map(seen) });
    const { result } = setup();
    await act(() => result.current.transition('completed'));
    await waitFor(() => expect(updateSampleStatus).toHaveBeenCalledWith('s1', 'completed'));
    expect(result.current.unseenTracked.count).toBe(0);
  });

  it('does not count the objects of others', async () => {
    useTrackingStore.setState({ objects: [{ ...OBJECT, owner_id: 'someone' }] });
    const { result } = setup();
    await act(() => result.current.transition('completed'));
    await waitFor(() => expect(updateSampleStatus).toHaveBeenCalledWith('s1', 'completed'));
  });
});

// Two annotators pressed Mark Complete in the same second. One answer said the
// sample waited for the other annotator, whose press completed it just after, so
// that page said "Waiting for 1 other annotator" for up to a minute.
describe('Mark Complete while another annotator has not finished', () => {
  it('reads the sample again a moment later', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      updateSampleStatus.mockReset();
      updateSampleStatus.mockResolvedValue({ ...SAMPLE, assignments: [] });
      useAnnotationStore.setState({ annotations: [], isDirty: false });
      useTrackingStore.setState({ objects: [], frames: {}, declined: new Set() });
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const reads = vi.spyOn(client, 'invalidateQueries');
      const { result } = setup(false, client);
      await act(() => result.current.transition('completed'));
      await waitFor(() => expect(reads).toHaveBeenCalledTimes(1));
      act(() => {
        vi.advanceTimersByTime(2900);
      });
      expect(reads).toHaveBeenCalledTimes(1);
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(reads).toHaveBeenCalledTimes(2);
      expect(reads).toHaveBeenLastCalledWith({ queryKey: ['sample', 's1'] });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not when the press completed the sample', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      updateSampleStatus.mockReset();
      updateSampleStatus.mockResolvedValue({ ...SAMPLE, status: 'completed' });
      useAnnotationStore.setState({ annotations: [], isDirty: false });
      useTrackingStore.setState({ objects: [], frames: {}, declined: new Set() });
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const reads = vi.spyOn(client, 'invalidateQueries');
      const { result } = setup(false, client);
      await act(() => result.current.transition('completed'));
      await waitFor(() => expect(reads).toHaveBeenCalledTimes(1));
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(reads).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

// The person who has the final set adds its tracked shapes as they see their
// frames, as an annotator does. Approving before then would leave them out of
// the approved set, so it asks first, as Mark Complete does.
describe('Approve with tracked shapes of the final set not added yet', () => {
  const FINAL = { id: 'f1', label_id: 'car', owner_id: 'me', is_final: true } as TrackedObject;
  const added = (frame: number) => ({ ...seen(frame), trackId: 'f1', isFinal: true });

  beforeEach(() => {
    updateSampleStatus.mockReset();
    updateSampleStatus.mockResolvedValue({ ...SAMPLE, status: 'approved' });
    useAnnotationStore.setState({ annotations: [added(10)], isDirty: false, finalLayer: true });
    useTrackingStore.setState({
      objects: [FINAL, OBJECT],
      frames: { f1: [[10, 12, 1]], o1: [[10, 14, 1]] },
      declined: new Set(),
    });
    return () => useAnnotationStore.setState({ finalLayer: false });
  });

  it('asks first, counting the final set only, and approves on confirmation', async () => {
    const { result } = setup(true);
    await act(() => result.current.transition('approved'));
    expect(result.current.unseenFinal.count).toBe(2);
    expect(updateSampleStatus).not.toHaveBeenCalled();
    act(() => result.current.unseenFinal.approve());
    await waitFor(() => expect(updateSampleStatus).toHaveBeenCalledWith('s1', 'approved'));
    expect(result.current.unseenFinal.count).toBe(0);
  });

  it('changes nothing when the question is closed', async () => {
    const { result } = setup(true);
    await act(() => result.current.transition('approved'));
    act(() => result.current.unseenFinal.close());
    expect(result.current.unseenFinal.count).toBe(0);
    expect(updateSampleStatus).not.toHaveBeenCalled();
  });

  it('approves at once when every tracked shape is in the final set', async () => {
    useAnnotationStore.setState({ annotations: [10, 11, 12].map(added) });
    const { result } = setup(true);
    await act(() => result.current.transition('approved'));
    await waitFor(() => expect(updateSampleStatus).toHaveBeenCalledWith('s1', 'approved'));
    expect(result.current.unseenFinal.count).toBe(0);
  });

  it('does not ask a reviewer who does not have the final set', async () => {
    useAnnotationStore.setState({ finalLayer: false });
    const { result } = setup(true);
    await act(() => result.current.transition('approved'));
    await waitFor(() => expect(updateSampleStatus).toHaveBeenCalledWith('s1', 'approved'));
  });
});
