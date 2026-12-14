import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import CreateClipsDialog from './CreateClipsDialog';
import { createSample } from '../../api/samples';
import { useAnnotationStore, useEditorUIStore, usePlaybackStore } from '../../stores/editor';
import type { EditorAnnotation } from '../../stores/editor/types';
import type { Sample } from '@/types';
import { useAuthStore } from '../../stores/authStore';
import { useScanStore } from '../../stores/editor/scanStore';

vi.mock('../../api/samples', () => ({ createSample: vi.fn() }));
const fetchEventClips = vi.fn();
const createEventClips = vi.fn();
vi.mock('@/api/workspaces', () => ({
  fetchEventClips: (...args: unknown[]) => fetchEventClips(...args),
  createEventClips: (...args: unknown[]) => createEventClips(...args),
}));

const sample = { id: 's1', dataset_id: 'd1' } as Sample;

const tag = (
  labelName: string,
  from: number,
  to: number,
  over: Partial<EditorAnnotation> = {},
): EditorAnnotation => ({
  id: `${labelName}-${from}`,
  labelId: `id-${labelName}`,
  labelName,
  labelColor: '#f00',
  frameNumber: from,
  frameStart: from,
  frameEnd: to,
  type: 'tag',
  geometry: [],
  source: 'manual',
  visible: true,
  ...over,
});

function show(
  save: () => Promise<boolean> = vi.fn(() => Promise.resolve(true)),
  workspaceId: string | null = null,
) {
  const onClose = vi.fn();
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter>
        <CreateClipsDialog
          sample={sample}
          onClose={onClose}
          save={save}
          workspaceId={workspaceId}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return onClose;
}

/** What the server lists for the open sample: the layer chosen, and what it gives. */
const row = (clips: [number, number][], more: Record<string, unknown> = {}) => ({
  sample_id: 's1',
  sample_name: 'Whole',
  dataset_id: 'd1',
  dataset_name: 'Case 1',
  clips,
  frames: clips.reduce((n, [a, b]) => n + b - a + 1, 0),
  layer: 'rule',
  layers: 2,
  rule: 'intersection',
  note: null,
  rate: '30 fps',
  ...more,
});
const taggers = [
  { id: 'u-1', name: 'Ann One', tags: 1 },
  { id: 'u-2', name: 'Ann Two', tags: 3 },
];

