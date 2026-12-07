import { isPointInPolygon, type Point } from './geometry';
import { shownVertices } from './simplifyOutline';

/**
 * Pure geometry/hit-testing used by the annotation canvas pointer handlers,
 * and where the video sits in the canvas as it is zoomed and panned.
 * Kept free of React/Konva so the decision logic behind select / draw / edit /
 * slice can be unit-tested without rendering a canvas.
 */

/** Minimal shape needed for hit-testing (EditorAnnotation satisfies this). */
export interface HitShape {
  id: string;
  type: string;
  geometry: Point[];
}

/** A width and a height, in pixels. */
export interface Size {
  width: number;
  height: number;
}

/** A pan of the view, in screen pixels. */
export interface Pan {
  x: number;
  y: number;
}

/** Where the video is drawn in the canvas: `scale` turns video pixels into
 *  screen pixels, and `left`/`top` are where its top-left corner lands. */
export interface ViewTransform {
  scale: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Fits the whole video into the canvas, centred, then applies the zoom and
 *  pan. The video layer, the shapes and the pointer all use this, so the
 *  picture and the shapes on it cannot drift apart. */
export function viewTransform(canvas: Size, video: Size, zoom: number, pan: Pan): ViewTransform {
  const scale = Math.min(canvas.width / video.width, canvas.height / video.height) * zoom;
  const width = video.width * scale;
  const height = video.height * scale;
  return {
    scale,
    width,
    height,
    left: (canvas.width - width) / 2 + pan.x,
    top: (canvas.height - height) / 2 + pan.y,
  };
}

/** The pan that keeps the video point under `at` (canvas pixels) in place
 *  when the zoom changes from `zoom` to `nextZoom`, as a wheel zoom needs. */
export function panForZoomAt(
  canvas: Size,
  video: Size,
  zoom: number,
  pan: Pan,
  nextZoom: number,
  at: Pan,
): Pan {
  const before = viewTransform(canvas, video, zoom, pan);
  const [vx, vy] = videoPointFromScreen(at.x, at.y, before.left, before.top, before.scale);
  const after = viewTransform(canvas, video, nextZoom, { x: 0, y: 0 });
  return { x: at.x - vx * after.scale - after.left, y: at.y - vy * after.scale - after.top };
}

/**
 * Pans the view with a mouse drag, from the press until the button is
 * released. Each move sets the pan to `origin` plus the distance the mouse has
 * moved. `origin` is the pan when the press began. The caller reads it from
 * the store rather than from the last render, so a drag right after a wheel
 * zoom starts from the current view.
 */
export function followPanDrag(
  press: { clientX: number; clientY: number },
  origin: Pan,
  onPan: (pan: Pan) => void,
  onEnd?: () => void,
): void {
  const startX = press.clientX - origin.x;
  const startY = press.clientY - origin.y;
  const onMove = (ev: MouseEvent) => onPan({ x: ev.clientX - startX, y: ev.clientY - startY });
  const onUp = () => {
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', onUp);
    onEnd?.();
  };
  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', onUp);
}

/** Screen-space point (relative to the canvas wrapper) -> video-space coordinates. */
export function videoPointFromScreen(
  screenX: number,
  screenY: number,
  offsetX: number,
  offsetY: number,
  scale: number,
): Point {
  return [(screenX - offsetX) / scale, (screenY - offsetY) / scale];
}

/** Topmost polygon/polyline vertex or bounding-box handle under the point
 *  (front-to-back). With `dotGap`, only the vertices whose dot is drawn
 *  (shownVertices) can be hit, the nearest one of the shape. */
export function hitTestVertex(
  videoPt: Point,
  shapes: HitShape[],
  hitRadius: number,
  dotGap = 0,
): { annotationId: string; index: number; type: 'vertex' | 'resize' } | null {
  for (let ai = shapes.length - 1; ai >= 0; ai--) {
    // The index is within bounds, so the non-null assertion is safe. The loops
    // below use the same pattern.
    const ann = shapes[ai]!;

    if (ann.type === 'polygon' || ann.type === 'polyline') {
      if (dotGap > 0) {
        let best = -1;
        let bestD = hitRadius;
        for (const i of shownVertices(ann.geometry, dotGap)) {
          const [px, py] = ann.geometry[i]!;
          const d = Math.hypot(videoPt[0] - px, videoPt[1] - py);
          if (d < bestD) {
            bestD = d;
            best = i;
          }
        }
        if (best >= 0) return { annotationId: ann.id, index: best, type: 'vertex' };
      } else {
        for (let i = 0; i < ann.geometry.length; i++) {
          const [px, py] = ann.geometry[i]!;
          const dx = videoPt[0] - px;
          const dy = videoPt[1] - py;
          if (Math.sqrt(dx * dx + dy * dy) < hitRadius) {
            return { annotationId: ann.id, index: i, type: 'vertex' };
          }
        }
      }
    }

    if (ann.type === 'bounding_box' && ann.geometry.length >= 4) {
      // Handles 0-3 are the corners and 4-7 the edge midpoints. The length
      // check above guarantees that corners 0 and 2 exist.
      const [p0, , p2] = ann.geometry as [Point, Point, Point, ...Point[]];
      const bx = Math.min(p0[0], p2[0]);
      const by = Math.min(p0[1], p2[1]);
      const bw = Math.abs(p2[0] - p0[0]);
      const bh = Math.abs(p2[1] - p0[1]);

      const handles: Point[] = [
        [bx, by],
        [bx + bw, by],
        [bx + bw, by + bh],
        [bx, by + bh],
        [bx + bw / 2, by],
        [bx + bw, by + bh / 2],
        [bx + bw / 2, by + bh],
        [bx, by + bh / 2],
      ];

      for (let i = 0; i < handles.length; i++) {
        const [hx, hy] = handles[i]!;
        const dx = videoPt[0] - hx;
        const dy = videoPt[1] - hy;
        if (Math.sqrt(dx * dx + dy * dy) < hitRadius) {
          return { annotationId: ann.id, index: i, type: 'resize' };
        }
      }
    }
  }
  return null;
}

/** Topmost annotation whose body contains the point (point/bbox/polygon), front-to-back. */
export function hitTestAnnotation<T extends HitShape>(
  videoPt: Point,
  shapes: T[],
  pointHitRadius: number,
): T | null {
  for (let ai = shapes.length - 1; ai >= 0; ai--) {
    const ann = shapes[ai]!;
    if (ann.type === 'point' && ann.geometry.length > 0) {
      const [gx, gy] = ann.geometry[0]!;
      const dx = videoPt[0] - gx;
      const dy = videoPt[1] - gy;
      if (Math.sqrt(dx * dx + dy * dy) < pointHitRadius) return ann;
    } else if (ann.type === 'bounding_box' && ann.geometry.length >= 4) {
      const [c0, , c2] = ann.geometry as [Point, Point, Point, ...Point[]];
      const bx = Math.min(c0[0], c2[0]);
      const by = Math.min(c0[1], c2[1]);
      const bw = Math.abs(c2[0] - c0[0]);
      const bh = Math.abs(c2[1] - c0[1]);
      if (videoPt[0] >= bx && videoPt[0] <= bx + bw && videoPt[1] >= by && videoPt[1] <= by + bh)
        return ann;
    } else if (ann.type === 'polygon' || ann.type === 'polyline') {
      if (isPointInPolygon(videoPt, ann.geometry)) return ann;
    }
  }
  return null;
}

/** Closest edge of the selected polygon/polyline within range, with the projected insert point. */
export function hitTestEdge(
  videoPt: Point,
  selected: HitShape | null | undefined,
  edgeHitDist: number,
): { annotationId: string; edgeIndex: number; insertPt: Point } | null {
  if (!selected || (selected.type !== 'polygon' && selected.type !== 'polyline')) return null;
  const pts = selected.geometry;
  let bestDist = Infinity;
  let bestEdge = -1;
  let bestPt: Point = [0, 0];

  const len = selected.type === 'polygon' ? pts.length : pts.length - 1;
  for (let i = 0; i < len; i++) {
    // Both indexes are within bounds: len <= pts.length, and
    // (i + 1) % pts.length wraps around.
    const p1 = pts[i]!;
    const p2 = pts[(i + 1) % pts.length]!;
    const dx = p2[0] - p1[0];
    const dy = p2[1] - p1[1];
    const lengthSq = dx * dx + dy * dy;
    let t = lengthSq === 0 ? 0 : ((videoPt[0] - p1[0]) * dx + (videoPt[1] - p1[1]) * dy) / lengthSq;
    t = Math.max(0, Math.min(1, t));
    const cx = p1[0] + t * dx;
    const cy = p1[1] + t * dy;
    const dist = Math.sqrt((videoPt[0] - cx) ** 2 + (videoPt[1] - cy) ** 2);
    if (dist < edgeHitDist && dist < bestDist) {
      bestDist = dist;
      bestEdge = i;
      bestPt = [cx, cy];
    }
  }
  return bestEdge >= 0
    ? { annotationId: selected.id, edgeIndex: bestEdge, insertPt: bestPt }
    : null;
}

/**
 * Rebuild a polygon after a Shift+click boundary redraw: the drawn points replace
 * whichever arc (between the start and end vertices) is shorter. Returns null when
 * there are too few drawn points or the result would be degenerate.
 */
export function mergePolygonBoundary(
  originalGeometry: Point[],
  startVertexIdx: number,
  endVertexIdx: number,
  drawnPts: Point[],
): Point[] | null {
  if (drawnPts.length < 2) return null;
  const n = originalGeometry.length;

  // Snap the end point to the exact vertex position and include it. Callers
  // pass a vertex index hit-tested on this same geometry, but a stale index
  // returns null instead of failing.
  const endVertex = originalGeometry[endVertexIdx];
  if (!endVertex) return null;
  const allPts = [...drawnPts, endVertex];

  const lo = Math.min(startVertexIdx, endVertexIdx);
  const hi = Math.max(startVertexIdx, endVertexIdx);

  // Orient drawn points from lo -> hi.
  const fwd = startVertexIdx <= endVertexIdx ? allPts : [...allPts].reverse();

  // Option A: replace the inner arc (lo..hi) with the drawn points.
  const optA = [...originalGeometry.slice(0, lo), ...fwd, ...originalGeometry.slice(hi + 1)];

  // Option B: replace the outer arc (the one that wraps around) and keep lo..hi
  // from the original.
  const reversedMiddle = fwd.slice(1, -1).reverse();
  const optB = [...originalGeometry.slice(lo, hi + 1), ...reversedMiddle];

  // Choose whichever replaces the shorter original arc.
  const innerLen = hi - lo;
  const outerLen = n - innerLen;
  const newGeo = innerLen <= outerLen ? optA : optB;

  if (newGeo.length < 3) return null;
  return newGeo;
}
