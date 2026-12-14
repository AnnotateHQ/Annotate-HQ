import { afterEach, describe, it, expect } from 'vitest';
import {
  MAX_POINTS_PER_ANNOTATION,
  checkImport,
  cocoToAnnotations,
  describeFrames,
  emptySkips,
  framesPastTheEnd,
  holdsFreeText,
  jsonToAnnotations,
  leftOutReasons,
  notAlreadyHeld,
  otherFrames,
  otherSource,
  scaleAnnotations,
  pastTheEndReason,
  saveLimitProblem,
  withFreshIdentities,
} from './cocoImport';
import type { Label } from '@/api/labels';
import { useWorkspaceKindStore } from '@/stores/workspaceKindStore';

const labels = [{ id: 'l1', name: 'Suture', color: '#ff0000' }] as Label[];

function coco(annotation: Record<string, unknown>) {
  return {
    images: [{ id: 1, frame_number: 4 }],
    categories: [{ id: 7, name: 'Suture' }],
    annotations: [{ image_id: 1, category_id: 7, ...annotation }],
  };
}

describe('cocoToAnnotations: coordinates must be finite numbers', () => {
  // `1e999` in a file parses to Infinity, which `typeof` calls a number. If it
  // were imported, it would draw nothing and then be refused by the server at
  // the next save.
  it('imports an ordinary polygon', () => {
    const out = cocoToAnnotations(coco({ segmentation: [[0, 0, 10, 0, 10, 10]] }), labels);
    expect(out).toHaveLength(1);
    expect(out[0]!.type).toBe('polygon');
    expect(out[0]!.frameNumber).toBe(4);
  });

  // Words on a shape, such as "left hand", as the export writes them.
  it('keeps the words on a shape', () => {
    const out = cocoToAnnotations(
      coco({ segmentation: [[0, 0, 10, 0, 10, 10]], text: ' left hand ' }),
      labels,
    );
    expect(out[0]!.text).toBe('left hand');
  });

  it.each([
    ['a polygon', { segmentation: [[0, 0, Infinity, 0, 10, 10]] }],
    ['a point', { keypoints: [NaN, 5, 2] }],
    ['a box', { bbox: [0, 0, Infinity, 10] }],
  ])('skips %s with a non-finite coordinate', (_what, annotation) => {
    expect(cocoToAnnotations(coco(annotation), labels)).toHaveLength(0);
  });

  it('reads what JSON.parse makes of an out-of-range literal as non-finite', () => {
    const text = '{"segmentation": [[0, 0, 1e999, 0, 10, 10]]}';
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(cocoToAnnotations(coco(parsed), labels)).toHaveLength(0);
  });
});

describe('cocoToAnnotations: event tags', () => {
  it('keeps the span of a tag that covers several frames', () => {
    // The export lists a tag on its own frame. Without the span, a re-imported
    // tag over thousands of frames would cover only one.
    const out = cocoToAnnotations(
      coco({ annotation_type: 'tag', frame_start: 4, frame_end: 900 }),
      labels,
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.type).toBe('tag');
    expect(out[0]!.frameStart).toBe(4);
    expect(out[0]!.frameEnd).toBe(900);
  });

  it('ignores a span that is not whole frames', () => {
    const out = cocoToAnnotations(
      coco({ annotation_type: 'tag', frame_start: 4.5, frame_end: 900 }),
      labels,
    );
    expect(out[0]!.frameStart).toBeUndefined();
  });
});

describe('cocoToAnnotations: tags of a file made on sampled frames', () => {
  const events = [{ id: 'e1', name: 'Bloody', color: '#f00', label_type: 'event' }] as Label[];
  /** A file of a sample at 1 fps of a 30 fps video (frames 0, 30, ... 270), with a
   *  one-frame tag on each of `tagged`, by `people`. */
  const file = (tagged: number[], people = ['Ann'], sample: Record<string, unknown> = {}) => ({
    info: {
      sample: {
        type: 'reduced_fps',
        first_frame: 0,
        last_frame: 299,
        frames: [0, 30, 60, 90, 120, 150, 180, 210, 240, 270],
        stride: 30,
        ...sample,
      },
    },
    images: tagged.map((f) => ({ id: f + 1, frame_number: f })),
    categories: [{ id: 1, name: 'Bloody', supercategory: 'event' }],
    annotations: people.flatMap((who) =>
      tagged.map((f) => ({
        image_id: f + 1,
        category_id: 1,
        annotation_type: 'tag',
        created_by: who,
        group_id: 1,
        instance_id: 1,
      })),
    ),
  });
  const whole = { first: 0, last: 299, wholeVideo: true };
  const spans = (
    out: { frameNumber: number; frameStart?: number | null; frameEnd?: number | null }[],
  ) => out.map((a) => [a.frameNumber, a.frameStart ?? a.frameNumber, a.frameEnd ?? a.frameNumber]);

  it('loads them into a sample of every frame over the frames they stand for', () => {
    const skips = emptySkips();
    // Tagged from second 1 to second 3, and on second 8: two events.
    const out = cocoToAnnotations(file([30, 60, 90, 240]), events, skips, false, whole);
    expect(spans(out)).toEqual([
      [30, 30, 119],
      [240, 240, 269],
    ]);
    expect(out.every((a) => a.type === 'tag')).toBe(true);
    expect(skips.sampledTags).toEqual({ before: 4, after: 2 });
  });

  it('keeps each person’s events apart, and the last one ends with the sample', () => {
    const out = cocoToAnnotations(
      file([240, 270], ['Ann', 'Ben']),
      events,
      emptySkips(),
      false,
      whole,
    );
    expect(spans(out)).toEqual([
      [240, 240, 299],
      [240, 240, 299],
    ]);
    // Two layers: each keeps its own object.
    expect(new Set(out.map((a) => a.groupId)).size).toBe(2);
  });

  it('leaves them as they are in a sample of the same frames', () => {
    const skips = emptySkips();
    const kept = new Set([0, 30, 60, 90, 120, 150, 180, 210, 240, 270]);
    const out = cocoToAnnotations(file([30, 60]), events, skips, false, { ...whole, kept });
    expect(spans(out)).toEqual([
      [30, 30, 30],
      [60, 60, 60],
    ]);
    expect(skips.sampledTags).toBeNull();
  });

  it('puts one tag on each frame of a sample of other sampled frames', () => {
    // A sample at 2 fps: frames 0, 15, 30 ...
    const kept = new Set(Array.from({ length: 20 }, (_, i) => i * 15));
    const out = cocoToAnnotations(file([30, 60]), events, emptySkips(), false, { ...whole, kept });
    expect(spans(out).map(([f]) => f)).toEqual([30, 45, 60, 75]);
    expect(out.every((a) => a.frameStart == null)).toBe(true);
  });

  it('cuts the stretches at the clips of the file’s sample, and at the sample’s own frames', () => {
    // The file's sample is clips 30 to 74 and 240 to 299; the sample here is frames 50 to 250.
    const out = cocoToAnnotations(
      file([30, 60, 240], ['Ann'], {
        clips: [
          [30, 74],
          [240, 299],
        ],
        frames: [30, 60, 240, 270],
      }),
      events,
      emptySkips(),
      false,
      { first: 50, last: 250, wholeVideo: false },
    );
    expect(spans(out)).toEqual([
      [50, 50, 74],
      [240, 240, 250],
    ]);
  });

  it('leaves the tags of a file of every frame alone', () => {
    const data = file([30, 60]);
    delete (data.info.sample as Record<string, unknown>).frames;
    const skips = emptySkips();
    expect(spans(cocoToAnnotations(data, events, skips, false, whole))).toEqual([
      [30, 30, 30],
      [60, 60, 60],
    ]);
    expect(skips.sampledTags).toBeNull();
  });
});

