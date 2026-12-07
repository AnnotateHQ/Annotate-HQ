import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import LabelsSidebar from './LabelsSidebar';
import { useEditorUIStore, usePlaybackStore, useAnnotationStore } from '../../stores/editor';
import { useAuthStore } from '../../stores/authStore';
import { useScanStore } from '../../stores/editor/scanStore';
import { fetchLabels } from '../../api/labels';
import { setAiBaseModel } from '../../api/ai';

vi.mock('../../api/labels', () => ({
  fetchLabels: vi.fn(async () => [
    { id: 'e1', name: 'Fall', color: '#f00', label_type: 'event' },
    { id: 'e2', name: 'Jump', color: '#0f0', label_type: 'event' },
    { id: 't1', name: 'Blood', color: '#f00', label_type: 'text', sort_order: 0 },
    { id: 't0', name: 'Notes', color: '#999', label_type: 'text', sort_order: 1, free_text: true },
  ]),
  reorderLabels: vi.fn(async () => {}),
}));

function renderSidebar() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <LabelsSidebar workspaceId="ws1" />
    </QueryClientProvider>,
  );
}

describe('LabelsSidebar in events mode', () => {
  beforeEach(() => {
    useEditorUIStore.setState({
      workspaceMode: 'events',
      eventRangeStart: null,
      activeLabelId: null,
      autoAdvanceOnTag: false,
    });
    usePlaybackStore.setState({ currentFrame: 10, totalFrames: 100 });
    useAnnotationStore.setState({ annotations: [], undoStack: [], redoStack: [], isDirty: false });
    useAuthStore.setState({ user: null });
  });

  it('shows the number keycap next to each event label', async () => {
    renderSidebar();
    expect(await screen.findByText('Fall')).toBeInTheDocument();
    expect(screen.getByText('1')).toBeInTheDocument();
    expect(screen.getByText('2')).toBeInTheDocument();
  });

  it('clicking a label tags the current frame', async () => {
    renderSidebar();
    fireEvent.click(await screen.findByText('Fall'));
    const anns = useAnnotationStore.getState().annotations;
    expect(anns).toHaveLength(1);
    expect(anns[0]).toMatchObject({ labelId: 'e1', frameNumber: 10, type: 'tag' });
  });

  it('clicking the same label again removes the tag (toggle)', async () => {
    renderSidebar();
    fireEvent.click(await screen.findByText('Fall'));
    fireEvent.click(screen.getByText('Fall'));
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
  });

  it('with a range armed, clicking a label tags every frame of the range', async () => {
    useEditorUIStore.setState({ eventRangeStart: 7 });
    renderSidebar();
    fireEvent.click(await screen.findByText('Jump'));
    const spans = useAnnotationStore.getState().annotations.map((a) => [a.frameStart, a.frameEnd]);
    expect(spans).toEqual([[7, 10]]);
    expect(useEditorUIStore.getState().eventRangeStart).toBeNull();
  });

  it('standard (Shapes) mode never lists event labels', async () => {
    // Each mode lists only its own labels. An event label listed in Shapes mode
    // could be chosen as the active label there, yet nothing it produced would
    // be visible in that mode.
    useEditorUIStore.setState({ workspaceMode: 'standard' });
    renderSidebar();
    await screen.findByText('Shape Labels');
    expect(screen.queryByText('Fall')).not.toBeInTheDocument();
    expect(screen.queryByText('Events')).not.toBeInTheDocument();
  });

  it('numbers Free text 1 in Text mode, as the text bar does, wherever it was put', async () => {
    useEditorUIStore.setState({ workspaceMode: 'text' });
    renderSidebar();
    await screen.findByText('Notes');
    const order = screen.getAllByText(/^(Notes|Blood)$/).map((el) => el.textContent);
    expect(order).toEqual(['Notes', 'Blood']);
    expect(screen.getByText(/1 is Free text/)).toBeInTheDocument();
  });

  it('shows the keys in Text mode, with no next-frame switch: Tab goes on', async () => {
    useEditorUIStore.setState({ workspaceMode: 'text' });
    renderSidebar();
    await screen.findByText('Blood');
    expect(screen.getByText('Text keys')).toBeInTheDocument();
    expect(screen.getByText(/to note labels on frames/)).toBeInTheDocument();
    expect(screen.getByText('1')).toBeInTheDocument();
    expect(screen.getByText('2')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Go to the next frame/ })).toBeNull();
  });

  it('a click on a text label does what its number does, through the text bar', async () => {
    useEditorUIStore.setState({ workspaceMode: 'text', textNoteAsked: { labelId: '', n: 0 } });
    renderSidebar();
    fireEvent.click(await screen.findByText('Blood'));
    expect(useEditorUIStore.getState().textNoteAsked).toEqual({ labelId: 't1', n: 1 });
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
    expect(screen.queryByText('Active')).toBeNull();
  });

  it('marks the text labels the person has on this frame', async () => {
    useEditorUIStore.setState({ workspaceMode: 'text' });
    useAnnotationStore.setState({
      annotations: [
        {
          id: 'x1',
          labelId: 't1',
          labelName: 'Blood',
          labelColor: '#f00',
          frameNumber: 5,
          frameStart: 5,
          frameEnd: 12,
          type: 'text',
          geometry: [],
          source: 'manual',
          visible: true,
        },
      ],
    });
    renderSidebar();
    const row = (await screen.findByText('Blood')).closest('[draggable]')!;
    const notes = screen.getByText('Notes').closest('[draggable]')!;
    expect(row.className).toContain('border-l-slate-500');
    expect(notes.className).not.toContain('border-l-slate-500');
  });
});

