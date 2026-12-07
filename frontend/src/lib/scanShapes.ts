/**
 * A CT's shapes as they cut a coronal or sagittal plane: the shapes are drawn
 * on axial slices, so on the other views each one shows as the stretch of the
 * plane's line that lies inside it, on its slice's row. This is computed the
 * way the mask export fills shapes (backend scan_export.fill_polygon): a voxel
 * is in a shape when its centre is.
 */
import type { Point } from './geometry';
import { belongsToMode } from './editorMode';
import type { EditorAnnotation, WorkspaceMode } from '@/stores/editor/types';

export interface ShapeOnSlice {
  /** The slice (frame) the shape is on. */
  frame: number;
  /** Its outline, in annotation coordinates (polygons, and boxes as their corners). */
  points: Point[];
  color: string;
}

/**
 * The shapes the coronal and sagittal views draw: visible outlines and boxes,
 * in Shapes mode only, as the axial view. In Slice marks and Text modes the
 * shapes are hidden on every view.
 */
export function sideViewShapes(
  annotations: EditorAnnotation[],
  mode: WorkspaceMode,
): ShapeOnSlice[] {
  return annotations
    .filter(
      (a) =>
        belongsToMode(a.type, mode) &&
        a.visible !== false &&
        (a.type === 'polygon' || a.type === 'bounding_box') &&
        a.geometry.length >= 3,
    )
    .map((a) => ({ frame: a.frameNumber, points: a.geometry, color: a.labelColor }));
}

/** A run of voxels inside a shape, on one row of a coronal or sagittal view. */
export interface Span {
  row: number;
  from: number;
  /** One past the last voxel. */
  to: number;
  color: string;
}

/**
 * Where the shapes cut a plane: the coronal plane at row ``index`` (spans run
 * along x), or the sagittal plane at column ``index`` (spans run along y).
 * ``scale`` turns annotation coordinates into voxels. The view's row is the
 * slice (slice 0, the highest, at the top).
 */
export function planeSpans(
  shapes: ShapeOnSlice[],
  plane: 'coronal' | 'sagittal',
  index: number,
  scale: number,
  limit: number,
): Span[] {
  const line = index + 0.5;
  const out: Span[] = [];
  for (const shape of shapes) {
    const n = shape.points.length;
    if (n < 3) continue;
    // The coordinate the line is fixed in, and the one the spans run along.
    const fixed = (p: Point) => (plane === 'coronal' ? p[1] : p[0]) * scale;
    const along = (p: Point) => (plane === 'coronal' ? p[0] : p[1]) * scale;
    const at: number[] = [];
    for (let i = 0; i < n; i++) {
      const a = shape.points[i]!;
      const b = shape.points[(i + 1) % n]!;
      const fa = fixed(a);
      const fb = fixed(b);
      // Half-open, so a vertex on the line is counted once.
      if ((fa <= line && fb > line) || (fb <= line && fa > line)) {
        at.push(along(a) + ((line - fa) * (along(b) - along(a))) / (fb - fa));
      }
    }
    at.sort((p, q) => p - q);
    for (let i = 0; i + 1 < at.length; i += 2) {
      const from = Math.max(0, Math.ceil(at[i]! - 0.5));
      const to = Math.min(limit, Math.ceil(at[i + 1]! - 0.5));
      if (to > from) out.push({ row: shape.frame, from, to, color: shape.color });
    }
  }
  return out;
}
