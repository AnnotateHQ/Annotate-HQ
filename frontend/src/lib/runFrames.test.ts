import { describe, it, expect } from 'vitest';
import { framesInRun } from './runFrames';

const plain = { keyframes: null, clips: null };

describe('framesInRun', () => {
  it('counts every frame of the stretch, both ends included', () => {
    expect(framesInRun(0, 599, 1, plain)).toBe(600);
    expect(framesInRun(10, 10, 1, plain)).toBe(1);
  });

  it('counts every Nth frame from the first, as the server does', () => {
    // 0, 5, ... 595: range(0, 600, 5).
    expect(framesInRun(0, 599, 5, plain)).toBe(120);
    // 3, 13, 23: the last frame is not added when the step passes it.
    expect(framesInRun(3, 25, 10, plain)).toBe(3);
  });

  it('returns null while the last frame is not known, and 0 for a backwards stretch', () => {
    expect(framesInRun(0, null, 1, plain)).toBeNull();
    expect(framesInRun(20, 10, 1, plain)).toBe(0);
  });

  it('counts only the frames inside the clips, keeping the step from the first frame', () => {
    const clips: [number, number][] = [
      [0, 9],
      [100, 109],
    ];
    expect(framesInRun(0, 109, 1, { keyframes: null, clips })).toBe(20);
    // 0, 2, 4, 6, 8 then 100, 102, 104, 106, 108.
    expect(framesInRun(0, 109, 2, { keyframes: null, clips })).toBe(10);
    // From frame 5: 5, 8 then 101, 104, 107.
    expect(framesInRun(5, 109, 3, { keyframes: null, clips })).toBe(5);
    expect(framesInRun(20, 90, 1, { keyframes: null, clips })).toBe(0);
  });

  it('counts a sample of separate frames by its own frames, whatever the step', () => {
    const keyframes = [10, 20, 30, 40];
    expect(framesInRun(0, 100, 5, { keyframes, clips: null })).toBe(4);
    expect(framesInRun(15, 35, 1, { keyframes, clips: null })).toBe(2);
  });
});
