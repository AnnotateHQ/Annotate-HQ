import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import DetectionPanel from './DetectionPanel';
import { useAnnotationStore, usePlaybackStore } from '../../stores/editor';
import { useToastStore } from '../../stores/toastStore';
import { useScanStore } from '../../stores/editor/scanStore';
import type { DetectorModel } from '../../api/ai';
import type { DetectionRun } from '../../api/detection';
import type { Label } from '../../api/labels';
import type { Sample } from '@/types';

const list = vi.fn();
const choice = vi.fn();
const getSystemStats = vi.fn();
vi.mock('../../api/ai', () => ({
  listDetectors: (...a: unknown[]) => list(...a),
  getDetectorChoice: (...a: unknown[]) => choice(...a),
  getSystemStats: () => getSystemStats(),
}));
const start = vi.fn();
const stop = vi.fn();
vi.mock('../../api/detection', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  startDetectionRun: (...a: unknown[]) => start(...a),
  stopDetectionRun: (...a: unknown[]) => stop(...a),
}));
const refresh = vi.fn();
vi.mock('../../hooks/useDetection', () => ({
  refreshDetection: (...a: unknown[]) => refresh(...a),
}));

const sample = { id: 's1', name: 'Clip' } as Sample;

function label(id: string, name: string): Label {
  return { id, name, color: '#f00', label_type: 'shape' } as Label;
}
const LABELS = [label('l1', 'Car'), label('l2', 'Person'), label('l4', 'Truck')];

function detector(over: Partial<DetectorModel> = {}): DetectorModel {
  return {
    model_id: 'm1',
    kind: 'detector',
    name: 'Street',
    // l3 has been deleted from the workspace.
    classes: [
      { label_id: 'l1', label_name: 'Car' },
      { label_id: 'l2', label_name: 'Person' },
      { label_id: 'l3', label_name: 'Bike' },
    ],
    workspace_id: 'ws1',
    model_size: 's',
    map50: 0.823,
    precision: null,
    recall: null,
    num_frames: 120,
    val_frames: 20,
    created_at: 0,
    ...over,
  };
}

function run(over: Partial<DetectionRun> = {}): DetectionRun {
  return {
    id: 'r1',
    sample_id: 's1',
    created_by_id: 'me',
    status: 'running',
    model_id: 'm1',
    model_name: 'Street',
    classes: [{ class: 0, label_id: 'l1' }],
    start_frame: 0,
    end_frame: 599,
    step: 1,
    confidence: 0.5,
    frontier: 299,
    frames_total: 600,
    frames_done: 300,
    boxes: 1234,
    seconds_detecting: 30,
    stop_requested: false,
    error: null,
    waiting_for: null,
    created_at: '2026-11-04T00:00:00Z',
    started_at: null,
    finished_at: null,
    ...over,
  };
}

function show(props: Partial<Parameters<typeof DetectionPanel>[0]> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <DetectionPanel
        sample={sample}
        workspaceId="ws1"
        labels={LABELS}
        run={null}
        save={vi.fn(async () => true)}
        unseenBoxes={null}
        onShowBoxes={vi.fn()}
        {...props}
      />
    </QueryClientProvider>,
  );
}

/** The panel is open with its detectors in, and the button is there. */
async function ready(props: Partial<Parameters<typeof DetectionPanel>[0]> = {}) {
  show(props);
  return screen.findByRole('button', { name: /Detect on/ });
}

