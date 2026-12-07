import { describe, it, expect } from 'vitest';
import { normalizeHex, withAlpha } from './labelColor';

describe('withAlpha', () => {
  // "#0f0" (a form the API accepts) + "80" would give "#0f080", which a canvas ignores.
  it('expands a 3-digit colour before adding the opacity', () => {
    expect(withAlpha('#0f0', '80')).toBe('#00ff0080');
    expect(withAlpha('#ABC', '40')).toBe('#aabbcc40');
  });

  it('adds the opacity to a 6-digit colour', () => {
    expect(withAlpha('#ef4444', '33')).toBe('#ef444433');
  });

  it("replaces a colour's own alpha rather than stacking a second one", () => {
    expect(withAlpha('#ef4444ff', '33')).toBe('#ef444433');
    expect(withAlpha('#0f08', '33')).toBe('#00ff0033');
  });

  it('returns a colour that is not hex unchanged, so it is drawn opaque', () => {
    expect(withAlpha('red', '33')).toBe('red');
    expect(withAlpha('rgb(1, 2, 3)', '33')).toBe('rgb(1, 2, 3)');
  });
});

describe('normalizeHex', () => {
  it('gives the 6-digit form of any hex colour', () => {
    expect(normalizeHex('#0f0')).toBe('#00ff00');
    expect(normalizeHex(' #00FF00 ')).toBe('#00ff00');
    expect(normalizeHex('#00ff0080')).toBe('#00ff00');
  });
});
