import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import TrainingExportPanel from './TrainingExportPanel';
import type { Label } from '../../api/labels';
import type { MarkedSample, TrainingExport } from '../../api/trainingExports';
import { fileSize } from '../../lib/fileSize';

const api = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  stop: vi.fn(),
  remove: vi.fn(),
  link: vi.fn(),
  samples: vi.fn(),
  marks: vi.fn(),
  kind: vi.fn(() => 'video'),
}));
vi.mock('../../api/trainingExports', () => ({
  listTrainingExports: api.list,
  createTrainingExport: api.create,
  stopTrainingExport: api.stop,
  deleteTrainingExport: api.remove,
  trainingExportLink: api.link,
  listMarkedSamples: api.marks,
}));
vi.mock('../../lib/finetuneCapture', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/finetuneCapture')>()),
  fetchLabelSamples: api.samples,
}));
vi.mock('../../hooks/useWorkspaceKind', () => ({ useWorkspaceKind: () => api.kind() }));

const labels = [
  { id: 'l1', name: 'Grasper', color: '#f00', label_type: 'shape' },
  { id: 'l2', name: 'Hook', color: '#0f0', label_type: 'shape' },
] as Label[];
const withMarks = [
  ...labels,
  { id: 'l3', name: 'Phase', color: '#00f', label_type: 'event' },
  { id: 'l4', name: 'Comment', color: '#ff0', label_type: 'text' },
] as Label[];

const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);
/** A sample's frames with shapes of one label, as the training forms list them. */
const sample = (sampleId: string, datasetId: string, datasetName: string, frames: number[]) => ({
  sampleId,
  sampleName: `Clip ${sampleId}`,
  datasetId,
  datasetName,
  fps: 25,
  framesByNumber: new Map(
    frames.map((f) => [
      f,
      new Map([
        [
          `${sampleId}:1`,
          [
            [
              [0, 0],
              [1, 0],
              [1, 1],
            ],
          ],
        ],
      ]),
    ]),
  ),
  exampleCount: frames.length,
  sourceTag: 'final set',
  provenance: 'final set',
  note: null,
  pending: false,
});
// Grasper: 100 frames in clip A (Case 1), 50 in clip B (Case 2). Hook: 100
// frames in clip A, half of them the same as Grasper's.
const perLabel: Record<string, ReturnType<typeof sample>[]> = {
  l1: [sample('A', 'd1', 'Case 1', range(0, 100)), sample('B', 'd2', 'Case 2', range(0, 50))],
  l2: [sample('A', 'd1', 'Case 1', range(50, 150))],
};

const base: TrainingExport = {
  id: 'e1',
  status: 'ready',
  created_at: '2026-11-28T10:00:00Z',
  created_by_name: 'Olivia',
  label_ids: ['l1'],
  dataset_ids: null,
  sample_ids: null,
  source: 'auto',
  text_shapes: 'boxes',
  val_share: 0.2,
  frame_step: 1,
  random_frames: null,
  frames_total: 1200,
  frames_done: 1200,
  videos: 12,
  objects: 3400,
  notes: [],
  file_size: 450 * 1024 ** 2,
  error: null,
  finished_at: '2026-11-28T10:05:00Z',
};

/** A sample with events or texts, as the server lists it. */
const marked = (
  sampleId: string,
  datasetId: string,
  datasetName: string,
  more: Partial<MarkedSample>,
): MarkedSample => ({
  sample_id: sampleId,
  sample_name: `Clip ${sampleId}`,
  dataset_id: datasetId,
  dataset_name: datasetName,
  source: 'final',
  layers: null,
  rule: null,
  events: 0,
  texts: 0,
  runs: [],
  note: null,
  ...more,
});
// Clip A: events on every one of its 200 frames (shapes on 0 to 149). Clip C:
// a text on two frames, from two annotators. Clip D: nothing in its final set.
const markedSamples = [
  marked('A', 'd1', 'Case 1', { events: 2, runs: [[0, 199, 1]] }),
  marked('C', 'd1', 'Case 1', {
    source: 'rule',
    layers: 2,
    rule: 'majority',
    texts: 1,
    runs: [[300, 301, 1]],
  }),
  marked('D', 'd3', 'Case 3', { note: 'Its final set has no events or texts of these labels.' }),
];

