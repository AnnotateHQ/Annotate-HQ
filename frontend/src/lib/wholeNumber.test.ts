import { describe, it, expect } from 'vitest';
import { MAX_WHOLE_NUMBER, parseWholeNumber } from './wholeNumber';

describe('parseWholeNumber', () => {
  // A negative group typed in Details must not be stored, since the server
  // would refuse every save of the sample with a 422 that names nothing.
  it('takes whole numbers from 0', () => {
    expect(parseWholeNumber('0')).toBe(0);
    expect(parseWholeNumber('42')).toBe(42);
    expect(parseWholeNumber(' 7 ')).toBe(7);
    expect(parseWholeNumber('007')).toBe(7);
  });

  it('reads an empty field as no value', () => {
    expect(parseWholeNumber('')).toBeNull();
    expect(parseWholeNumber('  ')).toBeNull();
  });

  it.each(['-1', '-', '1.5', '1e3', 'abc', '+3', String(MAX_WHOLE_NUMBER + 1)])(
    'refuses %s',
    (text) => {
      expect(parseWholeNumber(text)).toBeUndefined();
    },
  );

  it('takes the largest number the server stores', () => {
    expect(parseWholeNumber(String(MAX_WHOLE_NUMBER))).toBe(MAX_WHOLE_NUMBER);
  });
});
