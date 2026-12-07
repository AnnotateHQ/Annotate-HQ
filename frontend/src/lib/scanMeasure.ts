/**
 * Measuring on a CT's views, in the patient's own units: lengths and angles in
 * mm and degrees from the voxel spacing, an ellipse's area and the values
 * inside it (mean, spread, lowest, highest, in HU for a CT), and the volume
 * each label's shapes enclose. A measurement is made on the axial view or on a
 * side view. Points are in voxels of that view, column then row, not rounded:
 * x and y on an axial slice, x and the slice on a coronal plane, y and the
 * slice on a sagittal plane.
 */
import type { Point } from './geometry';
import type { ScanVolume } from './scanVolume';
import { fillPolygons } from './scanMask';

export type XY = [number, number];

/** The view a measurement was made on, and where that view is: ``z`` is the
 *  axial slice, or for a side view the plane's row (coronal) or column
 *  (sagittal). Without ``plane``, the axial view. */
interface MeasureOn {
  id: string;
  z: number;
  plane?: SidePlane;
  /** Who made it, for a measurement of someone else's (shown to those who see
   *  every annotator's work). The user's own have none. */
  createdById?: string | null;
}

export type SidePlane = 'coronal' | 'sagittal';

export type Measure =
  | (MeasureOn & { kind: 'length'; a: XY; b: XY })
  | (MeasureOn & { kind: 'angle'; a: XY; vertex: XY; b: XY })
  /** The ellipse inside the box from ``a`` to ``b``. */
  | (MeasureOn & { kind: 'ellipse'; a: XY; b: XY });

type Spacing = [number, number, number];

/** The spacing across a view's columns, then its rows, then between its planes:
 *  what lengths, angles and areas on that view are measured with. */
export function viewSpacing(plane: SidePlane | undefined, spacing: Spacing): Spacing {
  const [sx, sy, sz] = spacing;
  if (plane === 'coronal') return [sx, sz, sy];
  if (plane === 'sagittal') return [sy, sz, sx];
  return spacing;
}

/** Where a measurement is, for the list: its slice, or its side view's plane. */
export function measurePlace(m: Measure): string {
  if (m.plane === 'coronal') return `Coronal row ${m.z + 1}`;
  if (m.plane === 'sagittal') return `Sagittal column ${m.z + 1}`;
  return `Slice ${m.z + 1}`;
}

/** A length in mm, on the view it was drawn on. */
export function measureLength(m: Measure & { kind: 'length' }, spacing: Spacing): number {
  return lengthMm(m.a, m.b, viewSpacing(m.plane, spacing));
}

/** An angle in degrees, on the view it was drawn on. */
export function measureAngle(m: Measure & { kind: 'angle' }, spacing: Spacing): number {
  return angleDeg(m.a, m.vertex, m.b, viewSpacing(m.plane, spacing));
}

/** The values inside an ellipse, on the view it was drawn on. */
export function measureEllipse(
  volume: ScanVolume,
  m: Measure & { kind: 'ellipse' },
  spacing: Spacing,
): RegionStats | null {
  return ellipseStats(volume, m.z, m.a, m.b, spacing, m.plane);
}

/** A length on a slice, in mm. */
export function lengthMm(a: XY, b: XY, spacing: Spacing): number {
  return Math.hypot((b[0] - a[0]) * spacing[0], (b[1] - a[1]) * spacing[1]);
}

/** The angle at ``vertex`` between the lines to ``a`` and ``b``, in degrees
 *  (0 to 180), measured in mm so non-square voxels do not bend it. */
export function angleDeg(a: XY, vertex: XY, b: XY, spacing: Spacing): number {
  const ux = (a[0] - vertex[0]) * spacing[0];
  const uy = (a[1] - vertex[1]) * spacing[1];
  const vx = (b[0] - vertex[0]) * spacing[0];
  const vy = (b[1] - vertex[1]) * spacing[1];
  const nu = Math.hypot(ux, uy);
  const nv = Math.hypot(vx, vy);
  if (nu === 0 || nv === 0) return 0;
  const cos = Math.min(1, Math.max(-1, (ux * vx + uy * vy) / (nu * nv)));
  return (Math.acos(cos) * 180) / Math.PI;
}

export interface RegionStats {
  /** Voxels whose centre lies inside. */
  count: number;
  mean: number;
  sd: number;
  min: number;
  max: number;
  /** The ellipse's own area, mm² (not the voxels counted). */
  areaMm2: number;
}

/**
 * The values inside the ellipse in the box from ``a`` to ``b`` on axial slice
 * ``z``, or with ``plane`` on that side view's plane ``z``: every voxel whose
 * centre is inside. Null when no voxel's centre is.
 */
