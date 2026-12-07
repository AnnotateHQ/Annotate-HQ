import { describe, it, expect } from 'vitest';
import { fingerprint } from './fingerprint';

describe('fingerprint', () => {
  it('is the same for the same list, and differs when an item or the order changes', () => {
    const ids = ['a1', 'b2', 'c3'];
    expect(fingerprint([...ids])).toBe(fingerprint(ids));
    expect(fingerprint(['a1', 'b2', 'c4'])).not.toBe(fingerprint(ids));
    expect(fingerprint(['b2', 'a1', 'c3'])).not.toBe(fingerprint(ids));
    expect(fingerprint(['ab', 'c'])).not.toBe(fingerprint(['a', 'bc']));
  });

  it('stays short for a long list', () => {
    const many = Array.from({ length: 20_000 }, (_, i) => `00000000-0000-0000-0000-${i}`);
    expect(fingerprint(many).length).toBeLessThanOrEqual(7);
  });
});
