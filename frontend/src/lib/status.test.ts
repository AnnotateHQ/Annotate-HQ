import { describe, it, expect } from 'vitest';
import { STATUS, STATUS_ORDER, STATUS_ENTRIES } from './status';

describe('status metadata (single source of truth)', () => {
  it('uses the canonical pipeline order everywhere', () => {
    expect(STATUS_ORDER).toEqual(['pending', 'in_progress', 'completed', 'review', 'approved']);
  });

  it('approved is green (semantic done color), not the annotatehq brand', () => {
    expect(STATUS.approved.hex).toBe('#059669');
    expect(STATUS.approved.badge).toBe('badge-emerald');
    expect(STATUS.approved.text).toContain('emerald');
  });

  it('every status defines all display fields', () => {
    for (const key of STATUS_ORDER) {
      const m = STATUS[key];
      for (const f of ['label', 'hex', 'text', 'badge', 'chip', 'bar'] as const) {
        expect(m[f], `${key}.${f}`).toBeTruthy();
      }
    }
  });

  it('STATUS_ENTRIES is ordered and complete', () => {
    expect(STATUS_ENTRIES.map((e) => e.key)).toEqual(STATUS_ORDER);
  });
});
