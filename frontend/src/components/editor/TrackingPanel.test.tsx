import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import TrackingPanel from './TrackingPanel';
import { useAnnotationStore, useEditorUIStore, usePlaybackStore } from '../../stores/editor';
import { useTrackingStore } from '../../stores/editor/trackingStore';
import { useAuthStore } from '../../stores/authStore';
import { useToastStore } from '../../stores/toastStore';
import { setAiBaseModel } from '../../api/ai';
import type { EditorAnnotation } from '../../stores/editor';
import type { TrackedObject, TrackingRun } from '../../api/tracking';
import type { Sample } from '@/types';
import { refreshTracking } from '../../hooks/useTracking';
import { useScanStore } from '../../stores/editor/scanStore';

const start = vi.fn();
const stop = vi.fn();
const resume = vi.fn();
const end = vi.fn();
const remove = vi.fn();
const accept = vi.fn();
vi.mock('../../api/tracking', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  startTrackingRun: (...a: unknown[]) => start(...a),
  stopTrackingRun: (...a: unknown[]) => stop(...a),
  resumeTrackingRun: (...a: unknown[]) => resume(...a),
  endTrackedObject: (...a: unknown[]) => end(...a),
  deleteTrackedObject: (...a: unknown[]) => remove(...a),
  acceptTrackedShapes: (...a: unknown[]) => accept(...a),
}));
vi.mock('../../hooks/useTracking', () => ({ refreshTracking: vi.fn() }));
const getSystemStats = vi.fn();
vi.mock('../../api/ai', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getSystemStats: () => getSystemStats(),
}));

const sample = { id: 's1', name: 'Clip' } as Sample;
const trackButton = () => screen.getByRole('button', { name: /^Track/ });

function run(over: Partial<TrackingRun> = {}): TrackingRun {
  return {
    id: 'r1',
    sample_id: 's1',
    created_by_id: 'me',
    status: 'running',
    start_frame: 0,
    end_frame: 999,
    step: 1,
    frontier: 499,
    frames_total: 1000,
    frames_done: 500,
    seconds_tracking: 100,
    chunk_frames: 500,
    stop_requested: false,
    error: null,
    waiting_for: null,
    phase: 'forward',
    created_at: '2026-11-01T00:00:00Z',
    started_at: null,
    finished_at: null,
    ...over,
  };
}

function object(over: Partial<TrackedObject> = {}): TrackedObject {
  return {
    id: 'o1',
    label_id: 'l1',
    owner_id: 'me',
    number: 2,
    start_frame: 10,
    end_frame: null,
    step: 1,
    tracked_frames: 90,
    first_frame: 10,
    last_frame: 99,
    ...over,
  };
}

const shape = {
  id: 'a1',
  labelId: 'l1',
  labelName: 'Tool',
  labelColor: '#f00',
  frameNumber: 5,
  type: 'polygon',
  geometry: [
    [0, 0],
    [9, 0],
    [9, 9],
  ],
  source: 'manual',
  visible: true,
} as EditorAnnotation;

function show(props: Partial<Parameters<typeof TrackingPanel>[0]> = {}) {
  const client = new QueryClient();
  return render(
    <QueryClientProvider client={client}>
      <TrackingPanel
        sample={sample}
        save={vi.fn(async () => true)}
        accepting={async (run) => {
          await run();
          return true;
        }}
        {...props}
      />
    </QueryClientProvider>,
  );
}