describe('CreateClipsDialog', () => {
  beforeEach(() => {
    vi.mocked(createSample).mockReset();
    useEditorUIStore.setState({ hiddenAnnotatorIds: new Set() });
    usePlaybackStore.setState({ keyframes: null, totalFrames: 1000, rangeEnd: null });
    useAnnotationStore.setState({
      annotations: [
        tag('Bleeding', 400, 449),
        tag('Bleeding', 100, 199),
        tag('Bleeding', 190, 210),
        tag('Clip applied', 700, 700),
      ],
    });
  });

  it('asks which event, and shows how many clips and frames it covers', () => {
    show();
    const event = screen.getByLabelText<HTMLSelectElement>('Event');
    expect([...event.options].map((o) => o.text)).toEqual(['Bleeding', 'Clip applied']);
    expect(screen.getByText('2 clips, 161 frames')).toBeTruthy();
    fireEvent.change(event, { target: { value: 'id-Clip applied' } });
    expect(screen.getByText('1 clip, 1 frame')).toBeTruthy();
  });

  // Selecting the name with the mouse and letting go past the dialog's edge
  // closed it, and the name typed was lost.
  it('stays open when a text selection is let go outside it', () => {
    const onClose = show();
    const backdrop = screen.getByRole('dialog').parentElement!;
    fireEvent.mouseDown(screen.getByLabelText('Name'));
    fireEvent.mouseUp(backdrop);
    fireEvent.click(backdrop);
    expect(onClose).not.toHaveBeenCalled();
    // A click on the backdrop itself still closes it.
    fireEvent.mouseDown(backdrop);
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on Escape before the editor sees the key', () => {
    useAuthStore.setState({ status: 'authenticated' });
    const onClose = show();
    const editorKeys = vi.fn();
    window.addEventListener('keydown', editorKeys);
    try {
      fireEvent.keyDown(screen.getByLabelText('Name'), { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(editorKeys).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', editorKeys);
    }
  });

  it('names the sample after the event until a name is typed', () => {
    show();
    const name = screen.getByLabelText<HTMLInputElement>('Name');
    expect(name.value).toBe('Bleeding clips');
    fireEvent.change(screen.getByLabelText('Event'), { target: { value: 'id-Clip applied' } });
    expect(name.value).toBe('Clip applied clips');
    fireEvent.change(name, { target: { value: 'Mine' } });
    fireEvent.change(screen.getByLabelText('Event'), { target: { value: 'id-Bleeding' } });
    expect(name.value).toBe('Mine');
  });

  it('creates a sample of this dataset from those clips, and leads to it', async () => {
    vi.mocked(createSample).mockResolvedValue({
      id: 's2',
      name: 'Bleeding clips',
      keyframes: {
        clips: [
          [100, 210],
          [400, 449],
        ],
      },
    } as Sample);
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(createSample).toHaveBeenCalled());
    expect(vi.mocked(createSample).mock.calls[0]).toEqual([
      'd1',
      {
        name: 'Bleeding clips',
        sample_type: 'clips',
        clips: [
          [100, 210],
          [400, 449],
        ],
        event: 'Bleeding',
        copy_from: 's1',
      },
    ]);
    const open = await screen.findByRole('link', { name: 'Open it' });
    expect(open.getAttribute('href')).toBe('/editor/s2');
  });

  // The new sample starts with a copy of this sample's annotations in the
  // clips, made on the server from what is saved there.
  it('saves unsaved changes first, then creates the sample', async () => {
    vi.mocked(createSample).mockReturnValue(new Promise(() => {}));
    useAnnotationStore.setState({ isDirty: true });
    const order: string[] = [];
    const save = vi.fn(() => {
      order.push('save');
      return Promise.resolve(true);
    });
    vi.mocked(createSample).mockImplementation(() => {
      order.push('create');
      return new Promise(() => {});
    });
    show(save);
    expect(
      screen.getByText(
        'A new sample of this video, with only these clips and the annotations in them.',
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(createSample).toHaveBeenCalled());
    expect(order).toEqual(['save', 'create']);
    useAnnotationStore.setState({ isDirty: false });
  });

  it('creates nothing when the changes cannot be saved', async () => {
    useAnnotationStore.setState({ isDirty: true });
    const save = vi.fn(() => Promise.resolve(false));
    show(save);
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(save).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(createSample).not.toHaveBeenCalled();
    useAnnotationStore.setState({ isDirty: false });
  });

  // A double click, or Enter pressed twice, made two samples of the same clips.
  it('creates the sample once on a double click or a second Enter', async () => {
    vi.mocked(createSample).mockReturnValue(new Promise(() => {}));
    show();
    const create = screen.getByRole('button', { name: 'Create' });
    fireEvent.click(create);
    fireEvent.click(create);
    fireEvent.submit(screen.getByLabelText('Name').closest('form')!);
    await waitFor(() => expect(createSample).toHaveBeenCalled());
    expect(createSample).toHaveBeenCalledTimes(1);
  });

  it('requires a name', () => {
    show();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: '   ' } });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Create' }).disabled).toBe(true);
  });

  it('says what to do with nothing tagged', () => {
    useAnnotationStore.setState({ annotations: [] });
    show();
    expect(screen.getByText(/No event is tagged on this sample yet/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Create' })).toBeNull();
  });

  it('leaves out layers hidden on the timeline, except final-set tags', () => {
    useEditorUIStore.setState({ hiddenAnnotatorIds: new Set(['u2']) });
    useAnnotationStore.setState({
      annotations: [
        tag('Bleeding', 10, 20),
        tag('Bleeding', 30, 40, { createdById: 'u2' }),
        tag('Bleeding', 50, 60, { createdById: 'u2', isFinal: true }),
      ],
    });
    show();
    expect(screen.getByText('2 clips, 22 frames')).toBeTruthy();
  });

  it('refuses more clips than a sample can have', () => {
    useAnnotationStore.setState({
      annotations: Array.from({ length: 2001 }, (_, i) => tag('Bleeding', i * 3, i * 3)),
    });
    show();
    expect(screen.getByText(/a sample can have at most 2,000/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Create' }).disabled).toBe(true);
  });

  // On a 1 fps sample, events are tagged one sampled frame at a time, 30 video
  // frames apart. Each tag became a clip of one frame: 74 clips for 5 stretches.
  it('makes one clip of the tags on neighbouring frames of a 1 fps sample, to the end of its last second', async () => {
    usePlaybackStore.setState({
      keyframes: Array.from({ length: 34 }, (_, i) => i * 30),
      totalFrames: 1010,
      rangeEnd: null,
    });
    const step = (from: number, to: number) =>
      Array.from({ length: (to - from) / 30 + 1 }, (_, i) => {
        const f = from + i * 30;
        return tag('Forceps', f, f, { id: `f-${f}`, frameStart: null, frameEnd: null });
      });
    useAnnotationStore.setState({
      annotations: [...step(390, 780), ...step(900, 930), ...step(990, 990)],
    });
    vi.mocked(createSample).mockReturnValue(new Promise(() => {}));
    show();
    // 390 to 809, 900 to 959, and 990 to the last frame of the video, 1009.
    expect(screen.getByText('3 clips, 500 frames')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(createSample).toHaveBeenCalled());
    expect(vi.mocked(createSample).mock.calls[0]![1].clips).toEqual([
      [390, 809],
      [900, 959],
      [990, 1009],
    ]);
  });
});

/**
 * Tags placed as the flags place them (the editor's own addEventRange, given
 * the sample's sampled frames and clips), on every kind of sample. Tags built
 * by hand hid the 1 fps case: there the flags tag each sampled frame on its own.
 */
describe('CreateClipsDialog on every kind of sample, tagged with the flags', () => {
  const label = { id: 'id-Bleeding', name: 'Bleeding', color: '#f00' };
  const flags = (from: number, to: number) => {
    const pb = usePlaybackStore.getState();
    return useAnnotationStore.getState().addEventRange(label, from, to, pb.keyframes, pb.clips);
  };
  const created = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(createSample).toHaveBeenCalled());
    return vi.mocked(createSample).mock.calls[0]![1].clips;
  };

  beforeEach(() => {
    vi.mocked(createSample)
      .mockReset()
      .mockReturnValue(new Promise(() => {}));
    useEditorUIStore.setState({ hiddenAnnotatorIds: new Set() });
    useAnnotationStore.setState({ annotations: [], readOnly: false });
    useScanStore.setState({ isScan: false, datasetId: null });
  });

  it('a full video: each stretch between the flags', async () => {
    usePlaybackStore.setState({ keyframes: null, clips: null, totalFrames: 1000, rangeEnd: null });
    flags(100, 199);
    flags(449, 400);
    show();
    expect(screen.getByText('2 clips, 150 frames')).toBeTruthy();
    expect(await created()).toEqual([
      [100, 199],
      [400, 449],
    ]);
  });

  it('a frame range: the stretch inside it', async () => {
    usePlaybackStore.setState({
      keyframes: null,
      clips: null,
      totalFrames: 1000,
      rangeStart: 200,
      rangeEnd: 599,
    });
    flags(250, 299);
    show();
    expect(await created()).toEqual([[250, 299]]);
  });

  it('a 1 fps sample: each tagged second, joined, up to the end of the video', async () => {
    usePlaybackStore.setState({
      keyframes: Array.from({ length: 34 }, (_, i) => i * 30),
      clips: null,
      totalFrames: 1000,
      rangeEnd: null,
    });
    // The flags tag 300, 330, ..., 450: six sampled frames.
    expect(flags(300, 450)).toBe(6);
    flags(990, 990);
    show();
    expect(screen.getByText('2 clips, 190 frames')).toBeTruthy();
    expect(await created()).toEqual([
      [300, 479],
      [990, 999],
    ]);
  });

  it('a sample of frames picked at random: each tagged frame up to the next one picked', async () => {
    usePlaybackStore.setState({
      keyframes: [5, 17, 40, 41, 90],
      clips: null,
      totalFrames: 100,
      rangeEnd: null,
    });
    flags(17, 40);
    show();
    expect(await created()).toEqual([[17, 40]]);
  });

  it('a sample of clips: the tagged part of each clip, never the gap between them', async () => {
    usePlaybackStore.setState({
      keyframes: null,
      clips: [
        [100, 199],
        [400, 499],
      ],
      totalFrames: 1000,
      rangeEnd: null,
    });
    flags(150, 450);
    show();
    expect(screen.getByText('2 clips, 101 frames')).toBeTruthy();
    expect(await created()).toEqual([
      [150, 199],
      [400, 450],
    ]);
  });

  it('a CT scan: slice ranges, in slices', async () => {
    useScanStore.setState({ isScan: true });
    usePlaybackStore.setState({ keyframes: null, clips: null, totalFrames: 300, rangeEnd: null });
    flags(120, 159);
    show();
    expect(screen.getByText('1 slice range, 40 slices')).toBeTruthy();
    expect(screen.getByLabelText('Slice mark')).toBeTruthy();
    expect(await created()).toEqual([[120, 159]]);
  });

  it('a CT scan sampled evenly: each marked slice up to the next one sampled', async () => {
    useScanStore.setState({ isScan: true });
    usePlaybackStore.setState({
      keyframes: [0, 10, 20, 30, 40],
      clips: null,
      totalFrames: 50,
      rangeEnd: null,
    });
    flags(10, 20);
    show();
    expect(await created()).toEqual([[10, 29]]);
  });
});

// A manager who sees every layer of the sample chooses whose tags make the clips, as on the
// workspace page, for this sample only.
describe('CreateClipsDialog with a choice of whose tags', () => {
  beforeEach(() => {
    vi.mocked(createSample).mockReset();
    fetchEventClips.mockReset();
    createEventClips.mockReset();
    useScanStore.setState({ isScan: false, datasetId: null });
    useEditorUIStore.setState({ hiddenAnnotatorIds: new Set() });
    usePlaybackStore.setState({ keyframes: null, totalFrames: 1000, rangeEnd: null });
    useAnnotationStore.setState({ annotations: [tag('Bleeding', 100, 199)], isDirty: false });
    fetchEventClips.mockImplementation((_ws: string, source: string, person: string) =>
      Promise.resolve([
        {
          label_id: 'id-Bleeding',
          name: 'Bleeding',
          people: taggers,
          samples:
            source === 'auto'
              ? [row([], { no_clips: 'The tags of its 2 annotators do not overlap.' })]
              : source === 'all'
                ? [
                    row(
                      [
                        [100, 199],
                        [300, 349],
                      ],
                      { layer: 'all', layers: null, rule: null },
                    ),
                  ]
                : source === 'person' && person
                  ? [row([[300, 349]], { layer: 'person', layers: null, rule: null })]
                  : [],
        },
      ]),
    );
  });

  it('asks the server for this sample only, and says why the default layer gives no clips', async () => {
    show(undefined, 'ws-1');
    expect(await screen.findByLabelText('Tags from')).toHaveValue('auto');
    expect(fetchEventClips).toHaveBeenCalledWith('ws-1', 'auto', '', 's1');
    expect(await screen.findByText('The tags of its 2 annotators do not overlap.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Create' })).toHaveProperty('disabled', true);
  });

  it('makes the clips from the layer chosen, of this sample', async () => {
    createEventClips.mockResolvedValue({
      samples: [{ sample_id: 's-new', dataset_id: 'd1', dataset_name: 'Case 1', clips: 2 }],
      left_out: [],
    });
    show(undefined, 'ws-1');
    fireEvent.change(await screen.findByLabelText('Tags from'), { target: { value: 'all' } });
    expect(await screen.findByText('every layer · 2 clips, 150 frames')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() =>
      expect(createEventClips).toHaveBeenCalledWith('ws-1', 'id-Bleeding', 'Bleeding clips', {
        source: 'all',
        personId: '',
        sampleIds: ['s1'],
      }),
    );
    expect(createSample).not.toHaveBeenCalled();
    expect((await screen.findByRole('link', { name: 'Open it' })).getAttribute('href')).toBe(
      '/editor/s-new',
    );
  });

  it('asks whose tags for one person’s, starting with who tagged most', async () => {
    show(undefined, 'ws-1');
    fireEvent.change(await screen.findByLabelText('Tags from'), { target: { value: 'person' } });
    const whose = await screen.findByLabelText('Whose tags');
    await waitFor(() => expect(whose).toHaveValue('u-2'));
    expect(await screen.findByText('Ann Two · 1 clip, 50 frames')).toBeTruthy();
    expect(fetchEventClips).toHaveBeenLastCalledWith('ws-1', 'person', 'u-2', 's1');
  });

  it('saves unsaved changes before asking, since the server reads the saved tags', async () => {
    useAnnotationStore.setState({ isDirty: true });
    const save = vi.fn(() => Promise.resolve(true));
    show(save, 'ws-1');
    await screen.findByLabelText('Tags from');
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('speaks of slice marks on a CT scan', async () => {
    useScanStore.setState({ isScan: true });
    show(undefined, 'ws-1');
    expect(await screen.findByLabelText('Slice marks from')).toHaveValue('auto');
    fireEvent.change(screen.getByLabelText('Slice marks from'), { target: { value: 'all' } });
    expect(await screen.findByText('every layer · 2 slice ranges, 150 slices')).toBeTruthy();
  });
});
