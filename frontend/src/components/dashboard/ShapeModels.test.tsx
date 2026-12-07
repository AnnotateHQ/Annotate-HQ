import { useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, fireEvent, waitFor, within } from '@testing-library/react';
import ShapeModels, { type ShapeView } from './ShapeModels';
import type { Label } from '../../api/labels';

// The samples query is disabled until the Train window opens, so its data stays undefined
// while the page is shown. The panel must not create a new empty array on every render in
// that state, or the select-all effect would loop forever and freeze the Models page on
// mount.
vi.mock('../../api/ai', () => ({
  BASE_SIZES: ['large', 'small', 'surgisam2'],
  // No training is running (read by TrainingNow).
  fetchCurrentTraining: vi.fn(async () => ({ job: null, busy: null })),
  cancelFinetune: vi.fn(),
  listFinetuneModels: vi.fn(async () => []),
  getModelChoice: vi.fn(async () => ({ all: null, labels: {}, sizes: {} })),
  setModelChoice: vi.fn(async () => ({ all: null, labels: {}, sizes: {} })),
  getDetectorChoice: vi.fn(async () => ({ labels: {} })),
  setDetectorChoice: vi.fn(async () => ({ labels: {} })),
  setFinetuneModelActive: vi.fn(async () => {}),
  deleteFinetuneModel: vi.fn(async () => {}),
  downloadFinetuneModel: vi.fn(async () => {}),
  getAIStatus: vi.fn(async () => ({ available: true, device: 'cuda' })),
  listDetectors: vi.fn(async () => []),
  startDetectorTraining: vi.fn(async () => ({ job_id: 'j1', model_id: 'm9', num_frames: 4 })),
  getDetectorStatus: vi.fn(),
  cancelDetectorTraining: vi.fn(async () => {}),
  deleteDetector: vi.fn(async () => {}),
  downloadDetector: vi.fn(async () => {}),
  describeTrainedModel: vi.fn(async () => {}),
  finetuneRunningHere: vi.fn(async () => null),
  detectorRunningHere: vi.fn(async () => null),
  finetuneStatusGivesUp: vi.fn(() => null),
}));

// The workspace gives the size of plain SAM2.
vi.mock('@/api/workspaces', () => ({
  fetchWorkspace: vi.fn(async () => ({ id: 'ws1', default_base_model: 'large' })),
  updateWorkspace: vi.fn(async (_id: string, data: object) => ({ id: 'ws1', ...data })),
}));
// Keeps the real planning (planTraining). Only the fetch of the examples is replaced, and the
// off-screen player, which here returns each frame as a picture at half the video's size.
vi.mock('../../lib/finetuneCapture', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/finetuneCapture')>()),
  fetchLabelSamples: vi.fn(async () => ({ samples: [], people: [] })),
  unlockPlayback: vi.fn(),
  captureOffscreen: vi.fn(
    async (
      _video: unknown,
      frames: number[],
      take: (f: number, image: string, scale: number, w: number, h: number) => void,
    ) => {
      for (const f of frames) take(f, 'IMG', 0.5, 640, 360);
    },
  ),
}));
import { fetchLabelSamples, unlockPlayback, type SampleFrames } from '../../lib/finetuneCapture';
import { renderWithProviders } from '../../test/render';
import { listDetectors, listFinetuneModels, type FinetuneModel } from '../../api/ai';
import type { DetectorModel } from '../../api/aiDetector';

/** A sample whose one object is annotated on `frames` frames. */
function sampleOf(datasetName: string, frames: number, sourceTag = 'final set'): SampleFrames {
  const framesByNumber: SampleFrames['framesByNumber'] = new Map();
  for (let f = 0; f < frames; f++) framesByNumber.set(f * 10, new Map([['u:g1', [[[0, 0]]]]]));
  return {
    sampleId: `s-${datasetName}`,
    sampleName: `Sample ${datasetName}`,
    datasetId: `d-${datasetName}`,
    datasetName,
    fps: 30,
    framesByNumber,
    exampleCount: frames,
    sourceTag,
    provenance: sourceTag,
    note: null,
    pending: false,
  };
}

const PEOPLE = [
  { id: 'p1', name: 'Ann', shapes: 3 },
  { id: 'p2', name: 'Bob', shapes: 9 },
];

// The SAM2 workspace training, idle unless a test sets another state.
const sam2Run = vi.hoisted(() => {
  const state: Record<string, unknown> = {};
  return { state, reset: vi.fn() };
});
vi.mock('../../hooks/useWorkspaceFinetune', () => ({
  useWorkspaceFinetune: () => ({
    phase: 'idle',
    progress: 0,
    message: '',
    job: null,
    busy: false,
    ...sam2Run.state,
    run: vi.fn(),
    reset: sam2Run.reset,
  }),
}));
afterEach(() => {
  sam2Run.state = {};
  sam2Run.reset.mockClear();
});

const LABELS: Label[] = [
  { id: 'l1', name: 'Artery', color: '#ff0000', label_type: 'shape' } as Label,
];

/** The panel, opened on one window; its tabs change the window as the page does. */
function Panel({
  canManage,
  labels,
  start,
}: {
  canManage: boolean;
  labels: Label[];
  start: ShapeView;
}) {
  const [view, setView] = useState<ShapeView>(start);
  return (
    <ShapeModels
      workspaceId="ws1"
      labels={labels}
      canManage={canManage}
      view={view}
      onView={setView}
    />
  );
}

function renderPanel(canManage = true, labels = LABELS, start: ShapeView = 'models') {
  return renderWithProviders(<Panel canManage={canManage} labels={labels} start={start} />);
}

async function openTrain() {
  fireEvent.click(await screen.findByRole('tab', { name: /Train/ }));
}

