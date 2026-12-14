import { describe, it, expect } from 'vitest';
import { vi } from 'vitest';
import type { Point } from './geometry';

vi.mock('../api/ai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/ai')>()),
  fetchTrainingExamples: vi.fn(),
}));
import { fetchTrainingExamples, type TrainingSampleExamples } from '../api/ai';
import {
  withOutlines,
  planTraining,
  selectEvalClip,
  toSampleFrames,
  unlockPlayback,
  type SampleFrames,
  type VideoFrames,
} from './finetuneCapture';

// Build a VideoFrames where `objectFrames` maps a group key to the frame numbers
// it appears on. Polygon contents are irrelevant to the selection logic.
function video(datasetId: string, objectFrames: Record<string, number[]>): VideoFrames {
  const framesByNumber: VideoFrames['framesByNumber'] = new Map();
  for (const [key, frames] of Object.entries(objectFrames)) {
    for (const f of frames) {
      const groups = framesByNumber.get(f) ?? new Map<string, Point[][]>();
      groups.set(key, [[[0, 0]]]); // dummy polygon
      framesByNumber.set(f, groups);
    }
  }
  return { datasetId, datasetName: datasetId, fps: 30, framesByNumber };
}

// Runs first: once a play succeeds, unlockPlayback does nothing for the rest
// of the page's life, here the rest of this file.
describe('unlockPlayback', () => {
  const videos = () => document.querySelectorAll('video');

  it('does nothing in a browser that cannot play the videos', () => {
    // jsdom plays nothing: canPlayType answers "".
    unlockPlayback();
    expect(videos()).toHaveLength(0);
  });

  it('plays the silent clip off-screen once per page, and again after a refused play', async () => {
    const proto = HTMLMediaElement.prototype;
    const spies = [
      vi.spyOn(proto, 'canPlayType').mockReturnValue('maybe'),
      vi.spyOn(proto, 'pause').mockImplementation(() => {}),
      vi.spyOn(proto, 'load').mockImplementation(() => {}),
    ];
    const play = vi
      .spyOn(proto, 'play')
      .mockRejectedValueOnce(new DOMException('Refused', 'NotAllowedError'))
      .mockResolvedValue(undefined);
    try {
      unlockPlayback();
      expect(videos()).toHaveLength(1);
      const clip = videos()[0]!;
      expect(clip.getAttribute('src')).toBe('/blank-clip.mp4');
      expect(clip.muted).toBe(true);
      expect(clip.style.left).toBe('-9999px');
      await vi.waitFor(() => expect(videos()).toHaveLength(0));
      // Refused: tried again at the next Start, and played.
      unlockPlayback();
      await vi.waitFor(() => expect(videos()).toHaveLength(0));
      expect(play).toHaveBeenCalledTimes(2);
      // Played once: not again.
      unlockPlayback();
      expect(videos()).toHaveLength(0);
      expect(play).toHaveBeenCalledTimes(2);
    } finally {
      for (const s of [...spies, play]) s.mockRestore();
    }
  });
});

