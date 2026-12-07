import { describe, expect, it } from 'vitest';
import {
  annotationInLayer,
  drawnInLayer,
  finalObjectIds,
  objectInLayer,
  runInLayer,
} from './trackLayer';

const own = { final: false, userId: 'me' };
const final = { final: true, userId: 'me' };

describe('the layer Track works in', () => {
  it("keeps the user's runs of each layer apart", () => {
    expect(runInLayer({ created_by_id: 'me' }, own)).toBe(true);
    expect(runInLayer({ created_by_id: 'me', is_final: true }, own)).toBe(false);
    expect(runInLayer({ created_by_id: 'me', is_final: true }, final)).toBe(true);
    expect(runInLayer({ created_by_id: 'ann', is_final: true }, final)).toBe(false);
  });

  it("keeps the final set's objects and the user's own apart", () => {
    expect(objectInLayer({ owner_id: 'me' }, own)).toBe(true);
    expect(objectInLayer({ owner_id: 'ann' }, own)).toBe(false);
    expect(objectInLayer({ owner_id: 'me', is_final: true }, own)).toBe(false);
    expect(objectInLayer({ owner_id: 'me', is_final: true }, final)).toBe(true);
    expect(objectInLayer({ owner_id: 'me' }, final)).toBe(false);
    expect(finalObjectIds([{ id: 'a', is_final: true }, { id: 'b' }])).toEqual(new Set(['a']));
  });

  it("keeps the final set's rows and the user's own apart", () => {
    expect(annotationInLayer({ createdById: 'me' }, own)).toBe(true);
    // Not saved yet: the user's own.
    expect(annotationInLayer({ createdById: null }, own)).toBe(true);
    expect(annotationInLayer({ createdById: 'ann' }, own)).toBe(false);
    expect(annotationInLayer({ createdById: 'me', isFinal: true }, own)).toBe(false);
    expect(annotationInLayer({ createdById: 'me', isFinal: true }, final)).toBe(true);
    expect(annotationInLayer({ createdById: 'me' }, final)).toBe(false);
  });

  it('tells drawn shapes from tracked ones in each layer', () => {
    // By the source: a shape made by tracking or Propagate is not drawn.
    expect(drawnInLayer({ source: 'sam2' }, false)).toBe(true);
    expect(drawnInLayer({ source: 'propagated' }, false)).toBe(false);
    expect(drawnInLayer({ source: 'manual' }, true)).toBe(true);
    expect(drawnInLayer({ source: 'propagated' }, true)).toBe(false);
    // A shape of the final set as it was built is drawn, whatever its source,
    // also once a run tied it to an object; outside the final set no shape is
    // built.
    expect(drawnInLayer({ source: 'propagated', built: true }, true)).toBe(true);
    expect(drawnInLayer({ source: 'propagated', built: true }, false)).toBe(false);
  });
});
