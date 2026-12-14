import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, fireEvent, waitFor, within } from '@testing-library/react';
import { renderWithProviders } from '@/test/render';
import type { ClipsChoice } from '@/api/workspaces';

const fetchEventClips = vi.fn();
const createEventClips = vi.fn();
const joinEventClips = vi.fn();
vi.mock('@/api/workspaces', () => ({
  fetchEventClips: (ws: string, source: string, person: string) =>
    fetchEventClips(ws, source, person),
  createEventClips: (ws: string, label: string, name: string, choice: ClipsChoice) =>
    createEventClips(ws, label, name, choice),
  joinEventClips: (ws: string, label: string, name: string, choice: ClipsChoice) =>
    joinEventClips(ws, label, name, choice),
}));

import WorkspaceClipsDialog from './WorkspaceClipsDialog';

type Clip = [number, number];

const sample = (
  video: string,
  name: string,
  clips: Clip[],
  layer = 'mine',
  more: Record<string, unknown> = {},
) => ({
  sample_id: `s-${video}-${name}`,
  sample_name: name,
  dataset_id: `ds-${video}`,
  dataset_name: video,
  clips,
  frames: clips.reduce((n, [a, b]) => n + b - a + 1, 0),
  layer,
  layers: null,
  rule: null,
  note: null,
  rate: '30 fps',
  ...more,
});

const people = [
  { id: 'u-1', name: 'Ann One', tags: 3 },
  { id: 'u-2', name: 'Ann Two', tags: 5 },
];

/** 2,500 clips of one frame each. */
const many: Clip[] = Array.from({ length: 2500 }, (_, i) => [i * 2, i * 2]);

function events(source: string, person: string) {
  const bleeding = (samples: ReturnType<typeof sample>[]) => ({
    label_id: 'l-bleeding',
    name: 'Bleeding',
    samples,
    people,
  });
  const smoke = (samples: ReturnType<typeof sample>[]) => ({
    label_id: 'l-smoke',
    name: 'Smoke',
    samples,
    people: [people[0]],
  });
  if (source === 'all') {
    return [bleeding([sample('Case 1', 'Whole', [[100, 250]], 'all')]), smoke([])];
  }
  if (source === 'person') {
    return [
      bleeding(person === 'u-2' ? [sample('Case 2', 'Whole', [[0, 9]], 'person')] : []),
      smoke([]),
    ];
  }
  return [
    bleeding([
      sample('Case 1', 'Whole', [[100, 199]], 'rule', { rule: 'majority', layers: 2 }),
      sample(
        'Case 1',
        '1 fps',
        [
          [150, 250],
          [400, 400],
        ],
        'final',
        {
          note: 'Its final set was built before later changes to the annotators’ work.',
          rate: '1 fps',
          sampled: true,
        },
      ),
      sample('Case 2', 'Whole', [[0, 89]]),
    ]),
    smoke([sample('Case 1', 'Whole', [[10, 20]])]),
  ];
}

const render = (scan = false, fps?: Record<string, number | null>) =>
  renderWithProviders(
    <WorkspaceClipsDialog
      workspaceId="ws-1"
      scan={scan}
      videoCount={4}
      fps={fps}
      onClose={() => {}}
    />,
    { path: '/org/:orgSlug/ws/:workspaceId', at: '/org/acme/ws/ws-1' },
  );

/** One sample of each video (or scan), with the button above the list. */
const tickAll = async (noun = 'videos') =>
  fireEvent.click(await screen.findByRole('button', { name: `All ${noun}` }));

const rows = () =>
  within(screen.getByRole('group', { name: 'Samples' }))
    .getAllByRole('checkbox')
    .map((box) => {
      const row = box.closest('label')!;
      return [(box as HTMLInputElement).checked, row.textContent];
    });

beforeEach(() => {
  vi.clearAllMocks();
  fetchEventClips.mockImplementation((_ws: string, source: string, person: string) =>
    Promise.resolve(events(source, person)),
  );
});

