import { describe, it, expect } from 'vitest';
import { formatNumber } from './formatNumber';

describe('formatNumber', () => {
  // Bare toLocaleString() used the browser's language, so a German browser showed "1.837"
  // beside "1,837".
  it('writes counts with English separators whatever the browser language', () => {
    expect(formatNumber(1837)).toBe('1,837');
    expect(formatNumber(200_000)).toBe('200,000');
    expect(formatNumber(12)).toBe('12');
  });
});
