import { describe, it, expect } from 'vitest';
import { eventRangeRefusal } from './saveLimits';
import { loadProblemOf } from '@/lib/apiErrors';

/** The limit on annotations per person on a sample, the same as the server's. */
describe('eventRangeRefusal', () => {
  it('says why a range that would pass the limit is refused', () => {
    const text = eventRangeRefusal();
    expect(text).toMatch(/more than the 200,000 annotations one person may have on a sample/);
    expect(text).not.toMatch(/per save|whole layer/);
  });
});

describe('loadProblemOf', () => {
  it('calls a sample missing only when the server says so', () => {
    expect(loadProblemOf({ response: { status: 404 } })).toBe('not-found');
    expect(loadProblemOf({ response: { status: 422 } })).toBe('not-found');
    expect(loadProblemOf({ response: { status: 403 } })).toBe('forbidden');
    expect(loadProblemOf({ response: { status: 502 } })).toBe('failed');
    // Too many requests means the server is busy, not that something failed.
    expect(loadProblemOf({ response: { status: 429 } })).toBe('busy');
    // No answer at all means the server is unreachable, not the sample missing.
    expect(loadProblemOf(new Error('Network Error'))).toBe('unreachable');
  });
});