describe('TrackingPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    start.mockResolvedValue(run({ status: 'queued' }));
    useAuthStore.setState({ user: { id: 'me' } as never });
    useTrackingStore.getState().reset();
    useTrackingStore.setState({ labels: { l1: { name: 'Tool', color: '#f00' } } });
    useAnnotationStore.setState({ annotations: [], isDirty: false, readOnly: false });
    usePlaybackStore.setState({
      currentFrame: 0,
      rangeStart: 0,
      rangeEnd: null,
      totalFrames: 1000,
      keptOnly: false,
      keyframes: null,
    });
    useEditorUIStore.setState({ everyFrame: false });
    useToastStore.setState({ toasts: [] });
  });

  it('on a sample at a reduced frame rate, lets SAM2 look at every frame', async () => {
    useAnnotationStore.setState({ annotations: [{ ...shape, frameNumber: 30 }] });
    usePlaybackStore.setState({ fps: 30, keptOnly: true, keyframes: [0, 30, 60, 90] });
    show({ sample: { ...sample, sample_type: 'reduced_fps' } });
    expect(screen.queryByLabelText('How often')).toBeNull();
    const choice = screen.getByLabelText('SAM2 looks at');
    expect(choice).toHaveDisplayValue("This sample's frames (1 fps)");
    fireEvent.change(choice, { target: { value: 'every' } });
    expect(choice).toHaveDisplayValue('Every frame (30 fps, 30× slower but more precise)');
    // A pick with the mouse gives the editor's keys back.
    choice.focus();
    fireEvent.pointerDown(choice);
    fireEvent.change(choice, { target: { value: 'every' } });
    expect(document.activeElement).not.toBe(choice);
    fireEvent.click(trackButton());
    await waitFor(() => expect(start).toHaveBeenCalled());
    expect(start.mock.calls[0]![0]).toMatchObject({ every_frame: true });
  });

  it('says that drawing on several frames avoids drift, and that Detect can start it', async () => {
    useAnnotationStore.setState({ annotations: [shape] });
    show();
    expect(
      screen.getByText(
        /Drawing each object on several frames is recommended: SAM2 restarts from each drawing, which avoids drift\. Objects found by Detect can also start tracking\./,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/close this page|added as you view/)).toBeNull();
    fireEvent.click(trackButton());
    await waitFor(() =>
      expect(useToastStore.getState().toasts[0]?.message).toBe('Tracking started.'),
    );
  });

  it('will not start with nothing drawn, and says so', () => {
    show();
    expect(trackButton()).toBeDisabled();
    expect(
      screen.getByText('Draw an object first, between these frames (a polygon, a box or points).'),
    ).toBeInTheDocument();
  });

  // A run goes forward from the frame on screen, so an object first drawn on
  // frame 5 is tracked from there.
  it('starts where the object is first drawn, and says so on the button', async () => {
    useAnnotationStore.setState({ annotations: [shape] });
    show();
    expect(trackButton()).toHaveTextContent('Track from frame 5 to 999');
    fireEvent.click(trackButton());
    await waitFor(() => expect(start).toHaveBeenCalled());
    expect(start.mock.calls[0]![0]).toEqual({ sample_id: 's1', start_frame: 0 });
  });

  it('starts from the frame on screen, and leaves out what was drawn before it', () => {
    useAnnotationStore.setState({ annotations: [shape, { ...shape, id: 'a2', frameNumber: 80 }] });
    usePlaybackStore.setState({ currentFrame: 50 });
    show();
    expect(screen.getByLabelText('From frame')).toHaveValue('50');
    expect(screen.getByLabelText('From frame')).toHaveAttribute('readonly');
    expect(screen.queryByRole('button', { name: 'Set From to the current frame' })).toBeNull();
    expect(trackButton()).toHaveTextContent('Track from frame 80 to 999');
    act(() => usePlaybackStore.setState({ currentFrame: 90 }));
    expect(screen.getByLabelText('From frame')).toHaveValue('90');
    expect(trackButton()).toBeDisabled();
  });

  it('says so when To is before the frame on screen', () => {
    useAnnotationStore.setState({ annotations: [shape] });
    usePlaybackStore.setState({ currentFrame: 50 });
    show();
    fireEvent.change(screen.getByLabelText('To frame'), { target: { value: '20' } });
    expect(screen.getByText('To is before this frame.')).toBeInTheDocument();
    expect(trackButton()).toBeDisabled();
  });

  it('starts one run on a double click', async () => {
    useAnnotationStore.setState({ annotations: [shape] });
    show();
    fireEvent.click(trackButton());
    fireEvent.click(trackButton());
    await waitFor(() => expect(start).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('sends the CT window on screen, so SAM2 sees the slices as they are shown', async () => {
    useScanStore.setState({ datasetId: 'd1', window: { center: -600, width: 1500 } });
    try {
      useAnnotationStore.setState({ annotations: [shape] });
      show();
      fireEvent.click(trackButton());
      await waitFor(() => expect(start).toHaveBeenCalled());
      expect(start.mock.calls[0]![0]).toMatchObject({
        scan_window: { center: -600, width: 1500 },
      });
    } finally {
      useScanStore.setState({ datasetId: null });
    }
  });

  // If the reply to a start request is lost after the server has created the
  // run, the panel fetches the runs again, so that the run and its Stop button
  // show without waiting up to 30 seconds for the next poll.
  it('asks for the runs again when a start fails, as the run may have started', async () => {
    useAnnotationStore.setState({ annotations: [shape] });
    start.mockRejectedValueOnce(new Error('Network Error'));
    vi.mocked(refreshTracking).mockClear();
    show();
    fireEvent.click(trackButton());
    await waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
    expect(refreshTracking).toHaveBeenCalledWith('s1');
  });

  // When the run that went through appears, the "server could not be reached"
  // error toast is removed, because it no longer applies.
  it('removes the error toast once the run that went through appears', async () => {
    useAnnotationStore.setState({ annotations: [shape] });
    useTrackingStore.setState({ runs: [run({ id: 'old', status: 'done' })] });
    start.mockRejectedValueOnce({ isAxiosError: true, message: 'Network Error' });
    show();
    fireEvent.click(trackButton());
    await waitFor(() =>
      expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([
        'The server could not be reached. Check your connection, then try again.',
      ]),
    );
    // A refresh that lists only the earlier run changes nothing.
    act(() => useTrackingStore.setState({ runs: [run({ id: 'old', status: 'done' })] }));
    expect(useToastStore.getState().toasts).toHaveLength(1);
    act(() =>
      useTrackingStore.setState({
        runs: [run({ id: 'new', status: 'queued' }), run({ id: 'old', status: 'done' })],
      }),
    );
    expect(useToastStore.getState().toasts).toEqual([]);
    expect(screen.getByRole('button', { name: /Stop/ })).toBeInTheDocument();
  });

  it('keeps the error toast when the start was refused rather than lost', async () => {
    useAnnotationStore.setState({ annotations: [shape] });
    start.mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 409, data: { detail: 'You already have a run going. Stop it first.' } },
    });
    show();
    fireEvent.click(trackButton());
    await waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
    act(() => useTrackingStore.setState({ runs: [run({ id: 'other', status: 'running' })] }));
    expect(useToastStore.getState().toasts).toHaveLength(1);
  });

  it('tracks one label when one is chosen', async () => {
    useAnnotationStore.setState({
      annotations: [
        shape,
        { ...shape, id: 'a2', labelId: 'l2', labelName: 'Gauze', frameNumber: 40 },
      ],
    });
    show();
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'l2' } });
    expect(trackButton()).toHaveTextContent('Track from frame 40 to 999');
    fireEvent.click(trackButton());
    await waitFor(() => expect(start).toHaveBeenCalled());
    expect(start.mock.calls[0]![0]).toEqual({
      sample_id: 's1',
      start_frame: 0,
      label_ids: ['l2'],
    });
  });

  // Each label is tracked with its paired fine-tuned model, or with the base
  // SAM2 model when none is paired.
  it('shows which SAM2 model each label is tracked with', () => {
    useAnnotationStore.setState({
      annotations: [
        shape,
        { ...shape, id: 'a2', labelId: 'l2', labelName: 'Gauze', frameNumber: 40 },
      ],
    });
    useEditorUIStore.setState({ finetuneModelByLabel: {} });
    const { unmount } = show();
    expect(screen.getByText('Model: base SAM2, Large.')).toBeInTheDocument();
    unmount();
    useEditorUIStore.setState({ finetuneModelByLabel: { l1: { id: 'm1', name: 'Tool L' } } });
    show();
    expect(
      screen.getByText(
        'Model: Tool with the fine-tuned “Tool L”. Other labels with base SAM2, Large.',
      ),
    ).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'l2' } });
    expect(screen.getByText('Model: base SAM2, Large.')).toBeInTheDocument();
    useEditorUIStore.setState({ finetuneModelByLabel: {} });
  });

  // A label on plain SAM2 can have a size of its own.
  it("names a label's own size of the base model", () => {
    useAnnotationStore.setState({
      annotations: [
        shape,
        { ...shape, id: 'a2', labelId: 'l2', labelName: 'Gauze', frameNumber: 40 },
      ],
    });
    useEditorUIStore.setState({ finetuneModelByLabel: {}, baseSizeByLabel: { l1: 'small' } });
    try {
      show();
      expect(
        screen.getByText('Model: Tool with base SAM2, Small. Other labels with base SAM2, Large.'),
      ).toBeInTheDocument();
    } finally {
      useEditorUIStore.setState({ baseSizeByLabel: {} });
    }
  });

  // The base model's size is a workspace setting (Small is the usual choice on
  // a machine without a GPU), so the panel names it.
  it("names the base model's size from the workspace setting", () => {
    useAnnotationStore.setState({ annotations: [shape] });
    useEditorUIStore.setState({ finetuneModelByLabel: {} });
    setAiBaseModel('small');
    try {
      show();
      expect(screen.getByText('Model: base SAM2, Small.')).toBeInTheDocument();
    } finally {
      setAiBaseModel('large');
    }
  });

  it('starts on the frame on screen for an object tracked before it', () => {
    useTrackingStore.setState({ objects: [object()] });
    usePlaybackStore.setState({ currentFrame: 50 });
    show();
    expect(trackButton()).toHaveTextContent('Track from frame 50 to 999');
  });

  it('saves first: a run reads what is on the server', async () => {
    useAnnotationStore.setState({ annotations: [shape], isDirty: true });
    const save = vi.fn(async () => true);
    show({ save });
    fireEvent.click(trackButton());
    await waitFor(() => expect(start).toHaveBeenCalled());
    expect(save).toHaveBeenCalled();
  });

  it('does not start when the save failed', async () => {
    useAnnotationStore.setState({ annotations: [shape], isDirty: true });
    show({ save: vi.fn(async () => false) });
    fireEvent.click(trackButton());
    await waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
    expect(start).not.toHaveBeenCalled();
  });

  // Every frame is tracked: there is no choice of how often.
  it('sends To when it is set, and every frame', async () => {
    useAnnotationStore.setState({ annotations: [shape] });
    usePlaybackStore.setState({ currentFrame: 5 });
    show();
    expect(screen.queryByLabelText('How often')).toBeNull();
    fireEvent.change(screen.getByLabelText('To frame'), { target: { value: '200' } });
    fireEvent.click(trackButton());
    await waitFor(() => expect(start).toHaveBeenCalled());
    expect(start.mock.calls[0]![0]).toEqual({
      sample_id: 's1',
      start_frame: 5,
      end_frame: 200,
    });
  });

  // A list that stays focused after a pick would take editor keys: an arrow
  // key would pick another label.
  it('gives focus back to the editor after a pick with the mouse or Enter', async () => {
    useAnnotationStore.setState({ annotations: [shape] });
    show();
    const list = screen.getByLabelText('Label');
    list.focus();
    fireEvent.pointerDown(list);
    fireEvent.change(list, { target: { value: 'l1' } });
    expect(document.activeElement).not.toBe(list);
    list.focus();
    fireEvent.keyDown(list, { key: 'Enter' });
    await new Promise((r) => setTimeout(r, 0));
    expect(document.activeElement).not.toBe(list);
  });

  // A list opened and closed again without a change keeps the focus, because
  // the page sees no key and no change event while it is open. A letter typed
  // next must not change the list.
  it('lets no letter change a list opened and closed without a change', () => {
    useAnnotationStore.setState({ annotations: [shape] });
    show();
    const list = screen.getByLabelText('Label');
    list.focus();
    fireEvent.pointerDown(list);
    expect(document.activeElement).toBe(list);
    expect(fireEvent.keyDown(list, { key: 'e' })).toBe(false);
    expect(document.activeElement).not.toBe(list);
    list.focus();
    expect(fireEvent.keyDown(list, { key: 'ArrowDown' })).toBe(true);
    expect(document.activeElement).toBe(list);
  });

  // After typing in To, Enter and Escape give focus back to the editor, and a
  // letter is not taken by the field. The same for From, which only shows the
  // frame on screen.
  it('gives focus back from From and To after Enter or Escape, and takes no letter', () => {
    useAnnotationStore.setState({ annotations: [shape] });
    show();
    for (const name of ['From frame', 'To frame']) {
      const box = screen.getByLabelText(name);
      box.focus();
      fireEvent.change(box, { target: { value: '5' } });
      fireEvent.keyDown(box, { key: 'Enter' });
      expect(document.activeElement).not.toBe(box);
      box.focus();
      fireEvent.keyDown(box, { key: 'Escape' });
      expect(document.activeElement).not.toBe(box);
      box.focus();
      expect(fireEvent.keyDown(box, { key: 'e' })).toBe(false);
      expect(document.activeElement).not.toBe(box);
    }
  });

  it('never asks when to stop following an object: the model decides', () => {
    useAnnotationStore.setState({ annotations: [shape] });
    show();
    expect(screen.queryByLabelText('If an object goes out of sight')).toBeNull();
  });

  it('starts from points as well', () => {
    useAnnotationStore.setState({ annotations: [{ ...shape, type: 'point' }] });
    show();
    expect(trackButton()).toBeEnabled();
  });

  it('does not count propagated shapes on other frames as a start', () => {
    useAnnotationStore.setState({ annotations: [{ ...shape, source: 'propagated' }] });
    show();
    expect(trackButton()).toBeDisabled();
  });

  // The server starts only from drawn shapes, so shapes made by Propagate on
  // the frame on screen become the user's own before the save that comes
  // first.
  it('starts from shapes propagated on the frame on screen, made the user’s own first', async () => {
    const propagatedHere = {
      ...shape,
      id: 'pr5',
      source: 'propagated' as const,
      trackId: 'prop-track',
      groupId: 3,
    };
    useAnnotationStore.setState({
      annotations: [
        propagatedHere,
        { ...propagatedHere, id: 'pr6', frameNumber: 6 },
        { ...propagatedHere, id: 'pr5b', labelId: 'l2', labelName: 'Gauze' },
      ],
    });
    usePlaybackStore.setState({ currentFrame: 5 });
    const save = vi.fn(async () => true);
    show({ save });
    expect(trackButton()).toHaveTextContent('Track from frame 5 to 999');
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'l1' } });
    fireEvent.click(trackButton());
    await waitFor(() => expect(start).toHaveBeenCalled());
    expect(save).toHaveBeenCalled();
    const byId = new Map(useAnnotationStore.getState().annotations.map((a) => [a.id, a]));
    expect(byId.get('pr5')).toMatchObject({ source: 'manual', trackId: null, groupId: 3 });
    // Only the chosen label's, and only on that frame.
    expect(byId.get('pr6')).toMatchObject({ source: 'propagated', trackId: 'prop-track' });
    expect(byId.get('pr5b')).toMatchObject({ source: 'propagated', trackId: 'prop-track' });
    expect(start.mock.calls[0]![0]).toEqual({ sample_id: 's1', start_frame: 5, label_ids: ['l1'] });
  });

  it('does not take the shapes of a tracked object as a start', () => {
    useTrackingStore.setState({ objects: [object({ start_frame: 5, first_frame: 5 })] });
    useAnnotationStore.setState({
      annotations: [{ ...shape, source: 'propagated', trackId: 'o1', frameNumber: 5 }],
    });
    usePlaybackStore.setState({ currentFrame: 5 });
    show();
    expect(trackButton()).toBeDisabled();
  });

  it('shows the stretch on the timeline while no run goes, and a drag of its end sets To', () => {
    useAnnotationStore.setState({ annotations: [shape] });
    usePlaybackStore.setState({ currentFrame: 5 });
    const { unmount } = show();
    expect(useEditorUIStore.getState().trackRangePreview).toEqual([5, 999]);
    act(() => useEditorUIStore.getState().setTrackRangeDragEnd(300));
    expect(screen.getByLabelText('To frame')).toHaveValue(300);
    expect(useEditorUIStore.getState().trackRangePreview).toEqual([5, 300]);
    expect(useEditorUIStore.getState().trackRangeDragEnd).toBeNull();
    // Not before the frame on screen, nor past the last frame.
    act(() => useEditorUIStore.getState().setTrackRangeDragEnd(2));
    expect(screen.getByLabelText('To frame')).toHaveValue(5);
    act(() => useEditorUIStore.getState().setTrackRangeDragEnd(5000));
    expect(screen.getByLabelText('To frame')).toHaveValue(999);
    act(() => usePlaybackStore.setState({ currentFrame: 20 }));
    expect(useEditorUIStore.getState().trackRangePreview).toEqual([20, 999]);
    unmount();
    expect(useEditorUIStore.getState().trackRangePreview).toBeNull();
  });

  it('shows no stretch on the timeline while a run of the user goes', () => {
    useTrackingStore.setState({ runs: [run()] });
    show();
    expect(useEditorUIStore.getState().trackRangePreview).toBeNull();
  });

  it('shows a running job with its time left and progress, and offers Stop', async () => {
    // The server computes the time left, taking the turns of every run into
    // account.
    useTrackingStore.setState({ runs: [run({ seconds_left: 100 })] });
    show();
    expect(screen.getByText(/Tracking, about 2 minutes left/)).toBeInTheDocument();
    expect(screen.getByText('500 of 1,000 frames')).toBeInTheDocument();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50');
    fireEvent.click(screen.getByRole('button', { name: /Stop/ }));
    await waitFor(() => expect(stop).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /^Track/ })).toBeNull();
  });

  // A run keeps the models it started with until it ends, including after
  // Resume.
  it('shows the models the run started with, not the current pairings', () => {
    useTrackingStore.setState({
      labels: { l1: { name: 'Tool', color: '#f00' }, l2: { name: 'Gauze', color: '#0f0' } },
      runs: [run({ label_ids: ['l1', 'l2'], label_models: { l1: { id: 'm1', name: 'Tool L' } } })],
    });
    // The model was unpaired after the run started. The run still uses it.
    useEditorUIStore.setState({ finetuneModelByLabel: {} });
    show();
    expect(
      screen.getByText(
        'Model: Tool with the fine-tuned “Tool L”. Other labels with base SAM2, Large.',
      ),
    ).toBeInTheDocument();
  });

  // A run on all labels named "Gauze with the fine-tuned ..." to a person who
  // drew only Tool: the run records every paired label of its scope.
  it('names only the labels of the person on a run that took all labels', () => {
    useAnnotationStore.setState({ annotations: [shape] });
    useTrackingStore.setState({
      labels: { l1: { name: 'Tool', color: '#f00' }, l2: { name: 'Gauze', color: '#0f0' } },
      runs: [run({ label_ids: null, label_models: { l2: { id: 'm2', name: 'Gauze L' } } })],
    });
    show();
    expect(screen.getByText('Model: base SAM2, Large.')).toBeInTheDocument();
    expect(screen.queryByText(/Gauze/)).toBeNull();
  });

  it('names the models of a stopped run too, and the base model when it has none', () => {
    useTrackingStore.setState({
      runs: [run({ status: 'stopped', label_ids: ['l1'], label_models: {} })],
    });
    useEditorUIStore.setState({ finetuneModelByLabel: { l1: { id: 'm1', name: 'Tool L' } } });
    show();
    expect(screen.getByText('Model: base SAM2, Large.')).toBeInTheDocument();
    useEditorUIStore.setState({ finetuneModelByLabel: {} });
  });

  // When a model the run started with is deleted during the run, the server
  // puts a note in the run's error field. The panel shows it even though the
  // run has not failed.
  it('shows the note of a running job that continues without a deleted model', () => {
    const note =
      'The fine-tuned model "Tool L" was deleted during the run: Tool goes on with the base model.';
    useTrackingStore.setState({ runs: [run({ label_models: {}, error: note })] });
    show();
    expect(screen.getByText(note)).toBeInTheDocument();
  });

  it('says nothing of models for a run made before they were recorded', () => {
    useTrackingStore.setState({ runs: [run({ label_models: null })] });
    show();
    expect(screen.queryByText(/^Model:/)).toBeNull();
  });

  // A run whose labels use two models processes each part of the video with
  // the first model, then the second. When it is stopped before the last
  // model has finished a part, nothing of that part is kept, so Stop asks
  // first.
  it('asks before a Stop that loses the part in progress, and can keep going', async () => {
    useTrackingStore.setState({
      runs: [run({ frontier: 499, chunk_models_left: 1, chunk_last_frame: 749 })],
    });
    show();
    fireEvent.click(screen.getByRole('button', { name: /Stop/ }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Stop now?');
    expect(dialog).toHaveTextContent(
      'Frames 500 to 749 are not finished for every label yet, so they will not be kept.',
    );
    expect(stop).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Keep going' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(stop).not.toHaveBeenCalled();
  });

  it('stops once the question is answered with Stop', async () => {
    useTrackingStore.setState({
      runs: [run({ frontier: 499, chunk_models_left: 1, chunk_last_frame: 749 })],
    });
    show();
    fireEvent.click(screen.getByRole('button', { name: /Stop/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(stop).toHaveBeenCalled());
  });

  it('stops without a question when nothing would be lost', async () => {
    useTrackingStore.setState({
      runs: [run({ chunk_models_left: 0, chunk_last_frame: 749 })],
    });
    show();
    fireEvent.click(screen.getByRole('button', { name: /Stop/ }));
    await waitFor(() => expect(stop).toHaveBeenCalled());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  // The user running the job is told that Events and Text can be used while it
  // runs, but Shapes cannot.
  it('tells only the user running the job what can be used while it runs', () => {
    useTrackingStore.setState({ runs: [run()] });
    const { unmount } = show();
    expect(screen.getByText(/^Shapes cannot be used until it ends\./)).toHaveAttribute(
      'title',
      'The run reads and writes these shapes as it goes.',
    );
    unmount();
    useTrackingStore.setState({ runs: [run({ created_by_id: 'other' })] });
    show();
    expect(screen.queryByText(/cannot be used until it ends/)).toBeNull();
  });

  // A run of one label locked every label's shapes. The labels it locks are
  // named only in the hover: a run may track many.
  it('says the tracked labels are locked and the others can be used, naming them in the hover', () => {
    useTrackingStore.setState({
      labels: { l1: { name: 'Tool', color: '#f00' }, l2: { name: 'Gauze', color: '#0f0' } },
      runs: [run({ label_ids: ['l1'] })],
    });
    show();
    expect(
      screen.getByText('Tracked labels are locked until it ends. Other labels can be used.'),
    ).toHaveAttribute('title', 'Locked: Tool. The run reads and writes their shapes as it goes.');
  });

  // On a CT scan it said "Events and Text can be used".
  it('speaks of slice marks on a CT scan while the run goes', () => {
    useScanStore.getState().setIsScan(true);
    try {
      useTrackingStore.setState({ runs: [run()] });
      show();
      expect(screen.getByText(/Slice marks and Text can be used\./)).toBeInTheDocument();
      expect(screen.queryByText(/Events/)).toBeNull();
    } finally {
      useScanStore.getState().setIsScan(false);
    }
  });

  it('says what a run is waiting for', () => {
    useTrackingStore.setState({ runs: [run({ waiting_for: 'Waiting for the AI service.' })] });
    show();
    expect(screen.getByText('Waiting for the AI service.')).not.toHaveAttribute('title');
  });

  it('says in the hover when a run paused for people using AI goes on', () => {
    useTrackingStore.setState({
      runs: [run({ waiting_for: 'Paused: 1 person is using AI Segment or Propagate' })],
    });
    show();
    expect(screen.getByText('Paused: 1 person is using AI Segment or Propagate')).toHaveAttribute(
      'title',
      'Paused: 1 person is using AI Segment or Propagate. It goes on 20 seconds after the last AI Segment or Propagate, or after 3 minutes at most.',
    );
  });

  it('says why a run stopped, and offers Resume', async () => {
    useTrackingStore.setState({ runs: [run({ status: 'failed', error: 'It broke.' })] });
    show();
    expect(screen.getByText('It broke.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Resume/ }));
    await waitFor(() => expect(resume).toHaveBeenCalled());
  });

  it('counts another user’s run without showing it as the user’s own', () => {
    useTrackingStore.setState({ runs: [run({ created_by_id: 'other' })] });
    show();
    expect(screen.getByText(/Someone else is tracking/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Stop/ })).toBeNull();
  });

  it('lists objects, and ends one on the frame on screen', async () => {
    end.mockResolvedValue(undefined);
    useTrackingStore.setState({ objects: [object()] });
    usePlaybackStore.setState({ currentFrame: 50 });
    // Accepted shapes after the frame are deleted too, not only tracked ones.
    useAnnotationStore.setState({
      annotations: [
        { ...shape, id: 'p50', trackId: 'o1', source: 'propagated', frameNumber: 50 },
        { ...shape, id: 'p51', trackId: 'o1', source: 'propagated', frameNumber: 51 },
      ],
      undoStack: [],
    });
    show();
    expect(screen.getByText('Tool 2')).toBeInTheDocument();
    expect(screen.getByText(/Frames 10 to 99/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'End here' }));
    await waitFor(() => expect(end).toHaveBeenCalledWith('o1', 50));
    await waitFor(() =>
      expect(useAnnotationStore.getState().annotations.map((a) => a.id)).toEqual(['p50']),
    );
  });

  it("does not list another person's object added in full with the check mark", () => {
    useTrackingStore.setState({
      objects: [
        object({
          id: 'o2',
          owner_id: 'other',
          tracked_frames: 0,
          first_frame: null,
          last_frame: null,
        }),
        object({ id: 'o3', owner_id: 'other', number: 3 }),
      ],
      frames: { o3: [[10, 99, 1]] },
    });
    show();
    expect(screen.queryByText('Tool 2')).toBeNull();
    expect(screen.getByText('Tool 3')).toBeInTheDocument();
  });

  it('will not end an object before it starts', () => {
    usePlaybackStore.setState({ currentFrame: 5 });
    useTrackingStore.setState({ objects: [object()] });
    show();
    expect(screen.getByRole('button', { name: 'End here' })).toBeDisabled();
  });

  it('offers no changes to someone else’s object', () => {
    useTrackingStore.setState({ objects: [object({ owner_id: 'other' })] });
    show();
    expect(screen.getByText('Tool 2')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'End here' })).toBeNull();
  });

  it('tracks again from the frame on screen', async () => {
    useTrackingStore.setState({ objects: [object()] });
    usePlaybackStore.setState({ currentFrame: 50 });
    show();
    fireEvent.click(trackButton());
    await waitFor(() => expect(start).toHaveBeenCalled());
    expect(start.mock.calls[0]![0].start_frame).toBe(50);
  });

  it('accepts an object through the page, which guards the annotations', async () => {
    accept.mockResolvedValue(90);
    const accepting = vi.fn(async (run: () => Promise<unknown>) => {
      await run();
      return true;
    });
    useTrackingStore.setState({ objects: [object()] });
    show({ accepting });
    fireEvent.click(screen.getByRole('button', { name: 'Add Tool 2 to my annotations' }));
    await waitFor(() => expect(accept).toHaveBeenCalledWith(['o1'], 's1', {}, false));
    expect(accepting).toHaveBeenCalled();
    await waitFor(() =>
      expect(useToastStore.getState().toasts[0]?.message).toBe(
        'Added 90 shapes to your annotations.',
      ),
    );
  });

  // The shapes of the object that the user accepted are deleted too, otherwise
  // the object would remain on every frame already viewed.
  it('deletes an object from every frame, after asking', async () => {
    remove.mockResolvedValue(undefined);
    useAuthStore.setState({ user: { id: 'me' } } as never);
    useTrackingStore.setState({ objects: [object()] });
    useAnnotationStore.setState({
      annotations: [
        { ...shape, id: 'p1', trackId: 'o1', source: 'propagated', frameNumber: 20 },
        { ...shape, id: 'p2', trackId: 'o1', source: 'manual', frameNumber: 21 },
        { ...shape, id: 'x', trackId: 'other', source: 'propagated', frameNumber: 20 },
      ],
      readOnly: false,
      undoStack: [],
    });
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Delete Tool 2' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Delete Tool 2 from every frame?');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete Tool 2' }));
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }),
    );
    await waitFor(() => expect(remove).toHaveBeenCalledWith('o1'));
    await waitFor(() =>
      expect(useAnnotationStore.getState().annotations.map((a) => a.id)).toEqual(['x']),
    );
    expect(useTrackingStore.getState().objects).toEqual([]);
    expect(useAnnotationStore.getState().undoStack).toHaveLength(1);
  });

  // An object whose shapes have all been seen is accepted and leaves the list.
  // Downloads are in the menu at the top right, not here.
  it('lists the unseen frames of each object, and drops an object seen in full', () => {
    useTrackingStore.setState({
      objects: [object(), object({ id: 'o2', number: 3 })],
      frames: {
        o1: [[10, 14, 1]],
        o2: [[10, 11, 1]],
      },
    });
    useAnnotationStore.setState({
      annotations: [
        { ...shape, id: 'p1', trackId: 'o1', source: 'propagated', frameNumber: 10 },
        { ...shape, id: 'p2', trackId: 'o2', source: 'propagated', frameNumber: 10 },
        { ...shape, id: 'p3', trackId: 'o2', source: 'propagated', frameNumber: 11 },
      ],
    });
    show();
    expect(screen.queryByText('Tool 3')).toBeNull();
    expect(screen.getByText('Accepted: Tool 3.')).toBeInTheDocument();
    fireEvent.click(screen.getByText(/4 left to see/));
    expect(usePlaybackStore.getState().currentFrame).toBe(11);
    expect(screen.queryByText(/COCO|CVAT/)).toBeNull();
  });

  // With every shape seen or deleted, there is nothing to show, so the
  // "Tracked objects" section is hidden.
  it('shows no tracked objects once every shape is seen or deleted', () => {
    useTrackingStore.setState({
      objects: [object(), object({ id: 'o2', number: 3 })],
      // o2 has no shape left at all: every one was deleted.
      frames: { o1: [[10, 11, 1]] },
      declined: new Set(['o1:11']),
    });
    useAnnotationStore.setState({
      annotations: [{ ...shape, trackId: 'o1', source: 'propagated', frameNumber: 10 }],
    });
    show();
    expect(screen.queryByText('Tracked objects')).toBeNull();
    expect(screen.queryByText(/Accepted/)).toBeNull();
  });

  // From is only the frame on screen, so it does not limit what is added.
  it('accepts up to To, when it is set', async () => {
    accept.mockResolvedValue(5);
    useTrackingStore.setState({ objects: [object()] });
    usePlaybackStore.setState({ currentFrame: 20 });
    show();
    fireEvent.change(screen.getByLabelText('To frame'), { target: { value: '30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add Tool 2 to my annotations' }));
    await waitFor(() =>
      expect(accept).toHaveBeenCalledWith(['o1'], 's1', { end_frame: 30 }, false),
    );
  });

  it('shows no success message when the page refuses the action', async () => {
    useTrackingStore.setState({ objects: [object()] });
    show({ accepting: async () => false });
    fireEvent.click(screen.getByRole('button', { name: 'Add Tool 2 to my annotations' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Add Tool 2 to my annotations' })).toBeEnabled(),
    );
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  it('offers no End here and no Track while read-only', () => {
    useAnnotationStore.setState({ annotations: [shape], readOnly: true });
    useTrackingStore.setState({ objects: [object()] });
    show();
    expect(trackButton()).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'End here' })).toBeNull();
  });
});

