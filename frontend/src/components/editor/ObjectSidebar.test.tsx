import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import ObjectSidebar from './ObjectSidebar';
import {
  useAnnotationStore,
  useEditorUIStore,
  usePlaybackStore,
  type EditorAnnotation,
} from '../../stores/editor';
import { useAuthStore } from '../../stores/authStore';
import { useScanStore } from '../../stores/editor/scanStore';

// Mock of the workspace's labels, fetched when the sidebar is given a workspace.
const { fetchLabels } = vi.hoisted(() => ({ fetchLabels: vi.fn() }));
vi.mock('../../api/labels', () => ({ fetchLabels: (...a: unknown[]) => fetchLabels(...a) }));
// The annotator names and the adjudications, asked for only when the page
// shows other people's annotations.
const { getAnnotators, listAdjudications } = vi.hoisted(() => ({
  getAnnotators: vi.fn(async () => []),
  listAdjudications: vi.fn(async () => []),
}));
vi.mock('../../api/agreement', () => ({ getAnnotators }));
vi.mock('../../api/adjudications', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/adjudications')>()),
  listAdjudications,
}));

const box: EditorAnnotation = {
  id: 'box',
  labelId: 'l1',
  labelName: 'Car',
  labelColor: '#0f0',
  frameNumber: 3,
  type: 'bounding_box',
  geometry: [
    [0, 0],
    [10, 0],
    [10, 10],
    [0, 10],
  ],
  groupId: 2,
  instanceId: 1,
  source: 'manual',
  visible: true,
  createdById: 'u-me',
};

function renderSidebar() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ObjectSidebar sampleId="s-1" />
    </QueryClientProvider>,
  );
}

describe('the Details fields take whole numbers, 0 or more', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'u-me' } } as never);
    usePlaybackStore.setState({ currentFrame: 3 });
    useEditorUIStore.setState({ workspaceMode: 'standard', hiddenAnnotatorIds: new Set() });
    useAnnotationStore.setState({
      annotations: [box],
      selectedAnnotationId: null,
      readOnly: false,
      undoStack: [],
      redoStack: [],
    });
  });

  const selectBox = () => {
    // The sidebar clears the selection when the frame changes, and its first
    // render counts as a frame change, so select only after it has rendered.
    fireEvent.click(screen.getByText('Car'));
  };

  it('stores a whole number typed in Group', () => {
    renderSidebar();
    selectBox();
    fireEvent.change(screen.getByLabelText('Group:'), { target: { value: '7' } });
    expect(useAnnotationStore.getState().annotations[0]!.groupId).toBe(7);
  });

  it('never stores a negative group: it is marked, and the stored value comes back on leaving', () => {
    // The server refuses a negative group, which would make every save of the
    // sample fail.
    renderSidebar();
    selectBox();
    const group = screen.getByLabelText('Group:');
    fireEvent.change(group, { target: { value: '-' } });
    fireEvent.change(group, { target: { value: '-1' } });
    expect(useAnnotationStore.getState().annotations[0]!.groupId).toBe(2);
    expect(group).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('Whole number, 0 or more');
    fireEvent.blur(group);
    expect(group).toHaveValue('2');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('never stores a fraction in Instance', () => {
    renderSidebar();
    selectBox();
    fireEvent.change(screen.getByLabelText('Instance:'), { target: { value: '1.5' } });
    expect(useAnnotationStore.getState().annotations[0]!.instanceId).toBe(1);
  });

  // Undo, or the shape changed elsewhere, shows in the field, and a half-typed value goes.
  it('shows a value changed elsewhere', () => {
    renderSidebar();
    selectBox();
    const group = screen.getByLabelText('Group:');
    fireEvent.change(group, { target: { value: '-' } });
    expect(group).toHaveAttribute('aria-invalid', 'true');
    act(() => useAnnotationStore.setState({ annotations: [{ ...box, groupId: 5 }] }));
    expect(group).toHaveValue('5');
    expect(group).not.toHaveAttribute('aria-invalid');
  });

  it('empties a field to no value', () => {
    renderSidebar();
    selectBox();
    fireEvent.change(screen.getByLabelText('Group:'), { target: { value: '' } });
    expect(useAnnotationStore.getState().annotations[0]!.groupId).toBeNull();
  });
});

/** A label deleted from the workspace while the editor is open. The save
 *  refuses shapes that use it, so the list marks them. */
