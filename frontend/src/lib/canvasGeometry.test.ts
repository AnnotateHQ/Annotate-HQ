import { describe, it, expect, vi } from 'vitest';
import {
  followPanDrag,
  panForZoomAt,
  viewTransform,
  videoPointFromScreen,
  hitTestVertex,
  hitTestAnnotation,
  hitTestEdge,
  mergePolygonBoundary,
  type HitShape,
} from './canvasGeometry';
import type { Point } from './geometry';

describe('videoPointFromScreen', () => {
  it('inverts the stage offset + scale transform', () => {
    // a video point at (10,20) drawn at scale 2 with offset (5,5) lands at screen (25,45)
    expect(videoPointFromScreen(25, 45, 5, 5, 2)).toEqual([10, 20]);
  });
});

const poly: HitShape = {
  id: 'p',
  type: 'polygon',
  geometry: [
    [0, 0],
    [10, 0],
    [10, 10],
    [0, 10],
  ],
};
const box: HitShape = {
  id: 'b',
  type: 'bounding_box',
  geometry: [
    [0, 0],
    [10, 0],
    [10, 10],
    [0, 10],
  ],
};
const point: HitShape = { id: 'pt', type: 'point', geometry: [[5, 5]] };

describe('hitTestVertex', () => {
  it('finds a polygon vertex within the radius', () => {
    expect(hitTestVertex([0.5, 0.5], [poly], 2)).toEqual({
      annotationId: 'p',
      index: 0,
      type: 'vertex',
    });
  });

  it('returns null when no vertex is close enough', () => {
    expect(hitTestVertex([5, 5], [poly], 2)).toBeNull();
  });

  it('detects bounding-box corner + edge-midpoint resize handles', () => {
    expect(hitTestVertex([0, 0], [box], 2)).toEqual({
      annotationId: 'b',
      index: 0,
      type: 'resize',
    });
    // edge midpoint index 4 is the top-center handle at (5,0)
    expect(hitTestVertex([5, 0], [box], 2)).toEqual({
      annotationId: 'b',
      index: 4,
      type: 'resize',
    });
  });

  it('returns the topmost (last) shape when vertices overlap', () => {
    const a: HitShape = { id: 'a', type: 'polygon', geometry: [[0, 0]] };
    const b: HitShape = { id: 'b', type: 'polygon', geometry: [[0, 0]] };
    expect(hitTestVertex([0, 0], [a, b], 2)!.annotationId).toBe('b');
  });
});

describe('hitTestAnnotation', () => {
  it('hits a point within the radius and misses outside it', () => {
    expect(hitTestAnnotation([5, 6], [point], 3)!.id).toBe('pt');
    expect(hitTestAnnotation([20, 20], [point], 3)).toBeNull();
  });

  it('hits inside a bounding box and a polygon body', () => {
    expect(hitTestAnnotation([5, 5], [box], 3)!.id).toBe('b');
    expect(hitTestAnnotation([5, 5], [poly], 3)!.id).toBe('p');
    expect(hitTestAnnotation([50, 50], [poly], 3)).toBeNull();
  });

  it('prefers the topmost overlapping annotation', () => {
    const under: HitShape = {
      id: 'under',
      type: 'bounding_box',
      geometry: [
        [0, 0],
        [10, 0],
        [10, 10],
        [0, 10],
      ],
    };
    const over: HitShape = {
      id: 'over',
      type: 'bounding_box',
      geometry: [
        [0, 0],
        [10, 0],
        [10, 10],
        [0, 10],
      ],
    };
    expect(hitTestAnnotation([5, 5], [under, over], 3)!.id).toBe('over');
  });
});

