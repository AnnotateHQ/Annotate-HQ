import { describe, expect, it } from 'vitest';
import {
  clipHolding,
  clipNumber,
  clipsSummary,
  framesInClips,
  joinClips,
  keptToClipOf,
  snapToClip,
  stepInClips,
  type Clip,
} from './sampleClips';

const CLIPS: Clip[] = [
  [100, 199],
  [400, 449],
  [700, 700],
];

describe('sampleClips', () => {
  it('finds the clip that contains a frame', () => {
    expect(clipHolding(CLIPS, 100)).toEqual([100, 199]);
    expect(clipHolding(CLIPS, 449)).toEqual([400, 449]);
    expect(clipHolding(CLIPS, 700)).toEqual([700, 700]);
    for (const frame of [0, 99, 200, 399, 450, 699, 701]) {
      expect(clipHolding(CLIPS, frame)).toBeNull();
    }
  });

  it('numbers the clips from 1', () => {
    expect(clipNumber(CLIPS, 150)).toBe(1);
    expect(clipNumber(CLIPS, 300)).toBe(2);
    expect(clipNumber(CLIPS, 700)).toBe(3);
    expect(clipNumber(CLIPS, 900)).toBe(3);
  });

  it('summarises the number of clips and frames', () => {
    expect(framesInClips(CLIPS)).toBe(151);
    expect(clipsSummary(CLIPS)).toBe('3 clips, 151 frames');
    expect(clipsSummary([[5, 5]])).toBe('1 clip, 1 frame');
    expect(clipsSummary(CLIPS, true)).toBe('3 slice ranges, 151 slices');
    expect(clipsSummary([[5, 5]], true)).toBe('1 slice range, 1 slice');
  });

  it('goes through a gap in the direction of travel', () => {
    expect(snapToClip(CLIPS, 150, 149)).toBe(150);
    expect(snapToClip(CLIPS, 200, 199)).toBe(400);
    expect(snapToClip(CLIPS, 399, 400)).toBe(199);
    expect(snapToClip(CLIPS, 300, 300)).toBe(400);
    expect(snapToClip(CLIPS, 50, 100)).toBe(100);
    expect(snapToClip(CLIPS, 900, 700)).toBe(700);
  });

  it('lays the clips side by side', () => {
    const joined = joinClips(CLIPS);
    expect(joined.frames).toBe(151);
    expect(joined.cellOf(100)).toBe(0);
    expect(joined.cellOf(199)).toBe(99);
    expect(joined.cellOf(400)).toBe(100);
    expect(joined.cellOf(700)).toBe(150);
    for (let cell = 0; cell < joined.frames; cell++) {
      expect(joined.cellOf(joined.frameOf(cell))).toBe(cell);
    }
  });

  it('gives the frames between two clips the cell of the frame after them', () => {
    const joined = joinClips(CLIPS);
    expect(joined.cellOf(200)).toBe(100);
    expect(joined.cellOf(500)).toBe(150);
    expect(joined.cellOf(701)).toBe(151);
  });

  it('keeps a frame to the clip of another', () => {
    expect(keptToClipOf(CLIPS, 150, 420)).toBe(199);
    expect(keptToClipOf(CLIPS, 420, 150)).toBe(400);
    expect(keptToClipOf(CLIPS, 150, 160)).toBe(160);
  });

  it('steps from clip to clip and stops at the ends', () => {
    expect(stepInClips(CLIPS, 198, 1)).toBe(199);
    expect(stepInClips(CLIPS, 199, 1)).toBe(400);
    expect(stepInClips(CLIPS, 400, -1)).toBe(199);
    expect(stepInClips(CLIPS, 195, 10)).toBe(405);
    expect(stepInClips(CLIPS, 700, 1)).toBe(700);
    expect(stepInClips(CLIPS, 100, -1)).toBe(100);
  });
});
