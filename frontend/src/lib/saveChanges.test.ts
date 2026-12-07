import { describe, expect, it } from 'vitest';
import type { EditorAnnotation } from '@/stores/editor/types';
import {
  batchesOf,
  BYTES_PER_REQUEST,
  changedSince,
  contentOf,
  editedSince,
  planSave,
  SHAPES_PER_REQUEST,
  toPayload,
} from './saveChanges';

function ann(id: string, over: Partial<EditorAnnotation> = {}): EditorAnnotation {
  return {
    id,
    labelId: 'l1',
    labelName: 'Car',
    labelColor: '#0f0',
    frameNumber: 0,
    type: 'bounding_box',
    geometry: [
      [1, 1],
      [9, 1],
      [9, 9],
      [1, 9],
    ],
    groupId: null,
    instanceId: null,
    source: 'manual',
    visible: true,
    ...over,
  };
}

describe('editedSince', () => {
  const row = (id: string, over: Partial<EditorAnnotation> = {}) =>
    ({
      id,
      labelId: 'l1',
      labelName: 'Car',
      labelColor: '#0f0',
      frameNumber: 3,
      type: 'point',
      geometry: [[1, 1]],
      groupId: null,
      instanceId: null,
      source: 'manual',
      visible: true,
      ...over,
    }) as EditorAnnotation;

  it('detects a row added, removed or changed', () => {
    const seen = [row('a'), row('b')];
    expect(editedSince(seen, seen)).toBe(false);
    expect(editedSince(seen, [...seen, row('c')])).toBe(true);
    expect(editedSince(seen, [seen[0]!])).toBe(true);
    expect(editedSince(seen, [seen[0]!, row('b', { geometry: [[5, 5]] })])).toBe(true);
  });

  // When the final set is taken over during a save, its rows handed to the
  // new owner must not count as unsaved edits.
  it('does not count a row only handed to another owner as an edit', () => {
    const seen = [row('a'), row('f', { isFinal: true, createdById: 'me' })];
    const handed = [seen[0]!, { ...seen[1]!, createdById: 'someone-else' }];
    expect(editedSince(seen, handed)).toBe(false);
  });
});

describe('what a save sends', () => {
  it('sends new and changed rows only, and names the rows dropped', () => {
    const a = ann('a');
    const b = ann('b', { frameNumber: 1 });
    const c = ann('c', { frameNumber: 2 });
    const saved = new Map([
      ['a', a],
      ['b', b],
      ['c', c],
    ]);
    const now = [a, { ...b, frameNumber: 5 }, ann('new')];
    const plan = planSave(now, saved, new Set(['a', 'b', 'c']), new Set(), new Set());
    expect(plan.changed.map((x) => x.id)).toEqual(['b', 'new']);
    expect(plan.deletions).toEqual(['c']);
  });

  it('counts a copy with the same content, or a new version stamp, as unchanged', () => {
    const a = ann('a', { serverUpdatedAt: 'v1' });
    expect(changedSince({ ...a }, a)).toBe(false);
    expect(changedSince({ ...a, id: 'renamed', serverUpdatedAt: 'v2' }, a)).toBe(false);
    expect(changedSince({ ...a, confidence: 0.5 }, a)).toBe(true);
    expect(changedSince(a, undefined)).toBe(true);
  });

  it("leaves the final set alone while it is someone else's, and deletes maybe-saved rows", () => {
    const keep = ann('keep');
    const plan = planSave(
      [keep],
      new Map([['keep', keep]]),
      new Set(['keep', 'final1']),
      new Set(['final1']),
      new Set(['lost', 'keep']),
    );
    expect(plan.changed).toEqual([]);
    expect(plan.deletions).toEqual(['lost']);
  });

  it('cuts a large change into requests the server takes', () => {
    const boxes = Array.from({ length: SHAPES_PER_REQUEST * 2 + 10 }, (_, i) =>
      ann(`b${i}`, { frameNumber: i }),
    );
    const tags = Array.from({ length: 3 }, (_, i) =>
      ann(`t${i}`, { type: 'tag', geometry: [], frameNumber: i }),
    );
    const batches = batchesOf([...boxes, ...tags]);
    expect(batches.map((b) => b.length)).toEqual([5000, 5000, 13]);
    expect(batchesOf([])).toEqual([[]]);
  });

  // The body is UTF-8, where Chinese text takes about 3 bytes a character, so
  // a request measured in characters could exceed the server's 48 MB limit.
  it('measures a request in bytes, not characters', () => {
    const words = '\u6587'.repeat(4000);
    const texts = Array.from({ length: 3000 }, (_, i) =>
      ann(`t${i}`, { type: 'text', geometry: [], frameNumber: i, text: words }),
    );
    expect(3000 * words.length).toBeLessThan(BYTES_PER_REQUEST);
    const batches = batchesOf(texts);
    expect(batches).toHaveLength(2);
    expect(batches.flat()).toHaveLength(3000);
  });

  it('counts the rows to delete against the first request', () => {
    const words = 'x'.repeat(4000);
    const texts = Array.from({ length: 2500 }, (_, i) =>
      ann(`t${i}`, { type: 'text', geometry: [], frameNumber: i, text: words }),
    );
    expect(batchesOf(texts)).toHaveLength(1);
    // 200,000 ids, each with its version, go with the first request.
    expect(batchesOf(texts, 200_000)).toHaveLength(2);
    // Deletions that fill a request on their own go alone.
    expect(batchesOf([ann('a')], BYTES_PER_REQUEST / 100)).toEqual([[], [expect.anything()]]);
  });

  it('sends the version last seen, and keeps it out of the content', () => {
    const a = ann('a', { serverUpdatedAt: 'v1', isFinal: true });
    expect(toPayload(a, 's1')).toMatchObject({ id: 'a', sample_id: 's1', base_updated_at: 'v1' });
    expect(contentOf(a)).not.toMatch(/v1|"a"/);
  });
});
