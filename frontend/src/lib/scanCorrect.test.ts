import { describe, it, expect } from 'vitest';
import { correct, stampLine, type CorrectionObject, type Stroke } from './scanCorrect';
import { fillPolygons, traceOutlines } from './scanMask';
import type { EditorAnnotation } from '../stores/editor/types';
import type { Point } from './geometry';

/** Slices of 10 x 8 voxels, shown at 2 annotation units a voxel. */
const g = { nx: 10, ny: 8, scale: [2, 2] as [number, number] };

const shape = (id: string, frame: number, voxels: Point[]): EditorAnnotation => ({
  id,
  labelId: 'liver',
  labelName: 'Liver',
  labelColor: '#f00',
  frameNumber: frame,
  type: 'polygon',
  geometry: voxels.map(([x, y]) => [x * 2, y * 2]),
  groupId: 3,
  instanceId: 1,
  source: 'segmented',
  visible: true,
});

const square = (frame: number, id = `s${frame}`) =>
  shape(id, frame, [
    [2, 2],
    [6, 2],
    [6, 6],
    [2, 6],
  ]);

function object(shapes: EditorAnnotation[]): CorrectionObject {
  let n = 0;
  return {
    shapes,
    make: (frame, points) => ({
      ...shapes[0]!,
      id: `new${++n}`,
      frameNumber: frame,
      geometry: points,
      source: 'manual',
    }),
  };
}

/** The voxels of a slice's shapes. */
const voxels = (shapes: EditorAnnotation[]) =>
  fillPolygons(
    shapes.map((a) => a.geometry.map(([x, y]) => [x / 2, y / 2] as Point)),
    g.nx,
    g.ny,
  );

describe('a brush stroke on a side view', () => {
  it('covers the voxels under the brush along the drag, slice by slice', () => {
    const stroke: Stroke = new Map();
    // From column 1 to 5 on slice 3, a brush one voxel across.
    stampLine(stroke, [1.5, 3.5], [5.5, 3.5], [0.5, 0.5], 10, 6);
    expect([...stroke.keys()]).toEqual([3]);
    expect([...stroke.get(3)!].sort()).toEqual([1, 2, 3, 4, 5]);
    // A taller brush reaches the slices above and below.
    const tall: Stroke = new Map();
    stampLine(tall, [4.5, 3.5], [4.5, 3.5], [0.5, 1.5], 10, 6);
    expect([...tall.keys()].sort()).toEqual([2, 3, 4]);
  });

  // A 2 mm brush on 3 mm voxels (a third of a voxel across) must not leave a
  // dotted line, or a staircase touching only at the corners, which would
  // trace as many separate shapes.
  it('with a brush smaller than a voxel, leaves one unbroken piece', () => {
    const nx = 20;
    const ny = 16;
    const radius: [number, number] = [1 / 3, 1 / 3];
    const pieces = (moves: [number, number][]) => {
      const stroke: Stroke = new Map();
      for (let i = 1; i < moves.length; i++) {
        stampLine(stroke, moves[i - 1]!, moves[i]!, radius, nx, ny);
      }
      const mask = new Uint8Array(nx * ny);
      for (const [y, xs] of stroke) for (const x of xs) mask[y * nx + x] = 1;
      return { count: traceOutlines(mask, nx, ny).length, voxels: mask.reduce((s, v) => s + v, 0) };
    };
    // Across, between two rows of voxels, in moves of 3 voxels.
    expect(
      pieces([
        [1.2, 4.0],
        [4.2, 4.0],
        [7.2, 4.0],
        [10.2, 4.0],
        [13.2, 4.0],
      ]).count,
    ).toBe(1);
    // A slow diagonal, and a fast one through the corners of the voxels.
    expect(
      pieces([
        [2.3, 2.6],
        [2.9, 3.1],
        [3.6, 3.8],
        [4.4, 4.5],
        [5.1, 5.3],
      ]).count,
    ).toBe(1);
    const diagonal = pieces([
      [1, 1],
      [9, 9],
    ]);
    expect(diagonal.count).toBe(1);
    // The voxels the line crosses and one beside each corner, not a wide band.
    expect(diagonal.voxels).toBe(17);
    // Off the picture, nothing is painted along its edge.
    expect(
      pieces([
        [-5.5, 2.5],
        [3.5, 2.5],
      ]).voxels,
    ).toBe(4);
  });

  // A 5 mm brush on 4 mm voxels (0.62 voxel in radius) is a case that can
  // break at corners. Random drags of 8 to 20 voxels in 15 moves, for every
  // brush size, must each give one piece.
  it('leaves one unbroken piece for every brush size', () => {
    const n = 64;
    const strokeOf = (moves: [number, number][], radius: [number, number]) => {
      const stroke: Stroke = new Map();
      stampLine(stroke, moves[0]!, moves[0]!, radius, n, n);
      for (let i = 1; i < moves.length; i++) {
        stampLine(stroke, moves[i - 1]!, moves[i]!, radius, n, n);
      }
      const mask = new Uint8Array(n * n);
      for (const [y, xs] of stroke) for (const x of xs) mask[y * n + x] = 1;
      return mask;
    };
    // Pieces joined side to side (corners do not join outlines).
    const piecesOf = (mask: Uint8Array) => {
      const left = mask.slice();
      let count = 0;
      for (let start = 0; start < left.length; start++) {
        if (!left[start]) continue;
        count++;
        left[start] = 0;
        const todo = [start];
        while (todo.length > 0) {
          const i = todo.pop()!;
          const x = i % n;
          for (const j of [x > 0 ? i - 1 : -1, x < n - 1 ? i + 1 : -1, i - n, i + n]) {
            if (j >= 0 && j < left.length && left[j]) {
              left[j] = 0;
              todo.push(j);
            }
          }
        }
      }
      return count;
    };
    // The same random strokes every run.
    let seed = 1;
    const random = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const drag = (): [number, number][] => {
      const a: [number, number] = [10 + 10 * random(), 10 + 10 * random()];
      const angle = 2 * Math.PI * random();
      const length = 8 + 12 * random();
      const b: [number, number] = [
        a[0] + length * Math.cos(angle),
        a[1] + length * Math.sin(angle),
      ];
      return Array.from({ length: 16 }, (_, k) => [
        a[0] + ((b[0] - a[0]) * k) / 15,
        a[1] + ((b[1] - a[1]) * k) / 15,
      ]);
    };
    const broken: string[] = [];
    const sizes: [number, number][] = [];
    for (let r = 0.1; r <= 3.001; r += 0.025) sizes.push([r, r]);
    // Voxels taller than wide, and wider than tall.
    for (const ru of [0.3, 0.55, 0.62, 0.7, 0.8, 1.2, 2.5]) {
      for (const rz of [0.3, 0.55, 0.62, 0.7, 0.8, 1.2, 2.5]) sizes.push([ru, rz]);
    }
    for (const radius of sizes) {
      let count = 0;
      for (let t = 0; t < 100; t++) if (piecesOf(strokeOf(drag(), radius)) > 1) count++;
      if (count > 0) broken.push(`${radius.map((v) => v.toFixed(3)).join(' x ')}: ${count}`);
    }
    expect(broken).toEqual([]);
    // A 0.625-voxel brush on a slow diagonal traces as one shape.
    const mask = strokeOf(
      Array.from({ length: 16 }, (_, k) => [36.5 + (12 * k) / 15, 36.5 + (8 * k) / 15]),
      [0.625, 0.625],
    );
    expect(traceOutlines(mask, n, n)).toHaveLength(1);
  });
});