describe('cocoToAnnotations: text', () => {
  const file = (over: Record<string, unknown>) => ({
    images: [{ id: 1, frame_number: 7 }],
    categories: [{ id: 3, name: 'Blood' }],
    annotations: [
      { image_id: 1, category_id: 3, annotation_type: 'text', text: 'Moderate', ...over },
    ],
  });
  const blood = (label_type: string) => [
    { id: 'l1', name: 'Blood', color: '#f00', label_type } as never,
  ];

  it('reads the words back, and the frames they cover', () => {
    const [read] = cocoToAnnotations(file({ frame_start: 7, frame_end: 12 }), blood('text'));
    expect(read).toMatchObject({
      type: 'text',
      text: 'Moderate',
      frameNumber: 7,
      frameStart: 7,
      frameEnd: 12,
      geometry: [],
    });
  });

  it('reads a label noted on its own, with no words', () => {
    const [read] = cocoToAnnotations(file({ text: undefined }), blood('text'));
    expect(read).toMatchObject({ type: 'text', frameNumber: 7 });
    expect(read!.text).toBeUndefined();
  });

  it('leaves out a text on a label of another kind', () => {
    expect(cocoToAnnotations(file({}), blood('event'))).toEqual([]);
  });

  it('leaves out, and names, a shape with no kind declared on a text label', () => {
    const skips = emptySkips();
    const old = {
      images: [{ id: 1, frame_number: 7 }],
      categories: [{ id: 3, name: 'Blood' }],
      annotations: [{ image_id: 1, category_id: 3, segmentation: [[0, 0, 10, 0, 10, 10]] }],
    };
    expect(cocoToAnnotations(old, blood('text'), skips)).toEqual([]);
    expect(skips.kindConflicts).toHaveLength(1);
  });

  it('leaves out a shape on a text label from the older JSON export too', () => {
    const skips = emptySkips();
    const file = {
      annotations: [
        {
          labelId: 'l1',
          frameNumber: 3,
          type: 'polygon',
          geometry: [
            [0, 0],
            [5, 0],
            [5, 5],
          ],
        },
      ],
    };
    expect(jsonToAnnotations(file, blood('text'), skips)).toEqual([]);
    expect(skips.kindConflicts).toHaveLength(1);
  });

  it("puts Free text under this workspace's Free text label, whatever either is called", () => {
    const notes = [
      { id: 'n', name: 'Notes', color: '#000', label_type: 'text', free_text: true } as never,
    ];
    const marked = { ...file({}), categories: [{ id: 3, name: 'Free text 2', free_text: true }] };
    expect(holdsFreeText(marked)).toBe(true);
    expect(cocoToAnnotations(marked, notes)[0]).toMatchObject({ labelId: 'n', text: 'Moderate' });
    // Older files without the free_text mark: recognised by the name.
    const older = {
      ...file({}),
      categories: [{ id: 3, name: 'Free text', supercategory: 'text' }],
    };
    expect(holdsFreeText(older)).toBe(true);
    expect(cocoToAnnotations(older, notes)[0]).toMatchObject({ labelId: 'n' });
    expect(holdsFreeText(file({}))).toBe(false);
  });

  it('keeps a text label named Free text apart, in a file that marks which is Free text', () => {
    const labels = [
      { id: 'n', name: 'Notes', color: '#000', label_type: 'text', free_text: true } as never,
      { id: 'o', name: 'Free text', color: '#000', label_type: 'text' } as never,
    ];
    const both = {
      images: [{ id: 1, frame_number: 7 }],
      categories: [
        { id: 3, name: 'Notes', supercategory: 'text', free_text: true },
        { id: 4, name: 'Free text', supercategory: 'text' },
      ],
      annotations: [
        { image_id: 1, category_id: 3, annotation_type: 'text', text: 'a' },
        { image_id: 1, category_id: 4, annotation_type: 'text', text: 'b' },
      ],
    };
    expect(cocoToAnnotations(both, labels).map((a) => [a.labelId, a.text])).toEqual([
      ['n', 'a'],
      ['o', 'b'],
    ]);
  });
});

describe('cocoToAnnotations: what decides event or shape', () => {
  const kinds = [
    { id: 'l1', name: 'Suture', color: '#f00', label_type: 'shape' },
    { id: 'l2', name: 'Moving', color: '#0f0', label_type: 'event' },
  ] as Label[];
  const file = (category: Record<string, unknown>, annotation: Record<string, unknown>) => ({
    images: [{ id: 1, frame_number: 4 }],
    categories: [{ id: 7, ...category }],
    annotations: [{ image_id: 1, category_id: 7, ...annotation }],
  });
  const polygon = { annotation_type: 'polygon', segmentation: [[0, 0, 10, 0, 10, 10]] };

  // The category's "event" marker must not turn a declared polygon into an
  // event tag and drop its outline.
  it('keeps a declared polygon a polygon whatever the category says', () => {
    const out = cocoToAnnotations(file({ name: 'Suture', supercategory: 'event' }, polygon), kinds);
    expect(out.map((a) => [a.type, a.geometry.length])).toEqual([['polygon', 3]]);
  });

  it('leaves out, and names, a declared shape on an event label', () => {
    const skips = emptySkips();
    const out = cocoToAnnotations(
      file({ name: 'Moving', supercategory: 'event' }, polygon),
      kinds,
      skips,
    );
    expect(out).toEqual([]);
    expect(skips.kindConflicts).toEqual(['a polygon on the event label "Moving"']);
  });

  it('leaves out a declared event tag on a shape label', () => {
    const skips = emptySkips();
    expect(
      cocoToAnnotations(file({ name: 'Suture' }, { annotation_type: 'tag' }), kinds, skips),
    ).toEqual([]);
    expect(skips.kindConflicts).toEqual(['an event tag on the shape label "Suture"']);
  });

  it('gives an annotation with no declared type the kind of its label', () => {
    const out = cocoToAnnotations(file({ name: 'Moving' }, {}), kinds);
    expect(out.map((a) => a.type)).toEqual(['tag']);
  });
});

