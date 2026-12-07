import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import DeleteRangePanel from './DeleteRangePanel';
import { useAnnotationStore, useEditorUIStore, usePlaybackStore } from '../../stores/editor';
import { useAuthStore } from '../../stores/authStore';
import { useToastStore } from '../../stores/toastStore';
import { useTrackingStore } from '../../stores/editor/trackingStore';
import type { TrackedObject } from '../../api/tracking';
import type { EditorAnnotation } from '../../stores/editor';
import { useScanStore } from '../../stores/editor/scanStore';
import { flushPending } from '@/test/render';

const WALKING = [{ id: 'l1', name: 'Walking', color: '#0f0', label_type: 'event' }];
const { labelList } = vi.hoisted(() => ({ labelList: { current: [] as unknown[] } }));
vi.mock('../../api/labels', () => ({
  fetchLabels: () => Promise.resolve(labelList.current),
}));

const tag = (id: string, frameStart: number, frameEnd: number) =>
  ({
    id,
    labelId: 'l1',
    labelName: 'Walking',
    labelColor: '#0f0',
    frameNumber: frameStart,
    frameStart,
    frameEnd,
    type: 'tag',
    geometry: [],
    groupId: null,
    instanceId: null,
    source: 'manual',
    visible: true,
    createdById: 'me',
  }) as EditorAnnotation;

/** The panel, opened once the workspace's labels are in. */
async function openPanel() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DeleteRangePanel workspaceId="ws1" />
    </QueryClientProvider>,
  );
  await flushPending();
  act(() => useEditorUIStore.setState({ deleteRangeActive: true }));
}

beforeEach(() => {
  labelList.current = WALKING;
  useAuthStore.setState({ user: { id: 'me' } as never });
  usePlaybackStore.setState({ currentFrame: 10, totalFrames: 100, rangeStart: 0, rangeEnd: null });
  useEditorUIStore.setState({ deleteRangeActive: false, activeLabelId: 'l1' });
});

/**
 * The button describes the same outcome as the toast: a tag that extends past
 * the range is shortened or split, not deleted.
 */
describe('the delete-across-frames button', () => {
  it('says a tag running past the range is shortened, not deleted', async () => {
    useAnnotationStore.setState({ annotations: [tag('t1', 5, 10)] });
    // Opened on frame 10: the range is 10 to 10, inside the tag.
    await openPanel();
    expect(
      await screen.findByRole('button', { name: /Shorten 1 tagged range \(frames 10.10\)/ }),
    ).toBeInTheDocument();
  });

  it('says both when some go and others are shortened', async () => {
    useAnnotationStore.setState({
      annotations: [tag('t1', 5, 10), tag('t2', 10, 10), tag('t3', 10, 10)],
    });
    await openPanel();
    expect(
      await screen.findByRole('button', {
        name: /Delete 2 annotations, shorten 1 tagged range \(frames 10.10\)/,
      }),
    ).toBeInTheDocument();
  });

  // A cut in the middle of a range splits it in two.
  it('says split for a range cut in its middle', async () => {
    useAnnotationStore.setState({ annotations: [tag('t1', 5, 40)] });
    await openPanel();
    expect(
      await screen.findByRole('button', { name: /^Split 1 tagged range \(frames 10.10\)/ }),
    ).toBeInTheDocument();
  });

  it('says each, shortened and split, when there are both', async () => {
    useAnnotationStore.setState({
      annotations: [tag('t1', 5, 40), tag('t2', 10, 30), tag('t3', 10, 10)],
    });
    await openPanel();
    expect(
      await screen.findByRole('button', {
        name: /Delete 1 annotation, shorten 1 tagged range, split 1 tagged range/,
      }),
    ).toBeInTheDocument();
  });
});

/**
 * Deleting a label across frames also deletes the tracked shapes found there,
 * on the server at once. Ctrl+Z brings back only the user's own shapes, and
 * the toast says so.
 */
describe('what the delete says it did', () => {
  beforeEach(() => {
    useToastStore.setState({ toasts: [] });
    useTrackingStore.getState().reset();
    useAnnotationStore.setState({
      annotations: [tag('t1', 10, 10)],
      undoStack: [],
      readOnly: false,
      shapesLocked: null,
    });
  });
  const said = () => useToastStore.getState().toasts.map((t) => t.message);

  it('says Ctrl+Z undoes it when only the person’s own annotations go', async () => {
    await openPanel();
    fireEvent.click(await screen.findByRole('button', { name: /Delete 1 annotation/ }));
    expect(said()).toEqual(['Deleted 1 “Walking” annotation (frames 10–10) · Ctrl+Z to undo']);
  });

  it('says tracked shapes there are deleted for good', async () => {
    useTrackingStore.setState({
      objects: [{ id: 'o1', owner_id: 'me', label_id: 'l1', step: 1 } as TrackedObject],
      frames: { o1: [[8, 12, 1]] },
    });
    await openPanel();
    fireEvent.click(await screen.findByRole('button', { name: /Delete 1 annotation/ }));
    expect(said()).toEqual([
      'Deleted 2 “Walking” annotations (frames 10–10) · Tracked shapes there are deleted for good. Ctrl+Z brings back the rest.',
    ]);
  });
});

