import { describe, it, expect, vi, afterEach } from 'vitest';
import { newId } from './newId';

describe('newId', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('makes version 4 UUIDs, each different', () => {
    const ids = Array.from({ length: 100 }, newId);
    for (const id of ids) {
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
    expect(new Set(ids).size).toBe(100);
  });

  // A page served over plain http from another computer has no randomUUID.
  it('works on a page that is not secure', () => {
    vi.stubGlobal('crypto', {
      getRandomValues: crypto.getRandomValues.bind(crypto),
      randomUUID: undefined,
    });
    expect(newId()).toMatch(/^[0-9a-f-]{36}$/);
  });
});
