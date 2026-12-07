import { describe, it, expect } from 'vitest';
import { fillPolygons, traceOutlines } from './scanMask';

/** A mask from rows of '#' and '.'. */
function maskOf(rows: string[]): { mask: Uint8Array; nx: number; ny: number } {
  const ny = rows.length;
  const nx = rows[0]!.length;
  const mask = new Uint8Array(nx * ny);
  rows.forEach((row, y) => [...row].forEach((c, x) => (mask[y * nx + x] = c === '#' ? 1 : 0)));
  return { mask, nx, ny };
}

/** The mask with its holes filled: what cannot be reached from the edge. */
function filled(mask: Uint8Array, nx: number, ny: number): Uint8Array {
  const outside = new Uint8Array(nx * ny);
  const stack: number[] = [];
  for (let x = 0; x < nx; x++) stack.push(x, (ny - 1) * nx + x);
  for (let y = 0; y < ny; y++) stack.push(y * nx, y * nx + nx - 1);
  while (stack.length) {
    const i = stack.pop()!;
    if (outside[i] || mask[i]) continue;
    outside[i] = 1;
    const x = i % nx;
    const y = (i - x) / nx;
    // The outside also spreads diagonally, since pieces join only through sides.
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
      [1, 1],
      [1, -1],
      [-1, 1],
      [-1, -1],
    ]) {
      const ax = x + dx!;
      const ay = y + dy!;
      if (ax >= 0 && ay >= 0 && ax < nx && ay < ny) stack.push(ay * nx + ax);
    }
  }
  return outside.map((o) => (o ? 0 : 1));
}

function roundTrip(mask: Uint8Array, nx: number, ny: number): Uint8Array {
  return fillPolygons(traceOutlines(mask, nx, ny), nx, ny);
}

describe('a slice as voxels and back', () => {
  it('fills a voxel when its centre is inside a shape', () => {
    const m = fillPolygons(
      [
        [
          [1.2, 0.4],
          [3.6, 0.4],
          [3.6, 2.6],
          [1.2, 2.6],
        ],
      ],
      5,
      4,
    );
    expect([...m]).toEqual([0, 1, 1, 1, 0, 0, 1, 1, 1, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0, 0]);
  });

  it("traces a piece along its voxels' edges, one point a corner", () => {
    const { mask, nx, ny } = maskOf(['.....', '.###.', '.##..', '.....']);
    expect(traceOutlines(mask, nx, ny)).toEqual([
      [
        [4, 1],
        [4, 2],
        [3, 2],
        [3, 3],
        [1, 3],
        [1, 1],
      ],
    ]);
  });

  it('gives back exactly the voxels traced, every piece, largest first', () => {
    const { mask, nx, ny } = maskOf([
      '#.....##',
      '..###.##',
      '..#.#...',
      '..###..#',
      '#.......',
      '.#..###.',
    ]);
    const outlines = traceOutlines(mask, nx, ny);
    // The ring, two squares of two by two... and single voxels; the two
    // corner-touching voxels at the bottom left are two pieces.
    expect(outlines.length).toBe(7);
    expect(outlines[0]!.length).toBe(4); // the ring's outer edge is a square
    expect([...roundTrip(mask, nx, ny)]).toEqual([...filled(mask, nx, ny)]);
  });

  it('gives back the filled mask for random masks of any shape', () => {
    let seed = 7;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    for (let t = 0; t < 60; t++) {
      const nx = 3 + Math.floor(rand() * 20);
      const ny = 3 + Math.floor(rand() * 20);
      const density = 0.3 + rand() * 0.5;
      const mask = new Uint8Array(nx * ny).map(() => (rand() < density ? 1 : 0));
      expect([...roundTrip(mask, nx, ny)]).toEqual([...filled(mask, nx, ny)]);
    }
  });

  it('has nothing to trace on an empty slice', () => {
    expect(traceOutlines(new Uint8Array(12), 4, 3)).toEqual([]);
  });
});