describe('a shape whose label was deleted', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'u-me' } } as never);
    usePlaybackStore.setState({ currentFrame: 3 });
    useEditorUIStore.setState({ workspaceMode: 'standard', hiddenAnnotatorIds: new Set() });
    useAnnotationStore.setState({ annotations: [box], selectedAnnotationId: null });
  });

  const renderWithWorkspace = () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ObjectSidebar workspaceId="ws-1" sampleId="s-1" />
      </QueryClientProvider>,
    );
  };

  it('is marked in the list once the labels say it is gone', async () => {
    fetchLabels.mockResolvedValue([{ id: 'l2', name: 'Bike', color: '#00f' }]);
    renderWithWorkspace();
    expect(await screen.findByText('Label deleted')).toHaveAttribute(
      'title',
      expect.stringMatching(/Delete this shape before saving/),
    );
  });

  // A Track run or TotalSegmentator adds shapes, and a reload brings them back
  // in the server's order: the list keeps the labels' order, then the
  // objects', on every frame.
  it('lists the shapes in the labels’ order, then by object', async () => {
    fetchLabels.mockResolvedValue([
      { id: 'l2', name: 'Bike', color: '#00f' },
      { id: 'l1', name: 'Car', color: '#0f0' },
    ]);
    useAnnotationStore.setState({
      annotations: [
        { ...box, id: 'car5', groupId: 5 },
        { ...box, id: 'bike', labelId: 'l2', labelName: 'Bike', groupId: 9 },
        box,
      ],
    });
    renderWithWorkspace();
    await waitFor(() =>
      expect(screen.getAllByText(/^(Bike|Car)$/).map((e) => e.textContent)).toEqual([
        'Bike',
        'Car',
        'Car',
      ]),
    );
    fireEvent.click(screen.getAllByText('Car')[0]!);
    expect(useAnnotationStore.getState().selectedAnnotationId).toBe('box');
  });

  it('is not marked while its label is there', async () => {
    fetchLabels.mockResolvedValue([{ id: 'l1', name: 'Car', color: '#0f0' }]);
    renderWithWorkspace();
    await screen.findByText('Car');
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText('Label deleted')).not.toBeInTheDocument();
  });
});

// R on a row of the Objects list deletes that shape, as R on the video deletes
// the shape under the pointer, without using the bin button each time.
describe('the row under the pointer', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'u-me' } } as never);
    usePlaybackStore.setState({ currentFrame: 3 });
    useEditorUIStore.setState({ workspaceMode: 'standard', hiddenAnnotatorIds: new Set() });
    useAnnotationStore.setState({
      annotations: [box],
      selectedAnnotationId: null,
      hoveredAnnotationId: null,
      hoveredVertex: { annotationId: 'box', index: 0 },
      readOnly: false,
    });
  });

  it('is the shape under the pointer, for R, until the pointer leaves it', () => {
    renderSidebar();
    const row = screen.getByText('Car').closest('div.group')!;
    fireEvent.mouseEnter(row);
    expect(useAnnotationStore.getState().hoveredAnnotationId).toBe('box');
    // A vertex hovered on the video earlier is cleared, so R does not act on it.
    expect(useAnnotationStore.getState().hoveredVertex).toBeNull();
    fireEvent.mouseLeave(row);
    expect(useAnnotationStore.getState().hoveredAnnotationId).toBeNull();
  });
});

describe("other people's annotations", () => {
  beforeEach(() => {
    getAnnotators.mockClear();
    listAdjudications.mockClear();
    usePlaybackStore.setState({ currentFrame: 3 });
    useEditorUIStore.setState({ workspaceMode: 'standard', hiddenAnnotatorIds: new Set() });
    useAnnotationStore.setState({ annotations: [box], selectedAnnotationId: null });
  });

  it('asks for annotator names and adjudications only when they are shown', async () => {
    useAuthStore.setState({ user: { id: 'u-me' } } as never);
    useAnnotationStore.setState({
      annotations: [box, { ...box, id: 'theirs', createdById: 'u-other' }],
    });
    renderSidebar();
    await vi.waitFor(() => expect(getAnnotators).toHaveBeenCalledWith('s-1'));
    expect(listAdjudications).toHaveBeenCalledWith('s-1');
  });

  it('asks for neither while nobody is signed in (a session that ended)', async () => {
    useAuthStore.setState({ user: null } as never);
    renderSidebar();
    await new Promise((r) => setTimeout(r, 0));
    expect(getAnnotators).not.toHaveBeenCalled();
    expect(listAdjudications).not.toHaveBeenCalled();
  });
});

describe('the count beside "Objects on"', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'u-me' } } as never);
    usePlaybackStore.setState({ currentFrame: 3 });
    useEditorUIStore.setState({ workspaceMode: 'standard', hiddenAnnotatorIds: new Set() });
  });

  // Two strokes painted as one object on a CT slice, which do not touch, are
  // two shapes of one object, as the server counts it.
  it('counts objects, not shapes', () => {
    useAnnotationStore.setState({
      annotations: [box, { ...box, id: 'piece' }, { ...box, id: 'other', groupId: 5 }],
      selectedAnnotationId: null,
    });
    renderSidebar();
    expect(screen.getByTestId('frame-object-count')).toHaveTextContent('2');
  });
});

