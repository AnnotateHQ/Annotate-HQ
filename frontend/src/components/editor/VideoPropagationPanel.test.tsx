import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import VideoPropagationPanel, { EDITOR_PROPAGATE_MAX } from './VideoPropagationPanel';
import {
  useAnnotationStore,
  useEditorUIStore,
  usePlaybackStore,
  useViewportStore,
} from '../../stores/editor';
import type { EditorAnnotation } from '../../stores/editor';
import { useAuthStore } from '../../stores/authStore';
import { useToastStore } from '../../stores/toastStore';
import { useScanStore } from '../../stores/editor/scanStore';

const fetchPropagationLimit = vi.fn();
vi.mock('../../api/ai', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  fetchPropagationLimit: (...a: unknown[]) => fetchPropagationLimit(...a),
}));
const startTrackingRun = vi.fn();
vi.mock('../../api/tracking', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  startTrackingRun: (...a: unknown[]) => startTrackingRun(...a),
}));
vi.mock('../../hooks/useTracking', () => ({ refreshTracking: vi.fn() }));

/**
 * The panel asks the server what fits before starting. Up to 600 frames
 * forward (fewer when memory is short) run from the editor, all in the AI
 * service's memory at once. Longer propagations run on the server as a Track
 * run of this one object. The user is not told about the server, and sees only
 * one short warning about drift.
 */

const seed: EditorAnnotation = {
  id: 'ann-1',
  labelId: 'label-1',
  labelName: 'Car',
  labelColor: '#f00',
  frameNumber: 50,
  type: 'polygon',
  geometry: [
    [0, 0],
    [10, 0],
    [10, 10],
  ],
  source: 'manual',
  visible: true,
  createdById: 'me',
};