describe('cocoToAnnotations: an image the file does not list', () => {
  it('is not placed anywhere, and is counted', () => {
    const skips = emptySkips();
    const out = cocoToAnnotations(
      coco({ image_id: 42, annotation_type: 'point', keypoints: [1, 1, 2] }),
      labels,
      skips,
    );
    expect(out).toEqual([]);
    expect(skips.notPlaced).toBe(1);
  });

  it('still puts an annotation that names no image on frame 0', () => {
    const out = cocoToAnnotations(
      coco({ image_id: undefined, annotation_type: 'point', keypoints: [1, 1, 2] }),
      labels,
    );
    expect(out.map((a) => a.frameNumber)).toEqual([0]);
  });
});

// A standard COCO file from another tool gives no frame_number. The frame is
// read from the image file name when possible, and the summary reports it.
describe('cocoToAnnotations: images that give no frame number', () => {
  const box = (imageId: number) => ({
    image_id: imageId,
    category_id: 7,
    annotation_type: 'bounding_box',
    bbox: [1, 1, 5, 5],
  });

  it('reads the frame from the image file name, and reports it', () => {
    const skips = emptySkips();
    const out = cocoToAnnotations(
      {
        images: [
          { id: 1, file_name: 'frame_000010.jpg' },
          { id: 2, file_name: 'video/frame_000020.jpg' },
          { id: 3, file_name: 'C:\\export\\clip2\\000030.png' },
        ],
        categories: [{ id: 7, name: 'Suture' }],
        annotations: [box(1), box(2), box(3)],
      },
      labels,
      skips,
    );
    expect(out.map((a) => a.frameNumber)).toEqual([10, 20, 30]);
    expect(skips.framesFromNames).toEqual({
      count: 3,
      example: { name: 'frame_000010.jpg', frame: 10 },
    });
    expect(skips.noFrame).toBe(0);
  });

  it('puts them on frame 0 when the name has no number either, and counts them', () => {
    const skips = emptySkips();
    const out = cocoToAnnotations(
      {
        images: [{ id: 1, file_name: 'still.jpg' }, { id: 2 }],
        categories: [{ id: 7, name: 'Suture' }],
        annotations: [box(1), box(2)],
      },
      labels,
      skips,
    );
    expect(out.map((a) => a.frameNumber)).toEqual([0, 0]);
    expect(skips.noFrame).toBe(2);
    expect(skips.framesFromNames.count).toBe(0);
  });

  it('keeps a frame number the file gives, whatever the name says', () => {
    const skips = emptySkips();
    const out = cocoToAnnotations(
      {
        images: [{ id: 1, file_name: 'frame_000010.jpg', frame_number: 12 }],
        categories: [{ id: 7, name: 'Suture' }],
        annotations: [box(1)],
      },
      labels,
      skips,
    );
    expect(out.map((a) => a.frameNumber)).toEqual([12]);
    expect(skips.framesFromNames.count).toBe(0);
    expect(skips.noFrame).toBe(0);
  });
});

// Standard COCO from another tool can give an outline in several parts, or a
// mask as RLE. The editor keeps one outline per shape and does not read RLE,
// so these are loaded changed, and counted for the summary.
describe('cocoToAnnotations: shapes loaded changed', () => {
  it('loads the first part of an outline in several parts, and counts it', () => {
    const skips = emptySkips();
    const out = cocoToAnnotations(
      coco({
        segmentation: [
          [0, 0, 10, 0, 10, 10],
          [100, 100, 120, 100, 120, 120],
        ],
        bbox: [0, 0, 120, 120],
      }),
      labels,
      skips,
    );
    expect(out.map((a) => [a.type, a.geometry])).toEqual([
      [
        'polygon',
        [
          [0, 0],
          [10, 0],
          [10, 10],
        ],
      ],
    ]);
    expect(skips.firstPartOnly).toBe(1);
    expect(skips.boxesForMasks).toBe(0);
  });

  it('loads an RLE mask as its bounding box, and counts it', () => {
    const skips = emptySkips();
    const out = cocoToAnnotations(
      coco({
        iscrowd: 1,
        segmentation: { size: [360, 640], counts: 'PPYo1' },
        bbox: [10, 10, 50, 40],
      }),
      labels,
      skips,
    );
    expect(out.map((a) => a.type)).toEqual(['bounding_box']);
    expect(skips.boxesForMasks).toBe(1);
    expect(skips.firstPartOnly).toBe(0);
  });

  it('counts neither for an outline in one part or a box with no outline', () => {
    const skips = emptySkips();
    cocoToAnnotations(coco({ segmentation: [[0, 0, 10, 0, 10, 10]] }), labels, skips);
    cocoToAnnotations(coco({ segmentation: [], bbox: [5, 5, 20, 20] }), labels, skips);
    expect([skips.firstPartOnly, skips.boxesForMasks]).toEqual([0, 0]);
  });
});

describe('cocoToAnnotations: categories that name no label', () => {
  it('are reported by name, one entry per annotation left out', () => {
    const skips = emptySkips();
    const data = {
      images: [{ id: 1, frame_number: 0 }],
      categories: [
        { id: 7, name: 'suture' },
        { id: 8, name: 'Suture' },
      ],
      annotations: [
        { image_id: 1, category_id: 7, annotation_type: 'point', keypoints: [1, 1, 2] },
        { image_id: 1, category_id: 9, annotation_type: 'point', keypoints: [1, 1, 2] },
        { image_id: 1, category_id: 8, annotation_type: 'point', keypoints: [1, 1, 2] },
      ],
    };
    expect(cocoToAnnotations(data, labels, skips)).toHaveLength(1);
    expect(skips.unknownCategories).toEqual(['suture', 'category 9']);
  });

  it('show a category id that is not a number or text as it is written in the file', () => {
    const skips = emptySkips();
    const point = { image_id: 1, annotation_type: 'point', keypoints: [1, 1, 2] };
    const data = {
      images: [{ id: 1, frame_number: 0 }],
      annotations: [
        { ...point, category_id: { id: 9 } },
        { ...point, category_id: 'nine' },
        { ...point },
      ],
    };
    expect(cocoToAnnotations(data, labels, skips)).toHaveLength(0);
    expect(skips.unknownCategories).toEqual([
      'category {"id":9}',
      'category nine',
      'category (none)',
    ]);
  });
});

describe('jsonToAnnotations: labels the workspace has', () => {
  const shape = (labelId: string, labelName?: string) => ({
    labelId,
    labelName,
    frameNumber: 1,
    type: 'point',
    geometry: [[1, 1]],
  });

  it('leaves out a label the workspace lacks, by name, and uses the workspace name for the rest', () => {
    const skips = emptySkips();
    const out = jsonToAnnotations(
      { annotations: [shape('l1', 'Old name'), shape('gone', 'Scalpel'), shape('gone2')] },
      labels,
      skips,
    );
    expect(out.map((a) => [a.labelId, a.labelName])).toEqual([['l1', 'Suture']]);
    expect(skips.unknownLabels).toEqual(['Scalpel', 'gone2']);
  });
});