describe('ShapeModels', () => {
  // Mounting must not start an infinite render loop (a new [] default on a disabled query
  // feeding a setState effect). React would throw "Maximum update depth exceeded", so
  // render() below would throw.
  it('mounts and settles without a render loop', () => {
    expect(() => renderPanel()).not.toThrow();
  });

  it('shows the empty state when there are no models', async () => {
    renderPanel();
    expect(await screen.findByText(/No fine-tuned models yet/i)).toBeInTheDocument();
  });

  it('says the models could not be loaded, rather than that there are none', async () => {
    vi.mocked(listFinetuneModels)
      .mockRejectedValueOnce(new Error('The AI service is not answering.'))
      .mockResolvedValueOnce([]);
    renderPanel();
    expect(await screen.findByText(/The models could not be loaded/)).toBeInTheDocument();
    expect(screen.queryByText(/No fine-tuned models yet/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/No fine-tuned models yet/i)).toBeInTheDocument();
  });

  it('says the choices could not be loaded, rather than show every label on plain SAM2', async () => {
    const ai = await import('../../api/ai');
    vi.mocked(ai.getModelChoice).mockClear();
    vi.mocked(ai.getModelChoice).mockRejectedValueOnce(
      new Error('The AI service is not answering.'),
    );
    renderPanel(true, LABELS, 'in-use');
    expect(await screen.findByText(/The models could not be loaded/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() =>
      expect(screen.queryByText(/The models could not be loaded/)).not.toBeInTheDocument(),
    );
    expect(ai.getModelChoice).toHaveBeenCalledTimes(2);
  });

  it("counts a detector's frames trained on, not those kept aside", async () => {
    vi.mocked(listDetectors).mockResolvedValueOnce([
      {
        model_id: 'd1',
        name: 'Tools',
        classes: [{ label_id: 'l1', label_name: 'Tool' }],
        workspace_id: 'ws1',
        model_size: 'tiny',
        map50: 0.9,
        precision: 0.9,
        recall: 0.9,
        num_frames: 13,
        train_frames: 11,
        val_frames: 2,
        created_at: 0,
      } as DetectorModel,
    ]);
    renderPanel();
    expect(await screen.findByText(/11 frames/)).toBeInTheDocument();
    expect(screen.queryByText(/13 frames/)).not.toBeInTheDocument();
  });

  it('opens on the progress of a SAM2 training still running, without stopping it', async () => {
    sam2Run.state = { phase: 'capturing', busy: true, message: 'Capturing "Video 1"' };
    renderPanel(true);
    await openTrain();
    expect(await screen.findByText('Capturing "Video 1"')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Start training' })).not.toBeInTheDocument();
    expect(sam2Run.reset).not.toHaveBeenCalled();
  });

  it('starts from a fresh form after a training has ended', async () => {
    sam2Run.state = { phase: 'done', busy: false, message: 'Model saved' };
    renderPanel(true);
    await openTrain();
    expect(await screen.findByText('Model saved')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Train another' }));
    expect(sam2Run.reset).toHaveBeenCalled();
  });

  it('offers training and upload to managers only', async () => {
    renderPanel(true);
    expect(await screen.findByRole('tab', { name: /Train/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Upload/ })).toBeInTheDocument();
  });

  it('shows Train and Upload while the model list is still loading', async () => {
    vi.mocked(listFinetuneModels).mockReturnValueOnce(new Promise(() => {}));
    renderPanel(true, LABELS, 'train');
    expect(await screen.findByRole('button', { name: 'Start training' })).toBeInTheDocument();
    expect(screen.queryByText(/No fine-tuned models yet/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: /Upload/ }));
    expect(await screen.findByRole('region', { name: 'Upload a model' })).toBeVisible();
  });

  it('opens an annotator on what each label uses when asked for a window they do not have', async () => {
    renderPanel(false, LABELS, 'train');
    expect(await screen.findByRole('tab', { name: /In use/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.queryByRole('tab', { name: /Train/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /Upload/ })).not.toBeInTheDocument();
  });

  // With two videos, one is kept aside to test the model, and its examples are not counted as
  // training examples.
  it('says which video is kept aside to test the model, and what is left to train on', async () => {
    vi.mocked(fetchLabelSamples).mockResolvedValueOnce({
      samples: [sampleOf('Boxes A', 20), sampleOf('Boxes B', 12)],
      people: [],
    });
    renderPanel(true);
    await openTrain();
    const summary = await screen.findByText(/Trains one hiera_large model/);
    await screen.findByText(/Sample Boxes B/);
    expect(summary.textContent?.replace(/\s+/g, ' ')).toContain(
      'the 2 selected samples: 20 examples to train on, while Boxes B (12 examples) is kept aside to test the finished model against base SAM2.',
    );
  });

  it('trains on one frame in N of the videos left to train on, when chosen', async () => {
    vi.mocked(fetchLabelSamples).mockResolvedValueOnce({
      samples: [sampleOf('Boxes A', 20), sampleOf('Boxes B', 12)],
      people: [],
    });
    renderPanel(true);
    await openTrain();
    await screen.findByText(/Sample Boxes B/);
    fireEvent.change(screen.getByLabelText('Frames'), { target: { value: 'step' } });
    fireEvent.change(screen.getByLabelText('One frame in'), { target: { value: '4' } });
    // The video kept aside to test the model is not affected.
    expect(screen.getByText('5 of the 20 frames with shapes.')).toBeInTheDocument();
    expect(
      screen.getByText(/Trains one hiera_large model/).textContent?.replace(/\s+/g, ' '),
    ).toContain('5 examples to train on, while Boxes B (12 examples) is kept aside');
    fireEvent.change(screen.getByLabelText('One frame in'), { target: { value: '' } });
    expect(screen.getByRole('button', { name: 'Start training' })).toBeDisabled();
  });

  it('needs 2 examples to train on before it starts', async () => {
    vi.mocked(fetchLabelSamples).mockResolvedValueOnce({
      samples: [sampleOf('Boxes A', 1)],
      people: [],
    });
    renderPanel(true);
    await openTrain();
    await screen.findByText(/Sample Boxes A/);
    expect(
      screen.getByText(/Trains one hiera_large model/).textContent?.replace(/\s+/g, ' '),
    ).toContain('(1 example). At least 2 examples are needed.');
    expect(screen.getByRole('button', { name: 'Start training' })).toBeDisabled();
  });

  it('counts every example as training when there is one video', async () => {
    vi.mocked(fetchLabelSamples).mockResolvedValueOnce({
      samples: [sampleOf('Boxes A', 20)],
      people: [],
    });
    renderPanel(true);
    await openTrain();
    const summary = await screen.findByText(/Trains one hiera_large model/);
    await screen.findByText(/Sample Boxes A/);
    expect(summary.textContent?.replace(/\s+/g, ' ')).toContain(
      'the 1 selected sample (20 examples).',
    );
  });

  it('offers both model sizes, large first', async () => {
    vi.mocked(fetchLabelSamples).mockResolvedValueOnce({
      samples: [sampleOf('Boxes A', 5, 'final set')],
      people: PEOPLE,
    });
    renderPanel(true);
    await openTrain();
    const size = await screen.findByLabelText<HTMLSelectElement>('Model size');
    expect(size.value).toBe('large');
    expect(await screen.findByText(/Trains one hiera_large model/)).toBeInTheDocument();
    fireEvent.change(size, { target: { value: 'small' } });
    expect(await screen.findByText(/Trains one hiera_small model/)).toBeInTheDocument();
  });

  // By default each sample gives its final set, else the final set its rule would build, else
  // your own annotations, and the list shows which one each sample gives.
  it('trains on the final set, else the one its rule would build, else your own, by default', async () => {
    vi.mocked(fetchLabelSamples).mockResolvedValueOnce({
      samples: [
        sampleOf('Boxes A', 5, 'final set'),
        sampleOf('Boxes B', 4, 'majority of 2 layers'),
      ],
      people: PEOPLE,
    });
    renderPanel(true);
    await openTrain();
    expect(await screen.findByText(/final set · 5 ex\./)).toBeInTheDocument();
    expect(screen.getByText(/majority of 2 layers · 4 ex\./)).toBeInTheDocument();
    const select = screen.getByLabelText<HTMLSelectElement>('Train on');
    expect(select.value).toBe('auto');
    expect(vi.mocked(fetchLabelSamples)).toHaveBeenLastCalledWith('ws1', 'l1', 'auto', undefined, {
      outlines: false,
    });
  });

  it("asks whose annotations for one person's layer, starting with who drew most", async () => {
    vi.mocked(fetchLabelSamples).mockResolvedValue({ samples: [], people: PEOPLE });
    renderPanel(true);
    await openTrain();
    const select = await screen.findByLabelText<HTMLSelectElement>('Train on');
    fireEvent.change(select, { target: { value: 'person' } });
    const who = await screen.findByLabelText<HTMLSelectElement>('Whose annotations');
    await waitFor(() => expect(who.value).toBe('p2'));
    await waitFor(() =>
      expect(vi.mocked(fetchLabelSamples)).toHaveBeenLastCalledWith('ws1', 'l1', 'person', 'p2', {
        outlines: false,
      }),
    );
    fireEvent.change(who, { target: { value: 'p1' } });
    await waitFor(() =>
      expect(vi.mocked(fetchLabelSamples)).toHaveBeenLastCalledWith('ws1', 'l1', 'person', 'p1', {
        outlines: false,
      }),
    );
    vi.mocked(fetchLabelSamples).mockResolvedValue({ samples: [], people: [] });
  });

  it('says when reading the annotations failed, and tries again on request', async () => {
    vi.mocked(fetchLabelSamples)
      .mockRejectedValueOnce(new Error('Could not read the training examples'))
      .mockResolvedValueOnce({ samples: [sampleOf('Boxes A', 3)], people: [] });
    renderPanel(true);
    await openTrain();
    expect(await screen.findByText(/Could not read the training examples/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/final set · 3 ex\./)).toBeInTheDocument();
  });

  it('never selects a row that gives nothing, not even with All', async () => {
    const empty = { ...sampleOf('Boxes B', 0), note: 'Its final set has no Artery shapes.' };
    vi.mocked(fetchLabelSamples).mockResolvedValueOnce({
      samples: [sampleOf('Boxes A', 4), empty],
      people: [],
    });
    renderPanel(true);
    await openTrain();
    expect(await screen.findByText('Its final set has no Artery shapes.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'None' }));
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    const summary = screen.getByText(/Trains one hiera_large model/);
    expect(summary.textContent?.replace(/\s+/g, ' ')).toContain(
      'the 1 selected sample (4 examples).',
    );
  });
});

describe('ShapeModels: what each person is told', () => {
  it('tells an annotator only that there is no model, not of a panel they do not have', async () => {
    renderPanel(false);
    const empty = await screen.findByText(/No fine-tuned models yet/i);
    expect(empty.textContent?.trim()).toBe('No fine-tuned models yet.');
  });

  it('files a model whose label was deleted under labels that no longer exist, even when a new label has its name', async () => {
    const { listFinetuneModels } = await import('../../api/ai');
    vi.mocked(listFinetuneModels).mockResolvedValueOnce([
      { model_id: 'm1', name: 'Old artery model', label_id: 'gone', label_name: 'Artery' },
    ]);
    renderPanel(true);
    expect(await screen.findByText('Trained on labels that no longer exist')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pair' })).toBeDisabled();
  });

  // A model evaluated on a single frame (the one of 12 set aside for testing) has too little
  // evidence to judge, so the list says so rather than "No gain vs base".
  it('says a model checked on one frame is too little to judge, and asks before pairing it', async () => {
    const { listFinetuneModels } = await import('../../api/ai');
    const one = { frames: 1, base_iou: 0.9, finetuned_iou: 0.8, delta: -0.1, win_rate: 0 };
    vi.mocked(listFinetuneModels).mockResolvedValueOnce([
      {
        model_id: 'm1',
        name: 'Artery model',
        label_id: 'l1',
        label_name: 'Artery',
        best_iou: 0.8,
        num_frames: 11,
        evaluation: {
          base_model: 'small',
          eval_frames: 1,
          prompted: { ...one, wins: 0, ties: 0, losses: 1 },
          propagation: null,
          verdict: {
            beats_base: false,
            recommended: false,
            primary_test: 'prompted',
            headline: '',
            min_delta: 0.01,
          },
        },
      },
    ]);
    renderPanel(true);
    expect(
      await screen.findByText(
        'Checked on 1 frame only: too few to tell whether it beats the base model',
      ),
    ).toBeInTheDocument();
    expect(screen.getByText('Too few to tell')).toBeInTheDocument();
    expect(screen.queryByText(/No gain vs base/)).not.toBeInTheDocument();
    expect(screen.queryByText(/won 0\/1/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Pair a model tested on too little?');
    expect(dialog).toHaveTextContent(
      'Checked on 1 frame only: too few to tell whether it beats the base model. Pairing it means',
    );
  });
  // With one video nothing is kept aside, so the model has no test, and pairing asked nothing.
  it('asks before pairing a model that was never tested, and not an uploaded one', async () => {
    const ai = await import('../../api/ai');
    vi.mocked(ai.listFinetuneModels).mockResolvedValue([
      {
        model_id: 'm1',
        name: 'Artery model',
        label_id: 'l1',
        label_name: 'Artery',
        best_iou: 0.95,
        num_frames: 3,
        evaluation: null,
      },
      {
        model_id: 'm2',
        name: 'Artery upload',
        label_id: 'l1',
        label_name: 'Artery',
        uploaded: true,
      },
    ]);
    vi.mocked(ai.setFinetuneModelActive).mockClear();
    renderPanel(true);
    await screen.findByText('Artery model');
    const pairOf = (name: string) =>
      within(screen.getByText(name).closest('.group') as HTMLElement).getByRole('button', {
        name: 'Pair',
      });
    fireEvent.click(pairOf('Artery upload'));
    await waitFor(() => expect(ai.setFinetuneModelActive).toHaveBeenCalledWith('m2', 'ws1', true));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    fireEvent.click(pairOf('Artery model'));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Pair a model that was not tested?');
    expect(dialog).toHaveTextContent(
      'Nothing was kept aside to test this model against base SAM2. Pairing it means AI Segment ' +
        'and propagation will use it for Artery across this workspace. Pair anyway?',
    );
    expect(ai.setFinetuneModelActive).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Pair anyway' }));
    await waitFor(() => expect(ai.setFinetuneModelActive).toHaveBeenCalledWith('m1', 'ws1', true));
    vi.mocked(ai.listFinetuneModels).mockResolvedValue([]);
  });
});

describe('ShapeModels: a model card', () => {
  // Annotators were sent no size, and every model read "Small model".
  it("shows an annotator each model's size, and a model with none as small", async () => {
    const { listFinetuneModels } = await import('../../api/ai');
    vi.mocked(listFinetuneModels).mockResolvedValueOnce([
      {
        model_id: 'm1',
        name: 'Artery large',
        label_id: 'l1',
        label_name: 'Artery',
        best_iou: 0.812,
        num_frames: 12,
        model_size: 'large',
      },
      { model_id: 'm2', name: 'Artery old', label_id: 'l1', label_name: 'Artery', num_frames: 1 },
    ]);
    renderPanel(false);
    // The number counts training examples (an object on a frame), not frames.
    expect(
      await screen.findByText('Large model · IoU 0.812 · 12 training examples'),
    ).toBeInTheDocument();
    expect(screen.getByText('Small model · IoU – · 1 training example')).toBeInTheDocument();
    expect(screen.queryByText(/\bframes?\b/)).toBeNull();
  });

  // Its tooltip said ".torch", but the file is a ZIP.
  it('says the download is a ZIP with the checkpoint and its training report', async () => {
    const { listFinetuneModels } = await import('../../api/ai');
    vi.mocked(listFinetuneModels).mockResolvedValueOnce([
      { model_id: 'm1', name: 'Artery large', label_id: 'l1', label_name: 'Artery' },
    ]);
    renderPanel(true);
    expect(await screen.findByRole('button', { name: 'Download Artery large' })).toHaveAttribute(
      'title',
      'Download the model: a ZIP with its checkpoint and training report',
    );
  });
});

describe('ShapeModels: which model each label uses', () => {
  const TOOLS: Label[] = [
    { id: 'l1', name: 'Artery', color: '#ff0000', label_type: 'shape' } as Label,
    { id: 'l2', name: 'Tool', color: '#00ff00', label_type: 'shape' } as Label,
    { id: 'l3', name: 'Bleeding', color: '#0000ff', label_type: 'event' } as Label,
  ];
  const MODELS = [
    {
      model_id: 'm-all',
      name: 'Surgery SAM2',
      label_id: null,
      label_name: null,
      uploaded: true,
      used_for_all: true,
    },
    {
      model_id: 'm-artery',
      name: 'Artery model',
      label_id: 'l1',
      label_name: 'Artery',
      active: true,
      used_for_labels: ['l1'],
    },
  ];

  async function setUp(canManage = true, models: FinetuneModel[] = MODELS) {
    const ai = await import('../../api/ai');
    vi.mocked(ai.listFinetuneModels).mockResolvedValue(models);
    const choice = { all: 'm-all', labels: { l1: 'm-artery', l2: null }, sizes: {} };
    vi.mocked(ai.getModelChoice).mockResolvedValue(choice);
    // The server answers with the choice as it was, so each change starts from it.
    vi.mocked(ai.setModelChoice).mockClear().mockResolvedValue(choice);
    renderPanel(canManage, TOOLS, 'in-use');
    return ai;
  }
  afterEach(async () => {
    const ai = await import('../../api/ai');
    vi.mocked(ai.listFinetuneModels).mockResolvedValue([]);
    vi.mocked(ai.getModelChoice).mockResolvedValue({ all: null, labels: {}, sizes: {} });
    vi.mocked(ai.setModelChoice).mockResolvedValue({ all: null, labels: {}, sizes: {} });
  });

  it('lists the generalists, then the models trained on each label, its own label first', async () => {
    await setUp(true, [
      ...MODELS,
      { model_id: 'm-tool', name: 'Tool model', label_id: 'l2', label_name: 'Tool' },
    ]);
    fireEvent.click(
      await screen.findByRole('button', { name: 'Change the AI Segment model for Tool' }),
    );
    const list = await screen.findByRole('dialog');
    await within(list).findByText('Tool model');
    expect(
      within(list)
        .getAllByRole('group')
        .map((g) => g.getAttribute('aria-label')),
    ).toEqual([null, 'Generalist', 'Trained on Tool', 'Trained on Artery']);
    // The built-in models are generalists: plain SAM2 of each size, then SurgiSAM2.
    expect(
      within(within(list).getByRole('group', { name: 'Generalist' }))
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual([
      expect.stringMatching(/^SAM2 LargeBase model/),
      expect.stringMatching(/^SAM2 SmallBase model/),
      expect.stringMatching(/^SurgiSAM2Anatomy only: organs and tissues.*Base model/),
      expect.stringMatching(/^Surgery SAM2/),
    ]);
    expect(within(list).queryByText('Other models')).not.toBeInTheDocument();
    // Tool is on plain SAM2 at the workspace's size.
    expect(within(list).getByRole('button', { name: /^SAM2 Large/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it("shows a model's description on its card and in the choice list", async () => {
    await setUp(true, [{ ...MODELS[0]!, description: 'Anatomy only' }, MODELS[1]!]);
    fireEvent.click(
      await screen.findByRole('button', { name: 'Change the AI Segment model for Tool' }),
    );
    const list = await screen.findByRole('dialog');
    expect(within(list).getByRole('button', { name: /^Surgery SAM2/ })).toHaveTextContent(
      'Anatomy only',
    );
    fireEvent.click(within(list).getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('tab', { name: /Models/ }));
    expect(await screen.findByText('Anatomy only')).toBeInTheDocument();
  });

  it("lets a manager edit a model's description, and not an annotator", async () => {
    const ai = await setUp(true, [{ ...MODELS[0]!, description: 'Anatomy only' }, MODELS[1]!]);
    fireEvent.click(await screen.findByRole('tab', { name: /Models/ }));
    fireEvent.click(
      await screen.findByRole('button', { name: 'Edit the description of Surgery SAM2' }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Edit description' });
    const save = within(dialog).getByRole('button', { name: 'Save' });
    // Nothing to save until it changes.
    expect(save).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText('Description'), {
      target: { value: ' Organs and tissues ' },
    });
    fireEvent.click(save);
    await waitFor(() =>
      expect(ai.describeTrainedModel).toHaveBeenCalledWith(
        'sam2',
        'm-all',
        'ws1',
        'Organs and tissues',
      ),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('gives an annotator no way to edit a description', async () => {
    await setUp(false, [{ ...MODELS[0]!, description: 'Anatomy only' }, MODELS[1]!]);
    fireEvent.click(await screen.findByRole('tab', { name: /Models/ }));
    expect(await screen.findByText('Anatomy only')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Edit the description/ })).not.toBeInTheDocument();
  });

  it('says what a model in use was made for', async () => {
    await setUp();
    const card = await screen.findByRole('region', { name: 'AI Segment (SAM2)' });
    const all = (await within(card).findAllByRole('listitem'))[0]!;
    expect(all).toHaveTextContent('Generalist');
  });

  it('chooses a size of plain SAM2 for one label, and for all labels', async () => {
    const { fetchWorkspace } = await import('@/api/workspaces');
    const ai = await setUp();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Change the AI Segment model for Tool' }),
    );
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: /^SAM2 Small/ }),
    );
    await waitFor(() =>
      expect(ai.setModelChoice).toHaveBeenCalledWith('ws1', 'l2', { model: null, base: 'small' }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const asked = vi.mocked(fetchWorkspace).mock.calls.length;
    fireEvent.click(
      screen.getByRole('button', { name: 'Change the AI Segment model for all labels' }),
    );
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: /^SAM2 Small/ }),
    );
    await waitFor(() =>
      expect(ai.setModelChoice).toHaveBeenCalledWith('ws1', null, { model: null, base: 'small' }),
    );
    // The size for all labels is the workspace's: it is read again.
    await waitFor(() => expect(vi.mocked(fetchWorkspace).mock.calls.length).toBeGreaterThan(asked));
  });

  it('chooses SurgiSAM2 for one label', async () => {
    const ai = await setUp();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Change the AI Segment model for Tool' }),
    );
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: /^SurgiSAM2/ }),
    );
    await waitFor(() =>
      expect(ai.setModelChoice).toHaveBeenCalledWith('ws1', 'l2', {
        model: null,
        base: 'surgisam2',
      }),
    );
  });

  it("shows a label's own size of plain SAM2, and the workspace's for the others", async () => {
    const ai = await import('../../api/ai');
    vi.mocked(ai.listFinetuneModels).mockResolvedValue([]);
    vi.mocked(ai.getModelChoice).mockResolvedValue({
      all: null,
      labels: { l1: null, l2: null },
      sizes: { l2: 'small' },
    });
    renderPanel(false, TOOLS, 'in-use');
    const card = await screen.findByRole('region', { name: 'AI Segment (SAM2)' });
    await waitFor(() =>
      expect(
        within(card)
          .getAllByRole('listitem')
          .map((r) => r.textContent),
      ).toEqual([
        expect.stringMatching(/^All labelsSAM2 LargeBase model · Generalist/),
        expect.stringMatching(/^ArterySAM2 Large/),
        expect.stringMatching(/^ToolSAM2 Small/),
      ]),
    );
  });

  it("shows the model for all labels and each shape label's own choice", async () => {
    await setUp();
    const card = await screen.findByRole('region', { name: 'AI Segment (SAM2)' });
    const rows = within(card).getAllByRole('listitem');
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringMatching(/^All labelsSurgery SAM2/),
      expect.stringMatching(/^ArteryArtery model/),
      expect.stringMatching(/^ToolSAM2 Large/),
    ]);
    expect(within(card).queryByText('Bleeding')).not.toBeInTheDocument();
  });

  it('sets the model for all labels, plain SAM2 for a label, and back to all labels', async () => {
    const ai = await setUp();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Change the AI Segment model for all labels' }),
    );
    const list = await screen.findByRole('dialog');
    expect(list).toHaveTextContent('AI Segment model for all labels');
    fireEvent.click(within(list).getByRole('button', { name: /^SAM2 Large/ }));
    await waitFor(() =>
      expect(ai.setModelChoice).toHaveBeenCalledWith('ws1', null, { model: null, base: 'large' }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Change the AI Segment model for Tool' }));
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', {
        name: /^Same as all labels/,
      }),
    );
    await waitFor(() => expect(ai.setModelChoice).toHaveBeenCalledWith('ws1', 'l2', 'same'));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Change the AI Segment model for Artery' }));
    const artery = await screen.findByRole('dialog');
    // The models trained on the label come first.
    expect(within(artery).getByRole('group', { name: 'Trained on Artery' })).toHaveTextContent(
      'Artery model',
    );
    fireEvent.click(within(artery).getByRole('button', { name: /^Surgery SAM2/ }));
    await waitFor(() =>
      expect(ai.setModelChoice).toHaveBeenCalledWith('ws1', 'l1', { model: 'm-all' }),
    );
  });

  it('asks before using a model that did not beat base SAM2', async () => {
    const ai = await import('../../api/ai');
    const one = { frames: 20, base_iou: 0.9, finetuned_iou: 0.8, delta: -0.1, win_rate: 0.1 };
    vi.mocked(ai.listFinetuneModels).mockResolvedValue([
      ...MODELS,
      {
        model_id: 'm-worse',
        name: 'Worse model',
        label_id: 'l1',
        label_name: 'Artery',
        evaluation: {
          base_model: 'large',
          eval_frames: 20,
          prompted: { ...one, wins: 2, ties: 0, losses: 18 },
          propagation: null,
          verdict: {
            beats_base: false,
            recommended: false,
            primary_test: 'prompted',
            headline: '',
            min_delta: 0.01,
          },
        },
      },
    ]);
    vi.mocked(ai.getModelChoice).mockResolvedValue({ all: null, labels: {}, sizes: {} });
    vi.mocked(ai.setModelChoice).mockClear();
    renderPanel(true, TOOLS, 'in-use');
    fireEvent.click(
      await screen.findByRole('button', { name: 'Change the AI Segment model for all labels' }),
    );
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: /^Worse model/ }),
    );
    expect(await screen.findByText("Use a model that didn't beat base SAM2?")).toBeInTheDocument();
    expect(screen.getByText(/Use it for all labels anyway\?/)).toBeInTheDocument();
    expect(ai.setModelChoice).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Use anyway' }));
    await waitFor(() =>
      expect(ai.setModelChoice).toHaveBeenCalledWith('ws1', null, { model: 'm-worse' }),
    );
  });

  it('asks before using a model that was never tested', async () => {
    const ai = await import('../../api/ai');
    vi.mocked(ai.listFinetuneModels).mockResolvedValue([
      ...MODELS,
      {
        model_id: 'm-new',
        name: 'New model',
        label_id: 'l1',
        label_name: 'Artery',
        evaluation: null,
      },
    ]);
    vi.mocked(ai.getModelChoice).mockResolvedValue({ all: null, labels: {}, sizes: {} });
    vi.mocked(ai.setModelChoice).mockClear();
    renderPanel(true, TOOLS, 'in-use');
    fireEvent.click(
      await screen.findByRole('button', { name: 'Change the AI Segment model for Artery' }),
    );
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: /^New model/ }),
    );
    expect(await screen.findByText('Use a model that was not tested?')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Nothing was kept aside to test this model against base SAM2. Use it for Artery anyway?',
      ),
    ).toBeInTheDocument();
    expect(ai.setModelChoice).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Use anyway' }));
    await waitFor(() =>
      expect(ai.setModelChoice).toHaveBeenCalledWith('ws1', 'l1', { model: 'm-new' }),
    );
  });

  it('shows an annotator the choice without changing it', async () => {
    await setUp(false);
    const card = await screen.findByRole('region', { name: 'AI Segment (SAM2)' });
    expect(within(card).getByText('Surgery SAM2')).toBeInTheDocument();
    expect(within(card).getByText('Artery model')).toBeInTheDocument();
    expect(within(card).getByText('SAM2 Large')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Change/ })).not.toBeInTheDocument();
  });

  it('chooses the detector Detect uses for each label', async () => {
    const ai = await import('../../api/ai');
    vi.mocked(ai.listDetectors).mockResolvedValue([
      {
        model_id: 'd1',
        kind: 'detector',
        name: 'Artery finder',
        classes: [{ label_id: 'l1', label_name: 'Artery' }],
        workspace_id: 'ws1',
        model_size: 's',
        map50: 0.91,
        precision: 0.9,
        recall: 0.9,
        num_frames: 20,
        val_frames: 4,
        created_at: 0,
      },
    ]);
    vi.mocked(ai.getDetectorChoice).mockResolvedValue({ labels: { l1: 'd1' } });
    vi.mocked(ai.setDetectorChoice).mockClear();
    try {
      await setUp();
      const card = await screen.findByRole('region', { name: 'Detect (YOLOX)' });
      await within(card).findByText('Artery finder');
      expect(within(card).getByText('Small · mAP50 0.91 · finds Artery')).toBeInTheDocument();
      expect(within(card).getByText('No detector finds Tool')).toBeInTheDocument();
      // Only a label some detector finds can be changed.
      expect(
        within(card).queryByRole('button', { name: 'Change the detector for Tool' }),
      ).not.toBeInTheDocument();
      fireEvent.click(within(card).getByRole('button', { name: 'Change the detector for Artery' }));
      fireEvent.click(
        within(await screen.findByRole('dialog')).getByRole('button', { name: /^None/ }),
      );
      await waitFor(() => expect(ai.setDetectorChoice).toHaveBeenCalledWith('ws1', 'l1', null));
    } finally {
      vi.mocked(ai.listDetectors).mockResolvedValue([]);
      vi.mocked(ai.getDetectorChoice).mockResolvedValue({ labels: {} });
    }
  });

  it('files a model uploaded without a label under Generalist, with no Pair button', async () => {
    await setUp();
    fireEvent.click(await screen.findByRole('tab', { name: /Models/ }));
    expect(await screen.findByText('Generalist')).toBeInTheDocument();
    expect(screen.getByText('All labels', { selector: 'span' })).toBeInTheDocument();
    // Only the artery model pairs with a label of its own.
    expect(screen.getAllByRole('button', { name: /Pair/ })).toHaveLength(1);
  });
});

