import { beforeEach, describe, expect, it } from 'vitest';
import type { Stroke } from '@/lib/scanCorrect';
import { useAuthStore } from '../../stores/authStore';
import { useAnnotationStore, useEditorUIStore, usePlaybackStore } from '../../stores/editor';
import { applyNewObject, applyStroke } from './scanCorrectAction';

/** Axial slices of 10 x 8 voxels, at one annotation unit a voxel. */
const geometry = {
  plane: 'coronal' as const,
  index: 3,
  nx: 10,
  ny: 8,
  scale: [1, 1] as [number, number],
};

/** Columns 2 to 4 on every slice from `from` to `to`: the area a tall stroke
 *  or outline on the coronal view covers. */
function tall(from: number, to: number): Stroke {
  const stroke: Stroke = new Map();
  for (let z = from; z <= to; z++) stroke.set(z, new Set([2, 3, 4]));
  return stroke;
}

const slicesDrawn = () =>
  [...new Set(useAnnotationStore.getState().annotations.map((a) => a.frameNumber))].sort(
    (a, b) => a - b,
  );

describe('drawing on a side view of a sample that is not the whole scan', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'me' } } as never);
    useEditorUIStore.setState({
      activeLabelId: 'spleen',
      activeLabelName: 'Spleen',
      activeLabelColor: '#0f0',
    });
    useAnnotationStore.setState({
      annotations: [],
      readOnly: false,
      readOnlyMessage: '',
      shapesLocked: null,
      finalLayer: false,
      selectedAnnotationId: null,
      undoStack: [],
      redoStack: [],
    });
    // A scan of 112 slices.
    usePlaybackStore.setState({
      totalFrames: 112,
      rangeStart: 0,
      rangeEnd: null,
      keyframes: null,
      clips: null,
      keptOnly: false,
    });
  });

  it('a polygon on a slice-range sample writes only on its slices', () => {
    // Slices 70 to 80 (stored 69 to 79); the outline runs from 21 to 96.
    usePlaybackStore.setState({ rangeStart: 69, rangeEnd: 79 });
    expect(applyNewObject(tall(20, 95), geometry)).toBeNull();
    expect(slicesDrawn()).toEqual([69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79]);
  });

  it('a paint stroke on a slice-range sample writes only on its slices', () => {
    usePlaybackStore.setState({ rangeStart: 69, rangeEnd: 79 });
    expect(applyStroke(tall(60, 90), 'paint', geometry)).toBeNull();
    expect(slicesDrawn()).toEqual([69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79]);
  });

  it('on a sample with sampled slices, writes only on the sampled slices', () => {
    usePlaybackStore.setState({ keyframes: [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110] });
    expect(applyStroke(tall(15, 52), 'paint', geometry)).toBeNull();
    expect(slicesDrawn()).toEqual([20, 30, 40, 50]);
    useAnnotationStore.setState({ annotations: [], selectedAnnotationId: null });
    expect(applyNewObject(tall(15, 52), geometry)).toBeNull();
    expect(slicesDrawn()).toEqual([20, 30, 40, 50]);
  });

  it('draws nothing entirely outside the sample, and returns the reason', () => {
    usePlaybackStore.setState({ rangeStart: 69, rangeEnd: 79 });
    expect(applyNewObject(tall(10, 30), geometry)).toBe(
      'That is outside the slices of this sample.',
    );
    expect(applyStroke(tall(10, 30), 'paint', geometry)).toBe(
      'That is outside the slices of this sample.',
    );
    expect(useAnnotationStore.getState().annotations).toEqual([]);
  });

  it('on a sample of the whole scan, writes on every slice the stroke crosses', () => {
    expect(applyNewObject(tall(100, 111), geometry)).toBeNull();
    expect(slicesDrawn()).toEqual([100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111]);
  });
});

describe('erasing inside a shape', () => {
  /** A square of voxels 1 to 8 on slice 0 (axial view, one unit a voxel). */
  const square = {
    id: 'sq',
    labelId: 'spleen',
    labelName: 'Spleen',
    labelColor: '#0f0',
    frameNumber: 0,
    type: 'polygon' as const,
    geometry: [
      [1, 1],
      [9, 1],
      [9, 7],
      [1, 7],
    ] as [number, number][],
    groupId: 1,
    instanceId: 1,
    source: 'manual' as const,
    visible: true,
    createdById: 'me',
  };
  const axial = {
    plane: 'axial' as const,
    index: 0,
    nx: 10,
    ny: 8,
    scale: [1, 1] as [number, number],
  };
  /** Voxels of slice 0 (row times 10 plus column). */
  const at = (...cells: [number, number][]): Stroke =>
    new Map([[0, new Set(cells.map(([x, y]) => y * 10 + x))]]);

  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'me' } } as never);
    useEditorUIStore.setState({
      activeLabelId: 'spleen',
      activeLabelName: 'Spleen',
      activeLabelColor: '#0f0',
    });
    useAnnotationStore.setState({
      annotations: [square],
      readOnly: false,
      readOnlyMessage: '',
      shapesLocked: null,
      finalLayer: false,
      selectedAnnotationId: null,
      undoStack: [],
      redoStack: [],
    });
    usePlaybackStore.setState({
      totalFrames: 4,
      rangeStart: 0,
      rangeEnd: null,
      keyframes: null,
      clips: null,
      keptOnly: false,
    });
  });

  it('says that a shape cannot have a hole, and leaves it as it was', () => {
    expect(applyStroke(at([4, 3], [5, 3], [5, 4]), 'erase', axial)).toBe(
      'A shape cannot have a hole: erase from its edge.',
    );
    expect(useAnnotationStore.getState().annotations).toEqual([square]);
    expect(useAnnotationStore.getState().undoStack).toHaveLength(0);
  });

  it('erases from the edge and returns no message', () => {
    expect(applyStroke(at([1, 3], [2, 3], [3, 3]), 'erase', axial)).toBeNull();
    expect(useAnnotationStore.getState().annotations).not.toContainEqual(square);
  });
});
