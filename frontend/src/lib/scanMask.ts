/**
 * A CT slice's shapes as voxels and back: filled into a mask the way the mask
 * export reads them (backend scan_export.fill_polygon: a voxel is inside a
 * shape when its centre is), and a mask traced back into outlines along the
 * voxels' edges. An outline traced from a mask fills back to exactly that
 * mask, so a correction made on another view changes the voxels it touched
 * and no others.
 *
 * Points here are in voxels, x then y (voxel (x, y) spans x..x+1, y..y+1).
 */
import type { Point } from './geometry';

/** Fill polygons into a mask of nx columns by ny rows (1 inside). */
export function fillPolygons(
  polygons: Point[][],
  nx: number,
  ny: number,
  into: Uint8Array = new Uint8Array(nx * ny),
): Uint8Array {
  for (const poly of polygons) {
    const n = poly.length;
    if (n < 3) continue;
    let ymin = Infinity;
    let ymax = -Infinity;
    for (const [, y] of poly) {
      if (y < ymin) ymin = y;
      if (y > ymax) ymax = y;
    }
    const r0 = Math.max(0, Math.ceil(ymin - 0.5));
    const r1 = Math.min(ny - 1, Math.floor(ymax - 0.5));
    const xs: number[] = [];
    for (let r = r0; r <= r1; r++) {
      const line = r + 0.5;
      xs.length = 0;
      for (let i = 0; i < n; i++) {
        const [xa, ya] = poly[i]!;
        const [xb, yb] = poly[(i + 1) % n]!;
        // Half-open, so a vertex on the line is counted once.
        if ((ya <= line && yb > line) || (yb <= line && ya > line)) {
          xs.push(xa + ((line - ya) * (xb - xa)) / (yb - ya));
        }
      }
      xs.sort((a, b) => a - b);
      for (let i = 0; i + 1 < xs.length; i += 2) {
        const from = Math.max(0, Math.ceil(xs[i]! - 0.5));
        const to = Math.min(nx, Math.ceil(xs[i + 1]! - 0.5));
        for (let c = from; c < to; c++) into[r * nx + c] = 1;
      }
    }
  }
  return into;
}

// Headings, clockwise on screen (y down): east, south, west, north.
const DX = [1, 0, -1, 0];
const DY = [0, 1, 0, -1];

/**
 * The outlines of a mask: one for each piece (voxels joined side to side),
 * along the outer edge of its voxels, largest first. Holes are filled, since a
 * shape cannot have one.
 */
export function traceOutlines(mask: Uint8Array, nx: number, ny: number): Point[][] {
  const piece = new Int32Array(nx * ny);
  const outlines: { points: Point[]; size: number }[] = [];
  let count = 0;
  const queue: number[] = [];
  for (let start = 0; start < nx * ny; start++) {
    if (!mask[start] || piece[start]) continue;
    count++;
    // Collect the piece's voxels: those joined to it through shared sides.
    piece[start] = count;
    queue.length = 0;
    queue.push(start);
    for (let q = 0; q < queue.length; q++) {
      const i = queue[q]!;
      const x = i % nx;
      const y = (i - x) / nx;
      const near = [
        x > 0 ? i - 1 : -1,
        x < nx - 1 ? i + 1 : -1,
        y > 0 ? i - nx : -1,
        y < ny - 1 ? i + nx : -1,
      ];
      for (const j of near) {
        if (j >= 0 && mask[j] && !piece[j]) {
          piece[j] = count;
          queue.push(j);
        }
      }
    }
    outlines.push({
      points: outerEdge(piece, count, start % nx, Math.floor(start / nx), nx, ny),
      size: queue.length,
    });
  }
  return outlines.sort((a, b) => b.size - a.size).map((o) => o.points);
}

/** The outer edge of piece ``k``, traced from the top left corner of its first
 *  voxel (topmost, then leftmost), with the piece on the right of the
 *  direction of travel. */
function outerEdge(
  piece: Int32Array,
  k: number,
  x0: number,
  y0: number,
  nx: number,
  ny: number,
): Point[] {
  const inside = (x: number, y: number) =>
    x >= 0 && y >= 0 && x < nx && y < ny && piece[y * nx + x] === k;
  // The voxels ahead of a corner, on the left and the right of the heading.
  const ahead = (cx: number, cy: number, d: number): [boolean, boolean] => {
    if (d === 0) return [inside(cx, cy - 1), inside(cx, cy)];
    if (d === 1) return [inside(cx, cy), inside(cx - 1, cy)];
    if (d === 2) return [inside(cx - 1, cy), inside(cx - 1, cy - 1)];
    return [inside(cx - 1, cy - 1), inside(cx, cy - 1)];
  };
  const points: Point[] = [];
  let cx = x0;
  let cy = y0;
  let d = 0;
  const most = 4 * (nx + 1) * (ny + 1);
  for (let step = 0; step < most; step++) {
    cx += DX[d]!;
    cy += DY[d]!;
    const [left, right] = ahead(cx, cy, d);
    // Nothing ahead on the right: turn right. Both ahead: turn left.
    // Where two voxels meet only at this corner, the right turn keeps to the
    // voxel just passed.
    const next = !right ? (d + 1) % 4 : left ? (d + 3) % 4 : d;
    if (next !== d) points.push([cx, cy]);
    d = next;
    if (cx === x0 && cy === y0 && d === 0) break;
  }
  return points;
}
