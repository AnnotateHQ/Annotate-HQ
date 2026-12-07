import { describe, it, expect } from 'vitest';
import { clampMove, clampToFrame, isTooSmallForBox } from './frameBounds';

const frame = { width: 1280, height: 720 };

describe('clampToFrame', () => {
  // The dark area around the video takes clicks, so points can be placed outside the frame.
  it('pulls a point from outside the frame onto its edge', () => {
    expect(clampToFrame([600, -34], frame)).toEqual([600, 0]);
    expect(clampToFrame([1400, 775], frame)).toEqual([1280, 720]);
    expect(clampToFrame([-5, 300], frame)).toEqual([0, 300]);
  });

  it('leaves a point on the frame, edges included, where it is', () => {
    expect(clampToFrame([640.5, 360.25], frame)).toEqual([640.5, 360.25]);
    expect(clampToFrame([0, 720], frame)).toEqual([0, 720]);
  });
});

describe('clampMove', () => {
  const square: [number, number][] = [
    [100, 100],
    [200, 100],
    [200, 200],
    [100, 200],
  ];

  it('lets a move inside the frame through', () => {
    expect(clampMove(square, 30, -40, frame)).toEqual([30, -40]);
  });

  it('stops the shape, whole, at the edge it is dragged against', () => {
    expect(clampMove(square, -500, 0, frame)).toEqual([-100, 0]);
    expect(clampMove(square, 0, 900, frame)).toEqual([0, 520]);
  });

  it('never takes a shape already past an edge further out, but lets it come back', () => {
    const outside: [number, number][] = [[-10, 50]];
    expect(clampMove(outside, -5, 0, frame)).toEqual([0, 0]);
    expect(clampMove(outside, 20, 0, frame)).toEqual([20, 0]);
  });
});

describe('isTooSmallForBox', () => {
  it('treats a click or a slight hand movement as too small for a box', () => {
    expect(isTooSmallForBox([10, 10], [10, 10], 1)).toBe(true);
    expect(isTooSmallForBox([10, 10], [11, 12], 1)).toBe(true);
    // A box that is wide but flat is too small as well.
    expect(isTooSmallForBox([10, 10], [300, 10], 1)).toBe(true);
  });

  it('keeps a real box', () => {
    expect(isTooSmallForBox([10, 10], [40, 30], 1)).toBe(false);
  });

  it('measures on screen, so a small object can be boxed zoomed in', () => {
    // 2 annotation pixels at 4x zoom are 8 screen pixels: a box.
    expect(isTooSmallForBox([10, 10], [12, 12], 0.25)).toBe(false);
    // 4 annotation pixels zoomed far out (0.5 screen px each) are not.
    expect(isTooSmallForBox([10, 10], [14, 14], 2)).toBe(true);
  });
});
