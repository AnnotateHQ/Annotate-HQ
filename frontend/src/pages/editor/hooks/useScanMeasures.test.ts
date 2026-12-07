import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useScanMeasures } from './useScanMeasures';
import { useScanStore } from '@/stores/editor/scanStore';
import { useAnnotationStore } from '@/stores/editor';
import { useToastStore } from '@/stores/toastStore';
import type { ScanMeasureRow } from '@/api/scanMeasures';

const api = vi.hoisted(() => ({ getScanMeasures: vi.fn() }));
vi.mock('@/api/scanMeasures', () => api);

const row = (id: string, by: string): ScanMeasureRow => ({
  id,
  kind: 'length',
  plane: null,
  z: 2,
  points: [
    [0, 0],
    [3, 4],
  ],
  created_by_id: by,
});

beforeEach(() => {
  vi.clearAllMocks();
  useScanStore.getState().loadMeasures(null, [], '[]');
  useAnnotationStore.setState({ readOnly: false, isDirty: false });
  useToastStore.setState({ toasts: [] });
});

describe('useScanMeasures', () => {
  it('loads the sample’s measurements, the user’s own with no author', async () => {
    api.getScanMeasures.mockResolvedValue([row('a', 'me'), row('b', 'other')]);
    renderHook(() => useScanMeasures('s1', true, 'me'));
    await waitFor(() => expect(useScanStore.getState().measuresSample).toBe('s1'));
    const measures = useScanStore.getState().measures;
    expect(measures.map((m) => [m.id, m.createdById])).toEqual([
      ['a', undefined],
      ['b', 'other'],
    ]);
    // What was loaded is what is stored: nothing to save.
    expect(useAnnotationStore.getState().isDirty).toBe(false);
  });

  it('asks nothing on a video', () => {
    renderHook(() => useScanMeasures('s1', false, 'me'));
    expect(api.getScanMeasures).not.toHaveBeenCalled();
    expect(useScanStore.getState().measuresSample).toBeNull();
  });

  it('makes the work unsaved when the user measures, and not on a read-only sample', async () => {
    api.getScanMeasures.mockResolvedValue([]);
    renderHook(() => useScanMeasures('s1', true, 'me'));
    await waitFor(() => expect(useScanStore.getState().measuresSample).toBe('s1'));

    useAnnotationStore.setState({ readOnly: true });
    act(() =>
      useScanStore.getState().addMeasure({ id: 'x', kind: 'length', z: 0, a: [0, 0], b: [1, 1] }),
    );
    expect(useAnnotationStore.getState().isDirty).toBe(false);

    useAnnotationStore.setState({ readOnly: false });
    act(() =>
      useScanStore.getState().addMeasure({ id: 'y', kind: 'length', z: 1, a: [0, 0], b: [2, 2] }),
    );
    expect(useAnnotationStore.getState().isDirty).toBe(true);
  });

  it('keeps what the user measured while the stored ones loaded', async () => {
    let answer: (rows: ScanMeasureRow[]) => void = () => {};
    api.getScanMeasures.mockReturnValue(new Promise((r) => (answer = r)));
    renderHook(() => useScanMeasures('s1', true, 'me'));
    act(() =>
      useScanStore
        .getState()
        .addMeasure({ id: 'early', kind: 'length', z: 0, a: [0, 0], b: [1, 0] }),
    );
    await act(async () => answer([row('a', 'me')]));
    expect(useScanStore.getState().measures.map((m) => m.id)).toEqual(['a', 'early']);
    expect(useScanStore.getState().savedMeasures).not.toBe('[]');
  });

  it('says so when they cannot be loaded', async () => {
    api.getScanMeasures.mockRejectedValue(new Error('down'));
    renderHook(() => useScanMeasures('s1', true, 'me'));
    await waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
    expect(useToastStore.getState().toasts[0]!.message).toMatch(/measurements could not be loaded/);
  });

  it('clears them when the sample closes', async () => {
    api.getScanMeasures.mockResolvedValue([row('a', 'me')]);
    const { unmount } = renderHook(() => useScanMeasures('s1', true, 'me'));
    await waitFor(() => expect(useScanStore.getState().measures).toHaveLength(1));
    unmount();
    expect(useScanStore.getState().measures).toEqual([]);
    expect(useScanStore.getState().measuresSample).toBeNull();
  });
});
