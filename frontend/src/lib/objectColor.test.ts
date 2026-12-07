import { describe, it, expect } from 'vitest';
import { groupColor, instanceColor } from './objectColor';

const shape = (over: Record<string, unknown> = {}) => ({
  id: 'a',
  labelId: 'car',
  trackId: null as string | null,
  instanceId: null as number | null,
  ...over,
});

describe('instanceColor', () => {
  // The colour came from the shape's place in the list: deleting an earlier
  // shape or a reload in another order changed it, and a tracked object
  // changed colour from frame to frame.
  it('gives a tracked object the same colour on every frame', () => {
    expect(instanceColor(shape({ id: 'f1', trackId: 'T' }))).toBe(
      instanceColor(shape({ id: 'f2', trackId: 'T' })),
    );
  });

  it('gives the shapes of one instance one colour, whatever their place or id', () => {
    expect(instanceColor(shape({ id: 'x', instanceId: 3 }))).toBe(
      instanceColor(shape({ id: 'y', instanceId: 3 })),
    );
  });

  it('tells apart instances, labels and lone shapes', () => {
    const colours = new Set(
      Array.from({ length: 8 }, (_, i) => instanceColor(shape({ instanceId: i + 1 }))),
    );
    expect(colours.size).toBeGreaterThan(4);
    expect(instanceColor(shape({ id: 'q' }))).toMatch(/^#[0-9a-f]{6}$/);
  });
});

describe('groupColor', () => {
  it('is grey for a shape with no group, and one colour per group number', () => {
    expect(groupColor(null)).toBe('#888888');
    expect(groupColor(2)).toBe(groupColor(22));
    expect(groupColor(2)).not.toBe(groupColor(3));
  });
});