describe('selectEvalClip', () => {
  it('returns null for a single video (nothing to set aside)', () => {
    expect(selectEvalClip([video('a', { g1: [1, 2, 3, 4] })])).toBeNull();
  });

  it('returns null when no object has enough frames', () => {
    // Both videos: primary object appears on only 2 frames (< min 3).
    const v = [video('a', { g1: [1, 2] }), video('b', { g1: [1, 2] })];
    expect(selectEvalClip(v)).toBeNull();
  });

  it('sets aside the smallest eligible video to keep the most training data', () => {
    const big = video('big', { g1: [1, 2, 3, 4, 5, 6, 7, 8] });
    const small = video('small', { g1: [1, 2, 3, 4] });
    const pick = selectEvalClip([big, small]);
    expect(pick).not.toBeNull();
    expect(pick!.evalIndex).toBe(1); // the smaller "small" video
    expect(pick!.clip.datasetId).toBe('small');
  });

  it('never sets aside a video with the same pictures as one trained on', () => {
    const caseA = video('case-a', { g1: [1, 2, 3, 4, 5, 6, 7, 8] });
    const caseB = video('case-b', { g1: [1, 2, 3, 4, 5, 6] });
    // Joined from clips of Case A: the smallest, but its pictures are Case A's.
    const joined = {
      ...video('joined', { g1: [1, 2, 3, 4] }),
      clipsFrom: [{ id: 'case-a', name: 'Case A' }],
    };
    expect(selectEvalClip([caseA, caseB, joined])!.clip.datasetId).toBe('case-b');
    expect(selectEvalClip([caseA, joined])).toBeNull();
    // Two videos joined from one not chosen hold the same pictures too.
    const other = {
      ...video('joined-2', { g1: [1, 2, 3] }),
      clipsFrom: [{ id: 'case-c', name: 'Case C' }],
    };
    const again = {
      ...video('joined-3', { g1: [1, 2, 3] }),
      clipsFrom: [{ id: 'case-c', name: 'Case C' }],
    };
    expect(selectEvalClip([caseB, other, again])!.clip.datasetId).toBe('case-b');
    expect(selectEvalClip([caseA, joined, other])!.clip.datasetId).toBe('joined-2');
  });

  it('clips to the most-present object, in frame order', () => {
    // 'b' is the smaller video, so it is set aside. Within it, g2 appears on
    // more frames than g1, so g2 is the primary object the clip is built from.
    const v = [
      video('a', { g1: [1, 2, 3, 4, 5, 6, 7, 8] }),
      video('b', { g1: [10], g2: [3, 1, 2, 4] }),
    ];
    const pick = selectEvalClip(v);
    expect(pick).not.toBeNull();
    expect(pick!.evalIndex).toBe(1);
    const frames = [...pick!.clip.framesByNumber.keys()];
    // only g2's frames, and each frame has exactly that one object.
    expect(frames.sort((x, y) => x - y)).toEqual([1, 2, 3, 4]);
    for (const groups of pick!.clip.framesByNumber.values()) {
      expect([...groups.keys()]).toEqual(['g2']);
    }
  });

  it('caps the clip length when the set-aside object has many frames', () => {
    // Both videos are eligible. The smaller one ('a', 30 frames) is set aside,
    // and its primary object exceeds the cap, so the clip is truncated to
    // EVAL_CLIP_MAX.
    const thirty = Array.from({ length: 30 }, (_, i) => i);
    const forty = Array.from({ length: 40 }, (_, i) => i);
    const pick = selectEvalClip([video('a', { g1: thirty }), video('b', { g1: forty })]);
    expect(pick).not.toBeNull();
    expect(pick!.evalIndex).toBe(0); // 'a' is smaller, so it is set aside
    expect(pick!.clip.framesByNumber.size).toBe(24); // capped, not 30
    // And it keeps the earliest frames in order (0..23).
    expect([...pick!.clip.framesByNumber.keys()].sort((x, y) => x - y)[0]).toBe(0);
  });
});

describe('planTraining', () => {
  const sample = (datasetId: string, objectFrames: Record<string, number[]>): SampleFrames => {
    const v = video(datasetId, objectFrames);
    let exampleCount = 0;
    for (const g of v.framesByNumber.values()) exampleCount += g.size;
    return {
      ...v,
      sampleId: `s-${datasetId}`,
      sampleName: datasetId,
      exampleCount,
      sourceTag: 'final set',
      provenance: 'final set',
      note: null,
      pending: false,
    };
  };
  const frames = (n: number) => Array.from({ length: n }, (_, i) => i * 10);

  it('trains on everything when there is one video', () => {
    const plan = planTraining([sample('a', { g1: frames(20) })]);
    expect(plan.heldOut).toBeNull();
    expect(plan.trainExamples).toBe(20);
    expect(plan.sentExamples).toBe(20);
  });

  it('keeps the smaller video aside, all of its examples out of training', () => {
    const plan = planTraining([sample('a', { g1: frames(20) }), sample('b', { g1: frames(12) })]);
    expect(plan.heldOut?.datasetName).toBe('b');
    expect(plan.heldOut?.examples).toBe(12);
    expect(plan.trainExamples).toBe(20);
    expect(plan.trainVideos.map((v) => v.datasetId)).toEqual(['a']);
    expect(plan.totalExamples).toBe(32);
  });

  it('keeps everything in when setting a video aside would leave too little to train on', () => {
    const plan = planTraining([sample('a', { g1: frames(1) }), sample('b', { g1: frames(12) })]);
    expect(plan.heldOut).toBeNull();
    expect(plan.trainExamples).toBe(13);
  });

  it('keeps a video aside only when the choice of frames leaves enough to train on', () => {
    // One in 20: video a keeps 1 example, too few to train on without b.
    const plan = planTraining(
      [sample('a', { g1: frames(20) }), sample('b', { g1: frames(12) })],
      undefined,
      { kind: 'step', n: 20 },
    );
    expect(plan.heldOut).toBeNull();
    expect(plan.trainExamples).toBe(2);
    expect(plan.trainVideos.map((v) => v.datasetId)).toEqual(['a', 'b']);
  });

  it('sends an even share past the cap', () => {
    const plan = planTraining([sample('a', { g1: frames(80) })], 50);
    expect(plan.sentExamples).toBe(50);
    expect(plan.keepRatio).toBeCloseTo(50 / 80);
  });
});

