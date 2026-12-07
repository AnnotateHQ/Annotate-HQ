import { describe, it, expect, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useServerRunReloads } from './useServerRunReloads';
import { useAnnotationStore, type EditorAnnotation } from '@/stores/editor';

// The callbacks the page's run hooks call when a run of that kind ends.
const ends = vi.hoisted(() => ({
  detect: null as null | ((run: { sample_id: string; boxes: number }) => void),
  segment: null as null | ((run: { sample_id: string; shapes: number }) => void),
  track: null as
    null | ((runs: { start_frame: number; end_frame: number; is_final?: boolean }[]) => void),
}));
vi.mock('@/hooks/useDetection', () => ({
  useDetection: (_id: string, onEnd: typeof ends.detect) => {
    ends.detect = onEnd;
    return null;
  },
}));
vi.mock('@/hooks/useSegment', () => ({
  useSegment: (_id: string, onEnd: typeof ends.segment) => {
    ends.segment = onEnd;
    return null;
  },
}));
vi.mock('@/hooks/editor/useTrackRunEnds', () => ({
  useTrackRunEnds: (_id: string, onEnd: typeof ends.track) => {
    ends.track = onEnd;
  },
}));

describe('useServerRunReloads', () => {
  // With unsaved work the results wait for a save, and each panel says how
  // many are waiting: a Detect run's boxes must not show in TotalSegmentator.
  it('keeps one count of unseen results per kind of run', () => {
    const reload = vi.fn(async () => {});
    const { result } = renderHook(() =>
      useServerRunReloads({
        sampleId: 's1',
        currentUserId: 'me',
        unsavedWork: true,
        isSaving: false,
        reloadFromServer: reload,
      }),
    );
    act(() => ends.detect!({ sample_id: 's1', boxes: 7 }));
    expect(result.current.unseenBoxes).toBe(7);
    expect(result.current.unseenShapes).toBeNull();
    act(() => ends.segment!({ sample_id: 's1', shapes: 10 }));
    expect(result.current.unseenBoxes).toBe(7);
    expect(result.current.unseenShapes).toBe(10);
    expect(reload).not.toHaveBeenCalled();
  });

  const watch = (unsavedWork: boolean, reload = vi.fn(async () => {})) => {
    const view = renderHook(
      ({ unsavedWork, reload }) =>
        useServerRunReloads({
          sampleId: 's1',
          currentUserId: 'me',
          unsavedWork,
          isSaving: false,
          reloadFromServer: reload,
        }),
      { initialProps: { unsavedWork, reload } },
    );
    return { ...view, reload };
  };

  // A run's results are loaded once the page has nothing to lose, and only once.
  it('reloads once when a run ends on a page with nothing unsaved', () => {
    const { result, rerender, reload } = watch(false);
    act(() => ends.detect!({ sample_id: 's1', boxes: 7 }));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(result.current.unseenBoxes).toBeNull();
    rerender({ unsavedWork: false, reload: vi.fn(async () => {}) });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('waits for the save, then reloads once and clears the counts', () => {
    const { result, rerender, reload } = watch(true);
    act(() => ends.detect!({ sample_id: 's1', boxes: 7 }));
    act(() => ends.segment!({ sample_id: 's1', shapes: 10 }));
    expect(reload).not.toHaveBeenCalled();
    rerender({ unsavedWork: false, reload });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(result.current.unseenBoxes).toBeNull();
    expect(result.current.unseenShapes).toBeNull();
    rerender({ unsavedWork: false, reload });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  // A Track run replaces the user's tracked shapes on the frames it tracked again.
  it('reloads once a Track run ends over shapes it remade, after the save', () => {
    const remade = {
      id: 'a1',
      labelId: 'l1',
      labelName: 'Car',
      labelColor: '#0f0',
      frameNumber: 12,
      type: 'polygon',
      geometry: [],
      source: 'propagated',
      trackId: 't1',
      visible: true,
      createdById: 'me',
    } as unknown as EditorAnnotation;
    useAnnotationStore.setState({ annotations: [remade] });
    const { rerender, reload } = watch(true);
    act(() => ends.track!([{ start_frame: 10, end_frame: 20 }]));
    expect(reload).not.toHaveBeenCalled();
    rerender({ unsavedWork: false, reload });
    expect(reload).toHaveBeenCalledTimes(1);
    rerender({ unsavedWork: false, reload });
    expect(reload).toHaveBeenCalledTimes(1);
    useAnnotationStore.setState({ annotations: [] });
  });

  // A run in the final set ties the final set's shapes it starts from to its
  // objects, and replaces the shapes accepted from them, whatever their source.
  it("reloads after a run in the final set over the final set's shapes only", () => {
    const finalShape = {
      id: 'f1',
      labelId: 'l1',
      labelName: 'Car',
      labelColor: '#0f0',
      frameNumber: 12,
      type: 'polygon',
      geometry: [],
      source: 'sam2',
      visible: true,
      createdById: 'me',
      isFinal: true,
    } as unknown as EditorAnnotation;
    useAnnotationStore.setState({ annotations: [finalShape] });
    const { reload } = watch(false);
    // A run in the user's own annotations changes nothing of the final set.
    act(() => ends.track!([{ start_frame: 10, end_frame: 20 }]));
    expect(reload).not.toHaveBeenCalled();
    act(() => ends.track!([{ start_frame: 30, end_frame: 40, is_final: true }]));
    expect(reload).not.toHaveBeenCalled();
    act(() => ends.track!([{ start_frame: 10, end_frame: 20, is_final: true }]));
    expect(reload).toHaveBeenCalledTimes(1);
    useAnnotationStore.setState({ annotations: [] });
  });
});
