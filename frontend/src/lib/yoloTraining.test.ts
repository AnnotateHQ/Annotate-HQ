import { describe, it, expect } from 'vitest';
import type { DetectorJob } from '../api/ai';
import type { SampleFrames } from './finetuneCapture';
import type { Point } from './geometry';
import {
  YOLO_MAX_FRAMES,
  capYoloFrames,
  foldYoloVideos,
  frameTotal,
  mergeLabelSamples,
  mergePeople,
  namesInWords,
  thinPoints,
  yoloJobLine,
  yoloObjects,
  yoloScoreShort,
  yoloScoreWords,
  yoloSizesFor,
  labelsNeverShown,
  neverShownWords,
  type YoloVideo,
} from './yoloTraining';

const tri = (x: number): Point[] => [
  [x, 0],
  [x + 10, 0],
  [x + 10, 10],
];

/** One label's examples on a sample: object keys per frame. */
function sample(
  id: string,
  datasetId: string,
  frames: Record<number, string[]>,
  extra: Partial<SampleFrames> = {},
): SampleFrames {
  const framesByNumber: SampleFrames['framesByNumber'] = new Map();
  let exampleCount = 0;
  for (const [f, keys] of Object.entries(frames)) {
    framesByNumber.set(Number(f), new Map(keys.map((k, i) => [`${id}/${k}`, [tri(i * 20)]])));
    exampleCount += keys.length;
  }
  return {
    sampleId: id,
    sampleName: `Sample ${id}`,
    datasetId,
    datasetName: `Video ${datasetId}`,
    fps: 30,
    framesByNumber,
    exampleCount,
    sourceTag: 'final set',
    provenance: 'final set',
    note: null,
    pending: false,
    ...extra,
  };
}

/** A video with `n` frames, numbered 0, 10, 20... */
function video(datasetId: string, n: number): YoloVideo {
  const framesByNumber: YoloVideo['framesByNumber'] = new Map();
  for (let i = 0; i < n; i++) framesByNumber.set(i * 10, [{ cls: 0, polygons: [tri(0)] }]);
  return { datasetId, datasetName: datasetId, fps: 30, framesByNumber };
}

describe('merging the labels by sample and frame', () => {
  it("gives each frame every chosen label's objects, the class being the label's place", () => {
    const box = [sample('s1', 'd1', { 1: ['a'], 5: ['a', 'b'] })];
    const hand = [sample('s1', 'd1', { 5: ['h'], 9: ['h'] }), sample('s2', 'd2', { 3: ['h'] })];
    const merged = mergeLabelSamples([box, hand]);
    expect(merged.map((s) => s.sampleId)).toEqual(['s1', 's2']);
    const s1 = merged[0]!;
    expect([...s1.framesByNumber.keys()].sort((a, b) => a - b)).toEqual([1, 5, 9]);
    expect(s1.framesByNumber.get(5)!.map((o) => o.cls)).toEqual([0, 0, 1]);
    expect(s1.framesByNumber.get(9)!.map((o) => o.cls)).toEqual([1]);
    expect(merged[1]!.framesByNumber.get(3)!.map((o) => o.cls)).toEqual([1]);
  });

  it('says where the objects came from, and why a label gave nothing', () => {
    const box = [sample('s1', 'd1', { 1: ['a'] }, { sourceTag: 'final set' })];
    const hand = [
      sample(
        's1',
        'd1',
        {},
        { sourceTag: 'intersection', note: 'Its final set has no Hand shapes.' },
      ),
    ];
    const [s1] = mergeLabelSamples([box, hand]);
    // The label with nothing here does not add its layer to the tag.
    expect(s1!.sourceTag).toBe('final set');
    expect(s1!.note).toBe('Its final set has no Hand shapes.');
  });
});

