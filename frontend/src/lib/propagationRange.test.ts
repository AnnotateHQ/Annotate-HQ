import { describe, it, expect } from 'vitest';
import { framesAround, propagationFrames } from './propagationRange';

const everyTenth = Array.from({ length: 50 }, (_, i) => i * 10);

describe('propagationFrames', () => {
  it('is every frame of the video, within the stretch', () => {
    expect(propagationFrames({ from: 5, before: 2, after: 3, lo: 4, hi: 7, kept: null })).toEqual([
      4, 5, 6, 7,
    ]);
  });

  it("is a reduced sample's own frames only, counted as frames", () => {
    expect(
      propagationFrames({ from: 60, before: 1, after: 2, lo: 0, hi: 499, kept: everyTenth }),
    ).toEqual([50, 60, 70, 80]);
  });

  it('stops at the ends of the stretch', () => {
    expect(
      propagationFrames({ from: 20, before: 9, after: 9, lo: 15, hi: 45, kept: everyTenth }),
    ).toEqual([20, 30, 40]);
  });

  it('is every frame between the first and the last of those, when asked', () => {
    expect(
      propagationFrames({
        from: 60,
        before: 1,
        after: 1,
        lo: 0,
        hi: 499,
        kept: everyTenth,
        everyFrame: true,
      }),
    ).toEqual(Array.from({ length: 21 }, (_, i) => 50 + i));
  });

  it("always includes the shape's own frame", () => {
    expect(
      propagationFrames({ from: 25, before: 0, after: 1, lo: 0, hi: 499, kept: everyTenth }),
    ).toEqual([25, 30]);
  });
});

describe('framesAround', () => {
  it('counts the frames there are to go to, back and forward', () => {
    expect(framesAround({ from: 5, lo: 2, hi: 9, kept: null })).toEqual({ back: 3, forward: 4 });
    expect(framesAround({ from: 60, lo: 15, hi: 95, kept: everyTenth })).toEqual({
      back: 4,
      forward: 3,
    });
  });
});
