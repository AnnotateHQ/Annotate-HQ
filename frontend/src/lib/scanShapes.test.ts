import { describe, expect, it } from 'vitest';
import { planeSpans, sideViewShapes, type ShapeOnSlice } from './scanShapes';
import type { EditorAnnotation } from '@/stores/editor/types';

/** A square from voxel 2 to 5 (exclusive) both ways, on slice 7, at scale 1. */
const square: ShapeOnSlice = {
  frame: 7,
  points: [
    [2, 2],
    [5, 2],
    [5, 5],
    [2, 5],
  ],
  color: '#f00',
};

describe('shapes on the coronal and sagittal views', () => {
  it('cut a coronal plane on their slice, over the voxels whose centres are inside', () => {
    expect(planeSpans([square], 'coronal', 3, 1, 10)).toEqual([
      { row: 7, from: 2, to: 5, color: '#f00' },
    ]);
  });

  it('cut a sagittal plane the same way, along y', () => {
    expect(planeSpans([square], 'sagittal', 4, 1, 10)).toEqual([
      { row: 7, from: 2, to: 5, color: '#f00' },
    ]);
  });

  it('do not show on a plane that misses them', () => {
    expect(planeSpans([square], 'coronal', 5, 1, 10)).toEqual([]);
    expect(planeSpans([square], 'coronal', 1, 1, 10)).toEqual([]);
  });

  it('follow the scale from annotation coordinates to voxels, and stay inside the view', () => {
    const big = { ...square, points: square.points.map(([x, y]) => [x * 2, y * 2]) as never };
    expect(planeSpans([big], 'coronal', 3, 0.5, 4)).toEqual([
      { row: 7, from: 2, to: 4, color: '#f00' },
    ]);
  });

  it('give two spans where a shape crosses the plane twice', () => {
    const u: ShapeOnSlice = {
      frame: 0,
      points: [
        [0, 0],
        [2, 0],
        [2, 3],
        [4, 3],
        [4, 0],
        [6, 0],
        [6, 5],
        [0, 5],
      ],
      color: '#0f0',
    };
    expect(planeSpans([u], 'coronal', 1, 1, 10).map((s) => [s.from, s.to])).toEqual([
      [0, 2],
      [4, 6],
    ]);
  });
});

describe('which shapes the coronal and sagittal views draw', () => {
  const outline = {
    id: 'a',
    type: 'polygon',
    frameNumber: 7,
    geometry: square.points,
    labelColor: '#f00',
  } as unknown as EditorAnnotation;
  const tag = { ...outline, id: 't', type: 'tag', geometry: [] } as unknown as EditorAnnotation;

  it('draws the outlines in Shapes mode', () => {
    expect(sideViewShapes([outline, tag], 'standard')).toEqual([square]);
  });

  it('draws none in Slice marks or Text mode, as the axial view', () => {
    expect(sideViewShapes([outline, tag], 'events')).toEqual([]);
    expect(sideViewShapes([outline, tag], 'text')).toEqual([]);
  });

  it('leaves out a hidden shape', () => {
    expect(sideViewShapes([{ ...outline, visible: false }], 'standard')).toEqual([]);
  });
});