describe('folding samples into videos', () => {
  it('captures a frame two samples of one video share once, with both their objects', () => {
    const s2 = sample('s2', 'd1', { 8: ['b'] });
    s2.framesByNumber.set(4, new Map([['s2/b', [tri(40)]]]));
    const merged = mergeLabelSamples([[sample('s1', 'd1', { 4: ['a'] }), s2]]);
    const videos = foldYoloVideos(merged);
    expect(videos).toHaveLength(1);
    expect(videos[0]!.framesByNumber.get(4)).toHaveLength(2);
    expect(frameTotal(videos)).toBe(2);
  });

  it('takes once an object copied into a sample of clips (same label, same outline)', () => {
    const merged = mergeLabelSamples([
      [sample('whole', 'd1', { 4: ['a'], 8: ['a'] }), sample('clips', 'd1', { 4: ['a'] })],
    ]);
    const videos = foldYoloVideos(merged);
    expect(videos[0]!.framesByNumber.get(4)).toEqual([{ cls: 0, polygons: [tri(0)] }]);
    expect(frameTotal(videos)).toBe(2);
  });
});

describe('the 600 frame cap', () => {
  it('leaves videos under it alone', () => {
    const videos = [video('a', 10), video('b', 20)];
    expect(capYoloFrames(videos)).toBe(videos);
  });

  it('keeps exactly the cap, an even share of each video, spread over its length', () => {
    const capped = capYoloFrames([video('a', 900), video('b', 300)]);
    expect(frameTotal(capped)).toBe(YOLO_MAX_FRAMES);
    expect(capped.map((v) => v.framesByNumber.size)).toEqual([450, 150]);
    const kept = [...capped[1]!.framesByNumber.keys()];
    // Every other frame of b: from its start to near its end.
    expect(kept[0]).toBe(0);
    expect(kept[1]).toBe(20);
    expect(kept[kept.length - 1]).toBe(2980);
  });

  it('never goes over the cap, however the shares round', () => {
    const videos = Array.from({ length: 7 }, (_, i) => video(`v${i}`, 101 + i * 13));
    expect(frameTotal(capYoloFrames(videos, 100))).toBe(100);
  });
});

describe('objects as the training takes them', () => {
  it("joins an object's polygons and scales them to the captured picture", () => {
    const objects = yoloObjects(
      [
        {
          cls: 2,
          polygons: [
            [
              [100, 50],
              [200, 50],
              [200, 150],
            ],
            [
              [301, 41],
              [333.33, 40],
              [320, 60],
            ],
          ],
        },
      ],
      0.5,
    );
    expect(objects).toEqual([
      {
        class: 2,
        points: [
          [50, 25],
          [100, 25],
          [100, 75],
          [150.5, 20.5],
          [166.7, 20],
          [160, 30],
        ],
      },
    ]);
  });

  it('leaves out an object with fewer than two points', () => {
    expect(yoloObjects([{ cls: 0, polygons: [] }], 1)).toEqual([]);
    expect(yoloObjects([{ cls: 0, polygons: [[[1, 1]]] }], 1)).toEqual([]);
  });

  it('thins an outline past the limit, keeping the points that make its box', () => {
    const points: [number, number][] = Array.from({ length: 10_000 }, (_, i) => [
      Math.cos(i) * 100,
      Math.sin(i) * 100,
    ]);
    const thin = thinPoints(points, 500);
    expect(thin.length).toBeLessThanOrEqual(500);
    const box = (ps: [number, number][]) => [
      Math.min(...ps.map((p) => p[0])),
      Math.max(...ps.map((p) => p[0])),
      Math.min(...ps.map((p) => p[1])),
      Math.max(...ps.map((p) => p[1])),
    ];
    expect(box(thin)).toEqual(box(points));
  });
});

describe('people across labels', () => {
  it('lists each person once, with their shapes added up', () => {
    expect(
      mergePeople([
        [
          { id: 'a', name: 'Ann', shapes: 3 },
          { id: 'b', name: 'Bob', shapes: 1 },
        ],
        [{ id: 'a', name: 'Ann', shapes: 4 }],
      ]),
    ).toEqual([
      { id: 'a', name: 'Ann', shapes: 7 },
      { id: 'b', name: 'Bob', shapes: 1 },
    ]);
  });
});

