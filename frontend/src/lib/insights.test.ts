import { describe, expect, it } from 'vitest';
import type { Insights } from '../api/insights';
import {
  commonTexts,
  durations,
  eventsCsv,
  findTexts,
  formatDuration,
  formatSeconds,
  formatShare,
  framesCovered,
  sampleFrames,
  sampleKindText,
  textLabelStats,
  textsCsv,
  togetherShare,
  median,
  presenceCsv,
  presenceShare,
  rampColor,
  toCsv,
  transitions,
} from './insights';

const sample = (id: string, events: [string, number, number][], fps = 25) => ({
  sample_id: id,
  sample_name: `Sample ${id}`,
  dataset_id: `d${id}`,
  dataset_name: `Video ${id}`,
  fps,
  start: 0,
  end: 9999,
  kind: 'full_video',
  clips: null as [number, number][] | null,
  kept_frames: null as number | null,
  kept_fps: null as number | null,
  layer: 'final' as const,
  events: events.map(([label_id, start, end]) => ({ label_id, start, end })),
  shape_frames: 0,
  objects: 0,
  object_stretches: [] as { label_id: string; start: number; end: number }[],
  texts: [] as { label_id: string; start: number; end: number; text: string }[],
});

const data: Insights = {
  event_labels: [
    { id: 'prep', name: 'Preparation', color: '#f00' },
    { id: 'clip', name: 'Clipping', color: '#0f0' },
    { id: 'never', name: 'Never used', color: '#00f' },
  ],
  shape_labels: [
    { id: 'clipper', name: 'Clipper', color: '#ff0' },
    { id: 'hook', name: 'Hook', color: '#0ff' },
  ],
  text_labels: [{ id: 'free', name: 'Free text', color: '#888', free_text: true }],
  samples: [
    // 0 to 249 is 250 frames: 10 s at 25 fps.
    sample('1', [
      ['prep', 0, 249],
      ['clip', 250, 749],
    ]),
    sample('2', [
      ['prep', 0, 499],
      ['clip', 500, 999],
      ['prep', 1000, 1249],
    ]),
  ],
  presence: {
    clip: { frames: 40, by_label: { clipper: 30 } },
    prep: { frames: 0, by_label: {} },
  },
  shapes: {},
  image: { width: 1280, height: 720 },
  scan: null,
  texts_cut: false,
  notes: [],
};

