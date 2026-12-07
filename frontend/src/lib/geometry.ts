/** Pure 2D geometry helpers for the annotation canvas (no React/Konva deps). */

/**
 * An [x, y] pair. Tuple-typed (not number[]) so element access is index-checked:
 * under noUncheckedIndexedAccess, p[0]/p[1] on a tuple stay `number` while
 * arbitrary-array indexing would be `number | undefined`.
 */
export type Point = [number, number];

/* ── Polygon splitting: cut a polygon in two along a drawn line ── */

/** The points without one equal to the point before it (the last compared with the first). */
function withoutRepeats(points: Point[]): Point[] {
  return points.filter((p, i) => {
    const prev = points[(i + points.length - 1) % points.length]!;
    return points.length === 1 || p[0] !== prev[0] || p[1] !== prev[1];
  });
}

function polygonArea(points: Point[]): number {
  let twice = 0;
  for (let i = 0; i < points.length; i++) {
    const [x1, y1] = points[i]!;
    const [x2, y2] = points[(i + 1) % points.length]!;
    twice += x1 * y2 - x2 * y1;
  }
  return Math.abs(twice) / 2;
}

/**
 * Cuts `polygon` in two along the line through `lineA` and `lineB`. Where that
 * line crosses the shape more than twice (a U cut across one arm), only the
 * stretch of it inside the shape that holds the middle of the drawn line cuts:
 * the other arm is left whole. Returns null when the two points are the same,
 * or when that stretch does not divide the shape.
 */
export function splitPolygonByLine(
  polygon: Point[],
  lineA: Point,
  lineB: Point,
): [Point[], Point[]] | null {
  const dx = lineB[0] - lineA[0];
  const dy = lineB[1] - lineA[1];
  if ((dx === 0 && dy === 0) || polygon.length < 3) return null;
  // side > 0 = left, < 0 = right. A vertex on the line counts as left, so a line
  // through a vertex crosses the outline once there, not twice.
  const side = (pt: Point) => dx * (pt[1] - lineA[1]) - dy * (pt[0] - lineA[0]);
  // How far along the line a point is.
  const along = (pt: Point) => dx * (pt[0] - lineA[0]) + dy * (pt[1] - lineA[1]);

  const n = polygon.length;
  const crossings: { edge: number; point: Point; at: number }[] = [];
  for (let i = 0; i < n; i++) {
    // Both indexes are within bounds: i < n, and (i + 1) % n < n.
    const p = polygon[i]!;
    const q = polygon[(i + 1) % n]!;
    const sp = side(p);
    const sq = side(q);
    if (sp >= 0 === sq >= 0) continue;
    const t = sp / (sp - sq);
    const point: Point = [p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])];
    crossings.push({ edge: i, point, at: along(point) });
  }
  // Along the line, the crossings pair up into the stretches inside the shape.
  crossings.sort((a, b) => a.at - b.at);
  const mid = along([(lineA[0] + lineB[0]) / 2, (lineA[1] + lineB[1]) / 2]);
  let pair: [(typeof crossings)[number], (typeof crossings)[number]] | null = null;
  for (let k = 0; k + 1 < crossings.length; k += 2) {
    const enter = crossings[k]!;
    const leave = crossings[k + 1]!;
    if (enter.at <= mid && mid <= leave.at) {
      pair = enter.edge < leave.edge ? [enter, leave] : [leave, enter];
      break;
    }
  }
  if (!pair) return null;
  const [c1, c2] = pair;

  // The outline from the first cut to the second, and from the second back round
  // to the first, each closed by the cut.
  const first: Point[] = [c1.point];
  for (let i = c1.edge + 1; i <= c2.edge; i++) first.push(polygon[i]!);
  first.push(c2.point);
  const second: Point[] = [c2.point];
  for (let i = c2.edge + 1; i <= c1.edge + n; i++) second.push(polygon[i % n]!);
  second.push(c1.point);

  const parts = [withoutRepeats(first), withoutRepeats(second)] as [Point[], Point[]];
  if (parts.some((part) => part.length < 3 || polygonArea(part) === 0)) return null;
  return parts;
}

/* ── Point-in-polygon (ray casting) ── */
export function isPointInPolygon(pt: Point, polygon: Point[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    // Both indexes are within bounds (j is the index before i, wrapping round).
    const [xi, yi] = polygon[i]!;
    const [xj, yj] = polygon[j]!;
    const intersect =
      yi > pt[1] !== yj > pt[1] && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}