describe('jsonToAnnotations: coordinates must be finite numbers', () => {
  const base = {
    labelId: 'l1',
    labelName: 'Suture',
    labelColor: '#ff0000',
    frameNumber: 2,
    type: 'polygon',
  };

  it('keeps finite geometry and drops the rest', () => {
    const out = jsonToAnnotations({
      annotations: [
        {
          ...base,
          geometry: [
            [0, 0],
            [5, 0],
            [5, 5],
          ],
        },
        {
          ...base,
          geometry: [
            [0, 0],
            [Infinity, 0],
            [5, 5],
          ],
        },
      ],
    });
    expect(out).toHaveLength(1);
  });
});

describe('cocoToAnnotations: the final set in a file of every layer', () => {
  const polygon = { segmentation: [[0, 0, 10, 0, 10, 10]] };

  it('keeps which annotations the file says are final', () => {
    const [a] = cocoToAnnotations(coco({ ...polygon, final: true }), labels);
    const [b] = cocoToAnnotations(coco({ ...polygon, final: false }), labels);
    expect(a!.isFinal).toBe(true);
    expect(b!.isFinal).toBeUndefined();
  });
});

// Each person numbers their own groups and instances. Loading a file of every
// layer as one person's work would merge two people's Graspers into one
// object, and a point and a tag of different labels into one group.
describe("cocoToAnnotations: a file of several people's layers", () => {
  const cats = [
    { id: 1, name: 'Grasper' },
    { id: 2, name: 'Hook' },
    { id: 3, name: 'Smoke' },
  ];
  const several = [
    { id: 'g', name: 'Grasper', color: '#f00', label_type: 'shape' },
    { id: 'h', name: 'Hook', color: '#0f0', label_type: 'shape' },
    { id: 's', name: 'Smoke', color: '#00f', label_type: 'event' },
  ] as Label[];
  const polygon = { annotation_type: 'polygon', segmentation: [[0, 0, 10, 0, 10, 10]] };
  const file = (annotations: Record<string, unknown>[]) => ({
    images: [
      { id: 1, frame_number: 30 },
      { id: 2, frame_number: 35 },
    ],
    categories: cats,
    annotations: annotations.map((a) => ({ image_id: 1, ...a })),
  });
  const ids = (out: ReturnType<typeof cocoToAnnotations>) =>
    out.map((a) => [a.labelName, a.groupId, a.instanceId]);

  it("keeps each person's objects apart", () => {
    const out = cocoToAnnotations(
      file([
        { ...polygon, category_id: 1, group_id: 1, instance_id: 1, created_by: 'Marc' },
        { ...polygon, category_id: 1, group_id: 1, instance_id: 1, created_by: 'Ben' },
        {
          annotation_type: 'point',
          keypoints: [5, 5, 2],
          category_id: 2,
          image_id: 2,
          group_id: 2,
          instance_id: 1,
          created_by: 'Marc',
        },
        { annotation_type: 'tag', category_id: 3, group_id: 2, instance_id: 1, created_by: 'Ben' },
        // Marc's Grasper again, on another frame: still his one object.
        {
          ...polygon,
          category_id: 1,
          image_id: 2,
          group_id: 1,
          instance_id: 1,
          created_by: 'Marc',
        },
      ]),
      several,
    );
    expect(ids(out)).toEqual([
      ['Grasper', 1, 1],
      ['Grasper', 3, 2],
      ['Hook', 2, 1],
      ['Smoke', 4, 1],
      ['Grasper', 1, 1],
    ]);
  });

  it('keeps the final set apart from the person who built it', () => {
    const out = cocoToAnnotations(
      file([
        { ...polygon, category_id: 1, group_id: 1, instance_id: 1, created_by: 'Rev' },
        { ...polygon, category_id: 1, group_id: 1, instance_id: 1, created_by: 'Rev', final: true },
      ]),
      several,
    );
    expect(ids(out)).toEqual([
      ['Grasper', 1, 1],
      ['Grasper', 2, 2],
    ]);
  });

  it("leaves a file of one person's work as it is", () => {
    const out = cocoToAnnotations(
      file([
        { ...polygon, category_id: 1, group_id: 4, instance_id: 2, created_by: 'Marc' },
        { ...polygon, category_id: 1, group_id: 7, instance_id: 2, created_by: 'Marc' },
      ]),
      several,
    );
    expect(ids(out)).toEqual([
      ['Grasper', 4, 2],
      ['Grasper', 7, 2],
    ]);
  });
});

describe('cocoToAnnotations: numbers the server can store', () => {
  // A value out of range would import without complaint and then make every
  // save of the sample fail.
  const polygon = { segmentation: [[0, 0, 10, 0, 10, 10]] };

  it('keeps groups, instances and track ids that are valid', () => {
    const track = '0b8f3c2e-4a1d-4c6e-9f00-123456789abc';
    const [a] = cocoToAnnotations(
      coco({ ...polygon, group_id: 3, instance_id: 0, track_id: track }),
      labels,
    );
    expect([a!.groupId, a!.instanceId, a!.trackId]).toEqual([3, 0, track]);
  });

  it.each([
    ['a fraction', 2.5],
    ['a negative number', -1],
    ['a number past 32 bits', 2 ** 31],
  ])('drops %s as a group or instance, keeping the shape', (_what, value) => {
    const out = cocoToAnnotations(
      coco({ ...polygon, group_id: value, instance_id: value }),
      labels,
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.groupId).toBeNull();
    expect(out[0]!.instanceId).toBeNull();
  });

  it('drops a track id that is not a UUID, keeping the shape', () => {
    const out = cocoToAnnotations(coco({ ...polygon, track_id: 'track-7' }), labels);
    expect(out).toHaveLength(1);
    expect(out[0]!.trackId).toBeNull();
  });

  it('skips the shapes of an image whose frame number is unusable', () => {
    const data = coco(polygon);
    data.images = [{ id: 1, frame_number: 1e12 }];
    expect(cocoToAnnotations(data, labels)).toHaveLength(0);
  });

  it('ignores a span past 32 bits', () => {
    const out = cocoToAnnotations(
      coco({ annotation_type: 'tag', frame_start: 4, frame_end: 2 ** 31 }),
      labels,
    );
    expect(out[0]!.frameEnd).toBeUndefined();
  });
});

describe('jsonToAnnotations: numbers the server can store', () => {
  it('skips a shape on a frame that is not a whole number', () => {
    const data = {
      annotations: [
        { labelId: 'l1', frameNumber: 2.5, type: 'point', geometry: [[1, 1]] },
        { labelId: 'l1', frameNumber: 2, type: 'point', geometry: [[1, 1]], groupId: 1e12 },
      ],
    };
    const out = jsonToAnnotations(data);
    expect(out).toHaveLength(1);
    expect(out[0]!.groupId).toBeNull();
  });
});

/**
 * Export, import, export gives the same file. The export side below mirrors
 * the server's build_coco_annotation (backend/src/services/export_formats.py)
 * for the fields the round trip keeps.
 */
