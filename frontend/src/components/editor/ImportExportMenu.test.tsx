import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import ImportExportMenu from './ImportExportMenu';
import { cocoToAnnotations } from '@/lib/cocoImport';
import { useAnnotationStore, usePlaybackStore, useViewportStore } from '../../stores/editor';
import { useAuthStore } from '../../stores/authStore';
import { useToastStore } from '../../stores/toastStore';
import type { Dataset, Sample } from '@/types';

/**
 * The COCO round trip (export, then import), and who is allowed to download.
 *
 * Event tags have a frame and a label but no geometry, so the importer must not
 * require geometry, and its messages must not blame the labels when something
 * else is wrong.
 */

const LABELS = [
  { id: 'l-hand', name: 'Hand', color: '#ff0000', label_type: 'shape', category_id: 1 },
  {
    id: 'l-event',
    name: 'Closing the wound',
    color: '#00ff00',
    label_type: 'event',
    category_id: 2,
  },
];

vi.mock('@/api/labels', () => ({ fetchLabels: () => Promise.resolve(LABELS) }));
vi.mock('../../api/labels', () => ({ fetchLabels: () => Promise.resolve(LABELS) }));
const fetchSampleCoco = vi.fn();
const downloadSampleMask = vi.fn();
vi.mock('../../api/exports', () => ({
  fetchSampleCoco: (...args: unknown[]) => fetchSampleCoco(...args),
  downloadSampleMask: (id: string) => downloadSampleMask(id),
}));
const fetchFinalSet = vi.fn();
vi.mock('../../api/finalSet', () => ({ fetchFinalSet: (id: string) => fetchFinalSet(id) }));
// The dataset named in a file is fetched to check whether it belongs to this workspace.
const fetchDataset = vi.fn();
vi.mock('../../api/datasets', () => ({ fetchDataset: (id: string) => fetchDataset(id) }));
// The real limit on annotations per person on a sample is 200,000. A file that
// size is slow to build in a test, and the rule works the same at 5,000.
vi.mock('@/lib/saveLimits', async (load) => ({
  ...(await load<typeof import('@/lib/saveLimits')>()),
  MAX_ANNOTATIONS_PER_PERSON: 5000,
}));

const dataset = { id: 'ds-1', name: 'Pole Video', workspace_id: 'ws-1' } as Dataset;

const sampleWith = (over: Partial<Sample> = {}) =>
  ({
    id: 's-1',
    name: 'a few frames',
    assigned_to_id: null,
    reviewer_id: null,
    assignments: [],
    ...over,
  }) as Sample;

/** A COCO file shaped exactly like the platform's own export. */
const cocoFile = (annotations: unknown[], opts: { withType?: boolean } = {}) => ({
  info: { schema: 'annotatehq-coco-1' },
  images: [{ id: 1, file_name: 'f0.jpg', width: 1280, height: 720, frame_number: 7 }],
  categories: [
    { id: 1, name: 'Hand', supercategory: 'shape' },
    { id: 2, name: 'Closing the wound', supercategory: 'event' },
  ],
  annotations: annotations.map((a) => {
    const rec = a as Record<string, unknown>;
    if (!opts.withType) delete rec.annotation_type;
    return rec;
  }),
});

const renderMenu = (sample: Sample, canManage = true, ds: Dataset = dataset) => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ImportExportMenu dataset={ds} sample={sample} canManage={canManage} />
    </QueryClientProvider>,
  );
};

beforeEach(() => {
  useAnnotationStore.setState({ annotations: [], undoStack: [], redoStack: [], isDirty: false });
  useAuthStore.setState({ status: 'authenticated', user: { id: 'u-me' } } as never);
  fetchSampleCoco.mockReset();
  fetchDataset.mockReset().mockRejectedValue({ response: { status: 404 } });
});

describe('COCO import: event tags survive the round trip', () => {
  // Direct tests of the parser. The risky part of the round trip is this pure
  // function from (coco, labels) to annotations.
  const polygon = {
    id: 1,
    image_id: 1,
    category_id: 1,
    annotation_type: 'polygon',
    segmentation: [[0, 0, 10, 0, 10, 10]],
    bbox: [0, 0, 10, 10],
  };
  // Exactly how the platform exports an event: no segmentation, no bbox, no
  // keypoints. In older files only the category's supercategory gives its kind.
  const tag = {
    id: 2,
    image_id: 1,
    category_id: 2,
    annotation_type: 'tag',
    group_id: 4,
    instance_id: 1,
    source: 'manual',
  };

  const parse = (annotations: unknown[], opts: { withType?: boolean } = {}) =>
    cocoToAnnotations(cocoFile(annotations, opts), LABELS as never);

  it('reads a geometry-free event tag back in', () => {
    const out = parse([polygon, tag], { withType: true });
    expect(out).toHaveLength(2);
    const imported = out.find((a) => a.type === 'tag');
    expect(imported).toMatchObject({ labelId: 'l-event', frameNumber: 7, type: 'tag' });
    expect(imported!.geometry).toEqual([]);
    // The object identity a range shares must survive too.
    expect(imported).toMatchObject({ groupId: 4, instanceId: 1 });
  });

  it('reads tags from a file exported before annotation_type existed', () => {
    // In such files an event's kind is given only by its category's
    // supercategory. Skipping those would silently lose every event in the file.
    const out = parse([polygon, tag], { withType: false });
    expect(out.filter((a) => a.type === 'tag')).toHaveLength(1);
    expect(out).toHaveLength(2);
  });

  it('keeps the shape a shape', () => {
    const out = parse([polygon, tag], { withType: true });
    const poly = out.find((a) => a.type === 'polygon');
    expect(poly).toMatchObject({ labelId: 'l-hand', frameNumber: 7 });
    expect(poly!.geometry).toEqual([
      [0, 0],
      [10, 0],
      [10, 10],
    ]);
  });

  it('still skips an annotation whose label this workspace does not have', () => {
    const foreign = { ...polygon, id: 3, category_id: 99 };
    const file = cocoFile([polygon, foreign], { withType: true }) as unknown as Record<
      string,
      unknown
    >;
    file.categories = [
      { id: 1, name: 'Hand', supercategory: 'shape' },
      { id: 99, name: 'Not In This Workspace', supercategory: 'shape' },
    ];
    expect(cocoToAnnotations(file, LABELS as never)).toHaveLength(1);
  });

  it('skips an event whose label is gone rather than inventing one', () => {
    const file = cocoFile([tag], { withType: true }) as unknown as Record<string, unknown>;
    file.categories = [{ id: 2, name: 'Retired Event', supercategory: 'event' }];
    expect(cocoToAnnotations(file, LABELS as never)).toHaveLength(0);
  });
});