function openPanel(
  annotations: EditorAnnotation[] = [seed],
  save: () => Promise<boolean> = vi.fn(async () => true),
) {
  useAnnotationStore.setState({ annotations, isDirty: false, readOnly: false, undoStack: [] });
  usePlaybackStore.setState({
    currentFrame: 50,
    totalFrames: 2000,
    rangeStart: 0,
    rangeEnd: null,
  });
  useViewportStore.setState({ videoSize: { width: 1280, height: 720 } });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter initialEntries={['/editor/s1']}>
        <Routes>
          <Route path="/editor/:sampleId" element={<VideoPropagationPanel save={save} />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  // Setting the trigger AFTER render matches the real flow (context menu click);
  // the panel picks it up from the store and enters the configuration step.
  act(() => useEditorUIStore.getState().setPropagateAnnotationId('ann-1'));
  return save;
}

const forward = () => screen.getByRole('spinbutton', { name: /Propagate forward/ });
const back = () => screen.getByRole('spinbutton', { name: /also back/ });
/** A mask an earlier run made for the object, on a later frame. */
const mask = (id: string, frameNumber: number): EditorAnnotation => ({
  ...seed,
  id,
  frameNumber,
  source: 'propagated',
  trackId: 't1',
});
const drift = /Risk of drift\. Better: annotate a few frames, then use the Track button/;
/** Waits for the limit to arrive and the panel to offer a server run. */
const onServer = async () => {
  await screen.findByText(drift);
  return screen.getByRole('button', { name: /^Propagate [\d,]+ frames/ });
};

describe('VideoPropagationPanel: in the editor or on the server', () => {
  beforeEach(() => {
    useEditorUIStore.getState().setPropagateAnnotationId(null);
    useAuthStore.setState({ user: { id: 'me' } } as never);
    useToastStore.setState({ toasts: [] });
    startTrackingRun.mockResolvedValue({ id: 'run-1' });
  });
  afterEach(() => {
    vi.clearAllMocks();
    useAnnotationStore.setState({ annotations: [] });
    usePlaybackStore.setState({ keptOnly: false, keyframes: null });
    useEditorUIStore.setState({ everyFrame: false });
  });

  // The panel uses the word Propagate throughout, because the toolbar's Track
  // is a different tool.
  it('uses the word Propagate, not Track', async () => {
    fetchPropagationLimit.mockResolvedValue({ max_frames: 601, ceiling: 601, limiting: 'config' });
    openPanel();
    expect(
      await screen.findByRole('spinbutton', { name: /Propagate forward/ }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Propagate \d+ frames/ })).toBeInTheDocument();
    expect(screen.queryByText(/\bTrack\b/)).toBeNull();
  });

  it('asks about the size the server will receive, not the raw video size', async () => {
    fetchPropagationLimit.mockResolvedValue({ max_frames: 500, ceiling: 600, limiting: 'ram' });
    openPanel();
    await waitFor(() => expect(fetchPropagationLimit).toHaveBeenCalled());
    // 1280x720 downscaled so the long side is 1024 -> 1024x576.
    expect(fetchPropagationLimit).toHaveBeenCalledWith(1024, 576);
  });

  it('asks again every 15 seconds while a range is being chosen', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fetchPropagationLimit.mockResolvedValue({ max_frames: 500, ceiling: 600, limiting: 'ram' });
      openPanel();
      await waitFor(() => expect(fetchPropagationLimit).toHaveBeenCalledTimes(1));
      await act(() => vi.advanceTimersByTimeAsync(15_000));
      expect(fetchPropagationLimit).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs in the editor up to 600 frames forward (601 in all), with no warning', async () => {
    fetchPropagationLimit.mockResolvedValue({ max_frames: 601, ceiling: 601, limiting: 'config' });
    openPanel();
    await waitFor(() => expect(fetchPropagationLimit).toHaveBeenCalled());
    expect(EDITOR_PROPAGATE_MAX).toBe(601);
    fireEvent.change(forward(), { target: { value: '600' } });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /^Propagate 601 frames/ })).toBeEnabled(),
    );
    expect(screen.queryByText(drift)).toBeNull();
    fireEvent.change(forward(), { target: { value: '601' } });
    expect(await screen.findByText(drift)).toBeInTheDocument();
  });

  // Only the forward frames decide whether the run goes to the server, which
  // goes forward only and would leave out any frames back. Frames back are
  // allowed only as far as they fit beside the forward ones.
  it('decides on the frames forward, and takes back only what fits beside them', async () => {
    fetchPropagationLimit.mockResolvedValue({ max_frames: 601, ceiling: 601, limiting: 'config' });
    openPanel();
    await waitFor(() => expect(fetchPropagationLimit).toHaveBeenCalled());
    fireEvent.change(forward(), { target: { value: '590' } });
    fireEvent.change(back(), { target: { value: '20' } });
    expect(
      await screen.findByRole('button', { name: /^Propagate 601 frames \(40–640\)/ }),
    ).toBeEnabled();
    expect(screen.queryByText(drift)).toBeNull();
    expect(back()).toHaveAttribute('max', '10');
    fireEvent.change(forward(), { target: { value: '601' } });
    expect(await onServer()).toHaveAccessibleName(/^Propagate 602 frames \(50–651\)/);
  });

  it('past 600 frames forward, tracks the object on the server, with one short warning', async () => {
    fetchPropagationLimit.mockResolvedValue({ max_frames: 601, ceiling: 601, limiting: 'config' });
    const save = openPanel();
    await waitFor(() => expect(fetchPropagationLimit).toHaveBeenCalled());
    fireEvent.change(forward(), { target: { value: '1949' } });
    const button = await onServer();
    expect(button).toHaveAccessibleName(/^Propagate 1,950 frames \(50–1999\)/);
    // The server is not mentioned.
    expect(screen.queryByText(/server/i)).toBeNull();
    fireEvent.click(button);
    await waitFor(() => expect(startTrackingRun).toHaveBeenCalled());
    expect(startTrackingRun).toHaveBeenCalledWith({
      sample_id: 's1',
      end_frame: 1999,
      seed_ids: ['ann-1'],
    });
    // Nothing unsaved: no save asked for.
    expect(save).not.toHaveBeenCalled();
    expect(useToastStore.getState().toasts.map((t) => t.message)).toContain(
      'Tracking started. Progress shows at the top.',
    );
  });

  // A long Propagate from a shape of the final set, by the person who has it,
  // runs in the final set: it starts from that shape and adds to the final set.
  it('past 600 frames from a final-set shape, tracks in the final set', async () => {
    fetchPropagationLimit.mockResolvedValue({ max_frames: 601, ceiling: 601, limiting: 'config' });
    useAnnotationStore.setState({ finalLayer: true });
    try {
      openPanel([{ ...seed, isFinal: true }]);
      await waitFor(() => expect(fetchPropagationLimit).toHaveBeenCalled());
      fireEvent.change(forward(), { target: { value: '1949' } });
      fireEvent.click(await onServer());
      await waitFor(() => expect(startTrackingRun).toHaveBeenCalled());
      expect(startTrackingRun.mock.calls[0]![0]).toMatchObject({
        seed_ids: ['ann-1'],
        is_final: true,
      });
    } finally {
      useAnnotationStore.setState({ finalLayer: false });
    }
  });

  it('goes to the server sooner when memory is short', async () => {
    fetchPropagationLimit.mockResolvedValue({ max_frames: 40, ceiling: 600, limiting: 'ram' });
    openPanel();
    // The default 101 frames are more than fit now.
    expect(await onServer()).toBeEnabled();
  });

  it('saves first, and starts from the shape under its saved id', async () => {
    fetchPropagationLimit.mockResolvedValue({ max_frames: 10, ceiling: 600, limiting: 'ram' });
    const save = vi.fn(async () => {
      useAnnotationStore.setState({ renamedIds: { 'ann-1': 'srv-1' }, isDirty: false });
      return true;
    });
    openPanel([seed], save);
    useAnnotationStore.setState({ isDirty: true });
    fireEvent.click(await onServer());
    await waitFor(() => expect(startTrackingRun).toHaveBeenCalled());
    expect(save).toHaveBeenCalled();
    expect(startTrackingRun.mock.calls[0]![0]).toMatchObject({ seed_ids: ['srv-1'] });
  });

  it('does not start when the save fails, and says so', async () => {
    fetchPropagationLimit.mockResolvedValue({ max_frames: 10, ceiling: 600, limiting: 'ram' });
    openPanel(
      [seed],
      vi.fn(async () => false),
    );
    useAnnotationStore.setState({ isDirty: true });
    fireEvent.click(await onServer());
    await waitFor(() =>
      expect(useToastStore.getState().toasts.map((t) => t.message)).toContain(
        'Your changes could not be saved, so tracking did not start.',
      ),
    );
    expect(startTrackingRun).not.toHaveBeenCalled();
  });

  it("replaces an earlier run's masks of it in that range, as an editor run would", async () => {
    fetchPropagationLimit.mockResolvedValue({ max_frames: 10, ceiling: 600, limiting: 'ram' });
    const save = openPanel([{ ...seed, trackId: 't1' }, mask('m60', 60), mask('m70', 70)]);
    fireEvent.click(await onServer());
    await waitFor(() => expect(startTrackingRun).toHaveBeenCalled());
    await waitFor(() =>
      expect(useAnnotationStore.getState().annotations.map((a) => a.id)).toEqual(['ann-1']),
    );
    // Removed once the run has started, and saved then.
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("counts a reduced frame rate sample's own frames, the only ones it goes through", async () => {
    fetchPropagationLimit.mockResolvedValue({ max_frames: 601, ceiling: 601, limiting: 'config' });
    usePlaybackStore.setState({
      keptOnly: true,
      keyframes: Array.from({ length: 200 }, (_, i) => i * 10),
    });
    openPanel();
    await waitFor(() => expect(fetchPropagationLimit).toHaveBeenCalled());
    expect(
      await screen.findByRole('button', { name: /^Propagate 101 frames \(50–1050\)/ }),
    ).toBeEnabled();
    // To the end of the sample: 194 of its frames after this one.
    expect(forward()).toHaveAttribute('max', '194');
    fireEvent.change(forward(), { target: { value: '600' } });
    expect(
      await screen.findByRole('button', { name: /^Propagate 195 frames \(50–1990\)/ }),
    ).toBeEnabled();
    expect(screen.queryByText(drift)).toBeNull();
  });

  it("looks at every frame there when chosen, still counting the sample's frames", async () => {
    fetchPropagationLimit.mockResolvedValue({ max_frames: 601, ceiling: 601, limiting: 'config' });
    usePlaybackStore.setState({
      keptOnly: true,
      keyframes: Array.from({ length: 200 }, (_, i) => i * 10),
    });
    useEditorUIStore.setState({ everyFrame: true });
    openPanel();
    // 100 of its frames forward are 1,001 frames for SAM2, more than an editor
    // run allows.
    expect(await onServer()).toHaveAccessibleName(/^Propagate 101 frames \(50–1050\)/);
    fireEvent.change(forward(), { target: { value: '50' } });
    expect(
      await screen.findByRole('button', { name: /^Propagate 51 frames \(50–550\)/ }),
    ).toBeEnabled();
    expect(screen.queryByText(drift)).toBeNull();
    // 501 frames forward leave room for all 5 of its frames back (50 frames).
    expect(back()).toHaveAttribute('max', '5');
    fireEvent.change(forward(), { target: { value: '100' } });
    fireEvent.click(await onServer());
    await waitFor(() => expect(startTrackingRun).toHaveBeenCalled());
    expect(startTrackingRun.mock.calls[0]![0]).toMatchObject({
      end_frame: 1050,
      every_frame: true,
    });
  });

  it("keeps the user's hand-drawn shapes of it in that range, as the run does", async () => {
    fetchPropagationLimit.mockResolvedValue({ max_frames: 10, ceiling: 600, limiting: 'ram' });
    // A hand-drawn shape that a Track run made part of the object.
    const drawn = { ...mask('d65', 65), source: 'manual' as const };
    openPanel([{ ...seed, trackId: 't1' }, mask('m60', 60), drawn]);
    fireEvent.click(await onServer());
    await waitFor(() => expect(startTrackingRun).toHaveBeenCalled());
    await waitFor(() =>
      expect(useAnnotationStore.getState().annotations.map((a) => a.id)).toEqual(['ann-1', 'd65']),
    );
  });

  it('keeps those masks when tracking does not start', async () => {
    fetchPropagationLimit.mockResolvedValue({ max_frames: 10, ceiling: 600, limiting: 'ram' });
    startTrackingRun.mockRejectedValue({
      response: { status: 409, data: { detail: 'A Track run is already going on this sample.' } },
    });
    const save = openPanel([{ ...seed, trackId: 't1' }, mask('m60', 60), mask('m70', 70)]);
    fireEvent.click(await onServer());
    await waitFor(() =>
      expect(useToastStore.getState().toasts.map((t) => t.message)).toContain(
        'A Track run is already going on this sample.',
      ),
    );
    expect(useAnnotationStore.getState().annotations.map((a) => a.id)).toEqual([
      'ann-1',
      'm60',
      'm70',
    ]);
    expect(useAnnotationStore.getState().isDirty).toBe(false);
    expect(save).not.toHaveBeenCalled();
  });

  // On a CT scan it said "frames", and its numbers started from 0 while its
  // heading said "from slice 51".
  it('speaks of slices on a CT scan, counted from 1', async () => {
    fetchPropagationLimit.mockResolvedValue({ max_frames: 601, ceiling: 601, limiting: 'config' });
    useScanStore.getState().setIsScan(true);
    try {
      openPanel();
      expect(await screen.findByText(/from slice 51/)).toBeInTheDocument();
      fireEvent.change(back(), { target: { value: '10' } });
      expect(screen.getByText('slices →')).toBeInTheDocument();
      expect(screen.getByText(/slices \(optional\)/)).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: 'Propagate 111 slices (41–151)' }),
      ).toBeInTheDocument();
      expect(screen.queryByText(/\bframes?\b/)).toBeNull();
    } finally {
      useScanStore.getState().setIsScan(false);
    }
  });

  it('blocks nothing when the limit cannot be fetched', async () => {
    // The service being unreachable must not lock the feature: the server
    // re-checks at init, so the panel just proceeds with 600.
    fetchPropagationLimit.mockResolvedValue(null);
    openPanel();
    await waitFor(() => expect(fetchPropagationLimit).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: /^Propagate 101 frames/ })).toBeEnabled();
  });
});