/** On a CT scan the panel speaks of slices, counted from 1 in its boxes too. */
describe('delete across slices', () => {
  beforeEach(() => {
    useScanStore.getState().setIsScan(true);
    useAnnotationStore.setState({ annotations: [tag('t1', 10, 10)] });
  });
  afterEach(() => useScanStore.getState().setIsScan(false));

  it('shows and reads slice numbers from 1', async () => {
    await openPanel();
    expect(screen.getByText(/Delete across slices/)).toBeInTheDocument();
    // On stored frame 10: slice 11.
    expect(
      await screen.findByRole('button', { name: /Delete 1 annotation \(slices 11.11\)/ }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('From')).toHaveValue('11');
    const to = screen.getByRole('spinbutton');
    expect(to).toHaveValue(11);
    // Slice 6 typed is stored frame 5: the range 5 to 10 still contains the tag.
    fireEvent.change(to, { target: { value: '6' } });
    expect(
      await screen.findByRole('button', { name: /Delete 1 annotation \(slices 6.11\)/ }),
    ).toBeInTheDocument();
    // From is the slice on screen: it has no pin.
    expect(screen.queryByRole('button', { name: /Set From to the current slice/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Set To to the current slice/ })).toBeInTheDocument();
  });
});

describe('the label list', () => {
  afterEach(() => useEditorUIStore.setState({ workspaceMode: 'standard' }));

  // In Shapes mode the list starts on a shape label (not a text label such as
  // "Free text"), and a long name does not push the list past the panel's edge.
  it('starts on a shape label in Shapes mode, and can be narrower than a long name', async () => {
    labelList.current = [
      { id: 'txt', name: 'Free text', color: '#999', label_type: 'text' },
      { id: 'ev', name: 'Incision', color: '#f00', label_type: 'event' },
      {
        id: 'long',
        name: 'Very long label name for a surgical instrument',
        color: '#0f0',
        label_type: 'shape',
      },
      { id: 'organ', name: 'Organ', color: '#00f', label_type: 'shape' },
    ];
    useEditorUIStore.setState({ workspaceMode: 'standard', activeLabelId: null });
    await openPanel();
    const list = screen.getByRole<HTMLSelectElement>('combobox');
    expect(list.value).toBe('long');
    expect(list.className).toMatch(/\bmin-w-0\b/);
  });

  it('starts on the active label when it is one of the mode’s', async () => {
    labelList.current = [
      { id: 'txt', name: 'Free text', color: '#999', label_type: 'text' },
      { id: 'long', name: 'Tool', color: '#0f0', label_type: 'shape' },
      { id: 'organ', name: 'Organ', color: '#00f', label_type: 'shape' },
      { id: 'ev', name: 'Incision', color: '#f00', label_type: 'event' },
    ];
    useEditorUIStore.setState({ workspaceMode: 'standard', activeLabelId: 'organ' });
    await openPanel();
    expect(screen.getByRole<HTMLSelectElement>('combobox').value).toBe('organ');
  });
});

/** From is the frame on screen, and a click on the timeline sets To. */
describe('the range', () => {
  beforeEach(() => {
    useEditorUIStore.setState({ deleteRangeDragEnd: null, deleteRangePreview: null });
    useAnnotationStore.setState({ annotations: [] });
  });

  it('opens on the current frame each time', async () => {
    await openPanel();
    expect(useEditorUIStore.getState().deleteRangePreview).toEqual([10, 10]);
    act(() => useEditorUIStore.setState({ deleteRangeActive: false }));
    act(() => usePlaybackStore.setState({ currentFrame: 42 }));
    act(() => useEditorUIStore.setState({ deleteRangeActive: true }));
    expect(screen.getByLabelText('From')).toHaveValue('42');
    expect(screen.getByRole('spinbutton')).toHaveValue(42);
    expect(useEditorUIStore.getState().deleteRangePreview).toEqual([42, 42]);
  });

  it('moves From with the frame on screen, and keeps To', async () => {
    await openPanel();
    act(() => useEditorUIStore.setState({ deleteRangeDragEnd: 30 }));
    act(() => usePlaybackStore.setState({ currentFrame: 20 }));
    expect(screen.getByLabelText('From')).toHaveValue('20');
    expect(screen.getByRole('spinbutton')).toHaveValue(30);
    expect(useEditorUIStore.getState().deleteRangePreview).toEqual([20, 30]);
  });

  it('takes its end from a drag on the timeline, within the sample', async () => {
    await openPanel();
    act(() => useEditorUIStore.setState({ deleteRangeDragEnd: 30 }));
    expect(useEditorUIStore.getState().deleteRangePreview).toEqual([10, 30]);
    // The drag is taken once.
    expect(useEditorUIStore.getState().deleteRangeDragEnd).toBeNull();
    act(() => useEditorUIStore.setState({ deleteRangeDragEnd: 500 }));
    expect(useEditorUIStore.getState().deleteRangePreview).toEqual([10, 99]);
  });

  it('gives the band as From then To, also when To is before From', async () => {
    await openPanel();
    act(() => useEditorUIStore.setState({ deleteRangeDragEnd: 4 }));
    expect(useEditorUIStore.getState().deleteRangePreview).toEqual([10, 4]);
    expect(screen.getByLabelText('From')).toHaveValue('10');
    expect(screen.getByRole('spinbutton')).toHaveValue(4);
  });

  it('ignores a drag while it is closed', async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <DeleteRangePanel workspaceId="ws1" />
      </QueryClientProvider>,
    );
    await flushPending();
    act(() => useEditorUIStore.setState({ deleteRangeDragEnd: 30 }));
    expect(useEditorUIStore.getState().deleteRangeDragEnd).toBe(30);
  });
});
