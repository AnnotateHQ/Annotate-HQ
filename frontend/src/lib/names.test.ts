import { describe, it, expect } from 'vitest';
import { isBlankName } from './names';

describe('isBlankName', () => {
  it('is true for nothing, spaces and line breaks', () => {
    expect(isBlankName('')).toBe(true);
    expect(isBlankName(null)).toBe(true);
    expect(isBlankName(undefined)).toBe(true);
    expect(isBlankName('   ')).toBe(true);
    expect(isBlankName(' \t\n ')).toBe(true);
    // A no-break space and an ideographic space are spaces too.
    expect(isBlankName('\u00A0\u3000')).toBe(true);
  });

  // trim() keeps these, so a name made only of them would pass a trim() check,
  // show nothing, and be impossible to type into a delete confirmation.
  it('is true for names made only of invisible characters', () => {
    expect(isBlankName('\u200B\u200B')).toBe(true); // zero-width spaces
    expect(isBlankName('\u200E\u202E\u2066')).toBe(true); // bidi controls
    expect(isBlankName('\uFEFF\u00AD\u2060')).toBe(true); // BOM, soft hyphen, word joiner
    expect(isBlankName('\u200C\u200D')).toBe(true); // joiners on their own
    expect(isBlankName('\u3164\u2800')).toBe(true); // Hangul filler, braille blank
  });

  it('is false as soon as anything shows', () => {
    expect(isBlankName('a')).toBe(false);
    expect(isBlankName(' \u200B Phase A \u200B')).toBe(false);
    expect(isBlankName('\u540D\u524D')).toBe(false); // a name in CJK
    expect(isBlankName('.')).toBe(false);
  });
});
