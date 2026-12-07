import { describe, it, expect } from 'vitest';
import { initials } from './initials';

describe('initials', () => {
  it('gives two letters for every name', () => {
    expect(initials('Alice Annotator')).toBe('AA');
    expect(initials('tester')).toBe('TE');
    expect(initials('Yann 2')).toBe('Y2');
    expect(initials('Chris (annotator)')).toBe('CA');
    expect(initials('  émile zola ')).toBe('ÉZ');
  });

  it('reads an email address before the @', () => {
    expect(initials('tester@gmail.com')).toBe('TE');
    expect(initials('chris-annotator@example.com')).toBe('CA');
  });

  it('gives one letter for a one-letter name and ? for none', () => {
    expect(initials('x')).toBe('X');
    expect(initials('')).toBe('?');
  });
});
