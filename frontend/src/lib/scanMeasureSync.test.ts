import { beforeEach, describe, expect, it } from 'vitest';
import { fromRow, ownMeasures, ownMeasuresKey, pendingMeasures } from './scanMeasureSync';
import type { Measure } from './scanMeasure';
import { useScanStore } from '../stores/editor/scanStore';
import { useAnnotationStore } from '../stores/editor';

const mine: Measure[] = [
  { id: 'm1', kind: 'length', z: 3, a: [1, 2], b: [4, 6] },
  { id: 'm2', kind: 'angle', z: 5, plane: 'coronal', a: [0, 0], vertex: [2, 2], b: [4, 0] },
];
const theirs: Measure = {
  id: 'm3',
  kind: 'ellipse',
  z: 1,
  a: [0, 0],
  b: [3, 3],
  createdById: 'other',
};

beforeEach(() => {
  useScanStore.getState().loadMeasures(null, [], '[]');
  useAnnotationStore.setState({ readOnly: false });
});

describe('ownMeasures', () => {
  it('sends only the user’s own, with the angle’s vertex in the middle', () => {
    expect(ownMeasures([...mine, theirs])).toEqual([
      {
        kind: 'length',
        plane: null,
        z: 3,
        points: [
          [1, 2],
          [4, 6],
        ],
      },
      {
        kind: 'angle',
        plane: 'coronal',
        z: 5,
        points: [
          [0, 0],
          [2, 2],
          [4, 0],
        ],
      },
    ]);
  });

  it('gives the same key whatever the ids and whoever else measured', () => {
    const renamed = mine.map((m) => ({ ...m, id: `${m.id}-new` }));
    expect(ownMeasuresKey([...renamed, theirs])).toBe(ownMeasuresKey(mine));
  });
});

describe('fromRow', () => {
  it('reads the user’s own with no author, and someone else’s with theirs', () => {
    const row = {
      id: 'r1',
      kind: 'angle' as const,
      plane: 'sagittal' as const,
      z: 7,
      points: [
        [1, 1],
        [2, 2],
        [3, 1],
      ] as [number, number][],
      created_by_id: 'me',
    };
    expect(fromRow(row, 'me')).toEqual({
      id: 'r1',
      kind: 'angle',
      z: 7,
      plane: 'sagittal',
      a: [1, 1],
      vertex: [2, 2],
      b: [3, 1],
    });
    expect(fromRow({ ...row, created_by_id: 'other' }, 'me').createdById).toBe('other');
  });

  // A deleted account's measurements stay, with no author. They are not the
  // user's: a save must not send them as the user's own.
  it('reads a measurement with no author as someone else’s', () => {
    const m = fromRow(
      {
        id: 'r3',
        kind: 'length',
        plane: null,
        z: 0,
        points: [
          [0, 0],
          [1, 0],
        ],
        created_by_id: null,
      },
      'me',
    );
    expect(m.createdById).toBeTruthy();
    expect(ownMeasures([m])).toEqual([]);
  });

  it('reads an axial length with no plane', () => {
    const m = fromRow(
      {
        id: 'r2',
        kind: 'length',
        plane: null,
        z: 0,
        points: [
          [0, 0],
          [5, 0],
        ],
        created_by_id: 'me',
      },
      'me',
    );
    expect(m).toEqual({ id: 'r2', kind: 'length', z: 0, a: [0, 0], b: [5, 0] });
  });
});

describe('pendingMeasures', () => {
  it('is null until the sample’s measurements are loaded', () => {
    useScanStore.setState({ measures: mine });
    expect(pendingMeasures('s1')).toBeNull();
  });

  it('gives the user’s own once they differ from what is stored', () => {
    useScanStore.getState().loadMeasures('s1', [theirs], '[]');
    expect(pendingMeasures('s1')).toBeNull();
    useScanStore.getState().addMeasure(mine[0]!);
    const pending = pendingMeasures('s1');
    expect(pending?.measures).toEqual(ownMeasures([mine[0]!]));
    expect(pending?.key).toBe(ownMeasuresKey([mine[0]!]));
    expect(pendingMeasures('s2')).toBeNull();
  });

  it('is null on a sample the user may not change', () => {
    useScanStore.getState().loadMeasures('s1', mine, '[]');
    useAnnotationStore.setState({ readOnly: true });
    expect(pendingMeasures('s1')).toBeNull();
  });

  it('is null again once saved', () => {
    useScanStore.getState().loadMeasures('s1', mine, '[]');
    const key = pendingMeasures('s1')!.key;
    useScanStore.getState().markMeasuresSaved('s1', key);
    expect(pendingMeasures('s1')).toBeNull();
  });
});

describe('scan store', () => {
  it('Clear all removes only the user’s own', () => {
    useScanStore.getState().loadMeasures('s1', [...mine, theirs], '[]');
    useScanStore.getState().clearMeasures();
    expect(useScanStore.getState().measures).toEqual([theirs]);
  });

  it('a save of another sample does not mark this one saved', () => {
    useScanStore.getState().loadMeasures('s1', mine, '[]');
    useScanStore.getState().markMeasuresSaved('s0', 'x');
    expect(useScanStore.getState().savedMeasures).toBe('[]');
  });
});
