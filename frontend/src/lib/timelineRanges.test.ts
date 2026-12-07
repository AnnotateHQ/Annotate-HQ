import { describe, expect, it } from 'vitest';
import { mergeOverlaps } from './timelineRanges';

const r = (start: number, end: number, lane = 0, isOtherUser = false) => ({
  start,
  end,
  lane,
  isOtherUser,
});

describe('mergeOverlaps', () => {
  it('makes one mark of what overlaps, and keeps stretches that only touch apart', () => {
    const many = Array.from({ length: 50 }, () => r(7, 7));
    expect(mergeOverlaps([...many, r(8, 8), r(3, 9), r(20, 25), r(26, 30)])).toEqual([
      r(3, 9),
      r(20, 25),
      r(26, 30),
    ]);
  });

  it("keeps lanes, and others' work, apart", () => {
    expect(mergeOverlaps([r(1, 5, 0), r(2, 6, 1), r(3, 4, 0, true)])).toHaveLength(3);
  });

  it('does not change the ranges it was given', () => {
    const given = [r(1, 3), r(2, 6)];
    mergeOverlaps(given);
    expect(given).toEqual([r(1, 3), r(2, 6)]);
  });
});