// The person who has the final set tracks in it with the same panel: a run
// starts from the final set's shapes and adds to it, and the panel lists and
// accepts only the final set's objects.
describe('TrackingPanel in the final set', () => {
  const finalShape = (over: Partial<EditorAnnotation> = {}) =>
    ({
      ...shape,
      id: 'f30',
      frameNumber: 30,
      isFinal: true,
      createdById: 'me',
      ...over,
    }) as EditorAnnotation;

  beforeEach(() => {
    vi.clearAllMocks();
    start.mockResolvedValue(run({ status: 'queued', is_final: true }));
    useAuthStore.setState({ user: { id: 'me' } as never });
    useTrackingStore.getState().reset();
    useTrackingStore.setState({ labels: { l1: { name: 'Tool', color: '#f00' } } });
    useAnnotationStore.setState({
      annotations: [],
      isDirty: false,
      readOnly: false,
      finalLayer: true,
    });
    usePlaybackStore.setState({
      currentFrame: 0,
      rangeStart: 0,
      rangeEnd: null,
      totalFrames: 1000,
      keptOnly: false,
      keyframes: null,
    });
    useEditorUIStore.setState({ everyFrame: false });
    useToastStore.setState({ toasts: [] });
    return () => useAnnotationStore.setState({ finalLayer: false });
  });

  it('starts from the final set, not from the own annotations, and says it', async () => {
    useAnnotationStore.setState({ annotations: [shape] });
    const { unmount } = show();
    expect(trackButton()).toBeDisabled();
    expect(
      screen.getByText('Draw an object first, between these frames (a polygon, a box or points).'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Track starts from your own annotations/)).toBeNull();
    unmount();

    // A built shape keeps the annotators' source and track, and is a start.
    useAnnotationStore.setState({
      annotations: [shape, finalShape({ source: 'propagated', trackId: 'ann-track', built: true })],
    });
    show();
    expect(trackButton()).toHaveTextContent('Track from frame 30 to 999');
    fireEvent.click(trackButton());
    await waitFor(() => expect(start).toHaveBeenCalled());
    expect(start.mock.calls[0]![0]).toEqual({ sample_id: 's1', start_frame: 0, is_final: true });
  });

  it("does not start from shapes accepted from the final set's objects", () => {
    useTrackingStore.setState({ objects: [object({ id: 'f1', is_final: true })] });
    useAnnotationStore.setState({
      annotations: [
        finalShape({ id: 'acc', source: 'propagated', trackId: 'f1', frameNumber: 20 }),
        finalShape({
          id: 'tied',
          source: 'propagated',
          trackId: 'f1',
          built: true,
          frameNumber: 40,
        }),
      ],
    });
    show();
    expect(trackButton()).toHaveTextContent('Track from frame 40 to 999');
  });

  it("lists only the final set's objects, and adds one to the final set", async () => {
    accept.mockResolvedValue(12);
    useTrackingStore.setState({
      objects: [
        object({ id: 'f1', is_final: true }),
        object({ id: 'o1', number: 5 }),
        object({ id: 'p1', number: 7, owner_id: 'ann' }),
      ],
    });
    show();
    expect(screen.getByText('Tool 2')).toBeInTheDocument();
    expect(screen.queryByText('Tool 5')).toBeNull();
    expect(screen.queryByText('Tool 7')).toBeNull();
    const add = screen.getByRole('button', { name: 'Add Tool 2 to the final set' });
    expect(add).toHaveAttribute(
      'title',
      'Add all its shapes to the final set now (up to To, if set)',
    );
    fireEvent.click(add);
    await waitFor(() => expect(accept).toHaveBeenCalledWith(['f1'], 's1', {}, true));
    await waitFor(() =>
      expect(useToastStore.getState().toasts[0]?.message).toBe('Added 12 shapes to the final set.'),
    );
  });

  it("leaves the final set's objects out of the own annotations", () => {
    useAnnotationStore.setState({ finalLayer: false });
    useTrackingStore.setState({
      objects: [object({ id: 'f1', is_final: true }), object({ id: 'o1', number: 5 })],
    });
    show();
    expect(screen.getByText('Tool 5')).toBeInTheDocument();
    expect(screen.queryByText('Tool 2')).toBeNull();
  });

  it('shows the run in the final set, not the one in the own annotations', async () => {
    useTrackingStore.setState({
      runs: [run({ id: 'own', status: 'stopped' }), run({ id: 'fin', is_final: true })],
    });
    show();
    fireEvent.click(screen.getByRole('button', { name: /Stop/ }));
    await waitFor(() => expect(stop).toHaveBeenCalled());
    expect(stop.mock.calls[0]![0]).toBe('fin');
    expect(screen.queryByRole('button', { name: /Resume/ })).toBeNull();
  });

  it('says a run is done in one word, with no explanation', () => {
    useTrackingStore.setState({ runs: [run({ status: 'done', is_final: true })] });
    show();
    expect(screen.getByText('Done.')).toBeInTheDocument();
    expect(screen.queryByText(/Each shape is added/)).toBeNull();
  });

  it('keeps the same keys: Enter gives focus back from To, and the pin sets it', async () => {
    useAnnotationStore.setState({ annotations: [finalShape()] });
    useTrackingStore.setState({ objects: [object({ id: 'f1', is_final: true })] });
    usePlaybackStore.setState({ currentFrame: 50 });
    show();
    const box = screen.getByLabelText('To frame');
    box.focus();
    fireEvent.change(box, { target: { value: '35' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(document.activeElement).not.toBe(box);
    act(() => usePlaybackStore.setState({ currentFrame: 60 }));
    fireEvent.click(screen.getByRole('button', { name: 'Set To to the current frame' }));
    act(() => usePlaybackStore.setState({ currentFrame: 50 }));
    fireEvent.click(trackButton());
    await waitFor(() => expect(start).toHaveBeenCalled());
    expect(start.mock.calls[0]![0]).toMatchObject({
      start_frame: 50,
      end_frame: 60,
      is_final: true,
    });
  });
});