describe('cocoToAnnotations: the round trip keeps every kind and score', () => {
  const labelsRt = [
    { id: 'l1', name: 'Suture', color: '#ff0000' },
    { id: 'l2', name: 'Moving', color: '#00ff00' },
  ] as Label[];

  type Ann = ReturnType<typeof cocoToAnnotations>[number];

  function exportOne(a: Ann, id: number): Record<string, unknown> {
    const pts = a.geometry;
    const out: Record<string, unknown> = {
      id,
      image_id: 1,
      category_id: a.labelId === 'l1' ? 7 : 8,
      annotation_type: a.type,
    };
    if (a.type === 'bounding_box') {
      const xs = pts.map((p) => p[0]);
      const ys = pts.map((p) => p[1]);
      const x0 = Math.min(...xs);
      const y0 = Math.min(...ys);
      out.bbox = [x0, y0, Math.max(...xs) - x0, Math.max(...ys) - y0];
    } else if (a.type === 'polygon' || a.type === 'polyline' || a.type === 'mask') {
      out.segmentation = [pts.flat()];
    } else if (a.type === 'point') {
      out.keypoints = [pts[0]![0], pts[0]![1], 2];
    } else if (a.frameStart != null && a.frameEnd != null) {
      out.frame_start = a.frameStart;
      out.frame_end = a.frameEnd;
    }
    if (a.groupId != null) out.group_id = a.groupId;
    if (a.instanceId != null) out.instance_id = a.instanceId;
    out.source = a.source;
    if (a.confidence != null) out.score = a.confidence;
    return out;
  }

  const file = (annotations: Record<string, unknown>[]) => ({
    images: [{ id: 1, frame_number: 4 }],
    categories: [
      { id: 7, name: 'Suture', supercategory: 'shape' },
      { id: 8, name: 'Moving', supercategory: 'event' },
    ],
    annotations,
  });

  const first = [
    {
      annotation_type: 'polyline',
      category_id: 7,
      segmentation: [[0, 0, 10, 5, 20, 0]],
      bbox: [0, 0, 20, 5],
      score: 0.87,
      source: 'sam2',
    },
    {
      annotation_type: 'polyline',
      category_id: 7,
      segmentation: [[1, 1, 30, 40]],
      bbox: [1, 1, 29, 39],
    },
    {
      annotation_type: 'mask',
      category_id: 7,
      segmentation: [[0, 0, 10, 0, 10, 10, 0, 10]],
      score: 0.5,
      source: 'propagated',
      group_id: 3,
      instance_id: 2,
    },
    { annotation_type: 'polygon', category_id: 7, segmentation: [[0, 0, 10, 0, 10, 10]] },
    // Boxes as the export writes them, the width being far edge minus near
    // edge of corners drawn in the editor (0.8 - 0.1 is 0.7000000000000001).
    { annotation_type: 'bounding_box', category_id: 7, bbox: [0.1, 0.1, 0.8 - 0.1, 0.8 - 0.1] },
    {
      annotation_type: 'bounding_box',
      category_id: 7,
      bbox: [523.4567, 10.3, 623.5797 - 523.4567, 10.5 - 10.3],
    },
    { annotation_type: 'point', category_id: 7, keypoints: [5.5, 6.5, 2], score: 1 },
    { annotation_type: 'tag', category_id: 8, frame_start: 4, frame_end: 90 },
  ].map((a, i) => ({ id: i + 1, image_id: 1, ...a }));

  it('reads each kind as the file says, not as its geometry suggests', () => {
    const out = cocoToAnnotations(file(first), labelsRt);
    expect(out.map((a) => a.type)).toEqual([
      'polyline',
      'polyline',
      'mask',
      'polygon',
      'bounding_box',
      'bounding_box',
      'point',
      'tag',
    ]);
    expect(out.map((a) => a.confidence)).toEqual([0.87, null, 0.5, null, null, null, 1, null]);
    expect(out.map((a) => a.source)).toEqual([
      'sam2',
      'manual',
      'propagated',
      'manual',
      'manual',
      'manual',
      'manual',
      'manual',
    ]);
  });

  it('gives back the same types, geometry and scores when exported again', () => {
    const exported = cocoToAnnotations(file(first), labelsRt).map((a, i) => exportOne(a, i + 1));
    const again = cocoToAnnotations(file(exported), labelsRt).map((a, i) => exportOne(a, i + 1));
    expect(again).toEqual(exported);
    // And the bounding boxes are exactly as the original file had them.
    expect(exported[4]!.bbox).toEqual([0.1, 0.1, 0.8 - 0.1, 0.8 - 0.1]);
    expect(exported[5]!.bbox).toEqual([523.4567, 10.3, 623.5797 - 523.4567, 10.5 - 10.3]);
  });

  it('skips a declared kind whose own geometry is missing rather than guessing another', () => {
    // A declared polygon with only a bbox must not come back as a bounding box.
    const out = cocoToAnnotations(
      file([
        { id: 1, image_id: 1, category_id: 7, annotation_type: 'polygon', bbox: [0, 0, 5, 5] },
      ]),
      labelsRt,
    );
    expect(out).toHaveLength(0);
  });

  it('still infers the kind for a file that does not declare it', () => {
    const out = cocoToAnnotations(
      file([
        { id: 1, image_id: 1, category_id: 7, segmentation: [[0, 0, 10, 0, 10, 10]] },
        { id: 2, image_id: 1, category_id: 7, bbox: [0, 0, 5, 5] },
        { id: 3, image_id: 1, category_id: 7, keypoints: [1, 2, 2] },
      ]),
      labelsRt,
    );
    expect(out.map((a) => a.type)).toEqual(['polygon', 'bounding_box', 'point']);
  });

  it('drops a score the server would refuse (outside 0 to 1), keeping the shape', () => {
    const out = cocoToAnnotations(
      file([{ id: 1, image_id: 1, category_id: 7, keypoints: [1, 2, 2], score: 1.5 }]),
      labelsRt,
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.confidence).toBeNull();
  });

  it('skips coordinates past what the server stores', () => {
    const out = cocoToAnnotations(
      file([
        { id: 1, image_id: 1, category_id: 7, segmentation: [[0, 0, 1e200, 0, 10, 10]] },
        { id: 2, image_id: 1, category_id: 7, keypoints: [-2e6, 2, 2] },
      ]),
      labelsRt,
    );
    expect(out).toHaveLength(0);
  });
});

