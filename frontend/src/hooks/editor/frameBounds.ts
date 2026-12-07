import type { Point } from '@/lib/geometry';

/**
 * Rules that keep drawn geometry inside the frame. The dark area around the
 * video takes clicks like the video does, so without these rules a point placed
 * there, or a vertex dragged there, would be stored outside the image and end
 * up in exports.
 *
 * These are pure functions, so the canvas hook only calls them and the rules
 * can be tested on their own.
 */

/** The frame, in annotation space: [0, width] x [0, height]. */
export interface FrameSize {
  width: number;
  height: number;
}

/** Returns `pt` moved to the nearest point on the frame (the edges count as on the frame). */
export function clampToFrame(pt: Point, frame: FrameSize): Point {
  return [Math.min(Math.max(pt[0], 0), frame.width), Math.min(Math.max(pt[1], 0), frame.height)];
}

/**
 * Returns the move `[dx, dy]` reduced so that every point of `geometry` stays
 * on the frame. A dragged shape stops whole at the edge, instead of only the
 * points that cross the edge being flattened against it.
 */
export function clampMove(geometry: Point[], dx: number, dy: number, frame: FrameSize): Point {
  if (geometry.length === 0) return [dx, dy];
  const xs = geometry.map((p) => p[0]);
  const ys = geometry.map((p) => p[1]);
  const clampAxis = (d: number, lo: number, hi: number, max: number) => {
    // A shape that is already past an edge can move back towards the frame,
    // but never further out.
    const minD = Math.min(0, -lo);
    const maxD = Math.max(0, max - hi);
    return Math.min(Math.max(d, minD), maxD);
  };
  return [
    clampAxis(dx, Math.min(...xs), Math.max(...xs), frame.width),
    clampAxis(dy, Math.min(...ys), Math.max(...ys), frame.height),
  ];
}

/** Below this many screen pixels on a side, a rectangle is a click, not a box. */
const MIN_BOX_SCREEN_PX = 3;

/**
 * Whether the box from `a` to `b` is too small to save, so that a plain click
 * with the rectangle tool does not create a zero-size box. The size is measured
 * in screen pixels (`invScale` is annotation pixels per screen pixel), so a
 * small object can still be boxed when zoomed in, and a slight hand movement
 * during a click never makes a box.
 */
export function isTooSmallForBox(a: Point, b: Point, invScale: number): boolean {
  const min = MIN_BOX_SCREEN_PX * invScale;
  return Math.abs(b[0] - a[0]) < min || Math.abs(b[1] - a[1]) < min;
}