describe('correcting an object on the coronal view', () => {
  it('paints the voxels into each axial slice it crosses, and leaves the others', () => {
    const shapes = [square(1), square(2), square(5)];
    // Row 7 of slices 1 and 2: below the square, columns 3 and 4.
    const stroke: Stroke = new Map([
      [1, new Set([3, 4])],
      [2, new Set([3, 4])],
    ]);
    const { removed, added } = correct([object(shapes)], stroke, 'paint', {
      ...g,
      plane: 'coronal',
      index: 7,
    });
    expect(removed.sort()).toEqual(['s1', 's2']);
    // The square and the strip under it are two pieces on each slice.
    expect(added.map((a) => a.frameNumber).sort()).toEqual([1, 1, 2, 2]);
    const slice1 = voxels(added.filter((a) => a.frameNumber === 1));
    const expected = voxels([square(1)]);
    expected[7 * g.nx + 3] = 1;
    expected[7 * g.nx + 4] = 1;
    expect([...slice1]).toEqual([...expected]);
    // The new outlines keep the object (label, group, number).
    expect(added.every((a) => a.groupId === 3 && a.labelId === 'liver')).toBe(true);
  });

  it('erases the voxels it covers, and a slice it leaves whole is not redrawn', () => {
    const shapes = [square(1), square(2)];
    // The sagittal view at column 2 crosses the square's left edge on slice 1;
    // on slice 2 it covers rows outside the square.
    const stroke: Stroke = new Map([
      [1, new Set([2, 3, 4, 5])],
      [2, new Set([0, 1])],
    ]);
    const { removed, added } = correct([object(shapes)], stroke, 'erase', {
      ...g,
      plane: 'sagittal',
      index: 2,
    });
    expect(removed).toEqual(['s1']);
    const slice1 = voxels(added);
    const expected = voxels([square(1)]);
    for (const y of [2, 3, 4, 5]) expected[y * g.nx + 2] = 0;
    expect([...slice1]).toEqual([...expected]);
  });

  it('splits an object an erase cuts in two into two outlines of it', () => {
    const cut = correct([object([square(4)])], new Map([[4, new Set([2, 3, 4, 5])]]), 'erase', {
      ...g,
      plane: 'sagittal',
      index: 4,
    });
    expect(cut.added).toHaveLength(2);
  });

  // An erase inside a shape cannot make a hole (shapes have none), so the
  // shape stays as it was and the slice is counted for the caller to report.
  it('leaves a shape as it was when the erase is inside it, and counts the slice', () => {
    // One voxel inside the square, then the voxels from its edge inwards.
    const inside = correct([object([square(4)])], new Map([[4, new Set([4])]]), 'erase', {
      ...g,
      plane: 'sagittal',
      index: 4,
    });
    expect(inside).toEqual({ removed: [], added: [], holes: 1 });
    const fromEdge = correct(
      [object([square(4)])],
      new Map([[4, new Set([0, 1, 2, 3])]]),
      'erase',
      {
        ...g,
        plane: 'sagittal',
        index: 4,
      },
    );
    expect(fromEdge.holes).toBe(0);
    expect(fromEdge.removed).toEqual(['s4']);
    const notch = voxels([square(4)]);
    for (const y of [2, 3]) notch[y * g.nx + 4] = 0;
    expect([...voxels(fromEdge.added)]).toEqual([...notch]);
  });

  it('makes a new object from nothing when painting with no object yet', () => {
    const { removed, added } = correct(
      [{ shapes: [], make: object([square(0)]).make }],
      new Map([[6, new Set([1, 2, 3])]]),
      'paint',
      { ...g, plane: 'coronal', index: 0 },
    );
    expect(removed).toEqual([]);
    expect(added).toHaveLength(1);
    expect(added[0]!.frameNumber).toBe(6);
    expect(added[0]!.geometry).toEqual([
      [8, 0],
      [8, 2],
      [2, 2],
      [2, 0],
    ]);
  });
});