describe('checkImport: what a save would refuse is left out', () => {
  const base = {
    labelId: 'l1',
    labelName: 'Suture',
    labelColor: '#f00',
    source: 'manual' as const,
    visible: true,
  };
  const shape = (id: string, frameNumber: number, points = 3) => ({
    ...base,
    id,
    frameNumber,
    type: 'polygon' as const,
    geometry: Array.from({ length: points }, (_, i) => [i, i] as [number, number]),
  });
  const video = { first: 0, last: 599, wholeVideo: true };

  it('keeps what a save takes', () => {
    const r = checkImport([shape('a', 0), shape('b', 599)], video);
    expect(r.ok.map((a) => a.id)).toEqual(['a', 'b']);
  });

  it('leaves out shapes past the end of the video and lists their frames', () => {
    const r = checkImport(
      [shape('a', 3), shape('b', 600), shape('c', 601), shape('d', 900)],
      video,
    );
    expect(r.ok.map((a) => a.id)).toEqual(['a']);
    expect(r.outOfWindow.map((a) => a.id)).toEqual(['b', 'c', 'd']);
    expect(leftOutReasons(r, video)).toEqual([
      '3 annotations are on frames past the end of the video (its last frame is 599): 600 to 601, 900.',
    ]);
  });

  it("leaves out what lies outside a frame-range sample's frames", () => {
    const window = { first: 100, last: 160, wholeVideo: false };
    const r = checkImport([shape('a', 99), shape('b', 120)], window);
    expect(r.ok.map((a) => a.id)).toEqual(['b']);
    expect(leftOutReasons(r, window)[0]).toBe(
      "1 annotation is on frames outside this sample's frames (100 to 160): 99.",
    );
  });

  it("leaves out what lies between a sample's clips, and a tag across two of them", () => {
    const window = {
      first: 100,
      last: 449,
      wholeVideo: false,
      clips: [
        [100, 199],
        [400, 449],
      ] as [number, number][],
    };
    const across = { ...shape('c', 150), type: 'tag' as const, frameStart: 150, frameEnd: 420 };
    const r = checkImport([shape('a', 150), shape('b', 300), across], window);
    expect(r.ok.map((a) => a.id)).toEqual(['a']);
    expect(r.outOfWindow.map((a) => a.id)).toEqual(['b', 'c']);
    expect(leftOutReasons(r, window)[0]).toBe(
      "2 annotations are on frames outside this sample's clips: 300, 420.",
    );
  });

  // A file from a full sample loaded into a 10 fps sample of a 30 fps video
  // (frames 0, 3, 6 ...): shapes on frames 10 and 20 could never be reached,
  // because stepping with D stops on 9.
  it('leaves out what lies on frames a sample at a reduced frame rate does not keep', () => {
    const window = {
      first: 0,
      last: 89,
      wholeVideo: true,
      kept: new Set(Array.from({ length: 30 }, (_, i) => i * 3)),
    };
    const span = { ...shape('t', 44), type: 'tag' as const, frameStart: 44, frameEnd: 48 };
    const r = checkImport([shape('a', 30), shape('b', 10), shape('c', 20), span], window);
    expect(r.ok.map((a) => a.id)).toEqual(['a']);
    expect(r.outOfWindow.map((a) => a.id)).toEqual(['b', 'c', 't']);
    expect(leftOutReasons(r, window)[0]).toBe(
      '3 annotations are on frames this sample leaves out at its reduced frame rate: 10, 20, 44.',
    );
  });

  // A span may start on a kept frame and end between kept frames (a Smoke span
  // from 42 to 50 on a 10 fps sample). The server stores it and the editor
  // shows it, because the server checks only the annotation's own frame.
  it('accepts a span on a kept frame that ends between kept frames, as the server does', () => {
    const window = {
      first: 0,
      last: 89,
      wholeVideo: true,
      kept: new Set(Array.from({ length: 30 }, (_, i) => i * 3)),
    };
    const span = { ...shape('t', 42), type: 'tag' as const, frameStart: 42, frameEnd: 50 };
    const r = checkImport([span], window);
    expect(r.ok.map((a) => a.id)).toEqual(['t']);
    expect(r.outOfWindow).toEqual([]);
  });

  it('checks a tag over a span by both its ends', () => {
    const tag = {
      ...base,
      id: 't',
      frameNumber: 590,
      frameStart: 590,
      frameEnd: 700,
      type: 'tag' as const,
      geometry: [],
    };
    const r = checkImport([tag], video);
    expect(r.outOfWindow).toHaveLength(1);
    expect(leftOutReasons(r, video)[0]).toMatch(/: 700\.$/);
  });

  it('leaves out a shape with more points than a save takes', () => {
    const r = checkImport(
      [shape('big', 1, MAX_POINTS_PER_ANNOTATION + 1), shape('ok', 1, MAX_POINTS_PER_ANNOTATION)],
      video,
    );
    expect(r.ok.map((a) => a.id)).toEqual(['ok']);
    expect(leftOutReasons(r, video)).toEqual([
      '1 shape has more than 6,000 points, the most one shape may have.',
    ]);
  });

  it('leaves out text longer than a save takes and lists its frames', () => {
    const text = (id: string, frame: number, words: string) => ({
      ...shape(id, frame),
      type: 'text' as const,
      geometry: [],
      text: words,
    });
    const r = checkImport(
      [
        text('long', 4, 'x'.repeat(4001)),
        { ...shape('words', 9), text: 'y'.repeat(4001) },
        // Counted by character, as the server counts: an emoji is one.
        text('ok', 5, '\u{1F600}'.repeat(4000)),
      ],
      video,
    );
    expect(r.ok.map((a) => a.id)).toEqual(['ok']);
    expect(r.tooLongText.map((a) => a.id)).toEqual(['long', 'words']);
    expect(leftOutReasons(r, video)).toEqual([
      '2 annotations have text longer than 4,000 characters, the most one may have: on frames 4, 9.',
    ]);
  });

  it('does not check frames while the length of the video is unknown', () => {
    expect(checkImport([shape('a', 10_000)], null).ok).toHaveLength(1);
  });
});

// Loading a COCO file made for another scan without a warning would put its
// outlines in the wrong place, possibly off the picture.
describe('otherSource: a file made for another video or scan', () => {
  const here = { datasetId: 'ds-phantom', width: 720, height: 720 };
  const file = (dataset: object | null, width = 870, height = 720) => ({
    ...(dataset ? { info: { dataset } } : {}),
    images: [{ id: 1, width, height, frame_number: 0 }],
    categories: [],
    annotations: [],
  });

  it('reports a different size when its pictures differ, with the dataset name', () => {
    expect(otherSource(file({ id: 'ds-example', name: 'Example CT' }), here)).toEqual({
      kind: 'size',
      name: 'Example CT',
    });
    // A file that names no dataset still has its picture sizes checked.
    expect(otherSource(file(null), here)).toEqual({ kind: 'size', name: null });
  });

  it('reports another dataset when only the dataset differs', () => {
    expect(otherSource(file({ id: 'ds-copy', name: 'Copy' }, 720, 720), here)).toEqual({
      kind: 'dataset',
      name: 'Copy',
    });
  });

  it('is accepted when it is from this dataset or gives nothing to check', () => {
    expect(otherSource(file({ id: 'ds-phantom' }), here)).toBeNull();
    expect(otherSource(file(null, 720, 720), here)).toBeNull();
    expect(otherSource({ images: [{ id: 1 }], categories: [] }, here)).toBeNull();
    // Up to 2 px of difference is allowed, because older exports rounded the
    // width differently.
    expect(otherSource(file({ id: 'ds-x' }, 722, 720), { ...here, datasetId: 'ds-x' })).toBeNull();
    expect(otherSource(file(null, 722, 720), here)).toBeNull();
    // When the open picture's size is not known yet, nothing is checked.
    expect(otherSource(file(null), null)).toBeNull();
  });
});