describe('names and words', () => {
  it('lists names in words', () => {
    expect(namesInWords(['Box'])).toBe('Box');
    expect(namesInWords(['Box', 'Hand'])).toBe('Box and Hand');
    expect(namesInWords(['Box', 'Hand', 'Tool'])).toBe('Box, Hand and Tool');
  });

  it("describes a model's scores on the frames kept aside in plain words", () => {
    const m = { map50: 0.912, map50_95: 0.634, precision: 0.88, recall: 0.925, val_frames: 12 };
    expect(yoloScoreWords(m)).toBe(
      'Tested on 12 frames kept aside. At confidence 0.5 it found 93% of the objects, and ' +
        '88% of its boxes were right. mAP50 0.91, mAP50-95 0.63 (1.00 is perfect).',
    );
    // Every box in the right place, none scoring 0.5: the text explains this
    // rather than giving only "it found 0% of the objects. mAP50 1.00".
    const low = { map50: 1, map50_95: 0.8, precision: null, recall: 0, val_frames: 2 };
    expect(yoloScoreWords(low)).toBe(
      'Tested on 2 frames kept aside. At confidence 0.5 it found none of the objects, as its ' +
        'boxes scored lower. Try a lower confidence in Detect. mAP50 1.00, mAP50-95 0.80 ' +
        '(1.00 is perfect).',
    );
    expect(yoloScoreShort(m)).toBe('mAP50 0.91 · mAP50-95 0.63 on 12 test frames');
    const none = { map50: null, precision: null, recall: null, val_frames: 0 };
    expect(yoloScoreWords(none)).toMatch(/Too few frames/);
    expect(yoloScoreShort(none)).toBe('no test scores');
  });

  // The dialog ticks the first label by default, so a ticked label nobody has
  // drawn must be named before a detector is trained to find it.
  it('names the ticked labels with nothing to learn from', () => {
    const s = (sampleId: string, exampleCount: number) =>
      ({ sampleId, exampleCount }) as unknown as SampleFrames;
    const perLabel = [[s('a', 0), s('b', 0)], [s('a', 3)], [s('b', 2)], undefined];
    const names = ['Other', 'Square', 'Tool', 'Hand'];
    // Hand is still loading, so it is not named yet.
    expect(labelsNeverShown(names, perLabel)).toEqual(['Other']);
    // Tool's shapes are in a sample not chosen.
    expect(labelsNeverShown(names, perLabel, new Set(['a']))).toEqual(['Other', 'Tool']);
    expect(labelsNeverShown(names, null)).toEqual([]);
    expect(neverShownWords(['Other'])).toBe(
      'Other has no shapes here, so the detector cannot learn to find it. Untick it, or draw some first.',
    );
    expect(neverShownWords(['Other', 'Tool'])).toMatch(/^Other and Tool have no shapes here/);
  });

  it('says where a run is: epoch, loss and the mAP once there are any', () => {
    const job: DetectorJob = {
      job_id: 'j',
      model_id: 'm',
      kind: 'detector',
      status: 'training',
      progress: 0.1,
      epoch: 3,
      epochs: 100,
      loss: 2.31456,
    };
    expect(yoloJobLine(job)).toBe('epoch 3 of up to 100 · loss 2.315');
    expect(yoloJobLine({ ...job, map50: 0.5, map50_95: 0.25 })).toBe(
      'epoch 3 of up to 100 · loss 2.315 · mAP50 0.50 · mAP50-95 0.25',
    );
  });
});

describe('sizes', () => {
  it('offers every size with a GPU, only tiny and small without', () => {
    expect(yoloSizesFor(false).map((s) => s.value)).toEqual(['tiny', 's', 'm', 'l', 'x']);
    expect(yoloSizesFor(true).map((s) => s.value)).toEqual(['tiny', 's']);
  });
});
