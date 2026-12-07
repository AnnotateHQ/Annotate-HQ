import type { Point } from './geometry';

/** Distance from p to the segment a-b. */
function toSegment(p: Point, a: Point, b: Point): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  const t =
    len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/**
 * For each point of a closed outline, the largest distance at which the
 * Ramer-Douglas-Peucker method keeps it: simplifyOutline(ring, d) keeps the
 * points whose value is above d, which is exactly what the method gives with
 * tolerance d. Computed once per outline, so a slider can show every
 * tolerance at once.
 *
 * The outline is split at its first point and the point farthest from it, and
 * each half is split again at its point farthest from the chord, as the
 * method does. A point's value is the smaller of its own distance and its
 * parent's value: once a split is under the tolerance, nothing below it is
 * kept. Those two points, and the most distant point after them, are always
 * kept, so the outline keeps at least three points.
 */
export function keepDistances(ring: readonly Point[]): number[] {
  const n = ring.length;
  const out = new Array<number>(n).fill(Infinity);
  if (n <= 3) return out;
  out.fill(0);
  const first = ring[0]!;
  let far = 0;
  let farD = -1;
  for (let i = 1; i < n; i++) {
    const d = Math.hypot(ring[i]![0] - first[0], ring[i]![1] - first[1]);
    if (d > farD) {
      farD = d;
      far = i;
    }
  }
  out[0] = Infinity;
  out[far] = Infinity;
  // Indexes run past n - 1 on the way back to the first point: k is ring[k % n].
  const at = (k: number) => ring[k % n]!;
  const stack: [number, number, number][] = [
    [0, far, Infinity],
    [far, n, Infinity],
  ];
  while (stack.length > 0) {
    const [i, j, parent] = stack.pop()!;
    if (j - i < 2) continue;
    let m = -1;
    let md = -1;
    for (let k = i + 1; k < j; k++) {
      const d = toSegment(at(k), at(i), at(j));
      if (d > md) {
        md = d;
        m = k;
      }
    }
    const value = Math.min(md, parent);
    out[m % n] = value;
    stack.push([i, m, value], [m, j, value]);
  }
  let third = -1;
  for (let k = 0; k < n; k++) {
    if (out[k] !== Infinity && (third < 0 || out[k]! > out[third]!)) third = k;
  }
  if (third >= 0) out[third] = Infinity;
  return out;
}

/** The points of `ring` kept within `tolerance` (see keepDistances, which can
 *  be passed in when already computed). A tolerance of 0 or less keeps every
 *  point. */
export function simplifyOutline(
  ring: readonly Point[],
  tolerance: number,
  distances: readonly number[] = keepDistances(ring),
): Point[] {
  if (tolerance <= 0) return [...ring];
  return ring.filter((_, i) => distances[i]! > tolerance);
}

/** How many points simplifyOutline keeps for these distances. */
export function keptCount(distances: readonly number[], tolerance: number): number {
  if (tolerance <= 0) return distances.length;
  let n = 0;
  for (const d of distances) if (d > tolerance) n++;
  return n;
}

/**
 * The points of an outline whose dots are drawn: along the outline, a point
 * whose dot would sit within `gap` of the last one drawn is left out, so dense
 * outlines (TotalSegmentator, SAM2) show dots that can be told apart and
 * grabbed. Zooming in shows them all again. `keep`, when given, is always
 * drawn (the point being dragged), with the points too close to it left out.
 * Every point stays in the shape; only its dot is not drawn.
 */
export function shownVertices(geo: readonly Point[], gap: number, keep?: number): number[] {
  const n = geo.length;
  if (n === 0) return [];
  const near = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]) < gap;
  const shown = [0];
  for (let i = 1; i < n; i++) {
    if (!near(geo[i]!, geo[shown[shown.length - 1]!]!)) shown.push(i);
  }
  // The outline closes on its first point: the last dot must not sit on it.
  while (shown.length > 1 && near(geo[shown[shown.length - 1]!]!, geo[0]!)) shown.pop();
  if (keep === undefined || keep < 0 || keep >= n || shown.includes(keep)) return shown;
  const kept = geo[keep]!;
  return [...shown.filter((i) => !near(geo[i]!, kept)), keep].sort((a, b) => a - b);
}
