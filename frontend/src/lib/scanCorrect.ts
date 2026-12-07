/**
 * Correcting a CT object on the coronal or sagittal view. Shapes stay on axial
 * slices, where review, agreement, exports, tracking and training read them.
 * A stroke painted or erased on another view changes the voxels it covers on
 * each axial slice it crosses, and the object's outlines on those slices are
 * traced again from the voxels (lib/scanMask). Slices the stroke does not
 * cross are left as they are.
 */
import type { Point } from './geometry';
import { fillPolygons, traceOutlines } from './scanMask';
import type { EditorAnnotation } from '../stores/editor/types';

/** The view a stroke is drawn on. On the axial view, the numbers a stroke
 *  stores for a slice are voxel indices in that slice (row * columns + column). */
type SidePlane = 'coronal' | 'sagittal' | 'axial';

/**
 * The voxels a stroke covers, slice by slice: for each axial slice, the
 * columns (coronal view, at row ``index``) or rows (sagittal view, at column
 * ``index``) it covers there.
 */
export type Stroke = Map<number, Set<number>>;

/**
 * Stamps the brush (an ellipse of ``radius`` voxels across and down the view)
 * along the line from ``a`` to ``b`` (view voxels: across, slice) into the
 * stroke. ``across`` and ``slices`` bound the view.
 */
export function stampLine(
  stroke: Stroke,
  a: [number, number],
  b: [number, number],
  radius: [number, number],
  across: number,
  slices: number,
): void {
  const [ru, rz] = radius;
  const steps = Math.max(
    1,
    Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / Math.max(0.25, Math.min(ru, rz) / 2)),
  );
  for (let s = 0; s <= steps; s++) {
    const u = a[0] + ((b[0] - a[0]) * s) / steps;
    const z = a[1] + ((b[1] - a[1]) * s) / steps;
    const z0 = Math.max(0, Math.ceil(z - rz - 0.5));
    const z1 = Math.min(slices - 1, Math.floor(z + rz - 0.5));
    for (let zi = z0; zi <= z1; zi++) {
      const dz = (zi + 0.5 - z) / rz;
      const half = ru * Math.sqrt(Math.max(0, 1 - dz * dz));
      const u0 = Math.max(0, Math.ceil(u - half - 0.5));
      const u1 = Math.min(across - 1, Math.floor(u + half - 0.5));
      if (u1 < u0) continue;
      let row = stroke.get(zi);
      if (!row) stroke.set(zi, (row = new Set()));
      for (let ui = u0; ui <= u1; ui++) row.add(ui);
    }
  }
  // The stroke also covers every voxel the line passes through, each sharing a
  // side with the one before, so a stroke is one piece whatever the brush
  // size. A stamp above covers the voxel under its centre or nothing, so a
  // brush smaller than a voxel (a 2 mm brush on 3 mm voxels, for example)
  // would otherwise leave a dotted line, or a staircase touching only at the
  // corners, which traces as many separate shapes. A brush 0.5 to 0.8 voxel in
  // radius can also break at corners where the line passes between two voxel
  // centres.
  walkVoxels(a, b, (u, z) => {
    if (u < 0 || z < 0 || u >= across || z >= slices) return;
    let row = stroke.get(z);
    if (!row) stroke.set(z, (row = new Set()));
    row.add(u);
  });
}

/**
 * Visits the voxels the line from ``a`` to ``b`` passes through, in order,
 * each sharing a side with the one before. Where the line passes through a
 * corner, one of the two voxels beside that corner is visited as well, so two
 * consecutive voxels never touch only at a corner.
 */
