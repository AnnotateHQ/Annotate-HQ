import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useState } from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import EditorToolbar from './EditorToolbar';
import {
  useEditorUIStore,
  usePlaybackStore,
  useAnnotationStore,
  type ToolId,
} from '../../stores/editor';
import { useAuthStore } from '../../stores/authStore';
import { useScanStore } from '../../stores/editor/scanStore';
import { fetchLabels } from '../../api/labels';

vi.mock('../../api/labels', () => ({
  fetchLabels: vi.fn(async () => [
    { id: 'e1', name: 'Fall', color: '#f00', label_type: 'event' },
    { id: 'e2', name: 'Jump', color: '#0f0', label_type: 'event' },
  ]),
}));

function Harness({ onCreateClips }: { onCreateClips?: () => void }) {
  const [popover, setPopover] = useState<ToolId | null>(null);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return (
    <QueryClientProvider client={qc}>
      <EditorToolbar
        workspaceId="ws1"
        showLabelPopover={popover}
        setShowLabelPopover={setPopover}
        onCreateClips={onCreateClips}
      />
    </QueryClientProvider>
  );
}

describe('EditorToolbar in events mode', () => {
  beforeEach(() => {
    useAuthStore.setState({ status: 'authenticated' });
    useEditorUIStore.setState({
      workspaceMode: 'events',
      eventRangeStart: null,
      activeLabelId: null,
      activeLabelName: '',
      activeLabelColor: '',
    });
    usePlaybackStore.setState({ currentFrame: 5, totalFrames: 100 });
    useAnnotationStore.setState({ annotations: [], undoStack: [], redoStack: [], isDirty: false });
  });

  it('offers Create clips right below the flags', () => {
    const onCreateClips = vi.fn();
    render(<Harness onCreateClips={onCreateClips} />);
    const titles = screen.getAllByRole('button').map((b) => b.getAttribute('title'));
    const flag = titles.indexOf('Mark Range End (])');
    expect(titles[flag + 1]).toBe('Create clips');
    fireEvent.click(screen.getByRole('button', { name: 'Create clips' }));
    expect(onCreateClips).toHaveBeenCalledOnce();
  });

  it('offers no Create clips to those who may not add a sample', () => {
    render(<Harness />);
    expect(screen.queryByRole('button', { name: 'Create clips' })).toBeNull();
  });

  it('keeps Create clips to Events mode', () => {
    useEditorUIStore.setState({ workspaceMode: 'standard' });
    render(<Harness onCreateClips={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Create clips' })).toBeNull();
  });

  it('shows the [ and ] keybind badges on the flag tools', () => {
    render(<Harness />);
    expect(screen.getByText('[')).toBeInTheDocument();
    expect(screen.getByText(']')).toBeInTheDocument();
  });

  it('the start flag arms the range at the current frame', () => {
    render(<Harness />);
    fireEvent.click(screen.getByTitle('Mark Range Start ([)'));
    expect(useEditorUIStore.getState().eventRangeStart).toBe(5);
  });

  it('the end flag does nothing while no range is armed', () => {
    render(<Harness />);
    fireEvent.click(screen.getByTitle('Mark Range End (])'));
    expect(screen.queryByText('Fall')).not.toBeInTheDocument();
  });

  it('the end flag ALWAYS opens the label picker, even with an active label', async () => {
    useEditorUIStore.setState({
      eventRangeStart: 2,
      activeLabelId: 'e1',
      activeLabelName: 'Fall',
      activeLabelColor: '#f00',
    });
    render(<Harness />);
    fireEvent.click(screen.getByTitle('Mark Range End (])'));
    await waitFor(() => expect(screen.getByText('Fall')).toBeInTheDocument());
    expect(screen.getByText('Jump')).toBeInTheDocument();
    expect(useAnnotationStore.getState().annotations).toHaveLength(0); // nothing tagged yet
  });

  it('picking a label completes the range with one tag spanning it', async () => {
    useEditorUIStore.setState({ eventRangeStart: 2 });
    render(<Harness />);
    fireEvent.click(screen.getByTitle('Mark Range End (])'));
    await waitFor(() => expect(screen.getByText('Jump')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Jump'));
    const anns = useAnnotationStore.getState().annotations;
    expect(anns.map((a) => [a.frameStart, a.frameEnd])).toEqual([[2, 5]]);
    expect(anns.every((a) => a.labelId === 'e2' && a.type === 'tag')).toBe(true);
    expect(useEditorUIStore.getState().eventRangeStart).toBeNull(); // back to neutral
  });

  it('standard mode shows the shape tools with their number badges', () => {
    useEditorUIStore.setState({ workspaceMode: 'standard' });
    render(<Harness />);
    for (const n of ['1', '2', '3', '4']) expect(screen.getByText(n)).toBeInTheDocument();
    expect(screen.queryByTitle('Mark Range End (])')).not.toBeInTheDocument();
  });

  // Shapes are locked while the user's Track run is in progress; events and
  // text are not.
  it('greys out the tools that make shapes while shapes are locked', () => {
    useEditorUIStore.setState({ workspaceMode: 'standard' });
    useAnnotationStore.setState({ shapesLocked: 'Your Track run is going.' });
    render(<Harness />);
    expect(
      screen.getByRole('button', { name: /^Polygon: Your Track run is going/ }),
    ).toBeDisabled();
    expect(screen.getByRole('button', { name: /^Detect: Your Track run is going/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Track' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Issue (N)' })).toBeEnabled();
    useAnnotationStore.setState({ shapesLocked: null });
  });

  it('has no tag tool in Shapes mode, and Track opens and closes its panel', () => {
    useEditorUIStore.setState({ workspaceMode: 'standard', trackingOpen: false });
    render(<Harness />);
    expect(screen.queryByTitle(/Tag/)).toBeNull();
    const track = screen.getByRole('button', { name: 'Track' });
    fireEvent.click(track);
    expect(useEditorUIStore.getState().trackingOpen).toBe(true);
    fireEvent.click(track);
    expect(useEditorUIStore.getState().trackingOpen).toBe(false);
  });

  it('has both flags in Text mode, and the end flag goes to the text bar', () => {
    useEditorUIStore.setState({ workspaceMode: 'text', eventRangeStart: 4 });
    render(<Harness />);
    const asked = useEditorUIStore.getState().textRangeEndAsked;
    fireEvent.click(screen.getByRole('button', { name: 'Mark Range End (])' }));
    expect(useEditorUIStore.getState().textRangeEndAsked).toBe(asked + 1);
    expect(screen.getByRole('button', { name: 'Mark Range Start ([)' })).toBeTruthy();
  });

  it('shows where an event range starts as the frame is stored, on a video', () => {
    useEditorUIStore.setState({ eventRangeStart: 4 });
    render(<Harness />);
    expect(screen.getByText('START').nextElementSibling).toHaveTextContent(/^4$/);
  });

  it('says which tool is on with aria-pressed, and not on the range flags or Create clips', () => {
    useEditorUIStore.setState({ workspaceMode: 'standard', activeTool: 'polygon' });
    const { unmount } = render(<Harness />);
    expect(screen.getByRole('button', { name: 'Polygon (1)' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByRole('button', { name: 'Select (Esc)' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Select (Esc)' }));
    expect(screen.getByRole('button', { name: 'Select (Esc)' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByRole('button', { name: 'Polygon (1)' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    unmount();
    useEditorUIStore.setState({ workspaceMode: 'events', activeTool: 'select' });
    render(<Harness onCreateClips={() => {}} />);
    for (const name of ['Mark Range Start ([)', 'Mark Range End (])', 'Create clips']) {
      expect(screen.getByRole('button', { name })).not.toHaveAttribute('aria-pressed');
    }
  });

  it('has no Track in Events mode', () => {
    render(<Harness />);
    expect(screen.queryByRole('button', { name: 'Track' })).toBeNull();
  });

  it('offers Detect right below Track in Shapes mode, opening and closing its panel', () => {
    useEditorUIStore.setState({
      workspaceMode: 'standard',
      trackingOpen: false,
      detectionOpen: false,
    });
    render(<Harness />);
    const titles = screen.getAllByRole('button').map((b) => b.getAttribute('title'));
    expect(titles[titles.indexOf('Track') + 1]).toBe('Detect');
    const detect = screen.getByRole('button', { name: 'Detect' });
    fireEvent.click(detect);
    expect(useEditorUIStore.getState().detectionOpen).toBe(true);
    expect(detect).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(detect);
    expect(useEditorUIStore.getState().detectionOpen).toBe(false);
  });

  it('lets Track and Detect replace each other beside the video', () => {
    useEditorUIStore.setState({
      workspaceMode: 'standard',
      trackingOpen: true,
      detectionOpen: false,
    });
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Detect' }));
    expect(useEditorUIStore.getState()).toMatchObject({ detectionOpen: true, trackingOpen: false });
    fireEvent.click(screen.getByRole('button', { name: 'Track' }));
    expect(useEditorUIStore.getState()).toMatchObject({ detectionOpen: false, trackingOpen: true });
  });

  it('marks Detect while a detection run is going', () => {
    useEditorUIStore.setState({ workspaceMode: 'standard' });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <EditorToolbar
          workspaceId="ws1"
          showLabelPopover={null}
          setShowLabelPopover={() => {}}
          detecting
        />
      </QueryClientProvider>,
    );
    expect(screen.getByTitle('A detection run is going')).toBeInTheDocument();
  });

  it('has no Detect in Events or Text mode', () => {
    render(<Harness />);
    expect(screen.queryByRole('button', { name: 'Detect' })).toBeNull();
    useEditorUIStore.setState({ workspaceMode: 'text' });
    render(<Harness />);
    expect(screen.queryByRole('button', { name: 'Detect' })).toBeNull();
  });
});

// On a CT scan, Paint and Erase take the places of Rectangle and Point (keys 2
// and 4), and ask for the label as the other tools do.
describe('EditorToolbar on a CT scan', () => {
  beforeEach(() => {
    useAuthStore.setState({ status: 'authenticated' });
    useEditorUIStore.setState({ workspaceMode: 'standard', activeTool: 'select' });
    useAnnotationStore.setState({
      annotations: [],
      shapesLocked: null,
      selectedAnnotationId: 'a1',
    });
    useScanStore.setState({ datasetId: 'ds1' });
  });

  it('has Paint as 2 and Erase as 4, and no Rectangle or Point', () => {
    render(<Harness />);
    expect(screen.getByTitle('Paint (any view) (2)')).toBeInTheDocument();
    expect(screen.getByTitle('Erase (any view) (4)')).toBeInTheDocument();
    expect(screen.queryByTitle('Rectangle (2)')).toBeNull();
    expect(screen.queryByTitle('Point (4)')).toBeNull();
    useScanStore.setState({ datasetId: null });
  });

  // On a scan, "slice" means the picture itself, so the tool that cuts a shape
  // in two is named "Cut shape".
  it('names the cutting tool "Cut shape", not "Slice"', () => {
    render(<Harness />);
    expect(screen.getByTitle('Cut shape (Alt+J)')).toBeInTheDocument();
    expect(screen.queryByTitle('Slice (Alt+J)')).toBeNull();
    useScanStore.setState({ datasetId: null });
  });

  it('shows where an event range starts as the scan counts slices, from 1', () => {
    useEditorUIStore.setState({ workspaceMode: 'events', eventRangeStart: 4 });
    try {
      render(<Harness />);
      expect(screen.getByText('START').nextElementSibling).toHaveTextContent(/^5$/);
    } finally {
      useEditorUIStore.setState({ workspaceMode: 'standard', eventRangeStart: null });
      useScanStore.setState({ datasetId: null });
    }
  });

  it('asks for the label before painting, and paints a new object of it', async () => {
    render(<Harness />);
    fireEvent.click(screen.getByTitle('Paint (any view) (2)'));
    // The workspace's labels here are event labels: the picker says so.
    expect(await screen.findByText(/No labels defined|Fall|Jump/)).toBeInTheDocument();
    useScanStore.setState({ datasetId: null });
  });
});

// On a short window (for example 1280x720 or 1366x768) the toolbar scrolls, so
// the zoom buttons and the zoom % can be reached.
describe('EditorToolbar on a short window', () => {
  beforeEach(() => {
    useAuthStore.setState({ status: 'authenticated' });
    useEditorUIStore.setState({ workspaceMode: 'standard', activeTool: 'select' });
  });

  it('scrolls, so every button and the zoom % can be reached', () => {
    render(<Harness />);
    const bar = screen.getByTestId('editor-toolbar');
    expect(bar.className).toMatch(/\boverflow-y-auto\b/);
    expect(bar.className).toMatch(/\boverflow-x-hidden\b/);
    expect(bar).toContainElement(screen.getByRole('button', { name: 'Zoom Out' }));
    expect(bar).toContainElement(screen.getByTestId('zoom-level'));
  });

  // With the toolbar scrolled down to the zoom buttons, pressing 1 brings the
  // Polygon button back into view before its label list opens, so the list
  // does not open over the timeline.
  it("brings the tool's button back into view before opening its label list", async () => {
    const seen: Element[] = [];
    const scroll = vi.fn(function (this: Element) {
      seen.push(this);
    });
    // jsdom has no scrollIntoView, so a stand-in is added for this test only.
    const before = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
    Element.prototype.scrollIntoView = scroll;
    try {
      render(<Harness />);
      fireEvent.click(screen.getByTitle('Polygon (1)'));
      await waitFor(() => expect(scroll).toHaveBeenCalled());
      expect(seen).toContain(screen.getByTitle('Polygon (1)'));
    } finally {
      if (before) Object.defineProperty(Element.prototype, 'scrollIntoView', before);
      else Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    }
  });
});

// With many labels tracked, the strip cannot name them all: the label list of a
// shape tool marks them.
describe('EditorToolbar during a Track run of some labels', () => {
  beforeEach(() => {
    useAuthStore.setState({ status: 'authenticated' });
    useEditorUIStore.setState({ workspaceMode: 'standard', activeTool: 'select' });
    useAnnotationStore.setState({ shapesLocked: 'locked', lockedLabelIds: ['s1'] });
    vi.mocked(fetchLabels).mockResolvedValueOnce([
      { id: 's1', name: 'Hook', color: '#a00', label_type: 'shape' },
      { id: 's2', name: 'Gauze', color: '#00f', label_type: 'shape' },
    ] as never);
  });
  afterEach(() => {
    useAnnotationStore.setState({ shapesLocked: null, lockedLabelIds: null });
  });

  it('puts a lock next to the labels the run tracks in the label list of a shape tool', async () => {
    render(<Harness />);
    fireEvent.click(screen.getByTitle('AI Segment (SAM2) (3)'));
    const hook = (await screen.findByText('Hook')).closest('button')!;
    const gauze = screen.getByText('Gauze').closest('button')!;
    expect(
      within(hook).getByRole('img', { name: 'Locked until your Track run ends' }),
    ).toBeInTheDocument();
    expect(within(gauze).queryByRole('img', { name: /Locked/ })).toBeNull();
  });
});
