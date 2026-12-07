import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { AUTOSAVE_MS, useAutosave } from './useAutosave';
import { useAnnotationStore, type EditorAnnotation } from '@/stores/editor';
import { useAuthStore } from '@/stores/authStore';

const box = (id: string): EditorAnnotation =>
  ({
    id,
    type: 'bbox',
    labelId: 'l1',
    labelName: 'Tool',
    frameNumber: 0,
    geometry: { x: 0, y: 0, width: 10, height: 10 },
  }) as unknown as EditorAnnotation;

/** An edit: the annotations change and the page has unsaved work. */
function edit(id = 'a') {
  act(() => {
    useAnnotationStore.setState((s) => ({
      annotations: [...s.annotations, box(id)],
      isDirty: true,
    }));
  });
}

async function wait(ms: number) {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

/** A save that ends with nothing unsaved, like a successful one. */
function savingSave() {
  return vi.fn(async () => {
    useAnnotationStore.setState({ isSaving: true });
    useAnnotationStore.setState({ isSaving: false, isDirty: false });
    return true;
  });
}

function mount(handleSave: (o?: { auto?: boolean }) => Promise<boolean>, paused = false) {
  return renderHook(
    ({ paused: p }: { paused: boolean }) => useAutosave({ sampleId: 's1', handleSave, paused: p }),
    { initialProps: { paused } },
  );
}

describe('useAutosave', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useAuthStore.setState({ status: 'authenticated' });
    useAnnotationStore.setState({
      annotations: [],
      isDirty: false,
      isSaving: false,
      drawingPoints: [],
      editingShape: null,
      extendSource: null,
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    useAuthStore.setState({ status: 'booting' });
  });

  it('saves two minutes after the first unsaved change, with the autosave option', async () => {
    const save = savingSave();
    mount(save);
    edit();
    await wait(AUTOSAVE_MS - 3_000);
    expect(save).not.toHaveBeenCalled();
    await wait(4_000);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith({ auto: true });
  });

  it('counts from the first change, not the last', async () => {
    const save = savingSave();
    mount(save);
    edit('a');
    await wait(60_000);
    edit('b');
    await wait(64_000);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('saves nothing when nothing is unsaved', async () => {
    const save = savingSave();
    mount(save);
    await wait(AUTOSAVE_MS * 3);
    expect(save).not.toHaveBeenCalled();
  });

  it('does not run when the Save button saved everything first', async () => {
    const save = savingSave();
    mount(save);
    edit();
    await wait(60_000);
    act(() => useAnnotationStore.setState({ isDirty: false }));
    await wait(AUTOSAVE_MS);
    expect(save).not.toHaveBeenCalled();
  });

  it.each([
    ['being drawn', { drawingPoints: [{ x: 1, y: 1 }] }, { drawingPoints: [] }],
    ['dragged', { editingShape: { id: 'a', type: 'move' } }, { editingShape: null }],
    ['extended', { extendSource: box('a') }, { extendSource: null }],
  ] as const)('waits while a shape is %s', async (_what, during, after) => {
    const save = savingSave();
    mount(save);
    edit();
    act(() => useAnnotationStore.setState(during as never));
    await wait(AUTOSAVE_MS + 30_000);
    expect(save).not.toHaveBeenCalled();
    act(() => useAnnotationStore.setState(after as never));
    await wait(2_000);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('waits for two seconds without an edit', async () => {
    const save = savingSave();
    mount(save);
    edit('a');
    await wait(AUTOSAVE_MS - 1_000);
    // Typing at the time the autosave is due.
    for (let i = 0; i < 5; i++) {
      edit(`t${i}`);
      await wait(1_000);
    }
    expect(save).not.toHaveBeenCalled();
    await wait(4_000);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('waits while a save is running', async () => {
    const save = savingSave();
    mount(save);
    edit();
    act(() => useAnnotationStore.setState({ isSaving: true }));
    await wait(AUTOSAVE_MS + 10_000);
    expect(save).not.toHaveBeenCalled();
  });

  it('waits while the page cannot save, and saves once it can', async () => {
    const save = savingSave();
    const view = mount(save, true);
    edit();
    await wait(AUTOSAVE_MS + 30_000);
    expect(save).not.toHaveBeenCalled();
    view.rerender({ paused: false });
    await wait(2_000);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('waits while the session has ended', async () => {
    const save = savingSave();
    mount(save);
    edit();
    act(() => useAuthStore.setState({ status: 'anonymous' }));
    await wait(AUTOSAVE_MS + 30_000);
    expect(save).not.toHaveBeenCalled();
    act(() => useAuthStore.setState({ status: 'authenticated' }));
    await wait(2_000);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('tries again two minutes after a save that failed, not sooner', async () => {
    const save = vi.fn(async () => {
      useAnnotationStore.setState({ isSaving: true });
      useAnnotationStore.setState({ isSaving: false });
      return false;
    });
    mount(save);
    edit();
    await wait(AUTOSAVE_MS + 2_000);
    expect(save).toHaveBeenCalledTimes(1);
    await wait(AUTOSAVE_MS - 4_000);
    expect(save).toHaveBeenCalledTimes(1);
    await wait(6_000);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('stops when the editor is left', async () => {
    const save = savingSave();
    const view = mount(save);
    edit();
    view.unmount();
    await wait(AUTOSAVE_MS * 2);
    expect(save).not.toHaveBeenCalled();
  });
});
