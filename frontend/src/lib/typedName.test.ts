import { describe, it, expect } from 'vitest';
import { BLANK_NAME_PHRASE, typedInOtherCase, typedNameMatches } from './typedName';

describe('typedNameMatches', () => {
  it('wants the name in capital letters', () => {
    expect(typedNameMatches('TEST HARDENING', 'Test hardening')).toBe(true);
    expect(typedNameMatches('Test hardening', 'Test hardening')).toBe(false);
    expect(typedNameMatches('test hardening', 'Test hardening')).toBe(false);
  });

  it('keeps accents: "Café" expects "CAFÉ"', () => {
    expect(typedNameMatches('CAFÉ', 'Café')).toBe(true);
    expect(typedNameMatches('CAFE', 'Café')).toBe(false);
  });

  it('matches capitals that upper-casing decomposes, and ß typed as SS or ẞ', () => {
    // "ΐ" upper-cases to Ι + two accents; typed, they compose to "Ϊ́".
    expect(typedNameMatches('\u03AA\u0301', '\u0390')).toBe(true);
    expect(typedNameMatches('STRASSE', 'Straße')).toBe(true);
    expect(typedNameMatches('STRA\u1E9EE', 'Straße')).toBe(true);
    expect(typedNameMatches('STRAßE', 'Straße')).toBe(false);
  });

  it('never matches a blank name', () => {
    expect(typedNameMatches('', '   ')).toBe(false);
    expect(typedNameMatches('   ', '   ')).toBe(false);
  });

  // A name of zero-width spaces cannot be typed, so DELETE confirms it;
  // otherwise the item could never be deleted from the app.
  it('takes DELETE for a name with nothing visible in it', () => {
    const zw = 'ZWZW'.replace(/ZW/g, String.fromCharCode(0x200b));
    expect(typedNameMatches(BLANK_NAME_PHRASE, zw)).toBe(true);
    expect(typedNameMatches('DELETE', '   ')).toBe(true);
    expect(typedNameMatches('', zw)).toBe(false);
    expect(typedNameMatches(zw, zw)).toBe(false);
    expect(typedNameMatches('delete', zw)).toBe(false);
  });

  it('ignores invisible characters on both sides', () => {
    const zwsp = String.fromCharCode(0x200b);
    const zwj = String.fromCharCode(0x200d);
    const inv = String.fromCharCode(0x2062); // invisible times
    // Pasted into the name: the person types what they see.
    expect(typedNameMatches('PHASE A', `Phase${zwsp} A`)).toBe(true);
    expect(typedNameMatches('AB', `a${inv}b`)).toBe(true);
    // A joiner typed or left out: both match.
    expect(typedNameMatches('AB', `a${zwj}b`)).toBe(true);
    expect(typedNameMatches(`A${zwj}B`, 'ab')).toBe(true);
  });
});

describe('typedInOtherCase', () => {
  it('is the name typed in another case only', () => {
    expect(typedInOtherCase('Cholecystectomy video41', 'Cholecystectomy video41')).toBe(true);
    expect(typedInOtherCase('cholecystectomy VIDEO41', 'Cholecystectomy video41')).toBe(true);
    expect(typedInOtherCase('CHOLECYSTECTOMY VIDEO41', 'Cholecystectomy video41')).toBe(false);
    expect(typedInOtherCase('Cholecystectomy', 'Cholecystectomy video41')).toBe(false);
    expect(typedInOtherCase('', 'Cholecystectomy video41')).toBe(false);
  });
});
