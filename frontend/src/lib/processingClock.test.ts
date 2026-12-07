import { afterEach, describe, expect, it } from 'vitest';
import { forgetProcessingStart, processingStartedAt } from './processingClock';

describe('the processing clock', () => {
  afterEach(() => localStorage.clear());

  it('keeps the first start it saw, under the app prefix, until forgotten', () => {
    expect(processingStartedAt('d1', 1_000)).toBe(1_000);
    expect(processingStartedAt('d1', 5_000)).toBe(1_000);
    expect(localStorage.getItem('annotatehq.processingStart.d1')).toBe('1000');
    forgetProcessingStart('d1');
    expect(localStorage.getItem('annotatehq.processingStart.d1')).toBeNull();
    expect(processingStartedAt('d1', 9_000)).toBe(9_000);
  });
});