export function ellipseStats(
  volume: ScanVolume,
  z: number,
  a: XY,
  b: XY,
  spacing: Spacing,
  plane?: SidePlane,
): RegionStats | null {
  const [nz, ny, nx] = volume.shape;
  // The view's columns and rows, how many planes it has, and where a voxel
  // of it is in the volume.
  const [cols, rows, planes] =
    plane === 'coronal' ? [nx, nz, ny] : plane === 'sagittal' ? [ny, nz, nx] : [nx, ny, nz];
  const at =
    plane === 'coronal'
      ? (u: number, v: number) => (v * ny + z) * nx + u
      : plane === 'sagittal'
        ? (u: number, v: number) => (v * ny + u) * nx + z
        : (u: number, v: number) => (z * ny + v) * nx + u;
  spacing = viewSpacing(plane, spacing);
  if (z < 0 || z >= planes) return null;
  const cx = (a[0] + b[0]) / 2;
  const cy = (a[1] + b[1]) / 2;
  const rx = Math.abs(b[0] - a[0]) / 2;
  const ry = Math.abs(b[1] - a[1]) / 2;
  if (rx === 0 || ry === 0) return null;
  const areaMm2 = Math.PI * rx * spacing[0] * ry * spacing[1];
  const x0 = Math.max(0, Math.floor(cx - rx));
  const x1 = Math.min(cols - 1, Math.ceil(cx + rx));
  const y0 = Math.max(0, Math.floor(cy - ry));
  const y1 = Math.min(rows - 1, Math.ceil(cy + ry));
  let count = 0;
  let sum = 0;
  let sum2 = 0;
  let min = Infinity;
  let max = -Infinity;
  for (let y = y0; y <= y1; y++) {
    const dy = (y + 0.5 - cy) / ry;
    for (let x = x0; x <= x1; x++) {
      const dx = (x + 0.5 - cx) / rx;
      if (dx * dx + dy * dy > 1) continue;
      const value = volume.voxels[at(x, y)]!;
      count++;
      sum += value;
      sum2 += value * value;
      if (value < min) min = value;
      if (value > max) max = value;
    }
  }
  if (count === 0) return null;
  const mean = sum / count;
  const sd = Math.sqrt(Math.max(0, sum2 / count - mean * mean));
  return { count, mean, sd, min, max, areaMm2 };
}

export interface ShapeForVolume {
  labelId: string;
  labelName: string;
  color: string;
  frame: number;
  /** Outline in annotation coordinates. */
  points: Point[];
}

export interface LabelVolume {
  labelId: string;
  labelName: string;
  color: string;
  /** Slices with at least one of its shapes. */
  slices: number;
  /** mL: the voxels its shapes cover, times a voxel's volume. */
  ml: number;
}

/**
 * The volume each label's shapes enclose: the voxels they cover, slice by
 * slice, as the mask export counts them (a voxel is inside when its centre
 * is; annotation coordinates times ``scale`` give voxels), times a voxel's
 * volume. A voxel two shapes of one label cover counts once.
 */
export function labelVolumes(
  shapes: ShapeForVolume[],
  scale: number,
  spacing: Spacing,
  nx: number,
  ny: number,
): LabelVolume[] {
  const voxelMm3 = spacing[0] * spacing[1] * spacing[2];
  const byLabel = new Map<string, { first: ShapeForVolume; frames: Map<number, Point[][]> }>();
  for (const s of shapes) {
    if (s.points.length < 3) continue;
    let v = byLabel.get(s.labelId);
    if (!v) byLabel.set(s.labelId, (v = { first: s, frames: new Map() }));
    const polys = v.frames.get(s.frame) ?? [];
    polys.push(s.points.map(([x, y]) => [x * scale, y * scale] as Point));
    v.frames.set(s.frame, polys);
  }
  const mask = new Uint8Array(nx * ny);
  const out: LabelVolume[] = [];
  for (const { first, frames } of byLabel.values()) {
    let voxels = 0;
    for (const polys of frames.values()) {
      // The shapes fill only the rows between their highest and lowest points, so only those
      // rows are counted and cleared again, not the whole slice.
      let ymin = Infinity;
      let ymax = -Infinity;
      for (const poly of polys) {
        for (const [, y] of poly) {
          if (y < ymin) ymin = y;
          if (y > ymax) ymax = y;
        }
      }
      const r0 = Math.max(0, Math.ceil(ymin - 0.5));
      const r1 = Math.min(ny - 1, Math.floor(ymax - 0.5));
      if (r1 < r0) continue;
      fillPolygons(polys, nx, ny, mask);
      const end = (r1 + 1) * nx;
      for (let i = r0 * nx; i < end; i++) {
        voxels += mask[i]!;
        mask[i] = 0;
      }
    }
    out.push({
      labelId: first.labelId,
      labelName: first.labelName,
      color: first.color,
      slices: frames.size,
      ml: (voxels * voxelMm3) / 1000,
    });
  }
  return out.sort((p, q) => q.ml - p.ml);
}