describe('DetectionPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    list.mockResolvedValue([detector()]);
    // No label has a detector of its own unless a test chooses one.
    choice.mockResolvedValue({ labels: {} });
    start.mockImplementation(async () => run({ status: 'queued', frames_done: 0, boxes: 0 }));
    stop.mockResolvedValue(run({ stop_requested: true }));
    useAnnotationStore.setState({
      annotations: [],
      isDirty: false,
      readOnly: false,
      shapesLocked: null,
    });
    usePlaybackStore.setState({
      currentFrame: 50,
      rangeStart: 0,
      rangeEnd: null,
      totalFrames: 600,
      keyframes: null,
      clips: null,
    });
    useToastStore.setState({ toasts: [] });
  });

  // A run stopped because its detector was deleted: the deleted detector must
  // not stay in the list.
  it('reads the detector list again when a run ends on a refusal', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const panel = (r: DetectionRun) => (
      <QueryClientProvider client={client}>
        <DetectionPanel
          sample={sample}
          workspaceId="ws1"
          labels={LABELS}
          run={r}
          save={vi.fn(async () => true)}
          unseenBoxes={null}
          onShowBoxes={vi.fn()}
        />
      </QueryClientProvider>
    );
    const { rerender } = render(panel(run()));
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    rerender(
      panel(
        run({
          status: 'stopped',
          error: 'Stopped: the detector was deleted. Boxes found so far are kept.',
        }),
      ),
    );
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  });

  it('says that Track can start from the boxes it finds', async () => {
    show();
    expect(
      screen.getByText(
        'Find objects with trained detectors. Boxes are added to your annotations, and Track can start from them directly.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/close this page/)).toBeNull();
  });

  it('says how to get a detector when the workspace has none', async () => {
    list.mockResolvedValue([]);
    show();
    expect(
      await screen.findByText('No detector yet. A manager can train one in Fine-tune.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Detect on/ })).toBeNull();
    expect(list).toHaveBeenCalledWith('ws1');
  });

  // Shapes are locked while the user's Track run is in progress, and detected
  // boxes would be mixed into it, so Detect waits for the run to end.
  it("waits for the person's Track run to end", async () => {
    useAnnotationStore.setState({ shapesLocked: 'Your Track run is going.' });
    const button = await ready();
    expect(button).toBeDisabled();
    expect(
      screen.getByText('Your Track run is going: Detect can be used once it ends.'),
    ).toBeInTheDocument();
    useAnnotationStore.setState({ shapesLocked: null });
  });

  // A Track run of some labels locks only theirs: Detect waits only when it would find one.
  it("waits only when it would find a label the person's Track run tracks", async () => {
    useAnnotationStore.setState({ shapesLocked: 'Truck locked.', lockedLabelIds: ['l4'] });
    const button = await ready();
    expect(button).toBeEnabled();
    useAnnotationStore.setState({ shapesLocked: 'Car locked.', lockedLabelIds: ['l1'] });
    await waitFor(() => expect(button).toBeDisabled());
    expect(screen.getByText('Car locked.')).toBeInTheDocument();
    useAnnotationStore.setState({ shapesLocked: null, lockedLabelIds: null });
  });

  it('runs over the whole sample by default, with every label of the detector', async () => {
    const button = await ready();
    expect(button).toHaveTextContent('Detect on 600 frames');
    expect(screen.getByLabelText('From')).toHaveAttribute('placeholder', '0');
    expect(screen.getByLabelText('To')).toHaveAttribute('placeholder', '599');
    expect(
      screen.getByText(
        'Running it again on the same frames replaces the boxes it found. Boxes you drew stay.',
      ),
    ).toBeInTheDocument();
    fireEvent.click(button);
    await waitFor(() => expect(start).toHaveBeenCalled());
    expect(start.mock.calls[0]![0]).toEqual({
      sample_id: 's1',
      workspace_id: 'ws1',
      model_ids: ['m1'],
      step: 1,
      // The default confidence threshold is 0.7.
      confidence: 0.7,
    });
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(refresh.mock.calls[0]![0]).toBe('s1');
  });

  it('sends the CT window on screen, so the detector sees the slices as they are shown', async () => {
    useScanStore.setState({ datasetId: 'd1', window: { center: -600, width: 1500 } });
    try {
      fireEvent.click(await ready());
      await waitFor(() => expect(start).toHaveBeenCalled());
      expect(start.mock.calls[0]![0]).toMatchObject({
        scan_window: { center: -600, width: 1500 },
      });
    } finally {
      useScanStore.setState({ datasetId: null });
    }
  });

  // The reply to the start may be lost after the server created the run, so
  // the panel checks the server again instead of waiting for the next poll.
  it('asks for the run again when a start fails, as it may have started', async () => {
    start.mockRejectedValueOnce(new Error('Network Error'));
    const button = await ready();
    refresh.mockClear();
    fireEvent.click(button);
    await waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh.mock.calls[0]![0]).toBe('s1');
    // Nothing came back, so no run is written to the cache.
    expect(refresh.mock.calls[0]![1]).toBeUndefined();
  });

  // As in the Track panel, the "server could not be reached" toast is removed
  // once a run started by that click shows.
  it('removes the error toast once the run that did start shows', async () => {
    start.mockRejectedValueOnce({ isAxiosError: true, message: 'Network Error' });
    const old = run({ id: 'old', status: 'done' });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const panel = (latest: DetectionRun) => (
      <QueryClientProvider client={client}>
        <DetectionPanel
          sample={sample}
          workspaceId="ws1"
          labels={LABELS}
          run={latest}
          save={vi.fn(async () => true)}
          unseenBoxes={null}
          onShowBoxes={vi.fn()}
        />
      </QueryClientProvider>
    );
    const view = render(panel(old));
    fireEvent.click(await screen.findByRole('button', { name: /Detect on/ }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([
        'The server could not be reached. Check your connection, then try again.',
      ]),
    );
    // The same earlier run again does not count as a new run.
    view.rerender(panel({ ...old }));
    expect(useToastStore.getState().toasts).toHaveLength(1);
    view.rerender(panel(run({ id: 'new', status: 'queued' })));
    expect(useToastStore.getState().toasts).toEqual([]);
  });

  // On a CPU, Detect over a long video can take a quarter of an hour.
  it('shows the time left of a running job once the server estimates it', async () => {
    const view = show({ run: run({ seconds_left: 840 }) });
    expect(await screen.findByText('Detecting, about 14 minutes left')).toBeInTheDocument();
    view.unmount();
    show({ run: run({ seconds_left: null }) });
    expect(await screen.findByText('Detecting…')).toBeInTheDocument();
  });

  it('shows the run it started at once, without waiting for the next poll', async () => {
    fireEvent.click(await ready());
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(refresh.mock.calls[0]![0]).toBe('s1');
    expect(refresh.mock.calls[0]![1]).toMatchObject({ status: 'queued', model_id: 'm1' });
  });

  const roads = () =>
    detector({
      model_id: 'm2',
      name: 'Roads',
      map50: null,
      classes: [{ label_id: 'l4', label_name: 'Truck' }],
    });
  const offered = () =>
    Array.from(screen.getByLabelText('Label').querySelectorAll('option')).map((o) => o.textContent);
  const box = (name: RegExp) => screen.getByRole('checkbox', { name });

  it('shows what each detector finds and its score, and offers only labels still there', async () => {
    list.mockResolvedValue([detector({ description: 'Daytime streets' }), roads()]);
    await ready();
    expect(screen.getByText('Finds Car, Person. mAP50: 0.82.')).toBeInTheDocument();
    expect(screen.getByText('Finds Truck.')).toBeInTheDocument();
    expect(box(/Street/).closest('label')).toHaveTextContent('Daytime streets');
    // Only the first detector is ticked until the user ticks others.
    expect(box(/Street/)).toBeChecked();
    expect(box(/Roads/)).not.toBeChecked();
    expect(offered()).toEqual(['All labels', 'Car', 'Person']);

    fireEvent.click(box(/Street/));
    fireEvent.click(box(/Roads/));
    expect(offered()).toEqual(['All labels', 'Truck']);
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'l4' } });
    fireEvent.click(screen.getByRole('button', { name: /Detect on/ }));
    await waitFor(() => expect(start).toHaveBeenCalled());
    expect(start.mock.calls[0]![0]).toMatchObject({ model_ids: ['m2'], label_ids: ['l4'] });
  });

  // As in the Track and TotalSegmentator panels, the controls give the
  // keyboard back to the editor once used.
  it('gives the keys back once its controls are used', async () => {
    list.mockResolvedValue([detector(), roads()]);
    await ready();
    const roadsBox = box(/Roads/);
    roadsBox.focus();
    fireEvent.click(roadsBox, { detail: 1 });
    await new Promise((r) => setTimeout(r, 0));
    expect(roadsBox).toBeChecked();
    expect(document.activeElement).not.toBe(roadsBox);
    for (const [name, value] of [
      ['Label', 'l1'],
      ['How often', '5'],
    ] as const) {
      const list = screen.getByLabelText(name);
      list.focus();
      fireEvent.pointerDown(list);
      fireEvent.change(list, { target: { value } });
      expect(document.activeElement).not.toBe(list);
    }
    for (const name of ['From', 'To', 'Confidence']) {
      const field = screen.getByLabelText(name);
      field.focus();
      fireEvent.keyDown(field, { key: 'Enter' });
      expect(document.activeElement).not.toBe(field);
      field.focus();
      expect(fireEvent.keyDown(field, { key: 'e' })).toBe(false);
      expect(document.activeElement).not.toBe(field);
    }
  });

  // Several detectors run in one run, so finding every object takes one run.
  it('runs every detector at once, with all their labels', async () => {
    list.mockResolvedValue([detector(), roads()]);
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'All detectors' }));
    expect(box(/Street/)).toBeChecked();
    expect(box(/Roads/)).toBeChecked();
    expect(screen.getByRole('button', { name: 'All detectors' })).toBeDisabled();
    expect(offered()).toEqual(['All labels', 'Car', 'Person', 'Truck']);
    fireEvent.click(screen.getByRole('button', { name: /Detect on/ }));
    await waitFor(() => expect(start).toHaveBeenCalled());
    expect(start.mock.calls[0]![0]).toEqual({
      sample_id: 's1',
      workspace_id: 'ws1',
      model_ids: ['m1', 'm2'],
      step: 1,
      confidence: 0.7,
    });
  });

  it('with a label chosen, runs only the detectors that find it', async () => {
    list.mockResolvedValue([detector(), roads()]);
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'All detectors' }));
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'l4' } });
    fireEvent.click(screen.getByRole('button', { name: /Detect on/ }));
    await waitFor(() => expect(start).toHaveBeenCalled());
    expect(start.mock.calls[0]![0]).toMatchObject({ model_ids: ['m2'], label_ids: ['l4'] });
  });

  it('says when two detectors chosen find the same label', async () => {
    list.mockResolvedValue([
      detector(),
      detector({
        model_id: 'm2',
        name: 'Cars 2',
        classes: [{ label_id: 'l1', label_name: 'Car' }],
      }),
    ]);
    await ready();
    const note = 'Car is found by more than one detector you chose: each adds its own boxes.';
    expect(screen.queryByText(note)).toBeNull();
    fireEvent.click(box(/Cars 2/));
    expect(screen.getByText(note)).toBeInTheDocument();
    // No warning for a label the run will not look for.
    fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'l2' } });
    expect(screen.queryByText(note)).toBeNull();
  });

  // Each label's detector, chosen on the Models page: a label two detectors
  // find is found by its own only.
  describe('with a detector chosen for each label', () => {
    const cars2 = () =>
      detector({
        model_id: 'm2',
        name: 'Cars 2',
        classes: [{ label_id: 'l1', label_name: 'Car' }],
      });

    it('finds each label with its own detector', async () => {
      list.mockResolvedValue([detector(), cars2(), roads()]);
      choice.mockResolvedValue({ labels: { l1: 'm2', l2: 'm1' } });
      await ready();
      expect(await screen.findByText('Detector for each label')).toBeInTheDocument();
      expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
      expect(screen.getByRole('list', { name: 'Detector for each label' }).textContent).toBe(
        'CarCars 2PersonStreet',
      );
      expect(offered()).toEqual(['All labels', 'Car', 'Person']);
      fireEvent.click(screen.getByRole('button', { name: /Detect on/ }));
      await waitFor(() => expect(start).toHaveBeenCalled());
      expect(start.mock.calls[0]![0]).toEqual({
        sample_id: 's1',
        workspace_id: 'ws1',
        pairs: [
          { model_id: 'm2', label_id: 'l1' },
          { model_id: 'm1', label_id: 'l2' },
        ],
        step: 1,
        confidence: 0.7,
      });
    });

    it('finds one label with its detector, when chosen', async () => {
      list.mockResolvedValue([detector(), cars2()]);
      choice.mockResolvedValue({ labels: { l1: 'm2', l2: 'm1' } });
      await ready();
      await screen.findByText('Detector for each label');
      fireEvent.change(screen.getByLabelText('Label'), { target: { value: 'l2' } });
      fireEvent.click(screen.getByRole('button', { name: /Detect on/ }));
      await waitFor(() => expect(start).toHaveBeenCalled());
      expect(start.mock.calls[0]![0]).toMatchObject({
        pairs: [{ model_id: 'm1', label_id: 'l2' }],
      });
      expect(start.mock.calls[0]![0]).not.toHaveProperty('model_ids');
    });

    it('lets the detectors be chosen instead, and back', async () => {
      list.mockResolvedValue([detector(), cars2()]);
      choice.mockResolvedValue({ labels: { l1: 'm2' } });
      await ready();
      fireEvent.click(await screen.findByRole('button', { name: 'Choose detectors' }));
      expect(box(/Street/)).toBeChecked();
      fireEvent.click(screen.getByRole('button', { name: /Detect on/ }));
      await waitFor(() => expect(start).toHaveBeenCalled());
      expect(start.mock.calls[0]![0]).toMatchObject({ model_ids: ['m1'] });
      fireEvent.click(screen.getByRole('button', { name: 'Detector for each label' }));
      expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    });

    it("does not detect before it knows each label's detector", async () => {
      list.mockResolvedValue([detector(), cars2()]);
      choice.mockImplementation(() => new Promise(() => {}));
      await ready();
      expect(await screen.findByText('Loading the detectors…')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Detect on/ })).toBeDisabled();
    });

    it('leaves out a detector that was deleted or no longer finds its label', async () => {
      list.mockResolvedValue([detector()]);
      choice.mockResolvedValue({ labels: { l1: 'gone', l4: 'm1' } });
      await ready();
      await waitFor(() => expect(choice).toHaveBeenCalled());
      // No label keeps a detector: the detectors are chosen as before.
      expect(await screen.findByRole('checkbox', { name: /Street/ })).toBeChecked();
      expect(screen.queryByText('Detector for each label')).not.toBeInTheDocument();
    });
  });

  it('will not start with no detector ticked', async () => {
    list.mockResolvedValue([detector(), roads()]);
    await ready();
    fireEvent.click(box(/Street/));
    expect(screen.getByText('Choose a detector.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Detect on/ })).toBeDisabled();
  });

  it('with one detector, has nothing to tick all', async () => {
    await ready();
    expect(screen.getByRole('group', { name: 'Detector' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'All detectors' })).toBeNull();
  });

  it('says when one of the detectors chosen was deleted meanwhile', async () => {
    list.mockResolvedValue([detector(), roads()]);
    start.mockRejectedValue({
      response: { status: 404, data: { detail: 'Model not found', code: 'model_not_found' } },
    });
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'All detectors' }));
    fireEvent.click(screen.getByRole('button', { name: /Detect on/ }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts.map((t) => t.message)).toContain(
        'One of those detectors was deleted.',
      ),
    );
  });

  it('will not run a detector whose labels are all gone', async () => {
    list.mockResolvedValue([detector({ classes: [{ label_id: 'l3', label_name: 'Bike' }] })]);
    const button = await ready();
    expect(button).toBeDisabled();
    expect(screen.getByText(/Its labels were deleted from this workspace\./)).toBeInTheDocument();
  });

  it('builds the run from From, To, Every and Confidence', async () => {
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Set From to the current frame' }));
    expect(screen.getByLabelText('From')).toHaveValue(50);
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '149' } });
    fireEvent.change(screen.getByLabelText('How often'), { target: { value: '5' } });
    fireEvent.change(screen.getByLabelText('Confidence'), { target: { value: '0.7' } });
    const button = screen.getByRole('button', { name: /Detect on/ });
    // 50, 55, ... 145.
    expect(button).toHaveTextContent('Detect on 20 frames');
    fireEvent.click(button);
    await waitFor(() => expect(start).toHaveBeenCalled());
    expect(start.mock.calls[0]![0]).toEqual({
      sample_id: 's1',
      workspace_id: 'ws1',
      model_ids: ['m1'],
      start_frame: 50,
      end_frame: 149,
      step: 5,
      confidence: 0.7,
    });
  });

  it('goes back to all frames in one click, and sets To to the frame on screen', async () => {
    await ready();
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: 'Set To to the current frame' }));
    expect(screen.getByRole('button', { name: /Detect on/ })).toHaveTextContent(
      'Detect on 41 frames',
    );
    fireEvent.click(screen.getByRole('button', { name: 'All frames' }));
    expect(screen.getByLabelText('From')).toHaveValue(null);
    expect(screen.getByLabelText('To')).toHaveValue(null);
    expect(screen.getByRole('button', { name: /Detect on/ })).toHaveTextContent(
      'Detect on 600 frames',
    );
  });

  it('says what is wrong with the frames or the confidence, and will not start', async () => {
    await ready();
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '200' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '100' } });
    expect(screen.getByText('From is after To.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Detect on/ })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '700' } });
    expect(screen.getByText('This sample has frames 0 to 599.')).toBeInTheDocument();
    // Only its own frames counted: 200 to 599, not 200 to 700.
    expect(screen.getByRole('button', { name: /Detect on/ })).toHaveTextContent(
      'Detect on 400 frames',
    );
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Confidence'), { target: { value: '0.01' } });
    expect(screen.getByText('Choose a confidence from 0.05 to 1.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Detect on/ })).toBeDisabled();
  });

  it('counts only the frames inside the clips of a sample of clips', async () => {
    usePlaybackStore.setState({
      rangeStart: 100,
      rangeEnd: 309,
      clips: [
        [100, 109],
        [300, 309],
      ],
    });
    const button = await ready();
    expect(button).toHaveTextContent('Detect on 20 frames');
    expect(screen.getByLabelText('From')).toHaveAttribute('placeholder', '100');
    expect(screen.getByLabelText('To')).toHaveAttribute('placeholder', '309');
  });

  it('counts the own frames of a sample of separate frames, with no step to pick', async () => {
    usePlaybackStore.setState({ keyframes: [10, 40, 70] });
    const button = await ready();
    expect(button).toHaveTextContent('Detect on 3 frames');
    expect(screen.queryByLabelText('Detect on')).toBeNull();
  });

  it('saves the unsaved work first', async () => {
    useAnnotationStore.setState({ isDirty: true });
    const order: string[] = [];
    const save = vi.fn(async () => {
      order.push('save');
      return true;
    });
    start.mockImplementation(async () => {
      order.push('start');
      return run({ status: 'queued' });
    });
    fireEvent.click(await ready({ save }));
    await waitFor(() => expect(start).toHaveBeenCalled());
    expect(order).toEqual(['save', 'start']);
  });

  it('does not start when the save fails, and says so', async () => {
    useAnnotationStore.setState({ isDirty: true });
    const save = vi.fn(async () => false);
    fireEvent.click(await ready({ save }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts.map((t) => t.message)).toContain(
        'Your changes could not be saved, so detection was not started.',
      ),
    );
    expect(save).toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it('does not save when nothing is unsaved', async () => {
    const save = vi.fn(async () => true);
    fireEvent.click(await ready({ save }));
    await waitFor(() => expect(start).toHaveBeenCalled());
    expect(save).not.toHaveBeenCalled();
  });

  it('is read-only where the editor is, saying why', async () => {
    useAnnotationStore.setState({
      readOnly: true,
      readOnlyMessage: 'This sample is read-only while it is under review.',
    });
    const button = await ready();
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', 'This sample is read-only while it is under review.');
  });

  it('says in the hover when a run paused for people using AI goes on', () => {
    show({ run: run({ waiting_for: 'Paused while you use AI Segment or Propagate' }) });
    expect(screen.getByText('Paused while you use AI Segment or Propagate')).toHaveAttribute(
      'title',
      'Paused while you use AI Segment or Propagate. It goes on 20 seconds after the last AI Segment or Propagate, or after 3 minutes at most.',
    );
  });

  it('shows a running job, its boxes so far, and stops it', async () => {
    show({ run: run({ waiting_for: 'Waiting for the AI service.' }) });
    expect(screen.getByText('Waiting for the AI service.')).not.toHaveAttribute('title');
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50');
    expect(screen.getByText('300 of 600 frames')).toBeInTheDocument();
    expect(screen.getByText(`${(1234).toLocaleString()} boxes found`)).toBeInTheDocument();
    // One run at a time: there is no Detect button while a run is in progress.
    expect(screen.queryByRole('button', { name: /Detect on/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Stop/ }));
    await waitFor(() => expect(stop).toHaveBeenCalledWith('r1'));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });

  it('cannot be stopped twice', () => {
    show({ run: run({ stop_requested: true }) });
    expect(screen.getByText('Stopping…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Stop/ })).toBeDisabled();
  });

  it("shows a failed run's reason, and offers to run again", async () => {
    show({
      run: run({ status: 'failed', error: 'The model this run uses was deleted.', boxes: 1 }),
    });
    expect(screen.getByText('The model this run uses was deleted.')).toBeInTheDocument();
    expect(screen.getByText('1 box found')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Stop/ })).toBeNull();
    expect(await screen.findByRole('button', { name: /Detect on/ })).toBeEnabled();
  });

  it('says boxes found while work was unsaved wait for a save, and offers it', async () => {
    const onShowBoxes = vi.fn();
    show({ unseenBoxes: 42, onShowBoxes });
    expect(screen.getByText('42 boxes found. Save your work to see them.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save and show them' }));
    expect(onShowBoxes).toHaveBeenCalledOnce();
  });
});