/** An event over a stretch of frames is listed on each of its frames, as its
 *  badge on the picture is, so it can be selected and edited from any of them. */
describe('an event over a stretch of frames', () => {
  const incision: EditorAnnotation = {
    id: 'ev',
    labelId: 'l9',
    labelName: 'Incision',
    labelColor: '#f00',
    frameNumber: 100,
    frameStart: 100,
    frameEnd: 120,
    type: 'tag',
    geometry: [],
    source: 'manual',
    visible: true,
    createdById: 'u-me',
  };

  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'u-me' } } as never);
    useEditorUIStore.setState({ workspaceMode: 'events', hiddenAnnotatorIds: new Set() });
    useAnnotationStore.setState({ annotations: [incision], selectedAnnotationId: null });
  });

  it.each([100, 110, 120])('is listed on frame %i', (frame) => {
    usePlaybackStore.setState({ currentFrame: frame });
    renderSidebar();
    expect(screen.getByText('Incision')).toBeInTheDocument();
  });

  it('is not listed after its last frame', () => {
    usePlaybackStore.setState({ currentFrame: 121 });
    renderSidebar();
    expect(screen.queryByText('Incision')).not.toBeInTheDocument();
  });

  // An event picked from its badge on the picture is selected before the tab
  // opens: the tab shows it rather than clearing it.
  it('keeps an event selected before the tab opened, on a frame it covers', () => {
    usePlaybackStore.setState({ currentFrame: 110 });
    useAnnotationStore.setState({ selectedAnnotationId: 'ev' });
    renderSidebar();
    expect(useAnnotationStore.getState().selectedAnnotationId).toBe('ev');
    expect(screen.getByLabelText('Start:')).toHaveValue('100');
  });

  it('clears a selection the frame shown does not have, and on a change of frame', () => {
    usePlaybackStore.setState({ currentFrame: 130 });
    useAnnotationStore.setState({ selectedAnnotationId: 'ev' });
    const view = renderSidebar();
    expect(useAnnotationStore.getState().selectedAnnotationId).toBeNull();
    view.unmount();
    usePlaybackStore.setState({ currentFrame: 110 });
    useAnnotationStore.setState({ selectedAnnotationId: 'ev' });
    renderSidebar();
    act(() => usePlaybackStore.setState({ currentFrame: 111 }));
    expect(useAnnotationStore.getState().selectedAnnotationId).toBeNull();
  });

  // The exports place a tag on the picture of its frame, and the event keys go
  // there: a new start moves the tag's frame with it.
  it('moves to its new first frame when its start changes', () => {
    usePlaybackStore.setState({ currentFrame: 110, clips: null });
    renderSidebar();
    // Selected after the first render, which clears the selection.
    fireEvent.click(screen.getByText('Incision'));
    const start = screen.getByLabelText('Start:');
    fireEvent.change(start, { target: { value: '90' } });
    fireEvent.blur(start);
    const moved = useAnnotationStore.getState().annotations[0]!;
    expect(moved.frameStart).toBe(90);
    expect(moved.frameNumber).toBe(90);
  });

  // On a scan the fields show slices from 1, as the rest of the editor, and a
  // number typed is a slice.
  it('shows and takes slice numbers on a scan', () => {
    useScanStore.setState({ isScan: true });
    try {
      usePlaybackStore.setState({ currentFrame: 110, clips: null });
      renderSidebar();
      expect(screen.getByText(/^Slice marks on slice 111$/)).toBeInTheDocument();
      fireEvent.click(screen.getByText('Incision'));
      expect(screen.getByText('Slice Range')).toBeInTheDocument();
      expect(screen.getByLabelText('Start:')).toHaveValue('101');
      const end = screen.getByLabelText('End:');
      expect(end).toHaveValue('121');
      fireEvent.change(end, { target: { value: '125' } });
      fireEvent.blur(end);
      expect(useAnnotationStore.getState().annotations[0]!.frameEnd).toBe(124);
      // Slice 0 does not exist.
      fireEvent.change(screen.getByLabelText('Start:'), { target: { value: '0' } });
      expect(screen.getByRole('alert')).toHaveTextContent('Whole number, 1 or more');
      expect(useAnnotationStore.getState().annotations[0]!.frameStart).toBe(100);
    } finally {
      useScanStore.setState({ isScan: false });
    }
  });
});