describe('LabelsSidebar on a CT scan', () => {
  beforeEach(() => {
    useEditorUIStore.setState({ workspaceMode: 'events', eventRangeStart: null });
    useAnnotationStore.setState({ annotations: [], undoStack: [], redoStack: [], isDirty: false });
  });
  afterEach(() => useScanStore.getState().setIsScan(false));

  it('says the number keys mark slices', async () => {
    useScanStore.getState().setIsScan(true);
    renderSidebar();
    expect(await screen.findByText(/to mark slices/)).toBeInTheDocument();
    expect(screen.getByText('Go to the next slice after marking')).toBeInTheDocument();
    expect(screen.queryByText(/tag frames/)).toBeNull();
  });

  it('and tag frames on a video, in plain words', async () => {
    const { container } = renderSidebar();
    expect(await screen.findByText(/to tag frames/)).toBeInTheDocument();
    expect(screen.getByText('Go to the next frame after tagging')).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/keybind/i);
  });
});

describe('LabelsSidebar with AI Segment', () => {
  beforeEach(() => {
    vi.mocked(fetchLabels).mockResolvedValueOnce([
      { id: 's1', name: 'Liver', color: '#a00', label_type: 'shape' },
      { id: 's2', name: 'Blood', color: '#f00', label_type: 'shape' },
      { id: 's3', name: 'Tool', color: '#00f', label_type: 'shape' },
    ] as never);
    useEditorUIStore.setState({
      workspaceMode: 'standard',
      activeTool: 'ai_tools',
      finetuneModelByLabel: { s1: { id: 'm1', name: 'Liver L' } },
      baseSizeByLabel: { s2: 'surgisam2' },
    });
  });
  afterEach(() => {
    setAiBaseModel('large');
    useEditorUIStore.setState({ finetuneModelByLabel: {}, baseSizeByLabel: {} });
  });

  // SurgiSAM2 is a SAM2 fine-tuned elsewhere: it is marked as a model trained here is.
  it('marks a label on a trained model or on SurgiSAM2 as tuned, not one on base SAM2', async () => {
    renderSidebar();
    await screen.findByText('Tool');
    expect(screen.getAllByText('tuned').map((b) => b.getAttribute('title'))).toEqual([
      'AI Segment uses the fine-tuned model “Liver L” for this label (instead of base SAM2)',
      'AI Segment uses the fine-tuned model “SurgiSAM2” for this label (instead of base SAM2)',
    ]);
  });

  it('marks every label when the workspace uses SurgiSAM2', async () => {
    setAiBaseModel('surgisam2');
    renderSidebar();
    await screen.findByText('Tool');
    expect(screen.getAllByText('tuned')).toHaveLength(3);
  });
});

// With many labels tracked, the strip cannot name them all: the list marks them.
describe('LabelsSidebar during a Track run of some labels', () => {
  beforeEach(() => {
    vi.mocked(fetchLabels).mockResolvedValueOnce([
      { id: 's1', name: 'Hook', color: '#a00', label_type: 'shape' },
      { id: 's2', name: 'Gauze', color: '#00f', label_type: 'shape' },
    ] as never);
    useEditorUIStore.setState({ workspaceMode: 'standard', activeTool: 'select' });
  });
  afterEach(() => {
    useAnnotationStore.setState({ shapesLocked: null, lockedLabelIds: null });
  });

  it('puts a lock next to the labels the run tracks, and none next to the others', async () => {
    useAnnotationStore.setState({ shapesLocked: 'locked', lockedLabelIds: ['s1'] });
    renderSidebar();
    const hook = (await screen.findByText('Hook')).parentElement!;
    const gauze = screen.getByText('Gauze').parentElement!;
    expect(
      within(hook).getByRole('img', { name: 'Locked until your Track run ends' }),
    ).toHaveAttribute('title', 'Locked until your Track run ends');
    expect(within(gauze).queryByRole('img', { name: /Locked/ })).toBeNull();
  });

  it('puts a lock next to every label for a run of every label, and none without a run', async () => {
    useAnnotationStore.setState({ shapesLocked: 'locked', lockedLabelIds: null });
    const { unmount } = renderSidebar();
    await screen.findByText('Gauze');
    expect(screen.getAllByRole('img', { name: /Locked/ })).toHaveLength(2);
    unmount();
    useAnnotationStore.setState({ shapesLocked: null, lockedLabelIds: null });
    vi.mocked(fetchLabels).mockResolvedValueOnce([
      { id: 's1', name: 'Hook', color: '#a00', label_type: 'shape' },
    ] as never);
    renderSidebar();
    await screen.findByText('Hook');
    expect(screen.queryByRole('img', { name: /Locked/ })).toBeNull();
  });
});