describe('toSampleFrames', () => {
  const answer = {
    sample_id: 's1',
    sample_name: 'Box A',
    dataset_id: 'd1',
    dataset_name: 'Boxes',
    fps: 25,
    source: 'rule' as const,
    layers: 3,
    rule: 'intersection' as const,
    examples: 3,
    note: null,
    frames: [
      {
        frame: 4,
        objects: [
          {
            key: 'k1',
            polygons: [
              [
                [0, 0],
                [10, 0],
                [10, 10],
              ],
            ] as [number, number][][],
          },
          // A degenerate outline is dropped, and so is an object left with no
          // outline.
          {
            key: 'k2',
            polygons: [
              [
                [0, 0],
                [1, 1],
              ],
            ] as [number, number][][],
          },
        ],
      },
      {
        frame: 9,
        objects: [
          {
            key: 'k1',
            polygons: [
              [
                [0, 0],
                [5, 0],
                [5, 5],
              ],
            ] as [number, number][][],
          },
        ],
      },
    ],
  };

  it('keeps one mask per object per frame, and records where they came from', () => {
    const s = toSampleFrames(answer);
    expect([...s.framesByNumber.keys()]).toEqual([4, 9]);
    expect([...s.framesByNumber.get(4)!.keys()]).toEqual(['s1/k1']);
    expect(s.exampleCount).toBe(2);
    expect(s.sourceTag).toBe('intersection of 3 layers');
    expect(s.fps).toBe(25);
  });

  it("names the person whose layer it is, and keeps 'your own' out of a model's record", () => {
    expect(toSampleFrames({ ...answer, source: 'person' }, 'Ann').sourceTag).toBe('Ann');
    const mine = toSampleFrames({ ...answer, source: 'mine' });
    expect(mine.sourceTag).toBe('your own');
    expect(mine.provenance).toBe('trainer’s own');
  });
});

describe('samples of one video', () => {
  // Two samples of the same video can cover the same frame, each with its own
  // object under the same key (group 1). Merged per video for the capture,
  // they must stay two training masks, not be fused into one.
  it('keep their objects apart when merged for the capture', () => {
    const one = (id: string, x: number) =>
      toSampleFrames({
        sample_id: id,
        sample_name: id,
        dataset_id: 'video',
        dataset_name: 'Video',
        fps: 30,
        source: 'final',
        layers: null,
        examples: 1,
        note: null,
        frames: [
          {
            frame: 7,
            objects: [
              {
                key: 'g:1',
                polygons: [
                  [
                    [x, 0],
                    [x + 9, 0],
                    [x + 9, 9],
                  ],
                ] as [number, number][][],
              },
            ],
          },
        ],
      });
    const plan = planTraining([one('s1', 0), one('s2', 50)]);
    expect(plan.videos).toHaveLength(1);
    expect(plan.totalExamples).toBe(2);
    expect(plan.videos[0]!.framesByNumber.get(7)!.size).toBe(2);
    // A sample of clips starts with copies of the annotations of the sample it
    // was made from: the same outline on the same frame is taken once.
    const copied = planTraining([one('s1', 0), one('s2', 0), one('s3', 50)]);
    expect(copied.totalExamples).toBe(2);
    expect([...copied.videos[0]!.framesByNumber.get(7)!.keys()]).toEqual(['s1/g:1', 's3/g:1']);
  });
});

