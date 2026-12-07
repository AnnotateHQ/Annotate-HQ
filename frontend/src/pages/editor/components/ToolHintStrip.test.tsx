import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import ToolHintStrip, { type RunsNow } from './ToolHintStrip';
import { useAuthStore } from '@/stores/authStore';
import {
  useAnnotationStore,
  useEditorUIStore,
  usePlaybackStore,
  type ToolId,
} from '@/stores/editor';
import { useTrackingStore } from '@/stores/editor/trackingStore';

const getSystemStats = vi.fn();
vi.mock('@/api/ai', () => ({ getSystemStats: () => getSystemStats() }));

const STATS = {
  device: 'cuda',
  model_loaded: true,
  video_model_loaded: false,
  vram: { used_gb: 2, total_gb: 16, percent: 12, headroom_ok: true },
  propagation: { active: false, progress: 0, queued: 0 },
};
const NO_RUNS: RunsNow = {
  trackingNow: false,
  detectingNow: false,
  segmentingNow: false,
  serverRunNow: false,
  detection: null,
  segment: null,
};

async function showStrip(activeTool: ToolId, runs: RunsNow = NO_RUNS) {
  const view = render(
    <ToolHintStrip activeTool={activeTool} scanBrushing={false} runs={runs} detailed={false} />,
  );
  await act(() => vi.advanceTimersByTimeAsync(0));
  return view;
}

describe('ToolHintStrip: your Track run', () => {
  const TRACKING: RunsNow = { ...NO_RUNS, trackingNow: true, serverRunNow: true };
  beforeEach(() => {
    vi.useFakeTimers();
    useAuthStore.setState({ status: 'authenticated' });
    getSystemStats.mockResolvedValue(STATS);
    useTrackingStore.setState({ labels: { l1: { name: 'Hook', color: '#f00' } } });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    useAuthStore.setState({ status: 'booting' });
    useAnnotationStore.setState({ shapesLocked: null, lockedLabelIds: null });
  });

  // The labels are named only in the hover: a run may track many.
  it('says the tracked labels are locked, naming them in the hover', async () => {
    useAnnotationStore.setState({ shapesLocked: 'locked', lockedLabelIds: ['l1'] });
    await showStrip('select', TRACKING);
    expect(screen.getByText('Tracked labels are locked until it ends')).toHaveAttribute(
      'title',
      'Locked: Hook',
    );
  });

  it('says every shape is locked by a run of every label', async () => {
    useAnnotationStore.setState({ shapesLocked: 'locked', lockedLabelIds: null });
    await showStrip('select', TRACKING);
    expect(
      screen.getByText('Shapes cannot be used until it ends · Events and Text can be used'),
    ).toBeInTheDocument();
  });
});

describe('ToolHintStrip: a model being trained', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useAuthStore.setState({ status: 'authenticated' });
    getSystemStats.mockResolvedValue({ ...STATS, training: true });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    useAuthStore.setState({ status: 'booting' });
  });

  // People using AI from the editor go first: a training pauses while they do,
  // so AI Segment is not slower and the strip says nothing about it.
  it('is not mentioned with AI Segment', async () => {
    await showStrip('ai_tools');
    expect(screen.getByText('AI Segment (SAM2)')).toBeInTheDocument();
    expect(screen.getByText('GPU')).toBeInTheDocument();
    expect(screen.queryByText(/being trained|slower/)).not.toBeInTheDocument();
  });
});

describe('ToolHintStrip: changing an outline', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useAuthStore.setState({ status: 'authenticated', user: { id: 'u1' } } as never);
    getSystemStats.mockResolvedValue({ ...STATS, training: false });
    usePlaybackStore.setState({ currentFrame: 2 });
    useEditorUIStore.setState({ workspaceMode: 'standard', redrawing: false, redrawArmed: false });
    useAnnotationStore.setState({
      annotations: [
        {
          id: 'p1',
          labelId: 'l1',
          labelName: 'Liver',
          labelColor: '#a855f7',
          frameNumber: 2,
          type: 'polygon',
          geometry: [
            [10, 10],
            [90, 10],
            [90, 90],
          ],
          source: 'segmented',
          visible: true,
          createdById: 'u1',
        },
      ],
      selectedAnnotationId: 'p1',
      readOnly: false,
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    useAuthStore.setState({ status: 'booting' });
    useAnnotationStore.setState({ annotations: [], selectedAnnotationId: null });
    useEditorUIStore.setState({ redrawing: false });
  });

  it('shows the shape bar while an own outline on this frame is selected', async () => {
    await showStrip('select');
    expect(screen.getByTestId('shape-bar')).toBeInTheDocument();
    expect(screen.getByText('Liver')).toBeInTheDocument();
  });

  it.each<[string, () => void]>([
    [
      'someone else drew it',
      () =>
        useAnnotationStore.setState({
          annotations: [{ ...useAnnotationStore.getState().annotations[0]!, createdById: 'u2' }],
        }),
    ],
    ['it is on another frame', () => usePlaybackStore.setState({ currentFrame: 3 })],
    ['the editor is read-only', () => useAnnotationStore.setState({ readOnly: true })],
    ['nothing is selected', () => useAnnotationStore.setState({ selectedAnnotationId: null })],
  ])('shows no shape bar when %s', async (_why, change) => {
    change();
    await showStrip('select');
    expect(screen.queryByTestId('shape-bar')).not.toBeInTheDocument();
  });

  it('says how to redraw while a part of an outline is redrawn', async () => {
    useEditorUIStore.setState({ redrawing: true });
    await showStrip('select');
    expect(screen.queryByTestId('shape-bar')).not.toBeInTheDocument();
    expect(screen.getByText('Redraw part')).toBeInTheDocument();
    expect(screen.getByText('Click another dot of the outline to finish')).toBeInTheDocument();
  });

  // No strip is see-through: the picture under it never makes it hard to read.
  it.each<[string, ToolId, () => void]>([
    ['Polygon', 'polygon', () => useAnnotationStore.setState({ selectedAnnotationId: null })],
    ['AI Segment', 'ai_tools', () => useAnnotationStore.setState({ selectedAnnotationId: null })],
    ['the cut tool', 'slice', () => useAnnotationStore.setState({ selectedAnnotationId: null })],
    ['Redraw part', 'select', () => useEditorUIStore.setState({ redrawing: true })],
  ])('has a solid background with %s', async (_name, tool, setUp) => {
    setUp();
    getSystemStats.mockResolvedValue({ ...STATS, training: false });
    const { container } = await showStrip(tool);
    const strip = container.firstElementChild!;
    expect(strip).toHaveClass('bg-[#1e293b]');
    expect(strip.className).not.toMatch(/bg-\[#1e293b\]\//);
  });

  it('says how to cut a shape with the cut tool', async () => {
    useAnnotationStore.setState({ selectedAnnotationId: null });
    await showStrip('slice');
    expect(screen.getByText('Slice')).toBeInTheDocument();
    expect(
      screen.getByText('Click two points across a shape to cut it in two'),
    ).toBeInTheDocument();
  });
});