describe('insights', () => {
  it('gives each event its lengths, median and range, leaving out events never used', () => {
    const [prep, clip, ...rest] = durations(data);
    expect(rest).toEqual([]);
    expect(prep!.label.name).toBe('Preparation');
    expect(prep!.occurrences.map((o) => o.seconds)).toEqual([10, 20, 10]);
    expect([prep!.median, prep!.min, prep!.max, prep!.samples]).toEqual([10, 10, 20, 2]);
    expect(clip!.occurrences.map((o) => o.seconds)).toEqual([20, 20]);
  });

  it('counts which event follows which, in order of start', () => {
    expect(transitions(data)).toEqual({ prep: { clip: 2 }, clip: { prep: 1 } });
    // The same event twice in a row is not a change.
    expect(
      transitions({
        ...data,
        samples: [
          sample('3', [
            ['clip', 500, 600],
            ['prep', 0, 99],
            ['prep', 100, 199],
          ]),
        ],
      }),
    ).toEqual({ prep: { clip: 1 } });
  });

  it("gives the share of an event's frames with shapes on which an object appears", () => {
    expect(presenceShare(data, 'clip', 'clipper')).toBe(0.75);
    expect(presenceShare(data, 'clip', 'hook')).toBe(0);
    // No frames with shapes in Preparation: nothing to measure.
    expect(presenceShare(data, 'prep', 'clipper')).toBeNull();
  });

  it('tells short events apart on the durations chart', () => {
    // One frame at 30 fps, and the marks of a scale up to 0.4 s.
    expect(formatDuration(1 / 30)).toBe('0.03 s');
    expect(formatDuration(0.1)).toBe('0.1 s');
    expect(formatDuration(0.3)).toBe('0.3 s');
    expect(formatDuration(3.25)).toBe('3.3 s');
    expect(formatDuration(0)).toBe('0 s');
    expect(formatDuration(45)).toBe('45 s');
    expect(formatDuration(252)).toBe('4 min 12 s');
  });

  it('writes times and CSV as people and scripts read them', () => {
    expect(formatSeconds(45)).toBe('45 s');
    expect(formatSeconds(0.32)).toBe('under 1 s');
    expect(formatSeconds(0)).toBe('0 s');
    expect(formatSeconds(252)).toBe('4 min 12 s');
    expect(formatSeconds(240)).toBe('4 min');
    expect(formatSeconds(3900)).toBe('1 h 05 min');
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 2, 3])).toBe(2.5);
    expect(toCsv([['a, b', 'say "hi"', 3]])).toBe('"a, b","say ""hi""",3\n');
    // A spreadsheet evaluates nothing it reads, a line break stays inside its
    // cell, and a negative number stays a number.
    expect(toCsv([['=1+1', '@SUM(A1)', ' -2+3', 'Bob;=2+3', 'a\r=1', -4]])).toBe(
      `'=1+1,'@SUM(A1),' -2+3,Bob;'=2+3,"a\r=1",-4\n`,
    );
    expect(toCsv([['Smith; Jones']])).toBe('Smith; Jones\n');
    const events = eventsCsv(data).split('\n');
    expect(events[0]).toBe('video,sample,event,first_frame,last_frame,seconds,layer');
    expect(events[1]).toBe('Video 1,Sample 1,Preparation,0,249,10.00,final');
    expect(presenceCsv(data).split('\n')[2]).toBe('Clipping,40,0.7500,0.0000');
    // On a CT scan: slices from 1, as the page shows them, and their number.
    const marks = eventsCsv(data, true).split('\n');
    expect(marks[0]).toBe('scan,sample,slice_mark,first_slice,last_slice,slices,layer');
    expect(marks[1]).toBe('Video 1,Sample 1,Preparation,1,250,250,final');
    expect(presenceCsv(data, true).split('\n')[0]).toMatch(/^slice_mark,slices_with_shapes,/);
  });

  it('gives the share of frames on which two objects are drawn together', () => {
    const st = (frames: number, together: Record<string, number>) => ({
      objects: frames,
      frames,
      samples: 1,
      most_on_a_frame: 1,
      small: 0,
      with_area: 0,
      sizes: null,
      grid: null,
      side: null,
      together,
    });
    const d = { ...data, shapes: { clipper: st(40, { hook: 10 }), hook: st(10, { clipper: 10 }) } };
    expect(togetherShare(d, 'clipper', 'hook')).toBe(0.25);
    expect(togetherShare(d, 'hook', 'clipper')).toBe(1);
    expect(togetherShare(d, 'nothing', 'hook')).toBeNull();
    expect([formatShare(0.25), formatShare(0.015), formatShare(0.0004), formatShare(0)]).toEqual([
      '25%',
      '1.5%',
      '0.04%',
      '0%',
    ]);
    // 1 frame in 1,270 is not none, and 1,269 in 1,270 is not all.
    expect([formatShare(1 / 1270), formatShare(1269 / 1270), formatShare(1)]).toEqual([
      '0.08%',
      '99.9%',
      '100%',
    ]);
    expect([formatShare(843 / 844), formatShare(0.9925)]).toEqual(['99.9%', '99.3%']);
  });

  it('counts, finds and lists the texts', () => {
    const d = {
      ...data,
      samples: [
        {
          ...sample('1', []),
          texts: [
            { label_id: 'free', start: 0, end: 249, text: 'Heavy bleeding' },
            { label_id: 'free', start: 200, end: 499, text: 'heavy  BLEEDING ' },
            { label_id: 'free', start: 600, end: 600, text: 'Clip, left side' },
            { label_id: 'free', start: 700, end: 700, text: '' },
          ],
        },
      ],
    };
    // 0 to 499 and 600 and 700: 502 frames at 25 fps, overlaps counted once.
    expect(framesCovered(d.samples[0]!.texts)).toBe(502);
    const [free] = textLabelStats(d);
    expect([free!.texts, free!.samples, free!.seconds]).toEqual([4, 1, 20.08]);
    expect(findTexts(d, 'BLEED heavy').map((h) => h.text.start)).toEqual([0, 200]);
    // An empty search lists the texts with words only.
    expect(findTexts(d, '')).toHaveLength(3);
    expect(commonTexts(d)).toEqual([
      { text: 'Heavy bleeding', count: 2 },
      { text: 'Clip, left side', count: 1 },
    ]);
    expect(textsCsv(d).split('\n')[3]).toBe(
      'Video 1,Sample 1,Free text,600,600,"Clip, left side",final',
    );
  });

  it('names each kind of sample as the dataset page does, and counts the frames it covers', () => {
    const s = sample('1', []);
    expect(sampleKindText(s, false)).toBe('Full video');
    expect(sampleKindText(s, true)).toBe('Whole scan');
    const clips = {
      ...s,
      kind: 'clips',
      clips: [
        [0, 99],
        [500, 549],
      ] as [number, number][],
    };
    expect(sampleKindText(clips, false)).toBe('2 clips, 150 frames');
    expect(sampleKindText(clips, true)).toBe('2 slice ranges, 150 slices');
    // A sample of clips covers its clips' frames only, not the gaps between them.
    expect(sampleFrames(clips)).toBe(150);
    expect(sampleFrames(s)).toBe(10000);
    expect(sampleKindText({ ...s, kind: 'keyframes', kept_frames: 40, kept_fps: 1 }, false)).toBe(
      'Sampled, 1 fps',
    );
    expect(sampleKindText({ ...s, kind: 'keyframes', kept_frames: 40 }, true)).toBe(
      'Sampled, 40 slices',
    );
    // Clips of a 1 fps sample: its clips, then its rate; it covers its clips' frames.
    const slowClips = { ...clips, kind: 'reduced_fps', kept_frames: 6, kept_fps: 1 };
    expect(sampleKindText(slowClips, false)).toBe('2 clips, 150 frames · Sampled, 1 fps');
    expect(sampleKindText({ ...clips, kind: 'keyframes', kept_frames: 3 }, true)).toBe(
      '2 slice ranges, 150 slices · Sampled, 3 slices',
    );
    expect(sampleFrames(slowClips)).toBe(150);
    expect(sampleKindText({ ...s, kind: 'frame_range', start: 100, end: 900 }, false)).toBe(
      'Frames 100 to 900',
    );
    expect(sampleKindText({ ...s, kind: 'frame_range', start: 0, end: 9 }, true)).toBe(
      'Slices 1 to 10',
    );
  });

  it('colours little light with dark ink, and much dark with white ink', () => {
    expect(rampColor(0)).toEqual({ fill: '#f1f6fd', ink: '#1e293b' });
    expect(rampColor(1)).toEqual({ fill: '#0d366b', ink: '#ffffff' });
  });
});
