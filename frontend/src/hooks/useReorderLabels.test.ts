import { describe, it, expect } from 'vitest';
import { moveLabel } from './useReorderLabels';

describe('moveLabel', () => {
  it('moves a label down to where it was dropped', () => {
    expect(moveLabel(['a', 'b', 'c', 'd'], 'a', 'c')).toEqual(['b', 'c', 'a', 'd']);
  });

  it('moves a label up to where it was dropped', () => {
    expect(moveLabel(['a', 'b', 'c', 'd'], 'd', 'b')).toEqual(['a', 'd', 'b', 'c']);
  });

  it('changes nothing for a drop on itself or an unknown id', () => {
    expect(moveLabel(['a', 'b'], 'a', 'a')).toBeNull();
    expect(moveLabel(['a', 'b'], 'x', 'a')).toBeNull();
    expect(moveLabel(['a', 'b'], 'a', 'x')).toBeNull();
  });
});
