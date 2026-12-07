import { describe, expect, it } from 'vitest';
import { paceLeft, watchPace, type Pace } from './pace';

/** The pace after seeing each [share, seconds] in turn. */
function seen(...points: [number, number][]): Pace | null {
  let pace: Pace | null = null;
  for (const [p, s] of points) pace = watchPace(pace, p, s * 1000);
  return pace;
}

describe('pace', () => {
  it('measures from the first change it sees, not from the first value', () => {
    // The first value (0.2) may be minutes old, so the jump to 0.9 is not a speed.
    expect(paceLeft(seen([0.2, 0], [0.9, 1]), 0.9, 1000)).toBeNull();
    const pace = seen([0.2, 0], [0.9, 1], [0.92, 61]);
    expect(paceLeft(pace, 0.92, 61_000)).toBe(240);
  });

  it('gives no estimate before 2% of the work and 5 seconds', () => {
    expect(paceLeft(seen([0.1, 0], [0.2, 1], [0.21, 100]), 0.21, 100_000)).toBeNull();
    expect(paceLeft(seen([0.1, 0], [0.2, 1], [0.3, 4]), 0.3, 4000)).toBeNull();
  });

  it('starts again when the share goes down (new work)', () => {
    const pace = seen([0.5, 0], [0.6, 3], [0.7, 33], [0.05, 34]);
    expect(pace?.from).toBeNull();
    expect(paceLeft(pace, 0.05, 34_000)).toBeNull();
  });

  it('gives no estimate when the share stops moving', () => {
    const pace = seen([0.3, 0], [0.4, 3], [0.5, 33]);
    expect(paceLeft(pace, 0.5, 150_000)).not.toBeNull();
    expect(paceLeft(pace, 0.5, 154_000)).toBeNull();
  });

  it('waits longer for work that moves in long steps, such as a training on a CPU', () => {
    // A step every 90 seconds: two minutes without one is not a stall.
    const pace = seen([0, 0], [0.05, 90], [0.1, 180], [0.15, 270], [0.2, 360]);
    expect(paceLeft(pace, 0.2, 360_000 + 200_000)).not.toBeNull();
    expect(paceLeft(pace, 0.2, 360_000 + 280_000)).toBeNull();
  });

  it('gives no estimate above 6 hours', () => {
    expect(paceLeft(seen([0.02, 0], [0.03, 3], [0.05, 3603]), 0.05, 3_603_000)).toBeNull();
  });

  it('gives no estimate once the work is done', () => {
    expect(paceLeft(seen([0.2, 0], [0.5, 10], [1, 20]), 1, 20_000)).toBeNull();
  });
});
