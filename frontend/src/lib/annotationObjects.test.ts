import { describe, it, expect } from 'vitest';
import { inLabelOrder, objectCount, objectKey } from './annotationObjects';

const shape = (over: Record<string, unknown> = {}) => ({
  id: 'a',
  labelId: 'liver',
  groupId: null as number | null,
  trackId: null as string | null,
  createdById: 'me' as string | null,
  isFinal: false,
  ...over,
});

describe('objectCount', () => {
  it('counts the pieces of one object once', () => {
    // Two strokes painted as one object that do not touch.
    expect(objectCount([shape({ groupId: 1 }), shape({ id: 'b', groupId: 1 })], 'me')).toBe(1);
  });

  it('counts shapes of different groups, labels or tracks apart', () => {
    expect(
      objectCount(
        [
          shape({ groupId: 1 }),
          shape({ id: 'b', groupId: 2 }),
          shape({ id: 'c', labelId: 'spleen', groupId: 1 }),
          shape({ id: 'd', trackId: 't1' }),
          shape({ id: 'e' }),
        ],
        'me',
      ),
    ).toBe(5);
  });

  it("keeps each person's layer and the final set apart", () => {
    expect(
      objectCount(
        [
          shape({ groupId: 1 }),
          shape({ id: 'b', groupId: 1, createdById: 'ann' }),
          shape({ id: 'c', groupId: 1, isFinal: true, createdById: 'rev' }),
        ],
        'me',
      ),
    ).toBe(3);
  });

  it('puts an unsaved piece in the same object as its saved siblings', () => {
    expect(
      objectCount([shape({ groupId: 1 }), shape({ id: 'b', groupId: 1, createdById: null })], 'me'),
    ).toBe(1);
  });
});

describe('objectKey', () => {
  it('uses the group, else the track, else the shape', () => {
    expect(objectKey(shape({ groupId: 3, trackId: 't' }))).toBe('liver|g3');
    expect(objectKey(shape({ trackId: 't' }))).toBe('liver|tt');
    expect(objectKey(shape())).toBe('liver|ia');
  });
});

describe('inLabelOrder', () => {
  const rank = new Map([
    ['liver', 0],
    ['aorta', 1],
  ]);
  const row = (id: string, labelId: string, groupId: number | null, labelName = labelId) => ({
    id,
    labelId,
    labelName,
    groupId,
  });

  it('puts the shapes in the labels’ order, then by object, whatever their order before', () => {
    const shapes = [
      row('a2', 'aorta', 2),
      row('l-none', 'liver', null),
      row('a1', 'aorta', 1),
      row('l3', 'liver', 3),
      row('l1', 'liver', 1),
    ];
    const ids = inLabelOrder(shapes, rank).map((s) => s.id);
    expect(ids).toEqual(['l1', 'l3', 'l-none', 'a1', 'a2']);
    expect(inLabelOrder([...shapes].reverse(), rank).map((s) => s.id)).toEqual(ids);
  });

  it('keeps the order of the pieces of one object, and puts a deleted label last', () => {
    const shapes = [
      row('gone', 'old', 1, 'Old'),
      row('p2', 'liver', 4),
      row('p1', 'liver', 4),
      row('gone2', 'older', 1, 'Aaa'),
    ];
    expect(inLabelOrder(shapes, rank).map((s) => s.id)).toEqual(['p2', 'p1', 'gone2', 'gone']);
  });
});
