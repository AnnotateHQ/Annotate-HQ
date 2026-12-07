import { describe, expect, it, vi, beforeEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useTrackRunEnds } from './useTrackRunEnds';
import { useAuthStore } from '../../stores/authStore';
import { useTrackingStore } from '../../stores/editor/trackingStore';
import { useToastStore } from '../../stores/toastStore';
import { useEditorUIStore } from '../../stores/editor/editorUIStore';
import type { TrackingRun } from '../../api/tracking';
import { refreshPairings } from '../useFinetuneSync';

vi.mock('../useFinetuneSync', () => ({ refreshPairings: vi.fn() }));

const run = (over: Partial<TrackingRun> = {}) =>
  ({ id: 'r1', created_by_id: 'me', status: 'running', error: null, ...over }) as TrackingRun;

describe('useTrackRunEnds', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'me' } } as never);
    useTrackingStore.getState().reset();
    useToastStore.setState({ toasts: [] });
  });

  it("says so when the user's run ends, closes the Track panel, and passes the run to onEnd", () => {
    const onEnd = vi.fn();
    useEditorUIStore.setState({ trackingOpen: true });
    useTrackingStore.setState({ runs: [run()] });
    renderHook(() => useTrackRunEnds('s1', onEnd));
    expect(onEnd).not.toHaveBeenCalled();
    act(() => useTrackingStore.setState({ runs: [run({ status: 'done' })] }));
    expect(onEnd).toHaveBeenCalledWith([expect.objectContaining({ id: 'r1', status: 'done' })]);
    expect(useToastStore.getState().toasts[0]?.message).toBe('Tracking done.');
    expect(useEditorUIStore.getState().trackingOpen).toBe(false);
  });

  it('leaves the Track panel open when a run is stopped or fails', () => {
    useEditorUIStore.setState({ trackingOpen: true });
    useTrackingStore.setState({ runs: [run(), run({ id: 'r2' })] });
    renderHook(() => useTrackRunEnds('s1', vi.fn()));
    act(() =>
      useTrackingStore.setState({
        runs: [run({ status: 'stopped' }), run({ id: 'r2', status: 'failed', error: 'No GPU' })],
      }),
    );
    expect(useEditorUIStore.getState().trackingOpen).toBe(true);
  });

  // A paired model may have been deleted during the run; reloading the pairings keeps
  // the Track panel from naming it for the next run.
  it('reads the pairings again once a run ends', () => {
    vi.mocked(refreshPairings).mockClear();
    useTrackingStore.setState({ runs: [run()] });
    renderHook(() => useTrackRunEnds('s1', vi.fn()));
    expect(refreshPairings).not.toHaveBeenCalled();
    act(() => useTrackingStore.setState({ runs: [run({ status: 'done' })] }));
    expect(refreshPairings).toHaveBeenCalledTimes(1);
  });

  it("shows nothing for a sample the user has left, or for another user's run", () => {
    const onEnd = vi.fn();
    useTrackingStore.setState({ runs: [run(), run({ id: 'r2', created_by_id: 'other' })] });
    const { rerender } = renderHook(({ id }) => useTrackRunEnds(id, onEnd), {
      initialProps: { id: 's1' },
    });
    act(() => useTrackingStore.setState({ runs: [] }));
    rerender({ id: 's2' });
    act(() =>
      useTrackingStore.setState({
        runs: [run({ id: 'r2', created_by_id: 'other', status: 'done' })],
      }),
    );
    expect(useToastStore.getState().toasts).toEqual([]);
  });
});