describe('hitTestEdge', () => {
  it('projects onto the nearest edge of the selected polygon', () => {
    const hit = hitTestEdge([5, 0.5], poly, 2);
    expect(hit).not.toBeNull();
    expect(hit!.edgeIndex).toBe(0); // top edge (v0 -> v1)
    expect(hit!.insertPt).toEqual([5, 0]); // projected onto the edge
  });

  it('does not close a polyline (no wrap-around edge)', () => {
    const line: HitShape = {
      id: 'l',
      type: 'polyline',
      geometry: [
        [0, 0],
        [10, 0],
        [10, 10],
      ],
    };
    // a point near the implicit closing edge (last -> first) should not match
    expect(hitTestEdge([5, 5], line, 2)).toBeNull();
  });

  it('returns null for non-polygon selections or when nothing is in range', () => {
    expect(hitTestEdge([5, 0.5], box, 2)).toBeNull();
    expect(hitTestEdge([5, 5], poly, 2)).toBeNull();
    expect(hitTestEdge([5, 0.5], null, 2)).toBeNull();
  });
});

describe('mergePolygonBoundary', () => {
  const square: Point[] = [
    [0, 0],
    [10, 0],
    [10, 10],
    [0, 10],
  ]; // v0..v3

  it('returns null when fewer than two points were drawn', () => {
    expect(mergePolygonBoundary(square, 0, 2, [[5, -5]])).toBeNull();
  });

  it('replaces the shorter arc between the two vertices', () => {
    // start v0, end v1 (inner arc is just the v0->v1 edge); drawn detour above the top edge
    const drawn: Point[] = [
      [0, 0],
      [3, -4],
      [7, -4],
    ];
    const result = mergePolygonBoundary(square, 0, 1, drawn);
    expect(result).not.toBeNull();
    // detour points are spliced in, original v2/v3 preserved
    expect(result).toContainEqual([3, -4]);
    expect(result).toContainEqual([10, 10]);
    expect(result!.length).toBeGreaterThanOrEqual(3);
  });

  it('returns null when the merge would leave fewer than 3 vertices', () => {
    const tiny: Point[] = [
      [0, 0],
      [10, 0],
      [5, 10],
    ];
    expect(mergePolygonBoundary(tiny, 0, 2, [[2, 2]])).toBeNull();
  });
});

describe('viewTransform', () => {
  it('fits the video whole, centred, then zooms and pans', () => {
    // A 1280x720 video in an 800x600 canvas: fitted by its width (0.625).
    expect(
      viewTransform({ width: 800, height: 600 }, { width: 1280, height: 720 }, 1, { x: 0, y: 0 }),
    ).toEqual({
      scale: 0.625,
      width: 800,
      height: 450,
      left: 0,
      top: 75,
    });
    expect(
      viewTransform({ width: 800, height: 600 }, { width: 1280, height: 720 }, 2, { x: 10, y: -5 }),
    ).toEqual({
      scale: 1.25,
      width: 1600,
      height: 900,
      left: -390,
      top: -155,
    });
  });
});

describe('panForZoomAt', () => {
  it('keeps the video point under the cursor in place', () => {
    const canvas = { width: 800, height: 600 };
    const video = { width: 1280, height: 720 };
    const pan = { x: 30, y: 20 };
    const at = { x: 500, y: 260 };
    const before = viewTransform(canvas, video, 1.5, pan);
    const point = videoPointFromScreen(at.x, at.y, before.left, before.top, before.scale);
    const after = viewTransform(canvas, video, 3, panForZoomAt(canvas, video, 1.5, pan, 3, at));
    const moved = videoPointFromScreen(at.x, at.y, after.left, after.top, after.scale);
    expect(moved[0]).toBeCloseTo(point[0]);
    expect(moved[1]).toBeCloseTo(point[1]);
  });
});

describe('followPanDrag', () => {
  it('pans by how far the mouse goes from the press, until it is let go', () => {
    const onPan = vi.fn();
    const onEnd = vi.fn();
    followPanDrag({ clientX: 100, clientY: 50 }, { x: 20, y: 10 }, onPan, onEnd);
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 130, clientY: 40 }));
    expect(onPan).toHaveBeenLastCalledWith({ x: 50, y: 0 });
    window.dispatchEvent(new MouseEvent('mouseup'));
    expect(onEnd).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new MouseEvent('mousemove', { clientX: 200, clientY: 200 }));
    expect(onPan).toHaveBeenCalledTimes(1);
  });
});