describe('WorkspaceClipsDialog', () => {
  // Nothing is ticked when the dialog opens: the samples to take are chosen.
  it('lists the samples of the default layer with their rate, none ticked', async () => {
    render();
    expect(await screen.findByLabelText('Tags from')).toHaveValue('auto');
    expect(fetchEventClips).toHaveBeenCalledWith('ws-1', 'auto', '');
    expect(
      screen.getByText(/For each sample: its final set if it has one\..* your own tags\.$/),
    ).toBeInTheDocument();
    expect(rows()).toEqual([
      [false, 'Case 1 / Wholemajority of 2 layers · 30 fps · 1 clip, 100 frames'],
      [
        false,
        'Case 1 / 1 fpsIts final set was built before later changes to the annotators’ work.final set · 1 fps · 2 clips, 102 frames',
      ],
      [false, 'Case 2 / Wholeyour own · 30 fps · 1 clip, 90 frames'],
    ]);
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
    expect(screen.queryByText(/^In \d+ of/)).not.toBeInTheDocument();
    // Nothing ticked: any sample can be ticked.
    const other = screen.getByRole('checkbox', { name: /Case 1 \/\s*1 fps/ });
    expect(other).toBeEnabled();
    expect(
      screen.getByText('The samples of one video must be at the same frame rate.'),
    ).toBeInTheDocument();
    // The samples of one video go into one sample, at one rate.
    fireEvent.click(screen.getByRole('checkbox', { name: /Case 1 \/\s*Whole/ }));
    expect(other).toBeDisabled();
    expect(other.closest('label')).toHaveAttribute(
      'title',
      'At 1 fps. The ticked sample of this video is at 30 fps.',
    );
    expect(screen.getByText('In 1 of 4 videos: 1 clip, 100 frames')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: /Case 2 \/\s*Whole/ }));
    expect(screen.getByText('In 2 of 4 videos: 2 clips, 190 frames')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled();
    expect(screen.getByLabelText('Name')).toHaveValue('Bleeding clips');
  });

  it('makes the clips of the ticked samples only, from the chosen layer', async () => {
    createEventClips.mockResolvedValue({
      samples: [
        {
          dataset_id: 'ds-Case 1',
          dataset_name: 'Case 1',
          clips: 2,
          frames: 152,
          too_many: false,
          sample_id: 'n-1',
        },
      ],
      left_out: [],
    });
    render();
    fireEvent.click(await screen.findByRole('checkbox', { name: /Case 1 \/\s*Whole/ }));
    expect(screen.getByText('In 1 of 4 videos: 1 clip, 100 frames')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() =>
      expect(createEventClips).toHaveBeenCalledWith('ws-1', 'l-bleeding', 'Bleeding clips', {
        source: 'auto',
        personId: '',
        sampleIds: ['s-Case 1-Whole'],
      }),
    );
    expect(await screen.findByText(/created in 1 video\./)).toBeInTheDocument();
    // The list is read again: the sample made has the event's tags too.
    await waitFor(() => expect(fetchEventClips).toHaveBeenCalledTimes(2));
  });

  it('All videos ticks one sample of each video; None unticks them and leaves nothing to create', async () => {
    render();
    await tickAll();
    expect(rows().map(([checked]) => checked)).toEqual([true, false, true]);
    expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'None' }));
    expect(rows().every(([checked]) => !checked)).toBe(true);
    // Nothing ticked: a sample at any rate can be ticked.
    expect(screen.getByRole('checkbox', { name: /Case 1 \/\s*1 fps/ })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
  });

  it('All videos takes the rate found in the most videos, whichever is listed first', async () => {
    fetchEventClips.mockResolvedValue([
      {
        label_id: 'l-bleeding',
        name: 'Bleeding',
        samples: [
          sample('Case 1', '1 fps', [[0, 59]], 'mine', { rate: '1 fps', sampled: true }),
          sample('Case 1', 'Whole', [[100, 199]]),
          sample('Case 2', 'Whole', [[0, 89]]),
        ],
        people,
      },
    ]);
    render();
    await screen.findByRole('group', { name: 'Samples' });
    expect(rows().map(([checked]) => checked)).toEqual([false, false, false]);
    await tickAll();
    expect(rows().map(([checked]) => checked)).toEqual([false, true, true]);
  });

  it('takes several samples of a video with a warning; at one rate within a video, and across all when joined', async () => {
    fetchEventClips.mockResolvedValue([
      {
        label_id: 'l-bleeding',
        name: 'Bleeding',
        samples: [
          sample('Case 1', 'Whole', [[100, 199]]),
          sample('Case 1', 'Part', [[300, 349]]),
          sample('Case 2', 'Whole', [[0, 89]]),
          sample('Case 2', '1 fps', [[0, 59]], 'mine', { rate: '1 fps', sampled: true }),
          sample('Case 3', 'Whole', [[0, 9]], 'mine', { rate: '25 fps' }),
        ],
        people,
      },
    ]);
    render();
    const box = (name: RegExp) => screen.getByRole('checkbox', { name });
    const several = 'Several samples of Case 1 are ticked: the annotations of each are copied.';
    const inOne = 'The samples of one video must be at the same frame rate.';
    const joined = 'Only samples at the same frame rate can be joined.';
    const ticks = () => rows().map(([checked]) => checked);
    const greyed = () =>
      within(screen.getByRole('group', { name: 'Samples' }))
        .getAllByRole('checkbox')
        .map((c) => (c as HTMLInputElement).disabled);
    await screen.findByRole('group', { name: 'Samples' });
    expect(ticks()).toEqual([false, false, false, false, false]);
    // All videos: one sample of each, at the rate found in the most videos, else the video's
    // first (Case 3 has only a sample at 25 fps).
    await tickAll();
    expect(ticks()).toEqual([true, false, true, false, true]);
    expect(screen.queryByText(several)).not.toBeInTheDocument();
    // A second sample of Case 1: both are used.
    fireEvent.click(box(/Case 1 \/\s*Part/));
    expect(ticks()).toEqual([true, true, true, false, true]);
    expect(screen.getByText(several)).toBeInTheDocument();
    expect(screen.getByText('In 3 of 4 videos: 4 clips, 250 frames')).toBeInTheDocument();

    // A sample in each video. Each video gets its own sample: Case 3, at 25 fps, can be ticked
    // with the others at 30 fps. Only Case 2's sample at 1 fps cannot, with its Whole ticked.
    expect(screen.getByText(inOne)).toBeInTheDocument();
    expect(screen.queryByText(joined)).not.toBeInTheDocument();
    expect(greyed()).toEqual([false, false, false, true, false]);
    expect(box(/Case 2 \/\s*1 fps/).closest('label')).toHaveAttribute(
      'title',
      'At 1 fps. The ticked sample of this video is at 30 fps.',
    );
    // Case 2 at 1 fps in place of its Whole: three videos, at 30 fps, 1 fps and 25 fps.
    fireEvent.click(box(/Case 2 \/\s*Whole/));
    fireEvent.click(box(/Case 2 \/\s*1 fps/));
    expect(ticks()).toEqual([true, true, false, true, true]);
    expect(greyed()).toEqual([false, false, true, false, false]);
    expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled();

    // One new dataset: only samples at the same frame rate. Those at 30 fps, ticked in the
    // most videos, stay; the samples at 1 fps and 25 fps are unticked and greyed.
    fireEvent.click(screen.getByLabelText('One new dataset of all the clips'));
    expect(screen.getByText(joined)).toBeInTheDocument();
    expect(screen.queryByText(inOne)).not.toBeInTheDocument();
    expect(ticks()).toEqual([true, true, false, false, false]);
    expect(greyed()).toEqual([false, false, false, true, true]);
    expect(box(/Case 3 \/\s*Whole/).closest('label')).toHaveAttribute(
      'title',
      'At 25 fps. The ticked samples are at 30 fps.',
    );
    expect(box(/Case 2 \/\s*1 fps/).closest('label')).toHaveAttribute(
      'title',
      'At 1 fps. The ticked samples are at 30 fps.',
    );
    // With the sample at 25 fps ticked alone, every other sample is greyed.
    fireEvent.click(screen.getByRole('button', { name: 'None' }));
    expect(greyed()).toEqual([false, false, false, false, false]);
    fireEvent.click(box(/Case 3 \/\s*Whole/));
    expect(ticks()).toEqual([false, false, false, false, true]);
    expect(greyed()).toEqual([true, true, true, true, false]);
    // All videos adds nothing at another rate.
    fireEvent.click(screen.getByRole('button', { name: 'All videos' }));
    expect(ticks()).toEqual([false, false, false, false, true]);
    // Back to a sample in each video: the other videos can be ticked again, and All videos
    // ticks one sample of each.
    fireEvent.click(screen.getByLabelText('A sample in each video'));
    expect(greyed()).toEqual([false, false, false, false, false]);
    fireEvent.click(screen.getByRole('button', { name: 'All videos' }));
    expect(ticks()).toEqual([true, false, true, false, true]);

    // At 1 fps: the sample made is at 1 fps.
    fireEvent.click(screen.getByRole('button', { name: 'None' }));
    fireEvent.click(box(/Case 2 \/\s*1 fps/));
    expect(
      screen.getByText(
        'One new sample in each video, with only these clips at 1 fps and the annotations in them.',
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('One new dataset of all the clips'));
    expect(ticks()).toEqual([false, false, false, true, false]);
    expect(greyed()).toEqual([true, true, true, false, true]);
    expect(
      screen.getByText(
        'One new dataset, its video these clips joined, with a sample at 1 fps and the annotations in the clips.',
      ),
    ).toBeInTheDocument();
  });

  it('lists another layer’s samples, and asks whose tags for one person’s', async () => {
    render();
    fireEvent.change(await screen.findByLabelText('Tags from'), { target: { value: 'all' } });
    await waitFor(() =>
      expect(rows()).toEqual([[false, 'Case 1 / Wholeevery layer · 30 fps · 1 clip, 151 frames']]),
    );
    expect(screen.getByRole('option', { name: 'Every annotator’s tags' })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Tags from'), { target: { value: 'person' } });
    // The person who tagged the event most, first.
    expect(await screen.findByLabelText('Whose tags')).toHaveValue('u-2');
    expect(screen.getByRole('option', { name: 'Ann One (3 tags)' })).toBeInTheDocument();
    await waitFor(() => expect(fetchEventClips).toHaveBeenCalledWith('ws-1', 'person', 'u-2'));
    await waitFor(() =>
      expect(rows()).toEqual([[false, 'Case 2 / WholeAnn Two · 30 fps · 1 clip, 10 frames']]),
    );
    expect(screen.getByText('Only the tags one person made.')).toBeInTheDocument();
  });

  it('says so when the chosen layer has none of the event', async () => {
    render();
    fireEvent.change(await screen.findByLabelText('Tags from'), { target: { value: 'all' } });
    fireEvent.change(screen.getByLabelText('Event'), { target: { value: 'l-smoke' } });
    expect(
      await screen.findByText(
        (_, el) =>
          el?.tagName === 'P' && el.textContent === 'No sample has Smoke tags from this choice.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
  });

  it('leaves out a video with more clips than a sample takes, and names it', async () => {
    fetchEventClips.mockResolvedValue([
      {
        label_id: 'l-bleeding',
        name: 'Bleeding',
        samples: [sample('Case 1', 'Whole', [[100, 199]]), sample('Case 3', 'Whole', many)],
        people,
      },
    ]);
    render();
    await tickAll();
    expect(screen.getByText('In 1 of 4 videos: 1 clip, 100 frames')).toBeInTheDocument();
    expect(screen.getByText('Left out, more than 2,000 clips: Case 3.')).toBeInTheDocument();
    // Joined, every clip counts, and more than 2,000 in all are refused.
    fireEvent.click(screen.getByLabelText('One new dataset of all the clips'));
    expect(screen.getByText('In 2 of 4 videos: 2,501 clips, 2,600 frames')).toBeInTheDocument();
    expect(screen.queryByText(/^Left out/)).not.toBeInTheDocument();
    expect(screen.getByText('A video made of clips takes at most 2,000.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
    // Unticking that video's sample makes it possible.
    fireEvent.click(screen.getByRole('checkbox', { name: /Case 3 \/\s*Whole/ }));
    expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled();
  });

  it('names the videos the server left out for having too many clips', async () => {
    createEventClips.mockResolvedValue({
      samples: [],
      left_out: [
        {
          dataset_id: 'ds-Case 3',
          dataset_name: 'Case 3',
          clips: 2500,
          frames: 2500,
          too_many: true,
        },
      ],
    });
    render();
    await tickAll();
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    expect(
      await screen.findByText('Not created in Case 3: more than 2,000 clips.'),
    ).toBeInTheDocument();
  });

  it('says so when nothing is tagged, in the words of CT scans', async () => {
    fetchEventClips.mockResolvedValue([]);
    render(true);
    expect(
      await screen.findByText('No slice mark in any scan of this workspace.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Samples from slice marks')).toBeInTheDocument();
  });

  it('makes one new dataset of the ticked samples’ clips, joined, and leads to it', async () => {
    joinEventClips.mockResolvedValue({
      dataset_id: 'ds-new',
      name: 'Bleeding clips',
      videos: 2,
      clips: 3,
      frames: 242,
      fps: 25,
    });
    render();
    expect(await screen.findByLabelText('A sample in each video')).toBeChecked();
    await tickAll();
    fireEvent.click(screen.getByLabelText('One new dataset of all the clips'));
    expect(
      screen.getByText(
        'One new dataset, its video these clips joined, with a full-video sample and the annotations in the clips.',
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() =>
      expect(joinEventClips).toHaveBeenCalledWith('ws-1', 'l-bleeding', 'Bleeding clips', {
        source: 'auto',
        personId: '',
        sampleIds: ['s-Case 1-Whole', 's-Case 2-Whole'],
      }),
    );
    expect(createEventClips).not.toHaveBeenCalled();
    expect(
      await screen.findByText(
        (_, el) =>
          el?.tagName === 'P' &&
          el.textContent ===
            'Dataset Bleeding clips created from 3 clips of 2 videos. Its video is being made.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open dataset' })).toHaveAttribute(
      'href',
      '/org/acme/ws/ws-1/ds/ds-new',
    );
  });

  // Samples of a share of the frames have no frame rate of their own: each frame of the
  // video made is one frame of a video, so the videos must be at one frame rate.
  it('joins samples of a share of the frames only from videos at the same frame rate', async () => {
    const share = { rate: '10% evenly spaced', sampled: true };
    fetchEventClips.mockResolvedValue([
      {
        label_id: 'l-bleeding',
        name: 'Bleeding',
        people,
        samples: [
          sample('Case 1', 'Whole', [[100, 199]], 'mine', share),
          sample('Case 2', 'Whole', [[0, 9]], 'mine', share),
        ],
      },
    ]);
    render(false, { 'ds-Case 1': 25, 'ds-Case 2': 29.97002997 });
    expect(await screen.findByLabelText('A sample in each video')).toBeChecked();
    await tickAll();
    expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled();
    fireEvent.click(screen.getByLabelText('One new dataset of all the clips'));
    expect(
      screen.getByText(
        'Only videos at the same frame rate can be joined. These have 25, 29.97 fps.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
    // Without Case 2, one rate is left.
    fireEvent.click(screen.getByRole('checkbox', { name: /Case 2 \/\s*Whole/ }));
    expect(screen.queryByText(/Only videos at the same frame rate/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled();
  });

  // What counts is the frame rate the samples are at: a sample at 1 fps of a video at 30 fps
  // and every frame of a video at 1 fps are both at 1 fps.
  it('joins samples at one frame rate from videos at two, at that rate', async () => {
    fetchEventClips.mockResolvedValue([
      {
        label_id: 'l-bleeding',
        name: 'Bleeding',
        people,
        samples: [
          sample('Case 1', 'Slow', [[300, 9959]], 'mine', { rate: '1 fps', sampled: true }),
          sample('Case 2', 'Whole', [[10, 79]], 'mine', { rate: '1 fps' }),
        ],
      },
    ]);
    render(false, { 'ds-Case 1': 30, 'ds-Case 2': 1 });
    fireEvent.click(await screen.findByLabelText('One new dataset of all the clips'));
    expect(rows().map(([on]) => on)).toEqual([false, false]);
    await tickAll();
    expect(rows().map(([on]) => on)).toEqual([true, true]);
    expect(screen.queryByText(/Only videos at the same frame rate/)).toBeNull();
    // 322 of Case 1's 9,660 frames (one in 30), and Case 2's 70.
    expect(screen.getByText('In 2 of 4 videos: 2 clips, 392 frames')).toBeInTheDocument();
    expect(
      screen.getByText(
        'One new dataset, its video the frames of these clips at 1 fps, with a full-video sample and the annotations in the clips.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create' })).toBeEnabled();
  });

  // A sample with tags of the event that the layer gives no clips of is listed, greyed,
  // with why: left out, it looks as if its tags were lost.
  it('lists a sample whose layer gives no clips, and says why', async () => {
    const why = 'The tags of its 2 annotators do not overlap.';
    fetchEventClips.mockResolvedValue([
      {
        label_id: 'l-bleeding',
        name: 'Bleeding',
        people,
        samples: [
          sample('Case 1', 'Whole', [[100, 199]]),
          sample('Case 2', 'Both', [], 'rule', { rule: 'intersection', layers: 2, no_clips: why }),
        ],
      },
    ]);
    render();
    const row = (await screen.findByRole('checkbox', { name: /Case 2 \/\s*Both/ })).closest(
      'label',
    )!;
    expect(row).toHaveTextContent('intersection of 2 layers · 30 fps · no clips');
    expect(row).toHaveAttribute('title', why);
    expect(within(row).getByRole('checkbox')).toBeDisabled();
    expect(rows().map(([on]) => on)).toEqual([false, false]);
    // All videos does not tick it.
    fireEvent.click(screen.getByRole('button', { name: 'All videos' }));
    expect(rows().map(([on]) => on)).toEqual([true, false]);
    expect(screen.getByText('In 1 of 4 videos: 1 clip, 100 frames')).toBeInTheDocument();
  });

  it('leaves unticked a sample first listed with no clips, once another event gives it clips', async () => {
    fetchEventClips.mockResolvedValue([
      {
        label_id: 'l-bleeding',
        name: 'Bleeding',
        people,
        samples: [
          sample('Case 2', 'Both', [], 'rule', {
            rule: 'majority',
            layers: 2,
            no_clips: 'No frame was tagged by most of its 2 annotators.',
          }),
        ],
      },
      {
        label_id: 'l-smoke',
        name: 'Smoke',
        people,
        samples: [sample('Case 2', 'Both', [[10, 20]], 'rule', { rule: 'majority', layers: 2 })],
      },
    ]);
    render();
    expect(await screen.findByRole('checkbox', { name: /Case 2 \/\s*Both/ })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Event'), { target: { value: 'l-smoke' } });
    const box = await screen.findByRole('checkbox', { name: /Case 2 \/\s*Both/ });
    expect(box).toBeEnabled();
    expect(box).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
    // Ticked there, it stays ticked after a look at the other event.
    fireEvent.click(box);
    fireEvent.change(screen.getByLabelText('Event'), { target: { value: 'l-bleeding' } });
    fireEvent.change(screen.getByLabelText('Event'), { target: { value: 'l-smoke' } });
    expect(screen.getByRole('checkbox', { name: /Case 2 \/\s*Both/ })).toBeChecked();
  });

  // Ticks are kept when the layer changes; a sample new to the list comes unticked.
  it('keeps the ticked samples when another layer is listed, and adds none', async () => {
    render();
    fireEvent.click(await screen.findByRole('checkbox', { name: /Case 1 \/\s*Whole/ }));
    fireEvent.change(screen.getByLabelText('Tags from'), { target: { value: 'all' } });
    await waitFor(() =>
      expect(rows()).toEqual([[true, 'Case 1 / Wholeevery layer · 30 fps · 1 clip, 151 frames']]),
    );
    fireEvent.change(screen.getByLabelText('Tags from'), { target: { value: 'auto' } });
    await waitFor(() => expect(rows().map(([on]) => on)).toEqual([true, false, false]));
  });

  it('speaks of slice marks for CT scans, and offers no new dataset', async () => {
    render(true);
    expect(await screen.findByLabelText('Slice mark')).toBeInTheDocument();
    expect(screen.getByLabelText('Slice marks from')).toHaveValue('auto');
    expect(
      screen.getByRole('option', { name: 'Every annotator’s slice marks' }),
    ).toBeInTheDocument();
    expect(rows().every(([on]) => !on)).toBe(true);
    await tickAll('scans');
    expect(screen.getByText('In 2 of 4 scans: 2 slice ranges, 190 slices')).toBeInTheDocument();
    expect(screen.queryByText('Make')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('One new dataset of all the clips')).not.toBeInTheDocument();
  });
});