// Propagate on a shape (its menu, or the button under the canvas) opens the panel; while the range
// is chosen, dragging the band's end on the timeline sets how far forward to go.
describe('VideoPropagationPanel: choosing the range', () => {
  beforeEach(() => {
    useEditorUIStore.setState({ propagateAnnotationId: null, propagationDragEnd: null });
    useAuthStore.setState({ user: { id: 'me' } } as never);
    fetchPropagationLimit.mockResolvedValue({ max_frames: 601, ceiling: 601, limiting: 'config' });
  });
  afterEach(() => {
    vi.clearAllMocks();
    useAnnotationStore.setState({ annotations: [] });
  });

  it('takes the request once', async () => {
    openPanel();
    expect(await screen.findByRole('spinbutton', { name: /Propagate forward/ })).toHaveValue(100);
    expect(useEditorUIStore.getState().propagateAnnotationId).toBeNull();
  });

  it('takes To from a click on the timeline, and keeps a number typed after it', async () => {
    openPanel();
    await screen.findByRole('spinbutton', { name: /Propagate forward/ });
    act(() => useEditorUIStore.getState().setPropagationDragEnd(80));
    expect(forward()).toHaveValue(30);
    expect(useEditorUIStore.getState().propagationDragEnd).toBeNull();
    fireEvent.change(forward(), { target: { value: '12' } });
    expect(forward()).toHaveValue(12);
    act(() => useEditorUIStore.getState().setPropagationDragEnd(120));
    expect(forward()).toHaveValue(70);
  });

  // From is the frame on screen: when it moves, To stays, and the run starts
  // from the object's shape on the new frame, if it has one there.
  it('moves From with the frame on screen, from the object’s shape there', async () => {
    openPanel([{ ...seed, trackId: 't1' }, mask('m60', 60)]);
    await screen.findByRole('spinbutton', { name: /Propagate forward/ });
    act(() => useEditorUIStore.getState().setPropagationDragEnd(150));
    expect(useEditorUIStore.getState().propagationPreviewRange).toEqual([50, 150]);

    act(() => usePlaybackStore.setState({ currentFrame: 55 }));
    expect(useEditorUIStore.getState().propagationPreviewRange).toEqual([55, 150]);
    expect(forward()).toHaveValue(95);
    expect(screen.getByText('This object has no shape on this frame.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Propagate \d+ frames/ })).toBeDisabled();

    act(() => usePlaybackStore.setState({ currentFrame: 60 }));
    expect(forward()).toHaveValue(90);
    expect(screen.queryByText('This object has no shape on this frame.')).toBeNull();
    expect(screen.getByText(/from frame 60/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Propagate \d+ frames/ })).toBeEnabled();
  });

  it('closes the setup on Escape, and clears the band', async () => {
    openPanel();
    await screen.findByRole('spinbutton', { name: /Propagate forward/ });
    act(() => useEditorUIStore.getState().setPropagationSetupCancel(true));
    expect(screen.queryByRole('spinbutton', { name: /Propagate forward/ })).toBeNull();
    expect(useEditorUIStore.getState().propagationPreviewRange).toBeNull();
    expect(useEditorUIStore.getState().propagationSetupCancel).toBe(false);
  });

  it('starts again from the shape when Propagate is asked again', async () => {
    openPanel([{ ...seed, trackId: 't1' }, mask('m1', 90)]);
    // The earlier run reached frame 90.
    expect(await screen.findByRole('spinbutton', { name: /Propagate forward/ })).toHaveValue(40);
    fireEvent.change(forward(), { target: { value: '7' } });
    act(() => useEditorUIStore.getState().setPropagateAnnotationId('ann-1'));
    expect(forward()).toHaveValue(40);
  });
});