function show(shown: Label[] = labels) {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <TrainingExportPanel workspaceId="w1" labels={shown} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  api.kind.mockReturnValue('video');
  api.list.mockResolvedValue([]);
  api.create.mockResolvedValue({ ...base, status: 'queued' });
  api.samples.mockImplementation(async (_w: string, labelId: string) => ({
    samples: perLabel[labelId] ?? [],
    people: [],
  }));
  api.marks.mockResolvedValue(markedSamples);
});
const exportButton = () => screen.getByRole('button', { name: 'Export' });
afterEach(() => vi.restoreAllMocks());

describe('TrainingExportPanel', () => {
  it('exports every shape label and sample by default, with the choices made', async () => {
    show();
    expect(await screen.findByLabelText('Grasper')).toBeChecked();
    expect(screen.queryByRole('group', { name: 'Events' })).not.toBeInTheDocument();
    expect(api.marks).not.toHaveBeenCalled();
    // Each sample once, with the frames of both labels: 150 in clip A.
    expect(await screen.findByLabelText(/Case 1 \/ Clip A/)).toBeChecked();
    expect(screen.getByText('final set · 150 frames')).toBeVisible();
    expect(screen.getByLabelText(/Case 2 \/ Clip B/)).toBeChecked();
    fireEvent.click(screen.getByLabelText('Hook'));
    expect(await screen.findByText('final set · 100 frames')).toBeVisible();
    fireEvent.click(screen.getByLabelText('Outlines, for segmentation'));
    fireEvent.change(screen.getByLabelText('Frames'), { target: { value: 'step' } });
    fireEvent.change(screen.getByLabelText('One frame in'), { target: { value: '5' } });
    // One in 5 of each video's frames: 20 of clip A's 100, 10 of clip B's 50.
    expect(screen.getByText('30 of the 150 frames with shapes.')).toBeVisible();
    fireEvent.click(exportButton());
    await waitFor(() => expect(api.create).toHaveBeenCalled());
    expect(api.create.mock.calls[0]![0]).toEqual({
      workspace_id: 'w1',
      label_ids: ['l1'],
      sample_ids: null,
      source: 'auto',
      text_shapes: 'outlines',
      val_share: 0.2,
      frame_step: 5,
      random_frames: null,
    });
  });

  it('starts one export on a double click', async () => {
    api.create.mockReturnValue(new Promise(() => {}));
    show();
    expect(await screen.findByLabelText(/Case 1 \/ Clip A/)).toBeChecked();
    fireEvent.click(exportButton());
    fireEvent.click(exportButton());
    await waitFor(() => expect(api.create).toHaveBeenCalled());
    expect(api.create).toHaveBeenCalledTimes(1);
  });

  it('lists the samples of the layer chosen', async () => {
    show();
    await screen.findByLabelText(/Case 1 \/ Clip A/);
    fireEvent.change(screen.getByLabelText(/^Annotations/), { target: { value: 'final' } });
    await waitFor(() =>
      expect(api.samples).toHaveBeenCalledWith('w1', 'l1', 'final', undefined, {
        outlines: false,
        boxes: true,
      }),
    );
  });

  it('lets some samples be chosen, and needs at least one', async () => {
    show();
    await screen.findByLabelText(/Case 1 \/ Clip A/);
    fireEvent.click(screen.getByRole('button', { name: 'None' }));
    expect(screen.getByLabelText(/Clip A/)).not.toBeChecked();
    expect(exportButton()).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/Clip B/));
    fireEvent.click(exportButton());
    await waitFor(() => expect(api.create).toHaveBeenCalled());
    expect(api.create.mock.calls[0]![0].sample_ids).toEqual(['B']);
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    expect(screen.getByLabelText(/Clip A/)).toBeChecked();
  });

  it('takes frames at random, and needs an N it can use', async () => {
    show();
    await screen.findByLabelText(/Case 1 \/ Clip A/);
    fireEvent.change(screen.getByLabelText('Frames'), { target: { value: 'random' } });
    const box = screen.getByLabelText('Frames at random');
    fireEvent.change(box, { target: { value: '0' } });
    expect(screen.getByText('N: a whole number from 1 to 20,000.')).toBeVisible();
    expect(exportButton()).toBeDisabled();
    fireEvent.change(box, { target: { value: '40' } });
    expect(screen.getByText('40 of the 200 frames with shapes.')).toBeVisible();
    fireEvent.click(exportButton());
    await waitFor(() => expect(api.create).toHaveBeenCalled());
    expect(api.create.mock.calls[0]![0]).toMatchObject({ frame_step: 1, random_frames: 40 });
  });

  it('says when the frames chosen are more than one export takes', async () => {
    api.samples.mockImplementation(async (_w: string, labelId: string) => ({
      samples: labelId === 'l1' ? [sample('A', 'd1', 'Case 1', range(0, 25_000))] : [],
      people: [],
    }));
    show();
    expect(await screen.findByText('One export takes at most 20,000 frames.')).toBeVisible();
    expect(exportButton()).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Frames'), { target: { value: 'step' } });
    fireEvent.change(screen.getByLabelText('One frame in'), { target: { value: '2' } });
    expect(screen.queryByText(/One export takes at most/)).not.toBeInTheDocument();
    expect(exportButton()).toBeEnabled();
  });

  it('shows each export: progress, the file, the reason it failed, and its notes', async () => {
    api.list.mockResolvedValue([
      { ...base, id: 'run', status: 'running', frames_done: 300 },
      {
        ...base,
        notes: [{ sample: 'Case 3', note: 'Its video is not ready, so it was left out.' }],
      },
      { ...base, id: 'bad', status: 'failed', error: 'There are no shapes of these labels.' },
      { ...base, id: 'one', videos: 1 },
    ]);
    show();
    const rows = await screen.findAllByTestId('training-export');
    expect(within(rows[0]!).getByText('Reading frames: 300 of 1,200')).toBeVisible();
    expect(within(rows[0]!).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '25');
    expect(within(rows[0]!).getByRole('button', { name: /Stop/ })).toBeVisible();
    expect(
      within(rows[1]!).getByText('1,200 pictures · 3,400 objects · 12 videos · 450 MB'),
    ).toBeVisible();
    expect(within(rows[1]!).getByText('1 note')).toBeVisible();
    expect(within(rows[2]!).getByText('There are no shapes of these labels.')).toBeVisible();
    expect(within(rows[3]!).getByText(/· 1 video ·/)).toBeVisible();
    // While one is being made, another cannot start.
    expect(screen.getByRole('button', { name: 'Export' })).toBeDisabled();
  });

  it('downloads through a link the browser saves by itself', async () => {
    api.list.mockResolvedValue([base]);
    api.link.mockResolvedValue('/api/training-exports/e1/file?user=u&expires=1&sig=s');
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    show();
    fireEvent.click(await screen.findByRole('button', { name: /Download/ }));
    await waitFor(() => expect(click).toHaveBeenCalled());
    expect((click.mock.instances[0] as unknown as HTMLAnchorElement).getAttribute('href')).toBe(
      '/api/training-exports/e1/file?user=u&expires=1&sig=s',
    );
  });

  it('asks before deleting an export', async () => {
    api.list.mockResolvedValue([base]);
    api.remove.mockResolvedValue(undefined);
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete this export' }));
    expect(api.remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(api.remove).toHaveBeenCalledWith('e1'));
  });

  it('exports events and text too, with every frame of the samples with events', async () => {
    show(withMarks);
    expect(
      await screen.findByText(
        'Makes a ZIP file to train a model on: the frames as JPEG pictures; shapes as text ' +
          'files and in the COCO format; events as a JSON file and a table; text as a JSON ' +
          'Lines file.',
      ),
    ).toBeVisible();
    expect(
      within(screen.getByRole('group', { name: 'Events' })).getByLabelText('Phase'),
    ).toBeChecked();
    expect(
      within(screen.getByRole('group', { name: 'Text' })).getByLabelText('Comment'),
    ).toBeChecked();
    await waitFor(() => expect(api.marks).toHaveBeenCalledWith('w1', ['l3', 'l4'], 'auto'));
    expect(
      screen.getByText(
        'For each sample: its final set if it has one. If not, the final set its rule would ' +
          'build (the workspace’s, unless the sample has its own). If nobody annotated it, your ' +
          'own annotations.',
      ),
    ).toBeVisible();
    expect(screen.getByRole('option', { name: 'Every annotator’s annotations' })).toBeVisible();
    // Clip A: its shapes' frames and its events' frames, each once.
    expect(await screen.findByText('final set · 200 frames · 2 events')).toBeVisible();
    expect(screen.getByLabelText(/Case 1 \/ Clip A/)).toBeChecked();
    expect(screen.getByText('final set · 50 frames')).toBeVisible();
    expect(screen.getByText('majority of 2 layers · 2 frames · 1 text')).toBeVisible();
    // A sample whose layer gave nothing says why, and cannot be ticked.
    expect(screen.getByText('Its final set has no events or texts of these labels.')).toBeVisible();
    expect(screen.getByLabelText(/Case 3 \/ Clip D/)).toBeDisabled();
    expect(screen.getByRole('option', { name: 'Every frame' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Frames'), { target: { value: 'step' } });
    fireEvent.change(screen.getByLabelText('One frame in'), { target: { value: '5' } });
    // Case 1: frames 0 to 199 and 300, 301, one in 5 = 41; Case 2: 10 of 50.
    expect(screen.getByText('51 of the 252 frames.')).toBeVisible();
    fireEvent.click(exportButton());
    await waitFor(() => expect(api.create).toHaveBeenCalled());
    expect(api.create.mock.calls[0]![0]).toMatchObject({
      label_ids: ['l1', 'l2', 'l3', 'l4'],
      sample_ids: null,
      frame_step: 5,
    });
  });

  it('counts the frames of long videos without listing them', async () => {
    api.marks.mockResolvedValue([
      // Every frame of a video of two million frames.
      marked('L', 'd5', 'Case 5', { events: 1, runs: [[0, 1_999_999, 1]] }),
      // A sample at a lower rate (0, 30, 60, 90), and two frames.
      marked('S', 'd6', 'Case 6', {
        events: 1,
        runs: [
          [0, 90, 30],
          [100, 101, 1],
        ],
      }),
      // Another sample of the same video: frames 60 and 90 counted once.
      marked('T', 'd6', 'Case 6', { events: 1, runs: [[60, 120, 30]] }),
    ]);
    show(withMarks);
    expect(await screen.findByText('final set · 2,000,000 frames · 1 event')).toBeVisible();
    expect(screen.getByText('final set · 6 frames · 1 event')).toBeVisible();
    expect(screen.getByText('final set · 3 frames · 1 event')).toBeVisible();
    fireEvent.click(screen.getByLabelText('Grasper'));
    fireEvent.click(screen.getByLabelText('Hook'));
    fireEvent.click(screen.getByLabelText('Comment'));
    expect(await screen.findByText('One export takes at most 20,000 frames.')).toBeVisible();
    expect(exportButton()).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Frames'), { target: { value: 'random' } });
    fireEvent.change(screen.getByLabelText('Frames at random'), { target: { value: '500' } });
    // Case 6: 0, 30, 60, 90, 100, 101 and 120.
    expect(screen.getByText('500 of the 2,000,007 frames.')).toBeVisible();
    expect(exportButton()).toBeEnabled();
  });

  it('exports events alone, without the choices for shapes', async () => {
    // Phase alone: the server lists the samples with its events.
    api.marks.mockImplementation(async (_w: string, ids: string[]) =>
      ids.includes('l4')
        ? markedSamples
        : [
            marked('A', 'd1', 'Case 1', { events: 2, runs: [[0, 199, 1]] }),
            marked('E', 'd2', 'Case 2', { events: 1, runs: [[0, 9, 1]] }),
          ],
    );
    show(withMarks);
    await screen.findByText('final set · 200 frames · 2 events');
    fireEvent.click(screen.getByLabelText('Grasper'));
    fireEvent.click(screen.getByLabelText('Hook'));
    fireEvent.click(screen.getByLabelText('Comment'));
    await waitFor(() => expect(api.marks).toHaveBeenCalledWith('w1', ['l3'], 'auto'));
    expect(await screen.findByText('final set · 10 frames · 1 event')).toBeVisible();
    expect(screen.queryByText(/Shapes in the text files/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Clip B/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Clip C/)).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Every frame' })).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText(/Clip E/));
    fireEvent.click(exportButton());
    await waitFor(() => expect(api.create).toHaveBeenCalled());
    expect(api.create.mock.calls[0]![0]).toMatchObject({ label_ids: ['l3'], sample_ids: ['A'] });
    fireEvent.click(screen.getByLabelText('Phase'));
    expect(screen.getByText('Tick at least one label.')).toBeVisible();
  });

  it('does not export while the annotations could not be read again', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <TrainingExportPanel workspaceId="w1" labels={labels} />
      </QueryClientProvider>,
    );
    await screen.findByLabelText(/Clip B/);
    expect(exportButton()).toBeEnabled();
    // Read again, and failing: the list read before is still there.
    api.samples.mockRejectedValue(new Error('The server did not answer.'));
    await act(() => client.invalidateQueries());
    expect(await screen.findByText(/The server did not answer/)).toBeVisible();
    expect(exportButton()).toBeDisabled();
  });

  it('says when no sample has annotations of the labels', async () => {
    api.marks.mockResolvedValue([]);
    api.samples.mockResolvedValue({ samples: [], people: [] });
    // Listed by kind, whatever the order of the labels.
    show([withMarks[3]!, withMarks[2]!, withMarks[0]!, withMarks[1]!]);
    expect(await screen.findByText(/from this choice/)).toHaveTextContent(
      'No sample has Grasper, Hook, Phase and Comment annotations from this choice.',
    );
    expect(exportButton()).toBeDisabled();
  });

  it('shows an export without shapes', async () => {
    api.list.mockResolvedValue([{ ...base, objects: 0, frames_total: 300, videos: 2 }]);
    show(withMarks);
    expect(await screen.findByText('300 pictures · 2 videos · 450 MB')).toBeVisible();
  });

  it('speaks of slice marks in a CT scans workspace', async () => {
    api.kind.mockReturnValue('ct');
    api.marks.mockResolvedValue([
      marked('A', 'd1', 'Case 1', { events: 1, runs: [[0, 199, 1]] }),
      marked('E', 'd1', 'Case 1', { events: 3, runs: [[400, 400, 1]] }),
    ]);
    show(withMarks);
    expect(await screen.findByText(/slice marks as a JSON file and a table/)).toBeVisible();
    expect(
      within(screen.getByRole('group', { name: 'Slice marks' })).getByLabelText('Phase'),
    ).toBeChecked();
    expect(await screen.findByText('final set · 200 slices · 1 slice mark')).toBeVisible();
    expect(screen.getByText('final set · 1 slice · 3 slice marks')).toBeVisible();
    expect(screen.getByRole('option', { name: 'Every slice' })).toBeInTheDocument();
  });

  it('speaks of scans and slices in a CT scans workspace', async () => {
    api.kind.mockReturnValue('ct');
    show();
    expect(await screen.findByText('final set · 150 slices')).toBeVisible();
    expect(screen.getByLabelText('Slices')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Every slice with shapes' })).toBeInTheDocument();
    expect(screen.getByText(/the slices with shapes, as JPEG pictures/)).toBeVisible();
    expect(
      screen.getByText('Scans kept out of training, to test the model on scans it has not seen.'),
    ).toBeVisible();
  });

  it('writes file sizes as people read them', () => {
    expect(fileSize(2048)).toBe('2 KB');
    expect(fileSize(450 * 1024 ** 2)).toBe('450 MB');
    expect(fileSize(2.25 * 1024 ** 3)).toBe('2.3 GB');
  });
});