/** One label's shapes on a sample: one object, three corners of a square at (x, 0). */
function shapes(datasetName: string, frames: number[], x: number): SampleFrames {
  const framesByNumber: SampleFrames['framesByNumber'] = new Map();
  for (const f of frames) {
    framesByNumber.set(
      f,
      new Map([
        [
          `s-${datasetName}/o`,
          [
            [
              [x, 0],
              [x + 10, 0],
              [x + 10, 10],
            ],
          ],
        ],
      ]),
    );
  }
  return {
    sampleId: `s-${datasetName}`,
    sampleName: `Sample ${datasetName}`,
    datasetId: `d-${datasetName}`,
    datasetName,
    fps: 30,
    framesByNumber,
    exampleCount: frames.length,
    sourceTag: 'final set',
    provenance: 'final set',
    note: null,
    pending: false,
  };
}

const TWO_LABELS: Label[] = [
  { id: 'l1', name: 'Artery', color: '#ff0000', label_type: 'shape' } as Label,
  { id: 'l2', name: 'Vein', color: '#0000ff', label_type: 'shape' } as Label,
];

describe('ShapeModels: training a YOLOX detector', () => {
  beforeEach(async () => {
    const ai = await import('../../api/ai');
    vi.mocked(ai.startDetectorTraining).mockClear();
    vi.mocked(ai.cancelDetectorTraining).mockClear();
    vi.mocked(ai.getDetectorStatus).mockResolvedValue({
      job_id: 'j1',
      model_id: 'm9',
      kind: 'detector',
      status: 'training',
      progress: 0.2,
      epoch: 4,
      epochs: 100,
      loss: 2,
    });
    // Artery on frames 0 and 10 of A; Vein on frames 10 and 20 of A, and 5 of B.
    vi.mocked(fetchLabelSamples).mockImplementation(async (_ws, labelId) => ({
      samples:
        labelId === 'l1'
          ? [shapes('A', [0, 10], 100)]
          : [shapes('A', [10, 20], 300), shapes('B', [5], 500)],
      people: [],
    }));
  });
  afterEach(() => {
    vi.mocked(fetchLabelSamples).mockImplementation(async () => ({ samples: [], people: [] }));
  });

  async function openOnYolo() {
    await openTrain();
    fireEvent.change(await screen.findByLabelText('What to train'), {
      target: { value: 'yolo' },
    });
  }

  it("ticks the form's label, and lists the samples with any ticked label's shapes", async () => {
    renderPanel(true, TWO_LABELS);
    await openOnYolo();
    expect(await screen.findByRole('checkbox', { name: 'Artery' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Vein' })).not.toBeChecked();
    expect(await screen.findByText(/final set · 2 frames/)).toBeInTheDocument();
    const summary = screen.getByText(/Trains a Small detector/);
    expect(summary.textContent?.replace(/\s+/g, ' ')).toContain(
      'Trains a Small detector to find Artery on 2 frames from the 1 selected sample.',
    );
    expect(summary.textContent).toContain('The AI service keeps some frames aside to score it.');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Vein' }));
    expect(await screen.findByText('Sample B')).toBeInTheDocument();
    // Frame 10 of A has both labels' objects: one picture, counted once.
    expect(screen.getByText(/final set · 3 frames/)).toBeInTheDocument();
    expect(screen.getByText(/Trains a Small detector/).textContent?.replace(/\s+/g, ' ')).toContain(
      'find Artery and Vein on 4 frames from the 2 selected samples.',
    );
  });

  it("starts a training with every ticked label's objects on each frame", async () => {
    const ai = await import('../../api/ai');
    renderPanel(true, TWO_LABELS);
    await openOnYolo();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Vein' }));
    await screen.findByText('Sample B');
    vi.mocked(unlockPlayback).mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Start training' }));
    // On the click, while the page is on screen.
    expect(unlockPlayback).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(ai.startDetectorTraining).toHaveBeenCalled());
    const half = (x: number) => [
      [x / 2, 0],
      [x / 2 + 5, 0],
      [x / 2 + 5, 5],
    ];
    expect(ai.startDetectorTraining).toHaveBeenCalledWith({
      frames: [
        { image: 'IMG', objects: [{ class: 0, points: half(100) }] },
        {
          image: 'IMG',
          objects: [
            { class: 0, points: half(100) },
            { class: 1, points: half(300) },
          ],
        },
        { image: 'IMG', objects: [{ class: 1, points: half(300) }] },
        { image: 'IMG', objects: [{ class: 1, points: half(500) }] },
      ],
      label_ids: ['l1', 'l2'],
      // The name lists the labels, the source and the time (lib/modelName).
      name: expect.stringMatching(/^Artery, Vein · .+ · \d+ \w{3} \d\d:\d\d$/),
      workspace_id: 'ws1',
      samples: ['Sample A (final set)', 'Sample B (final set)'],
      size: 's',
    });
  });

  it('trains a detector on one frame in N of each video, when chosen', async () => {
    const ai = await import('../../api/ai');
    renderPanel(true, TWO_LABELS);
    await openOnYolo();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Vein' }));
    await screen.findByText('Sample B');
    fireEvent.change(screen.getByLabelText('Frames'), { target: { value: 'step' } });
    fireEvent.change(screen.getByLabelText('One frame in'), { target: { value: '2' } });
    // A: frames 0 and 20 of 0, 10 and 20. B: its one frame, 5.
    expect(screen.getByText('3 of the 4 frames with shapes.')).toBeInTheDocument();
    expect(screen.getByText(/Trains a Small detector/).textContent?.replace(/\s+/g, ' ')).toContain(
      'find Artery and Vein on 3 frames from the 2 selected samples.',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Start training' }));
    await waitFor(() => expect(ai.startDetectorTraining).toHaveBeenCalled());
    const half = (x: number) => [
      [x / 2, 0],
      [x / 2 + 5, 0],
      [x / 2 + 5, 5],
    ];
    expect(vi.mocked(ai.startDetectorTraining).mock.calls[0]![0].frames).toEqual([
      { image: 'IMG', objects: [{ class: 0, points: half(100) }] },
      { image: 'IMG', objects: [{ class: 1, points: half(300) }] },
      { image: 'IMG', objects: [{ class: 1, points: half(500) }] },
    ]);
  });

  it('needs 2 frames before a detector starts', async () => {
    renderPanel(true, TWO_LABELS);
    await openOnYolo();
    await screen.findByText(/final set · 2 frames/);
    fireEvent.change(screen.getByLabelText('Frames'), { target: { value: 'random' } });
    fireEvent.change(screen.getByLabelText('Frames at random'), { target: { value: '1' } });
    expect(screen.getByText(/Trains a Small detector/).textContent?.replace(/\s+/g, ' ')).toContain(
      'At least 2 frames are needed.',
    );
    expect(screen.getByRole('button', { name: 'Start training' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Frames at random'), { target: { value: '2' } });
    expect(screen.getByRole('button', { name: 'Start training' })).toBeEnabled();
    expect(screen.queryByText(/At least 2/)).not.toBeInTheDocument();
  });

  it('shows where the run is, and stops it', async () => {
    const ai = await import('../../api/ai');
    renderPanel(true, TWO_LABELS);
    await openOnYolo();
    await screen.findByText(/final set · 2 frames/);
    fireEvent.click(screen.getByRole('button', { name: 'Start training' }));
    expect(await screen.findByText('epoch 4 of up to 100 · loss 2.000')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Stop without saving/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Stop training' }));
    await waitFor(() => expect(ai.cancelDetectorTraining).toHaveBeenCalledWith('j1', 'ws1'));
  });

  it('lists the detectors, and asks for the password before deleting one', async () => {
    const ai = await import('../../api/ai');
    vi.mocked(ai.listDetectors).mockResolvedValueOnce([
      {
        model_id: 'm1',
        kind: 'detector',
        name: 'Vessel finder',
        classes: [
          { label_id: 'l1', label_name: 'Artery' },
          { label_id: 'l2', label_name: 'Vein' },
        ],
        workspace_id: 'ws1',
        model_size: 'm',
        map50: 0.8,
        map50_95: 0.5,
        precision: 0.7,
        recall: 0.6,
        num_frames: 120,
        val_frames: 24,
        created_at: 1_760_000_000,
      },
    ]);
    renderPanel(true, TWO_LABELS);
    const card = await screen.findByRole('region', { name: 'Detectors' });
    expect(within(card).getByText('Detect (YOLOX)')).toBeInTheDocument();
    // Under each label it finds.
    expect(await within(card).findAllByText('Vessel finder')).toHaveLength(2);
    expect(within(card).getAllByText('1 detector')).toHaveLength(2);
    expect(
      within(card).getAllByText('mAP50 0.80 · mAP50-95 0.50 on 24 test frames')[0],
    ).toBeInTheDocument();
    expect(
      within(card)
        .getAllByText(/^finds/)[0]!
        .textContent?.replace(/\s+/g, ' '),
    ).toMatch(
      // 120 frames sent, 24 of them kept aside to score it.
      /^finds Artery, Vein · Medium · 96 frames · /,
    );
    expect(
      within(card).getAllByRole('button', { name: 'Download Vessel finder' })[0],
    ).toHaveAttribute('title', 'Download the detector: a ZIP with its weights and training report');
    fireEvent.click(within(card).getAllByRole('button', { name: 'Delete Vessel finder' })[0]!);
    const confirm = await screen.findByRole('button', { name: 'Delete' });
    expect(confirm).toBeDisabled();
    vi.mocked(ai.getDetectorChoice).mockClear();
    fireEvent.change(screen.getByLabelText('Your password'), { target: { value: 'pw' } });
    fireEvent.click(confirm);
    await waitFor(() => expect(ai.deleteDetector).toHaveBeenCalledWith('m1', 'ws1', 'pw'));
    // The labels it was chosen for are read again.
    await waitFor(() => expect(ai.getDetectorChoice).toHaveBeenCalled());
  });

  it("shows a detector's labels by their current names, and files one whose labels were deleted apart", async () => {
    const ai = await import('../../api/ai');
    const detector = {
      kind: 'detector',
      workspace_id: 'ws1',
      model_size: 's',
      map50: null,
      precision: null,
      recall: null,
      num_frames: 3,
      val_frames: 0,
      created_at: 1_760_000_000,
    };
    vi.mocked(ai.listDetectors).mockResolvedValueOnce([
      {
        ...detector,
        model_id: 'm1',
        name: 'Renamed',
        classes: [{ label_id: 'l1', label_name: 'Old name' }],
      },
      {
        ...detector,
        model_id: 'm2',
        name: 'Orphan',
        classes: [{ label_id: 'gone', label_name: 'Gone' }],
      },
      {
        ...detector,
        model_id: 'm3',
        name: 'Unmatched',
        classes: [{ label_id: null, label_name: null }],
      },
    ] as DetectorModel[]);
    renderPanel(true, LABELS);
    const card = await screen.findByRole('region', { name: 'Detectors' });
    await within(card).findByText('Renamed');
    expect(within(card).getAllByText(/^finds/)[0]!.textContent).toMatch(/^finds Artery ·/);
    // The group headings.
    const headings = [...card.querySelectorAll('span.text-base')].map((h) => h.textContent);
    expect(headings).toEqual(['Artery', 'No label', 'Trained on labels that no longer exist']);
  });

  it("shows a detector's description, and lets a manager edit it", async () => {
    const ai = await import('../../api/ai');
    vi.mocked(ai.listDetectors).mockResolvedValue([
      {
        model_id: 'm1',
        kind: 'detector',
        name: 'Vessel finder',
        description: 'Arteries and veins',
        classes: [{ label_id: 'l1', label_name: 'Artery' }],
        workspace_id: 'ws1',
        model_size: 's',
        map50: null,
        precision: null,
        recall: null,
        num_frames: 3,
        val_frames: 0,
        created_at: 1_760_000_000,
      },
    ]);
    try {
      renderPanel(true, TWO_LABELS);
      expect(await screen.findByText('Arteries and veins')).toBeInTheDocument();
      fireEvent.click(
        screen.getByRole('button', { name: 'Edit the description of Vessel finder' }),
      );
      const dialog = await screen.findByRole('dialog', { name: 'Edit description' });
      const box = within(dialog).getByLabelText<HTMLInputElement>('Description');
      expect(box.value).toBe('Arteries and veins');
      // Emptied, it is removed.
      fireEvent.change(box, { target: { value: '' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
      await waitFor(() =>
        expect(ai.describeTrainedModel).toHaveBeenCalledWith('detector', 'm1', 'ws1', ''),
      );
    } finally {
      vi.mocked(ai.listDetectors).mockResolvedValue([]);
    }
  });

  it('shows annotators the detectors, without download or delete', async () => {
    const ai = await import('../../api/ai');
    vi.mocked(ai.listDetectors).mockResolvedValueOnce([
      {
        model_id: 'm1',
        kind: 'detector',
        name: 'Vessel finder',
        classes: [{ label_id: 'l1', label_name: 'Artery' }],
        workspace_id: 'ws1',
        model_size: 's',
        map50: null,
        precision: null,
        recall: null,
        num_frames: 3,
        val_frames: 0,
        created_at: 1_760_000_000,
      },
    ]);
    renderPanel(false, TWO_LABELS);
    expect(await screen.findByText('Vessel finder')).toBeInTheDocument();
    expect(screen.getByText('no test scores')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete Vessel finder' })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Download Vessel finder' }),
    ).not.toBeInTheDocument();
  });
});