function walkVoxels(
  a: [number, number],
  b: [number, number],
  visit: (u: number, z: number) => void,
): void {
  let u = Math.floor(a[0]);
  let z = Math.floor(a[1]);
  const uEnd = Math.floor(b[0]);
  const zEnd = Math.floor(b[1]);
  const du = b[0] - a[0];
  const dz = b[1] - a[1];
  const stepU = du > 0 ? 1 : -1;
  const stepZ = dz > 0 ? 1 : -1;
  // perU and perZ: how far along the line (0 to 1) it takes to cross one voxel
  // across or down. nextU and nextZ: where along the line it next crosses into
  // the neighbouring voxel.
  const perU = du !== 0 ? Math.abs(1 / du) : Infinity;
  const perZ = dz !== 0 ? Math.abs(1 / dz) : Infinity;
  let nextU = du !== 0 ? (stepU > 0 ? u + 1 - a[0] : a[0] - u) * perU : Infinity;
  let nextZ = dz !== 0 ? (stepZ > 0 ? z + 1 - a[1] : a[1] - z) * perZ : Infinity;
  visit(u, z);
  for (let left = Math.abs(uEnd - u) + Math.abs(zEnd - z); left > 0; left--) {
    // Never step past the end voxel's row or column, whatever the rounding.
    if (z === zEnd || (u !== uEnd && nextU < nextZ)) {
      u += stepU;
      nextU += perU;
    } else {
      z += stepZ;
      nextZ += perZ;
    }
    visit(u, z);
  }
}

export interface CorrectionGeometry {
  plane: SidePlane;
  /** The view's row (coronal) or column (sagittal). */
  index: number;
  /** Columns and rows of an axial slice. */
  nx: number;
  ny: number;
  /** Annotation units for one voxel, across and down an axial slice. */
  scale: [number, number];
}

/** One object to correct: its current shapes (on any slice) and a function
 *  that makes a new outline of it. */
export interface CorrectionObject {
  shapes: EditorAnnotation[];
  make: (frame: number, points: Point[]) => EditorAnnotation;
}

/**
 * What a stroke changes: the shapes it replaces and the outlines that take
 * their place, slice by slice and object by object. Painting adds the voxels
 * to each object given (one, in practice); erasing takes them from each.
 * ``holes`` counts the slices where an erase reached inside a shape, away from
 * its edge. Shapes cannot have holes, so those voxels stay, and a slice where
 * nothing else was erased is left unchanged.
 */
export function correct(
  objects: CorrectionObject[],
  stroke: Stroke,
  mode: 'paint' | 'erase',
  g: CorrectionGeometry,
): { removed: string[]; added: EditorAnnotation[]; holes: number } {
  const removed: string[] = [];
  const added: EditorAnnotation[] = [];
  let holes = 0;
  const [sx, sy] = g.scale;
  for (const object of objects) {
    for (const [z, covered] of stroke) {
      const onSlice = object.shapes.filter(
        (a) => a.frameNumber === z && a.type === 'polygon' && a.geometry.length >= 3,
      );
      if (mode === 'erase' && onSlice.length === 0) continue;
      const mask = fillPolygons(
        onSlice.map((a) => a.geometry.map(([x, y]) => [x / sx, y / sy] as Point)),
        g.nx,
        g.ny,
      );
      const changed: number[] = [];
      for (const u of covered) {
        const i =
          g.plane === 'coronal'
            ? g.index * g.nx + u
            : g.plane === 'sagittal'
              ? u * g.nx + g.index
              : u;
        const v = mode === 'paint' ? 1 : 0;
        if (mask[i] !== v) {
          mask[i] = v;
          changed.push(i);
        }
      }
      if (changed.length === 0) continue;
      const outlines = traceOutlines(mask, g.nx, g.ny);
      if (mode === 'erase') {
        // Tracing the outline again fills any hole, so voxels erased away from
        // the edge come back. Such slices are counted in `holes`, so the caller
        // can tell the person why the erase had no effect there.
        const back = fillPolygons(outlines, g.nx, g.ny);
        const gone = changed.filter((i) => !back[i]).length;
        if (gone < changed.length) holes++;
        if (gone === 0) continue;
      }
      removed.push(...onSlice.map((a) => a.id));
      for (const outline of outlines) {
        added.push(
          object.make(
            z,
            outline.map(([x, y]) => [x * sx, y * sy] as Point),
          ),
        );
      }
    }
  }
  return { removed, added, holes };
}