describe('a list with outlines still to fetch', () => {
  const answer = (id: string, pending: boolean, frames: number[]): TrainingSampleExamples => ({
    sample_id: id,
    sample_name: id,
    dataset_id: `d-${id}`,
    dataset_name: id,
    fps: 30,
    source: 'rule' as const,
    layers: 2,
    rule: 'majority' as const,
    examples: frames.length,
    note: null,
    pending,
    frames: frames.map((f) => ({
      frame: f,
      objects: [
        {
          key: 'g:0:1|1:1',
          polygons: pending
            ? []
            : [
                [
                  [0, 0],
                  [9, 0],
                  [9, 9],
                ],
              ],
        },
      ],
    })),
  });

  it('keeps a pending sample’s objects by key, for the counts and the test clip', () => {
    const s = toSampleFrames(answer('a', true, [0, 5, 10]));
    expect(s.pending).toBe(true);
    expect(s.exampleCount).toBe(3);
    // One object over three frames, which is enough for a test clip.
    const other = toSampleFrames(answer('b', false, [0, 5, 10, 15]));
    expect(planTraining([s, other]).heldOut?.datasetName).toBe('a');
  });

  it('requests outlines for pending samples only, and drops one that gives none', async () => {
    const late = { ...answer('d', false, []), note: 'Not worked out in time.' };
    vi.mocked(fetchTrainingExamples).mockResolvedValueOnce({
      source: 'auto',
      people: [],
      samples: [answer('a', false, [0, 5]), late],
    });
    const listed = [
      toSampleFrames(answer('a', true, [0, 5])),
      toSampleFrames(answer('b', false, [1])),
      toSampleFrames(answer('c', true, [2])),
      toSampleFrames(answer('d', true, [3])),
    ];
    const { samples: filled, dropped } = await withOutlines(listed, {
      workspaceId: 'w',
      labelId: 'l',
      source: 'auto',
    });
    expect(vi.mocked(fetchTrainingExamples)).toHaveBeenCalledWith(
      expect.objectContaining({ sampleIds: ['a', 'c', 'd'], source: 'auto' }),
    );
    expect(filled.map((s) => s.sampleId)).toEqual(['a', 'b']);
    expect(filled[0]!.pending).toBe(false);
    expect([...filled[0]!.framesByNumber.get(0)!.values()][0]!.length).toBe(1);
    // Reported by name, with the server's reason when it gave one, rather
    // than silently left out.
    expect(dropped).toEqual([
      { sampleName: 'c', note: null },
      { sampleName: 'd', note: 'Not worked out in time.' },
    ]);
  });

  it('asks nothing when nothing is pending', async () => {
    vi.mocked(fetchTrainingExamples).mockClear();
    const listed = [toSampleFrames(answer('b', false, [1]))];
    const got = await withOutlines(listed, { workspaceId: 'w', labelId: 'l', source: 'all' });
    expect(got.samples).toBe(listed);
    expect(got.dropped).toEqual([]);
    expect(vi.mocked(fetchTrainingExamples)).not.toHaveBeenCalled();
  });

  it('asks in batches that stay short enough for the web server', async () => {
    vi.mocked(fetchTrainingExamples).mockReset();
    vi.mocked(fetchTrainingExamples).mockImplementation(async (p) => ({
      source: 'auto',
      people: [],
      samples: (p.sampleIds ?? []).map((id) => answer(id, false, [0])),
    }));
    const listed = Array.from({ length: 250 }, (_, i) =>
      toSampleFrames(answer(`s${i}`, true, [0])),
    );
    const { samples: filled } = await withOutlines(listed, {
      workspaceId: 'w',
      labelId: 'l',
      source: 'auto',
    });
    const asked = vi.mocked(fetchTrainingExamples).mock.calls.map((c) => c[0].sampleIds!.length);
    expect(asked).toEqual([100, 100, 50]);
    expect(filled).toHaveLength(250);
    expect(filled.every((s) => !s.pending)).toBe(true);
  });
});