describe('who may download the combined export', () => {
  it('offers the download to a manager: the final set, or every layer', async () => {
    renderMenu(sampleWith(), true);
    expect(await screen.findByText(/Download the final set/i)).toBeInTheDocument();
    expect(screen.getByText(/Download all layers \+ final set/i)).toBeInTheDocument();
  });

  it('offers it to this sample’s reviewer, who needs it to finish a review', async () => {
    renderMenu(
      sampleWith({ assignments: [{ user_id: 'u-me', role: 'reviewer' }] as never }),
      false,
    );
    expect(await screen.findByText(/Download the final set/i)).toBeInTheDocument();
  });

  it('offers it to a legacy single-reviewer sample too', async () => {
    renderMenu(sampleWith({ reviewer_id: 'u-me' }), false);
    expect(await screen.findByText(/Download the final set/i)).toBeInTheDocument();
  });

  it('withholds it from a blind annotator', async () => {
    // The file contains every annotator's layer, and the API refuses annotators too.
    renderMenu(
      sampleWith({ assignments: [{ user_id: 'u-me', role: 'annotator' }] as never }),
      false,
    );
    await screen.findByTitle(/Load a COCO file/i);
    expect(screen.queryByText(/Download the final set/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Download all layers/i)).not.toBeInTheDocument();
  });

  // A 1080p video's shapes are stored at 1280×720.
  it("downloads at the video's own size when the box is ticked", async () => {
    fetchSampleCoco.mockResolvedValue({ info: {} });
    URL.createObjectURL = vi.fn(() => 'blob:x');
    URL.revokeObjectURL = vi.fn();
    const saved: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    try {
      const hd = { ...dataset, width: 1920, height: 1080, media_kind: 'video' } as Dataset;
      renderMenu(sampleWith(), true, hd);
      const box = await screen.findByRole('checkbox', {
        name: 'Original video resolution, 1920×1080',
      });
      expect(box.closest('label')).toHaveAttribute(
        'title',
        'Otherwise at 1280×720, the resolution the shapes are stored at',
      );
      fireEvent.click(screen.getByText(/Download all layers/i));
      await waitFor(() => expect(fetchSampleCoco).toHaveBeenCalledWith('s-1', 'all', 'stored'));
      fireEvent.click(box);
      fireEvent.click(screen.getByText(/Download the final set/i));
      await waitFor(() => expect(fetchSampleCoco).toHaveBeenCalledWith('s-1', 'final', 'native'));
      await waitFor(() => expect(saved).toHaveLength(2));
      expect(saved[1]).toMatch(/_final_coco_1920x1080\.json$/);
    } finally {
      click.mockRestore();
    }
  });

  it('offers no other size for a video of the stored size', async () => {
    renderMenu(sampleWith(), true, { ...dataset, width: 1280, height: 720 });
    await screen.findByText(/Download the final set/i);
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('withholds it from a manager who annotates this sample', async () => {
    renderMenu(
      sampleWith({ assignments: [{ user_id: 'u-me', role: 'annotator' }] as never }),
      true,
    );
    await screen.findByTitle(/Load a COCO file/i);
    expect(screen.queryByText(/Download the final set/i)).not.toBeInTheDocument();
  });
});

describe('the menu opens by click and by keyboard, not only on hover', () => {
  it('a click (or Enter on the focused button) opens it, Escape closes it', async () => {
    renderMenu(sampleWith(), true);
    const toggle = screen.getByRole('button', { name: /Download or upload annotations/i });
    const menu = document.getElementById(toggle.getAttribute('aria-controls')!)!;
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(menu.className).toMatch(/\bhidden\b/);
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(menu.className).not.toMatch(/(^|\s)hidden(\s|$)/);
    fireEvent.keyDown(toggle, { key: 'Escape' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });

  it("keeps Enter and Space on its buttons away from the editor's shortcuts", () => {
    // The shortcuts treat Enter as "finish the polygon" and Space as "play", and
    // their preventDefault would stop a focused button from being pressed.
    renderMenu(sampleWith(), true);
    const toggle = screen.getByRole('button', { name: /Download or upload annotations/i });
    const seen: string[] = [];
    const onKey = (e: KeyboardEvent) => seen.push(e.key);
    window.addEventListener('keydown', onKey);
    fireEvent.keyDown(toggle, { key: 'Enter' });
    fireEvent.keyDown(toggle, { key: ' ' });
    fireEvent.keyDown(toggle, { key: 'e' });
    window.removeEventListener('keydown', onKey);
    expect(seen).toEqual(['e']);
  });
});

describe('uploading a file', () => {
  const polygonOn = (frame: number, id: number) => ({
    id,
    image_id: frame + 1,
    category_id: 1,
    annotation_type: 'polygon',
    segmentation: [[0, 0, 10, 0, 10, 10]],
  });
  const fileOf = (annotations: unknown[], frames: number[]) => ({
    images: frames.map((f) => ({ id: f + 1, frame_number: f })),
    categories: [{ id: 1, name: 'Hand', supercategory: 'shape' }],
    annotations,
  });
  const mine = (id: string, groupId: number | null = null) => ({
    id,
    labelId: 'l-hand',
    labelName: 'Hand',
    labelColor: '#ff0000',
    frameNumber: 0,
    type: 'point' as const,
    geometry: [[1, 1]] as [number, number][],
    groupId,
    instanceId: null,
    source: 'manual' as const,
    visible: true,
    createdById: 'u-me',
  });

  beforeEach(() => {
    usePlaybackStore.setState({ totalFrames: 600, rangeStart: 0, rangeEnd: null });
    useAnnotationStore.setState({ readOnly: false, finalLayer: false, drawingPoints: [] });
    useToastStore.setState({ toasts: [] });
  });

  async function upload(content: unknown) {
    const input = screen.getByTestId<HTMLInputElement>('coco-upload-input');
    // The labels must have loaded before a COCO file's categories can be matched.
    await waitFor(() => expect(screen.getByText(/Upload annotations/i)).toBeInTheDocument());
    await new Promise((r) => setTimeout(r, 0));
    const file = new File([JSON.stringify(content)], 'f.json', { type: 'application/json' });
    fireEvent.change(input, { target: { files: [file] } });
  }
  const toasts = () => useToastStore.getState().toasts.map((t) => t.message);

  it('loads straight away when the person has nothing on the sample', async () => {
    renderMenu(sampleWith(), true);
    await upload(fileOf([polygonOn(3, 1)], [3]));
    await waitFor(() => expect(useAnnotationStore.getState().annotations).toHaveLength(1));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('asks before replacing what the person has, and Cancel keeps it', async () => {
    useAnnotationStore.setState({ annotations: [mine('a'), mine('b')] });
    renderMenu(sampleWith(), true);
    await upload(fileOf([polygonOn(3, 1)], [3]));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('You have 2 on this sample');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(useAnnotationStore.getState().annotations.map((a) => a.id)).toEqual(['a', 'b']);
  });

  // The question is modal: Tab stays in it, so Escape still closes it and the
  // editor's keys do not reach the page behind.
  it('keeps Tab inside the question', async () => {
    useAnnotationStore.setState({ annotations: [mine('a')] });
    renderMenu(sampleWith(), true);
    await upload(fileOf([polygonOn(3, 1)], [3]));
    const dialog = await screen.findByRole('dialog');
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    const replace = screen.getByRole('button', { name: 'Replace my 1' });
    // The dialog takes focus in an effect, which can run just after it shows.
    await waitFor(() => expect(cancel).toHaveFocus());
    replace.focus();
    fireEvent.keyDown(replace, { key: 'Tab' });
    expect(cancel).toHaveFocus();
    fireEvent.keyDown(cancel, { key: 'Tab', shiftKey: true });
    expect(replace).toHaveFocus();
    fireEvent.keyDown(replace, { key: 'Escape' });
    expect(dialog).not.toBeInTheDocument();
  });

  // Back keeps the editor mounted, so a pending question must not follow the user
  // to another sample, where "Replace my N" would replace that sample's shapes.
  it('drops the question when another sample opens', async () => {
    useAnnotationStore.setState({ annotations: [mine('a'), mine('b')] });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = (s: Sample) => (
      <QueryClientProvider client={qc}>
        <ImportExportMenu dataset={dataset} sample={s} canManage />
      </QueryClientProvider>
    );
    const { rerender } = render(view(sampleWith()));
    await upload(fileOf([polygonOn(3, 1)], [3]));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    rerender(view(sampleWith({ id: 's-2' })));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(useAnnotationStore.getState().annotations.map((a) => a.id)).toEqual(['a', 'b']);
  });

  it('replaces them when asked to', async () => {
    useAnnotationStore.setState({ annotations: [mine('a'), mine('b')] });
    renderMenu(sampleWith(), true);
    await upload(fileOf([polygonOn(3, 1)], [3]));
    fireEvent.click(await screen.findByRole('button', { name: 'Replace my 2' }));
    const anns = useAnnotationStore.getState().annotations;
    expect(anns).toHaveLength(1);
    expect(anns[0]!.type).toBe('polygon');
    expect(toasts().join(' ')).toMatch(/in place of your 2/);
  });

  it('adds beside them when asked to, as objects of their own', async () => {
    useAnnotationStore.setState({ annotations: [mine('a', 1)] });
    renderMenu(sampleWith(), true);
    await upload(fileOf([{ ...polygonOn(3, 1), group_id: 1 }], [3]));
    fireEvent.click(await screen.findByRole('button', { name: 'Add to mine' }));
    const anns = useAnnotationStore.getState().annotations;
    expect(anns).toHaveLength(2);
    expect(anns[1]!.groupId).not.toBe(1);
  });

  // The server stores an event range only once, so an event range the user
  // already has is left out and not counted as added.
  it('leaves out an event range the person already has, and counts what it adds', async () => {
    const range = { labelId: 'l-event', labelName: 'Closing the wound', labelColor: '#00ff00' };
    const held = {
      ...mine('t'),
      ...range,
      type: 'tag' as const,
      geometry: [],
      frameNumber: 3,
      frameStart: 3,
      frameEnd: 9,
    };
    // Another range of the same label, on other frames, is not the same one.
    const other = { ...held, id: 'u', frameNumber: 20, frameStart: 20, frameEnd: 25 };
    useAnnotationStore.setState({ annotations: [held, other] });
    renderMenu(sampleWith(), true);
    const event = (frameStart: number, frameEnd: number, id: number) => ({
      id,
      image_id: frameStart + 1,
      category_id: 2,
      annotation_type: 'tag',
      frame_start: frameStart,
      frame_end: frameEnd,
    });
    await upload({
      images: [4, 21].map((f) => ({ id: f, frame_number: f - 1 })),
      categories: [{ id: 2, name: 'Closing the wound', supercategory: 'event' }],
      annotations: [event(3, 9, 1), event(20, 30, 2)],
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Add to mine' }));
    const tags = useAnnotationStore.getState().annotations;
    expect(tags.map((a) => [a.frameStart, a.frameEnd])).toEqual([
      [3, 9],
      [20, 25],
      [20, 30],
    ]);
    expect(toasts()).toEqual([
      'Loaded 1 annotation beside your 2, and left out 1 you already have.',
    ]);
  });

  it('loads nothing when the person already has all of the file', async () => {
    const held = {
      ...mine('t'),
      labelId: 'l-event',
      type: 'tag' as const,
      geometry: [],
      frameNumber: 3,
    };
    useAnnotationStore.setState({ annotations: [held] });
    renderMenu(sampleWith(), true);
    await upload({
      images: [{ id: 4, frame_number: 3 }],
      categories: [{ id: 2, name: 'Closing the wound', supercategory: 'event' }],
      annotations: [{ id: 1, image_id: 4, category_id: 2, annotation_type: 'tag' }],
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Add to mine' }));
    expect(useAnnotationStore.getState().annotations.map((a) => a.id)).toEqual(['t']);
    expect(useAnnotationStore.getState().isDirty).toBe(false);
    expect(toasts()).toEqual(['Nothing was loaded: you already have the annotation in the file.']);
  });

  // Shapes past the end mean the file's frame numbers are another video's, so
  // none of its shapes can be taken as on the right frame.
  it('refuses a file with shapes past the end of the video, and says which', async () => {
    renderMenu(sampleWith(), true);
    await upload(fileOf([polygonOn(3, 1), polygonOn(600, 2), polygonOn(905, 3)], [3, 600, 905]));
    await waitFor(() =>
      expect(toasts()).toEqual([
        'This file has annotations past the end of this video (its last frame is 599): on ' +
          'frames 600, 905. Its frame numbers are not those of this video. Nothing was loaded.',
      ]),
    );
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
  });

  it('refuses a file made for a video at another frame rate', async () => {
    renderMenu(sampleWith(), true, { ...dataset, fps: 1 });
    await upload({
      ...fileOf([polygonOn(3, 1)], [3]),
      info: { video: { fps: 25, frame_count: 600 } },
    });
    await waitFor(() =>
      expect(toasts()).toEqual([
        'This file is for a video at 25 fps, and this video is at 1 fps: its annotations would ' +
          'be on the wrong frames. Nothing was loaded.',
      ]),
    );
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
  });

  it('refuses a file made for a video of another length', async () => {
    renderMenu(sampleWith(), true, { ...dataset, fps: 30 });
    await upload({
      ...fileOf([polygonOn(3, 1)], [3]),
      info: { video: { fps: 30, frame_count: 1500 } },
    });
    await waitFor(() =>
      expect(toasts()).toEqual([
        'This file is for a video of 1,500 frames, and this video has 600: its annotations ' +
          'would be on the wrong frames. Nothing was loaded.',
      ]),
    );
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
  });

  it('loads a file made for a video with the same frame rate and length', async () => {
    renderMenu(sampleWith(), true, { ...dataset, fps: 29.97 });
    await upload({
      ...fileOf([polygonOn(3, 1)], [3]),
      info: { video: { fps: 29.97003, frame_count: 600 } },
    });
    await waitFor(() => expect(useAnnotationStore.getState().annotations).toHaveLength(1));
  });

  // A 10 fps sample of a 30 fps video keeps frames 0, 3, 6 and so on. Shapes on
  // frames 10 and 20 could never be reached in the editor, so they are left out.
  it('leaves out shapes on frames a sample at a reduced frame rate does not keep', async () => {
    usePlaybackStore.setState({
      keyframes: Array.from({ length: 200 }, (_, i) => i * 3),
      keptOnly: true,
    });
    try {
      renderMenu(sampleWith(), true);
      await upload(fileOf([polygonOn(30, 1), polygonOn(10, 2), polygonOn(20, 3)], [30, 10, 20]));
      await waitFor(() => expect(useAnnotationStore.getState().annotations).toHaveLength(1));
      expect(useAnnotationStore.getState().annotations[0]!.frameNumber).toBe(30);
      expect(toasts().join(' ')).toMatch(
        /2 annotations are on frames this sample leaves out at its reduced frame rate: 10, 20/,
      );
    } finally {
      usePlaybackStore.setState({ keyframes: null, keptOnly: false });
    }
  });

  // A standard COCO file from another tool has no frame_number, and the frame is
  // part of the image file name.
  it('reads the frames from the image file names when the file gives none, and says so', async () => {
    renderMenu(sampleWith(), true);
    await upload({
      images: [
        { id: 1, file_name: 'frame_000010.jpg' },
        { id: 2, file_name: 'frame_000020.jpg' },
      ],
      categories: [{ id: 1, name: 'Hand', supercategory: 'shape' }],
      annotations: [polygonOn(1, 1), polygonOn(2, 2)].map((a) => ({ ...a, image_id: a.id })),
    });
    await waitFor(() => expect(useAnnotationStore.getState().annotations).toHaveLength(2));
    expect(useAnnotationStore.getState().annotations.map((a) => a.frameNumber)).toEqual([10, 20]);
    expect(toasts().join(' ')).toMatch(
      /2 images have no frame number: each one's frame was read from its file name \(frame_000010\.jpg as frame 10\)\./,
    );
  });

  it('says when an outline in several parts or an RLE mask was loaded changed', async () => {
    renderMenu(sampleWith(), true);
    await upload({
      images: [{ id: 1, frame_number: 3 }],
      categories: [{ id: 1, name: 'Hand' }],
      annotations: [
        {
          id: 1,
          image_id: 1,
          category_id: 1,
          segmentation: [
            [0, 0, 10, 0, 10, 10],
            [20, 20, 30, 20, 30, 30],
          ],
        },
        {
          id: 2,
          image_id: 1,
          category_id: 1,
          iscrowd: 1,
          segmentation: { size: [480, 640], counts: [5, 10, 300] },
          bbox: [1, 2, 30, 40],
        },
      ],
    });
    await waitFor(() => expect(useAnnotationStore.getState().annotations).toHaveLength(2));
    expect(toasts().join(' ')).toMatch(
      /1 outline is in several parts in the file: only its first part was loaded\. 1 mask is stored as RLE in the file: it was loaded as its bounding box\./,
    );
  });

  it('says when images give no frame at all, and where their annotations went', async () => {
    renderMenu(sampleWith(), true);
    await upload({
      images: [{ id: 1, file_name: 'still.jpg' }],
      categories: [{ id: 1, name: 'Hand', supercategory: 'shape' }],
      annotations: [{ ...polygonOn(1, 1), image_id: 1 }],
    });
    await waitFor(() => expect(useAnnotationStore.getState().annotations).toHaveLength(1));
    expect(toasts().join(' ')).toMatch(
      /1 image has no frame number, in the file or in its name: its annotations were put on frame 0\./,
    );
  });

  it('loads nothing when the file has more than one person may have, and says so', async () => {
    const many = Array.from({ length: 5001 }, (_, i) => polygonOn(3, i + 1));
    renderMenu(sampleWith(), true);
    await upload(fileOf(many, [3]));
    await waitFor(() => expect(toasts().join(' ')).toMatch(/Nothing was loaded/));
    expect(toasts().join(' ')).toMatch(/5,001 annotations/);
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
  });

  it('refuses a file too large to read on the page, without reading it', async () => {
    renderMenu(sampleWith(), true);
    const input = screen.getByTestId<HTMLInputElement>('coco-upload-input');
    await waitFor(() => expect(screen.getByText(/Upload annotations/i)).toBeInTheDocument());
    const file = new File(['{}'], 'huge.json', { type: 'application/json' });
    Object.defineProperty(file, 'size', { value: 3 * 1024 * 1024 * 1024 });
    const read = vi.spyOn(file, 'text');
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() =>
      expect(toasts()).toEqual([
        'This file is too large to load here (3,072 MB). The most is 200 MB.',
      ]),
    );
    expect(read).not.toHaveBeenCalled();
  });

  it('says a file containing null has no annotations', async () => {
    renderMenu(sampleWith(), true);
    await upload(null);
    await waitFor(() =>
      expect(toasts()).toEqual(['This file has no annotations: it is not an annotation export.']),
    );
  });

  // Such an annotation cannot be placed on a frame, so it is left out and counted.
  it('leaves out an annotation on an image the file does not list, and counts it', async () => {
    renderMenu(sampleWith(), true);
    await upload(fileOf([polygonOn(3, 1), { ...polygonOn(3, 2), image_id: 99 }], [3]));
    await waitFor(() => expect(useAnnotationStore.getState().annotations).toHaveLength(1));
    expect(useAnnotationStore.getState().annotations[0]!.frameNumber).toBe(3);
    expect(toasts().join(' ')).toMatch(
      /Left out: 1 not placed: on an image the file does not list, so with no frame to go on\./,
    );
  });

  // A category must match a label name exactly ("car" does not match "Car", nor
  // does "Car " with a trailing space), so the message names those that match none.
  it('names the categories that match no label, when nothing loads and when some does', async () => {
    renderMenu(sampleWith(), true);
    const file = (categories: { id: number; name: string }[], anns: unknown[]) => ({
      images: [{ id: 4, frame_number: 3 }],
      categories,
      annotations: anns,
    });
    const on = (cat: number, id: number) => ({
      ...polygonOn(3, id),
      category_id: cat,
    });
    await upload(
      file(
        [
          { id: 1, name: 'hand' },
          { id: 2, name: 'Hand ' },
        ],
        [on(1, 1), on(2, 2)],
      ),
    );
    await waitFor(() =>
      expect(toasts().join(' ')).toMatch(
        /No annotation in the file could be loaded\. 2 in categories no label of this workspace is named \("hand", "Hand "\)/,
      ),
    );
    useToastStore.setState({ toasts: [] });
    await upload(
      file(
        [
          { id: 1, name: 'Hand' },
          { id: 3, name: 'Truck' },
        ],
        [on(1, 1), on(3, 2)],
      ),
    );
    await waitFor(() => expect(useAnnotationStore.getState().annotations).toHaveLength(1));
    expect(toasts().join(' ')).toMatch(
      /1 in categories no label of this workspace is named \("Truck"\)/,
    );
  });

  // Loading such an annotation would make every later save fail, so it is refused.
  it('refuses a custom-JSON annotation whose label the workspace lacks, naming it', async () => {
    renderMenu(sampleWith(), true);
    const shape = (labelId: string, labelName: string) => ({
      labelId,
      labelName,
      frameNumber: 2,
      type: 'point',
      geometry: [[1, 1]],
    });
    await upload({ annotations: [shape('l-hand', 'Hand'), shape('l-gone', 'Scalpel')] });
    await waitFor(() => expect(useAnnotationStore.getState().annotations).toHaveLength(1));
    expect(useAnnotationStore.getState().annotations[0]!.labelId).toBe('l-hand');
    expect(toasts().join(' ')).toMatch(/1 with a label this workspace does not have \("Scalpel"\)/);
  });

  // Loading a file with every layer leaves out the file's final set, as expected.
  it('reports a load that left out only the file’s final set as a success', async () => {
    useAnnotationStore.setState({ annotations: [mine('a')] });
    renderMenu(sampleWith(), true);
    await upload(fileOf([polygonOn(3, 1), { ...polygonOn(3, 2), final: true }], [3]));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent(/Left out of the file: 1 in the file's final set/);
    fireEvent.click(screen.getByRole('button', { name: 'Replace my 1' }));
    const [toast] = useToastStore.getState().toasts;
    expect(toast!.type).toBe('success');
    expect(toast!.message).toMatch(
      /^Loaded 1 annotation in place of your 1\. Left out: 1 in the file's final set/,
    );
  });

  it('still warns when something was left out for a reason to look at', async () => {
    // A sample of frames 0 to 99: frame 200 is in the video but not in the sample.
    usePlaybackStore.setState({ rangeEnd: 99 });
    renderMenu(sampleWith(), true);
    await upload(fileOf([polygonOn(3, 1), polygonOn(200, 2)], [3, 200]));
    await waitFor(() => expect(useAnnotationStore.getState().annotations).toHaveLength(1));
    expect(useToastStore.getState().toasts[0]!.type).toBe('warning');
  });

  // A file made for another scan with a different picture size would put its
  // outlines in the wrong place, so it is refused.
  it('refuses a file of another dataset whose pictures are another size', async () => {
    useViewportStore.setState({ videoSize: { width: 1280, height: 720 } });
    renderMenu(sampleWith(), true);
    const file = fileOf([polygonOn(3, 1)], [3]);
    await upload({
      ...file,
      info: { dataset: { id: 'ds-other', name: 'Example CT' } },
      images: file.images.map((im) => ({ ...im, width: 870, height: 720 })),
    });
    await waitFor(() =>
      expect(toasts()).toEqual([
        'This file is for another video ("Example CT"), whose pictures are another size: ' +
          'its shapes would be in the wrong place. Nothing was loaded.',
      ]),
    );
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
  });

  it('loads a file of another dataset with pictures of the same size, and says so', async () => {
    useViewportStore.setState({ videoSize: { width: 1280, height: 720 } });
    renderMenu(sampleWith(), true);
    const file = fileOf([polygonOn(3, 1)], [3]);
    await upload({
      ...file,
      info: { dataset: { id: 'ds-other', name: 'Pole Video copy' } },
      images: file.images.map((im) => ({ ...im, width: 1280, height: 720 })),
    });
    await waitFor(() => expect(useAnnotationStore.getState().annotations).toHaveLength(1));
    const [toast] = useToastStore.getState().toasts;
    expect(toast!.type).toBe('warning');
    expect(toast!.message).toBe(
      'Loaded 1 annotation. The file was made for another dataset ("Pole Video copy"): ' +
        'check that the shapes are in the right place.',
    );
  });

  it("loads this dataset's own file as it is", async () => {
    useViewportStore.setState({ videoSize: { width: 1280, height: 720 } });
    renderMenu(sampleWith(), true);
    const file = fileOf([polygonOn(3, 1)], [3]);
    await upload({
      ...file,
      info: { dataset: { id: dataset.id, name: dataset.name } },
      images: file.images.map((im) => ({ ...im, width: 1280, height: 720 })),
    });
    await waitFor(() => expect(useAnnotationStore.getState().annotations).toHaveLength(1));
    expect(useToastStore.getState().toasts[0]!.type).toBe('success');
  });

  // A 1080p video's shapes are stored at 1280×720. A file made on another
  // copy of the video, at another size with the same proportions, is scaled to
  // fit, and the message gives both sizes.
  describe('a file at another size', () => {
    const hd = { ...dataset, width: 1920, height: 1080, media_kind: 'video' } as Dataset;
    const sized = (width: number, height: number, info?: object) => ({
      ...fileOf([{ ...polygonOn(3, 1), segmentation: [[0, 0, 30, 0, 30, 60]] }], [3]),
      ...(info ? { info } : {}),
      images: [{ id: 4, frame_number: 3, width, height }],
    });
    beforeEach(() => useViewportStore.setState({ videoSize: { width: 1280, height: 720 } }));

    it('is scaled when it has the same proportions, and the message gives both sizes', async () => {
      renderMenu(sampleWith(), true, hd);
      await upload(sized(3840, 2160));
      await waitFor(() => expect(useAnnotationStore.getState().annotations).toHaveLength(1));
      expect(useAnnotationStore.getState().annotations[0]!.geometry).toEqual([
        [0, 0],
        [10, 0],
        [10, 20],
      ]);
      const [toast] = useToastStore.getState().toasts;
      expect(toast!.type).toBe('warning');
      expect(toast!.message).toBe(
        'Loaded 1 annotation. The annotations in the file are in 3840×2160, but the video ' +
          'is 1920×1080: they were scaled to fit.',
      );
    });

    it("is converted with no note at the video's own size, also from this dataset", async () => {
      renderMenu(sampleWith(), true, hd);
      await upload(sized(1920, 1080, { dataset: { id: dataset.id, name: dataset.name } }));
      await waitFor(() => expect(useAnnotationStore.getState().annotations).toHaveLength(1));
      expect(useAnnotationStore.getState().annotations[0]!.geometry).toEqual([
        [0, 0],
        [20, 0],
        [20, 40],
      ]);
      expect(useToastStore.getState().toasts.map((t) => [t.type, t.message])).toEqual([
        ['success', 'Loaded 1 annotation.'],
      ]);
    });

    it('still says when it was made for another dataset', async () => {
      renderMenu(sampleWith(), true, hd);
      await upload(sized(640, 360, { dataset: { id: 'ds-other', name: 'Small copy' } }));
      await waitFor(() => expect(useAnnotationStore.getState().annotations).toHaveLength(1));
      expect(toasts()).toEqual([
        'Loaded 1 annotation. The annotations in the file are in 640×360, but the video is ' +
          '1920×1080: they were scaled to fit. The file was made for another dataset ' +
          '("Small copy"): check that the shapes are in the right place.',
      ]);
      expect(useAnnotationStore.getState().annotations[0]!.geometry).toEqual([
        [0, 0],
        [60, 0],
        [60, 120],
      ]);
    });

    it('is refused with other proportions', async () => {
      renderMenu(sampleWith(), true, hd);
      await upload(sized(1440, 1080));
      await waitFor(() =>
        expect(toasts()).toEqual([
          'This file is for another video, whose pictures are another size: its shapes would ' +
            'be in the wrong place. Nothing was loaded.',
        ]),
      );
      expect(useAnnotationStore.getState().annotations).toHaveLength(0);
    });

    it('is refused on a CT scan', async () => {
      renderMenu(sampleWith(), true, { ...hd, media_kind: 'ct' });
      await upload(sized(2560, 1440));
      await waitFor(() => expect(toasts()[0]).toMatch(/another size.*Nothing was loaded\.$/));
      expect(useAnnotationStore.getState().annotations).toHaveLength(0);
    });
  });

  // A label renamed after the export (for example "Hook" renamed to "Hook tool")
  // keeps its annotations when the file comes from this workspace, because the
  // category id is the label's own number.
  describe('a label renamed since the export', () => {
    const renamed = (datasetId: string) => {
      const file = fileOf([polygonOn(3, 1), polygonOn(4, 2)], [3, 4]);
      return {
        ...file,
        info: { dataset: { id: datasetId, name: 'Pole Video' } },
        // The Hand label's number, under the name it had at export time.
        categories: [{ id: 1, name: 'Hook', supercategory: 'shape' }],
      };
    };

    it("keeps its annotations from this dataset's file, matched by the label's number", async () => {
      renderMenu(sampleWith(), true);
      await upload(renamed(dataset.id));
      await waitFor(() => expect(useAnnotationStore.getState().annotations).toHaveLength(2));
      expect(useAnnotationStore.getState().annotations.map((a) => a.labelName)).toEqual([
        'Hand',
        'Hand',
      ]);
      expect(toasts()).toEqual(['Loaded 2 annotations.']);
    });

    it("keeps them from another dataset's file of this workspace", async () => {
      fetchDataset.mockResolvedValueOnce({ id: 'ds-2', workspace_id: 'ws-1' });
      renderMenu(sampleWith(), true);
      await upload(renamed('ds-2'));
      await waitFor(() => expect(useAnnotationStore.getState().annotations).toHaveLength(2));
      expect(fetchDataset).toHaveBeenCalledWith('ds-2');
      expect(useAnnotationStore.getState().annotations[0]!.labelName).toBe('Hand');
    });

    it("matches another workspace's file by name only: its numbers are its own", async () => {
      fetchDataset.mockResolvedValueOnce({ id: 'ds-9', workspace_id: 'ws-9' });
      renderMenu(sampleWith(), true);
      await upload(renamed('ds-9'));
      await waitFor(() => expect(toasts()).toHaveLength(1));
      expect(toasts()[0]).toMatch(/^No annotation in the file could be loaded\. .*"Hook"/);
      expect(useAnnotationStore.getState().annotations).toHaveLength(0);
    });

    it('matches by name when the dataset the file names cannot be read', async () => {
      fetchDataset.mockRejectedValueOnce({ response: { status: 404 } });
      renderMenu(sampleWith(), true);
      await upload(renamed('ds-gone'));
      await waitFor(() => expect(toasts()).toHaveLength(1));
      expect(toasts()[0]).toMatch(/"Hook"/);
      expect(useAnnotationStore.getState().annotations).toHaveLength(0);
    });
  });

  it('turns Add off when adding would pass what one person may have', async () => {
    useAnnotationStore.setState({
      annotations: Array.from({ length: 4999 }, (_, i) => mine(`m${i}`)),
    });
    renderMenu(sampleWith(), true);
    await upload(fileOf([polygonOn(3, 1), polygonOn(3, 2)], [3]));
    expect(await screen.findByRole('button', { name: 'Add to mine' })).toBeDisabled();
    expect(screen.getByRole('dialog')).toHaveTextContent('Adding would make 5,001');
  });
});

describe("a CT sample's 3D mask", () => {
  const ct = { ...dataset, media_kind: 'ct' } as Dataset;
  const renderCt = () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ImportExportMenu dataset={ct} sample={sampleWith()} canManage />
      </QueryClientProvider>,
    );
  };
  const toasts = () => useToastStore.getState().toasts.map((t) => `${t.type}: ${t.message}`);
  const createObjectURL = vi.fn(() => 'blob:x');

  beforeEach(() => {
    useToastStore.setState({ toasts: [] });
    createObjectURL.mockClear();
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = vi.fn();
    downloadSampleMask.mockReset().mockResolvedValue(new Blob(['zip']));
    fetchFinalSet.mockReset();
  });

  // With no final set built, the mask is all zeros, so the user is warned, as
  // with the COCO download.
  it('warns, as the COCO download does, when the final set is not built', async () => {
    fetchFinalSet.mockResolvedValue({ built: false });
    renderCt();
    fireEvent.click(await screen.findByText(/as a 3D mask/));
    await waitFor(() =>
      expect(toasts()).toEqual([
        "warning: This sample's final set has not been built yet: the mask is empty.",
      ]),
    );
    expect(downloadSampleMask).toHaveBeenCalledWith('s-1');
    expect(createObjectURL).toHaveBeenCalled();
  });

  it('saves the mask as a zip named after the dataset and the sample', async () => {
    fetchFinalSet.mockResolvedValue({ built: true });
    const saved: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    try {
      renderCt();
      fireEvent.click(await screen.findByText(/as a 3D mask/));
      await waitFor(() => expect(saved).toEqual(['Pole_Video_a_few_frames_final_mask.zip']));
    } finally {
      click.mockRestore();
    }
  });

  it('says nothing when it is built, or when its state cannot be read', async () => {
    fetchFinalSet.mockResolvedValue({ built: true });
    renderCt();
    fireEvent.click(await screen.findByText(/as a 3D mask/));
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
    fetchFinalSet.mockRejectedValue({ response: { status: 500 } });
    fireEvent.click(screen.getByText(/as a 3D mask/));
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(2));
    expect(toasts()).toEqual([]);
  });
});

describe('the menu after Escape, with the mouse still over it', () => {
  // The menu also opens on hover, so after Escape it must stay closed until the
  // mouse leaves.
  it('stays closed until the mouse leaves', () => {
    renderMenu(sampleWith(), true);
    const toggle = screen.getByRole('button', { name: /Download or upload annotations/i });
    const menu = document.getElementById(toggle.getAttribute('aria-controls')!)!;
    fireEvent.click(toggle);
    fireEvent.keyDown(toggle, { key: 'Escape' });
    expect(menu.className).toMatch(/(^|\s)hidden(\s|$)/);
    expect(menu.className).not.toMatch(/group-hover:block/);
    fireEvent.mouseLeave(toggle.parentElement!);
    expect(menu.className).toMatch(/group-hover:block/);
  });
});
