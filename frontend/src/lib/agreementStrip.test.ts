import { describe, it, expect } from 'vitest';
import {
  agreementStrip,
  agreementStripOfClips,
  stripPosition,
  agreementBand,
  inRanges,
  shapeStretch,
} from './agreementStrip';
import { joinClips } from './sampleClips';

describe('agreementStripOfClips', () => {
  it('lays the clips side by side, and each bar maps back to a frame of one clip', () => {
    const joined = joinClips([
      [100, 149],
      [5000, 5049],
    ]);
    const bins = agreementStripOfClips({ '120': 0.8, '5010': 0.2 }, [], joined, 100, 5049, 100);
    expect(bins).toHaveLength(100);
    expect(bins[20]).toMatchObject({ first: 120, worst: 0.8 });
    expect(bins[60]).toMatchObject({ first: 5010, worst: 0.2 });
    expect(bins.filter((b) => b.scored).length).toBe(2);
  });

  it('spans only the stretch with shapes, across the clips, with the lone frames', () => {
    const joined = joinClips([
      [100, 149],
      [5000, 5049],
    ]);
    // Shapes from frame 140 (clip 1) to 5009 (clip 2): cells 40 to 59.
    const bins = agreementStripOfClips({ '140': 0.9 }, [[5005, 5009]], joined, 140, 5009, 120);
    expect(bins).toHaveLength(20);
    expect(bins[0]).toMatchObject({ first: 140, worst: 0.9, scored: 1 });
    expect(bins[9]).toMatchObject({ first: 149, last: 149 });
    expect(bins[10]).toMatchObject({ first: 5000, last: 5000 });
    expect(bins[19]).toMatchObject({ first: 5009, alone: 1, worst: null });
    expect(bins.reduce((n, b) => n + b.alone, 0)).toBe(5);
  });
});

describe('shapeStretch', () => {
  it('runs from the first frame anyone drew a shape on to the last', () => {
    expect(
      shapeStretch({ '37500': 0.9, '40000': 0.5 }, [
        [36000, 36000],
        [44250, 46500],
      ]),
    ).toEqual([36000, 46500]);
  });

  it('counts frames drawn by one annotator only, even with nothing compared', () => {
    expect(shapeStretch({}, [[5, 9]])).toEqual([5, 9]);
  });

  it('is null without shapes', () => {
    expect(shapeStretch({}, [])).toBeNull();
  });
});

describe('inRanges', () => {
  const ranges: [number, number][] = [
    [2, 4],
    [10, 10],
    [20, 30],
  ];
  it('finds a frame in any of the sorted ranges, first and last included', () => {
    for (const frame of [2, 3, 4, 10, 20, 25, 30]) expect(inRanges(ranges, frame)).toBe(true);
  });
  it('and nothing between or around them', () => {
    for (const frame of [0, 1, 5, 9, 11, 19, 31]) expect(inRanges(ranges, frame)).toBe(false);
    expect(inRanges([], 3)).toBe(false);
  });
});

describe('agreementStrip', () => {
  it('covers the whole stretch, not only the first hundred scored frames', () => {
    const perFrame: Record<string, number> = {};
    for (let f = 0; f < 1000; f++) perFrame[String(f)] = 0.9;
    perFrame['950'] = 0.1;
    const bins = agreementStrip(perFrame, [], 0, 999, 100);
    expect(bins).toHaveLength(100);
    expect(bins[0]).toMatchObject({ first: 0, last: 9 });
    expect(bins[99]).toMatchObject({ first: 990, last: 999 });
    // The one bad frame near the end shows, as the lowest of its stretch.
    expect(bins[95]?.worst).toBe(0.1);
    expect(bins[0]?.worst).toBe(0.9);
  });

  it('leaves stretches where nobody was compared empty', () => {
    const bins = agreementStrip({ '2': 0.5 }, [], 0, 9, 10);
    expect(bins[2]).toMatchObject({ worst: 0.5, scored: 1, alone: 0 });
    expect(bins[3]).toMatchObject({ worst: null, scored: 0, alone: 0 });
  });

  it('counts frames drawn by one annotator only apart, with no score', () => {
    // Frames 3 to 5 and 8 drawn by one annotator; frame 2 compared.
    const bins = agreementStrip(
      { '2': 0.5 },
      [
        [3, 5],
        [8, 8],
      ],
      0,
      9,
      10,
    );
    expect(bins.map((b) => b.alone)).toEqual([0, 0, 0, 1, 1, 1, 0, 0, 1, 0]);
    expect(bins[3]).toMatchObject({ worst: null, scored: 0 });
    expect(bins[2]).toMatchObject({ worst: 0.5, alone: 0 });
  });

  it('spreads a long lone range over the bars it crosses, frame for frame', () => {
    // 100 frames in 10 bars; frames 15 to 44 drawn by one annotator only.
    const bins = agreementStrip({}, [[15, 44]], 0, 99, 10);
    expect(bins.map((b) => b.alone)).toEqual([0, 5, 10, 10, 5, 0, 0, 0, 0, 0]);
    // A range reaching outside the strip counts only its part inside.
    const cut = agreementStrip({}, [[-5, 3]], 0, 9, 10);
    expect(cut.reduce((n, b) => n + b.alone, 0)).toBe(4);
  });

  it('makes one bin per frame on a short stretch and ignores frames outside it', () => {
    const bins = agreementStrip({ '5': 1, '50': 0 }, [], 4, 6, 120);
    expect(bins).toHaveLength(3);
    expect(bins[1]).toMatchObject({ first: 5, last: 5, worst: 1 });
  });

  it('puts every frame in the bar whose range contains it, when bars are uneven', () => {
    // 10 frames in 3 bars: 0-2, 3-5, 6-9.
    const perFrame: Record<string, number> = {};
    for (let f = 0; f < 10; f++) perFrame[String(f)] = f / 10;
    const bins = agreementStrip(perFrame, [], 0, 9, 3);
    expect(bins.map((b) => [b.first, b.last, b.scored])).toEqual([
      [0, 2, 3],
      [3, 5, 3],
      [6, 9, 4],
    ]);
    // 1000 frames in 120 bars: each bar counts exactly the frames it spans.
    const many: Record<string, number> = {};
    for (let f = 0; f < 1000; f++) many[String(f)] = 1;
    for (const bin of agreementStrip(many, [], 0, 999, 120)) {
      expect(bin.scored).toBe(bin.last - bin.first + 1);
    }
    // The same for frames drawn by one annotator only.
    for (const bin of agreementStrip({}, [[0, 999]], 0, 999, 120)) {
      expect(bin.alone).toBe(bin.last - bin.first + 1);
    }
  });

  it('places the playhead along the strip', () => {
    expect(stripPosition(0, 0, 99)).toBeCloseTo(0.5);
    expect(stripPosition(50, 0, 99)).toBeCloseTo(50.5);
    expect(stripPosition(500, 0, 99)).toBeCloseTo(99.5);
  });

  it('bands scores the way the panel colours them', () => {
    expect(agreementBand(0.8)).toBe('good');
    expect(agreementBand(0.6)).toBe('fair');
    expect(agreementBand(0.2)).toBe('poor');
  });
});