// Shapes are stored at 720 pixels high: a 1920×1080 video's at 1280×720.
describe('otherSource: a file at another size with the same proportions', () => {
  const here = {
    datasetId: 'ds-here',
    width: 1280,
    height: 720,
    native: { width: 1920, height: 1080 },
    mayScale: true,
  };
  const file = (sizes: [number, number][], dataset?: object) => ({
    ...(dataset ? { info: { dataset } } : {}),
    images: sizes.map(([width, height], i) => ({ id: i + 1, width, height, frame_number: i })),
    categories: [],
    annotations: [],
  });

  it('is scaled, at the video’s own size or at another', () => {
    expect(otherSource(file([[1920, 1080]]), here)).toEqual({
      kind: 'scaled',
      name: null,
      from: { width: 1920, height: 1080 },
      own: true,
      otherDataset: false,
    });
    // 854×480 is 16:9 within 1%.
    expect(otherSource(file([[854, 480]], { id: 'ds-b', name: 'B' }), here)).toEqual({
      kind: 'scaled',
      name: 'B',
      from: { width: 854, height: 480 },
      own: false,
      otherDataset: true,
    });
  });

  it("is scaled from this dataset's own file too", () => {
    expect(otherSource(file([[1920, 1080]], { id: 'ds-here' }), here)).toMatchObject({
      kind: 'scaled',
      own: true,
      otherDataset: false,
    });
  });

  it('is refused with other proportions, or with pictures of several sizes', () => {
    expect(otherSource(file([[1440, 1080]]), here)).toEqual({ kind: 'size', name: null });
    expect(
      otherSource(
        file([
          [1920, 1080],
          [3840, 2160],
        ]),
        here,
      ),
    ).toEqual({ kind: 'size', name: null });
  });

  it('is refused where scaling is not allowed (a CT scan)', () => {
    expect(otherSource(file([[1920, 1080]]), { ...here, mayScale: false })).toEqual({
      kind: 'size',
      name: null,
    });
  });
});

describe('scaleAnnotations', () => {
  it('multiplies x and y by the ratios of the sizes, and leaves tags as they are', () => {
    const shape = {
      id: 'a',
      type: 'polygon',
      geometry: [
        [3, 6],
        [30, 60],
      ],
    } as never;
    const tag = { id: 't', type: 'tag', geometry: [] } as never;
    const [s, t] = scaleAnnotations(
      [shape, tag],
      { width: 1920, height: 1080 },
      { width: 1280, height: 720 },
    );
    expect(s!.geometry).toEqual([
      [2, 4],
      [20, 40],
    ]);
    expect(t).toBe(tag);
  });

  it('gives back the stored coordinates after an export at another size and back', () => {
    const stored: [number, number][] = [
      [100.25, 33.5],
      [1279, 719],
      [0, 0],
    ];
    const ann = { id: 'a', type: 'polygon', geometry: stored } as never;
    const native = { width: 1918, height: 1080 };
    const space = { width: 1278, height: 720 };
    // The export rounds to 3 decimals.
    const [out] = scaleAnnotations([ann], space, native);
    const written = {
      ...out!,
      geometry: out!.geometry.map(([x, y]) => [
        Math.round(x * 1000) / 1000,
        Math.round(y * 1000) / 1000,
      ]),
    } as never;
    const [back] = scaleAnnotations([written], native, space);
    back!.geometry.forEach(([x, y], i) => {
      expect(Math.abs(x - stored[i]![0])).toBeLessThan(0.001);
      expect(Math.abs(y - stored[i]![1])).toBeLessThan(0.001);
    });
  });
});

describe("otherFrames: a file whose frame numbers are another video's", () => {
  afterEach(() => useWorkspaceKindStore.setState({ kind: null }));
  const here = { fps: 1, frameCount: 60 };
  const withVideo = (video: Record<string, unknown>) => ({ info: { video } });

  it('names both frame rates when they differ', () => {
    expect(otherFrames(withVideo({ fps: 25, frame_count: 60 }), here)).toBe(
      'This file is for a video at 25 fps, and this video is at 1 fps: its annotations would ' +
        'be on the wrong frames.',
    );
  });

  it('names both lengths when only the length differs', () => {
    expect(otherFrames(withVideo({ fps: 1, frame_count: 1500 }), here)).toBe(
      'This file is for a video of 1,500 frames, and this video has 60: its annotations would ' +
        'be on the wrong frames.',
    );
  });

  it('accepts a file of the same frame rate and length', () => {
    expect(otherFrames(withVideo({ fps: 1, frame_count: 60 }), here)).toBeNull();
  });

  // An older or hand-made file says neither; its frames are checked instead.
  it('accepts a file that gives neither, and checks nothing when the video is not known', () => {
    expect(otherFrames({ info: {} }, here)).toBeNull();
    expect(otherFrames({}, here)).toBeNull();
    const unknown = { fps: null, frameCount: null };
    expect(otherFrames(withVideo({ fps: 25, frame_count: 1500 }), unknown)).toBeNull();
  });

  it("compares a scan's slice count, in the editor's grid or the scan file's", () => {
    useWorkspaceKindStore.setState({ kind: 'ct' });
    const scans = { fps: null, frameCount: 120 };
    const editorGrid = { info: { scan: { coordinates: 'editor', slice_count: 300 } } };
    expect(otherFrames(editorGrid, scans)).toBe(
      'This file is for a scan of 300 slices, and this scan has 120: its annotations would be ' +
        'on the wrong slices.',
    );
    const fileGrid = {
      info: { scan: { coordinates: 'file', slice_count: 300, editor: { slices: 120 } } },
    };
    expect(otherFrames(fileGrid, scans)).toBeNull();
  });
});

describe('framesPastTheEnd', () => {
  const at = (frameNumber: number, span?: [number, number]) => ({
    id: `a${frameNumber}`,
    labelId: 'l1',
    labelName: 'Suture',
    labelColor: '#f00',
    source: 'manual' as const,
    visible: true,
    type: span ? ('tag' as const) : ('point' as const),
    geometry: span ? [] : ([[1, 1]] as [number, number][]),
    frameNumber,
    ...(span ? { frameStart: span[0], frameEnd: span[1] } : {}),
  });

  it('lists own frames and span ends from the frame count on', () => {
    const frames = framesPastTheEnd([at(3), at(59), at(60), at(10, [10, 75])], 60);
    expect(frames).toEqual([60, 75]);
    expect(pastTheEndReason(frames, 60)).toBe(
      'This file has annotations past the end of this video (its last frame is 59): on frames ' +
        '60, 75. Its frame numbers are not those of this video.',
    );
  });
});

