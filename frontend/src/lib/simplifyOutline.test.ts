import { describe, expect, it } from 'vitest';
import type { Point } from './geometry';
import { keepDistances, keptCount, shownVertices, simplifyOutline } from './simplifyOutline';

/** Ramer-Douglas-Peucker on a closed outline, written plainly, split at the
 *  first point and the point farthest from it, as keepDistances does. */
function plainRdp(ring: Point[], tol: number): Point[] {
  const n = ring.length;
  const seg = (p: Point, a: Point, b: Point) => {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const l2 = dx * dx + dy * dy;
    const t =
      l2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
    // The same arithmetic as the code: grid points tie, and a rounding
    // difference would break a tie the other way.
    return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
  };
  const keep = new Set<number>();
  const run = (i: number, j: number) => {
    let m = -1;
    let md = -1;
    for (let k = i + 1; k < j; k++) {
      const d = seg(ring[k % n]!, ring[i % n]!, ring[j % n]!);
      if (d > md) [m, md] = [k, d];
    }
    if (m < 0 || md <= tol) return;
    keep.add(m % n);
    run(i, m);
    run(m, j);
  };
  let far = 1;
  for (let k = 1; k < n; k++) {
    const d = (p: Point) => Math.hypot(p[0] - ring[0]![0], p[1] - ring[0]![1]);
    if (d(ring[k]!) > d(ring[far]!)) far = k;
  }
  keep.add(0).add(far);
  run(0, far);
  run(far, n);
  return ring.filter((_, i) => keep.has(i));
}

/** A blob outlined along a pixel grid, as TotalSegmentator draws it. */
function stairOutline(seed: number): Point[] {
  let s = seed;
  const rand = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const out: Point[] = [];
  for (let a = 0; a < 120; a++) {
    const r = 40 + 8 * Math.sin(a / 7) + 3 * rand();
    const angle = (a / 120) * 2 * Math.PI;
    out.push([Math.round(200 + r * Math.cos(angle)), Math.round(200 + r * Math.sin(angle))]);
  }
  return out;
}

describe('simplifyOutline', () => {
  it('keeps the points Ramer-Douglas-Peucker keeps, at every tolerance', () => {
    for (const seed of [1, 7, 42]) {
      const ring = stairOutline(seed);
      const d = keepDistances(ring);
      for (const tol of [0.3, 0.75, 1, 1.5, 2, 3, 5]) {
        const reduced = simplifyOutline(ring, tol, d);
        const plain = plainRdp(ring, tol);
        // The same points, unless the plain method left fewer than three.
        if (plain.length >= 3) expect(reduced).toEqual(plain);
        expect(reduced.length).toBe(keptCount(d, tol));
      }
    }
  });

  it('keeps every point at 0, and fewer as the tolerance grows', () => {
    const ring = stairOutline(3);
    expect(simplifyOutline(ring, 0)).toEqual(ring);
    const counts = [0.5, 1, 2, 4].map((t) => simplifyOutline(ring, t).length);
    expect(counts).toEqual([...counts].sort((a, b) => b - a));
    expect(counts[0]!).toBeLessThan(ring.length);
  });

  it('never keeps fewer than three points', () => {
    const ring = stairOutline(5);
    expect(simplifyOutline(ring, 1e9)).toHaveLength(3);
    const square: Point[] = [
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
    ];
    expect(simplifyOutline(square, 1e9)).toHaveLength(3);
    expect(simplifyOutline(square.slice(0, 3), 1e9)).toHaveLength(3);
  });

  it('keeps every kept point within the tolerance of the outline it replaces', () => {
    const ring = stairOutline(11);
    const reduced = simplifyOutline(ring, 1.5);
    // Each point left out lies within 1.5 of the reduced outline.
    const onSeg = (p: Point, a: Point, b: Point) => {
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const t = Math.max(
        0,
        Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy)),
      );
      return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
    };
    for (const p of ring) {
      const best = Math.min(
        ...reduced.map((a, i) => onSeg(p, a, reduced[(i + 1) % reduced.length]!)),
      );
      expect(best).toBeLessThanOrEqual(1.5 + 1e-9);
    }
  });
});

describe('shownVertices', () => {
  const dense: Point[] = Array.from({ length: 40 }, (_, i) => [i * 2, 0] as Point);

  it('draws dots at least the gap apart along the outline', () => {
    const shown = shownVertices(dense, 10);
    expect(shown[0]).toBe(0);
    for (let k = 1; k < shown.length; k++) {
      const a = dense[shown[k - 1]!]!;
      const b = dense[shown[k]!]!;
      expect(Math.hypot(a[0] - b[0], a[1] - b[1])).toBeGreaterThanOrEqual(10);
    }
    expect(shown.length).toBeLessThan(dense.length);
  });

  it('draws every dot when they are far enough apart', () => {
    expect(shownVertices(dense, 2)).toHaveLength(dense.length);
    expect(shownVertices(dense, 0)).toHaveLength(dense.length);
  });

  it('always draws the dot being dragged, without its close neighbours', () => {
    const shown = shownVertices(dense, 10, 7);
    expect(shown).toContain(7);
    const p = dense[7]!;
    for (const i of shown) {
      if (i !== 7) expect(Math.abs(dense[i]![0] - p[0])).toBeGreaterThanOrEqual(10);
    }
  });

  it('leaves out a last dot that would sit on the first', () => {
    const ring: Point[] = [
      [0, 0],
      [50, 0],
      [50, 50],
      [0, 50],
      [0, 3],
    ];
    expect(shownVertices(ring, 10)).toEqual([0, 1, 2, 3]);
  });
});