describe('describeFrames', () => {
  it('joins runs and counts the rest past the limit', () => {
    expect(describeFrames([5, 3, 4, 10, 3])).toBe('3 to 5, 10');
    expect(describeFrames([1, 3, 5, 7, 9, 11, 13], 3)).toBe('1, 3, 5 and 4 more');
  });
});

describe('withFreshIdentities: adding beside existing annotations', () => {
  const a = (id: string, labelId: string, groupId: number | null, instanceId: number | null) =>
    ({
      id,
      labelId,
      labelName: labelId,
      labelColor: '#f00',
      frameNumber: 0,
      type: 'point',
      geometry: [[0, 0]],
      groupId,
      instanceId,
      source: 'manual',
      visible: true,
    }) as ReturnType<typeof cocoToAnnotations>[number];

  it("never shares a group or an instance with an existing object, and keeps the file's own sharing", () => {
    const existing = [a('e1', 'L1', 3, 1), a('e2', 'L1', 5, 2)];
    const out = withFreshIdentities(
      [a('i1', 'L1', 3, 1), a('i2', 'L1', 3, 1), a('i3', 'L2', 1, 1), a('i4', 'L1', null, null)],
      existing,
    );
    expect(out.map((x) => [x.groupId, x.instanceId])).toEqual([
      [6, 3],
      [6, 3],
      [7, 1],
      [null, null],
    ]);
  });
});

describe('notAlreadyHeld: what a file adds to the layer', () => {
  const tag = (id: string, over: Record<string, unknown> = {}) =>
    ({
      id,
      labelId: 'L1',
      labelName: 'L1',
      labelColor: '#f00',
      frameNumber: 4,
      type: 'tag',
      geometry: [],
      groupId: 1,
      instanceId: 1,
      source: 'manual',
      visible: true,
      ...over,
    }) as ReturnType<typeof cocoToAnnotations>[number];

  it('leaves out a tag or a text the layer has, whatever its group or instance', () => {
    const layer = [
      tag('e1', { frameStart: 4, frameEnd: 8 }),
      tag('e2', { type: 'text', text: 'left hand' }),
    ];
    const out = notAlreadyHeld(
      [
        tag('i1', { frameStart: 4, frameEnd: 8, groupId: 7, instanceId: 3 }),
        tag('i2', { type: 'text', text: 'left hand' }),
        tag('i3', { frameStart: 4, frameEnd: 9 }),
        tag('i4', { type: 'text', text: 'right hand' }),
        tag('i5', { labelId: 'L2', frameStart: 4, frameEnd: 8 }),
      ],
      layer,
    );
    expect(out.map((a) => a.id)).toEqual(['i3', 'i4', 'i5']);
  });

  it('keeps every shape, even one like a shape the layer has', () => {
    const box = tag('b', {
      type: 'bounding_box',
      geometry: [
        [0, 0],
        [5, 5],
      ],
    });
    expect(notAlreadyHeld([{ ...box, id: 'i1' }], [box]).map((a) => a.id)).toEqual(['i1']);
  });
});

describe('what one person may have on a sample', () => {
  it('is at most 200,000 annotations, shapes and tags alike', () => {
    const shape = { type: 'polygon' };
    const tag = { type: 'tag' };
    const copies = <T>(n: number, item: T): T[] => new Array<T>(n).fill(item);
    expect(saveLimitProblem(copies(50_000, shape))).toBeNull();
    expect(saveLimitProblem([...copies(150_000, shape), ...copies(50_000, tag)])).toBeNull();
    const over = saveLimitProblem(copies(200_001, tag));
    expect(over).toMatch(/200,001 annotations/);
    expect(over).toMatch(/one person may have on a sample/);
  });
});

// A CT sample's COCO file uses the uploaded scan file's grid, like its 3D mask
// (schema 2). The editor shows the slices head first. In this test the editor's
// view is mirrored in x, y and slice order, and its picture is twice the
// file's size.
describe("cocoToAnnotations: a CT file on the scan file's grid", () => {
  const scan = {
    coordinates: 'file',
    editor: {
      width: 200,
      height: 160,
      slices: 40,
      xy_from_file: [
        [-2, 0, 200],
        [0, -2, 160],
      ],
      frame_from_file: { times: -1, plus: 39 },
    },
  };
  const onGrid = (annotation: Record<string, unknown>, block: object = scan) => ({
    info: { schema: 'annotatehq-coco-2', scan: block },
    images: [{ id: 1, frame_number: 35, editor_slice: 5, width: 100, height: 80 }],
    categories: [{ id: 7, name: 'Suture' }],
    annotations: [{ image_id: 1, category_id: 7, ...annotation }],
  });

  it("puts a shape back on the editor's slice and picture", () => {
    const [a] = cocoToAnnotations(
      onGrid({ annotation_type: 'polygon', segmentation: [[10, 10, 20, 10, 20, 20]] }),
      labels,
    );
    expect(a!.frameNumber).toBe(4);
    expect(a!.geometry).toEqual([
      [180, 140],
      [160, 140],
      [160, 120],
    ]);
  });

  it('rebuilds a box from its top left corner when the grid is mirrored', () => {
    const [a] = cocoToAnnotations(
      onGrid({ annotation_type: 'bounding_box', bbox: [10, 10, 10, 5] }),
      labels,
    );
    expect(a!.geometry).toEqual([
      [160, 130],
      [180, 130],
      [180, 140],
      [160, 140],
    ]);
  });

  it("puts a slice mark's range on the editor's slices", () => {
    const [a] = cocoToAnnotations(
      onGrid({ annotation_type: 'tag', frame_start: 30, frame_end: 35 }),
      labels,
    );
    expect(a).toMatchObject({ frameNumber: 4, frameStart: 4, frameEnd: 9 });
  });

  it('reads the slice from editor_slice when the file gives no frame number', () => {
    const data = onGrid({ annotation_type: 'point', keypoints: [10, 10, 2] });
    delete (data.images[0] as { frame_number?: number }).frame_number;
    const [a] = cocoToAnnotations(data, labels);
    expect(a).toMatchObject({ frameNumber: 4, geometry: [[180, 140]] });
  });

  it('loads nothing when the file gives no conversion to the editor grid', () => {
    const block = { coordinates: 'file', editor: { width: 200, height: 160 } };
    const data = onGrid({ annotation_type: 'point', keypoints: [10, 10, 2] }, block);
    expect(cocoToAnnotations(data, labels)).toEqual([]);
  });

  it("compares the editor's picture, not the file's, with the scan open", () => {
    const data = { ...onGrid({}), info: { scan, dataset: { id: 'ds-other', name: 'Other' } } };
    expect(otherSource(data, { datasetId: 'ds-here', width: 200, height: 160 })).toEqual({
      kind: 'dataset',
      name: 'Other',
    });
    expect(otherSource(data, { datasetId: 'ds-here', width: 300, height: 160 })).toEqual({
      kind: 'size',
      name: 'Other',
    });
  });
});
