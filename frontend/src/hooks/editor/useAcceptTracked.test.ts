import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useAcceptTracked } from './useAcceptTracked';

const deleteShapes = vi.fn(async () => undefined);
vi.mock('../../api/tracking', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  deleteTrackedShapes: (...a: unknown[]) => deleteShapes(...(a as [])),
}));
import { useAuthStore } from '../../stores/authStore';
import { useAnnotationStore, useEditorUIStore, usePlaybackStore } from '../../stores/editor';
import { SHAPE_BLOCK_FRAMES, useTrackingStore } from '../../stores/editor/trackingStore';
import type { TrackedObject, TrackedShape, TrackingRun } from '../../api/tracking';

const ring = [
  [10, 10],
  [50, 10],
  [50, 50],
  [10, 50],
];
const shape = (frame: number, object_id = 'a'): TrackedShape => ({
  object_id,
  frame,
  rings: [ring],
});
const tracked = (id: string, over: Partial<TrackedObject> = {}) =>
  ({
    id,
    step: 1,
    end_frame: null,
    owner_id: 'me',
    label_id: 'car',
    number: 3,
    ...over,
  }) as TrackedObject;

function setUp(shapes: TrackedShape[], objects: TrackedObject[]) {
  useTrackingStore.getState().reset();
  useTrackingStore.setState({ objects, labels: { car: { name: 'Car', color: '#f00' } } });
  useTrackingStore.getState().putBlock(0, shapes);
}

function goTo(frame: number) {
  act(() => usePlaybackStore.setState({ currentFrame: frame }));
}

const held = () => useAnnotationStore.getState().annotations;

describe('useAcceptTracked', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'me' } } as never);
    useAnnotationStore.setState({
      annotations: [],
      undoStack: [],
      redoStack: [],
      isDirty: false,
      readOnly: false,
      readOnlyTransient: false,
      finalLayer: false,
      instanceCounters: {},
      nextGroupId: 1,
    });
    useEditorUIStore.setState({ workspaceMode: 'standard', hiddenAnnotatorIds: new Set() });
    usePlaybackStore.setState({ currentFrame: 0, isPlaying: false, clips: null });
  });

  it('adds the shape on the frame shown to the annotations, as part of its object', () => {
    setUp([shape(0), shape(1)], [tracked('a')]);
    renderHook(() => useAcceptTracked(false));
    expect(held()).toHaveLength(1);
    expect(held()[0]).toMatchObject({
      frameNumber: 0,
      type: 'polygon',
      source: 'propagated',
      trackId: 'a',
      labelId: 'car',
      labelName: 'Car',
      instanceId: 3,
      isFinal: false,
    });
    expect(useAnnotationStore.getState().isDirty).toBe(true);
    goTo(1);
    expect(held().map((a) => a.frameNumber)).toEqual([0, 1]);
    // One object has one group on every frame.
    expect(new Set(held().map((a) => a.groupId)).size).toBe(1);
    // Going back to a frame does not add its shape twice.
    goTo(0);
    expect(held()).toHaveLength(2);
  });

  // Text on a shape, such as "left hand".
  it("gives each shape its object's text: the user's current text, else the run's", () => {
    setUp([{ ...shape(0), text: 'left hand' }, shape(1)], [tracked('a')]);
    renderHook(() => useAcceptTracked(false));
    expect(held()[0]!.text).toBe('left hand');
    goTo(1);
    // The run put no text on frame 1, so the shape takes the object's current text.
    expect(held().find((a) => a.frameNumber === 1)!.text).toBe('left hand');
  });

  it('uses the text the user wrote after the run, not the text the run stored', () => {
    setUp(
      [
        { ...shape(0), text: 'left hand' },
        { ...shape(1), text: 'left hand' },
      ],
      [tracked('a')],
    );
    renderHook(() => useAcceptTracked(false));
    act(() => {
      useAnnotationStore.getState().setObjectText(held()[0]!.id, 'right hand');
    });
    goTo(1);
    expect(held().map((a) => a.text)).toEqual(['right hand', 'right hand']);
  });

  it('gives no text once the user has cleared it, not the text the run stored', () => {
    setUp(
      [
        { ...shape(0), text: 'left hand' },
        { ...shape(1), text: 'left hand' },
      ],
      [tracked('a')],
    );
    renderHook(() => useAcceptTracked(false));
    act(() => {
      useAnnotationStore.getState().setObjectText(held()[0]!.id, '');
    });
    goTo(1);
    expect(held()).toHaveLength(2);
    expect(held().every((a) => a.text === undefined)).toBe(true);
  });

  // When SAM2 tracks an object found by a detector, the detected box becomes a
  // segmentation, so the object has an outline on every frame, its first frame included.
  it("turns the box an object started from into SAM2's outline of it, in place", () => {
    setUp([{ ...shape(0), box_id: 'found-box' }, shape(1)], [tracked('a')]);
    useAnnotationStore.setState({
      annotations: [
        {
          id: 'found-box',
          labelId: 'car',
          labelName: 'Car',
          labelColor: '#f00',
          frameNumber: 0,
          type: 'bounding_box',
          geometry: [
            [12, 12],
            [48, 48],
          ],
          groupId: 7,
          instanceId: 1,
          source: 'detected',
          confidence: 0.9,
          createdById: 'me',
          visible: true,
        },
      ],
    });
    renderHook(() => useAcceptTracked(false));
    expect(held()).toHaveLength(1);
    // The outline belongs to the object and takes its group, so the object counts as
    // one object on every frame.
    expect(held()[0]).toMatchObject({
      id: 'found-box',
      type: 'polygon',
      geometry: ring,
      source: 'sam2',
      confidence: null,
      trackId: 'a',
      groupId: 7,
      instanceId: 3,
    });
    expect(useAnnotationStore.getState().isDirty).toBe(true);
    // On the following frames, the shapes belong to the same object and group.
    goTo(1);
    expect(held()[1]).toMatchObject({
      frameNumber: 1,
      source: 'propagated',
      trackId: 'a',
      groupId: 7,
      instanceId: 3,
    });
    // Back on the keyframe, the outline is not accepted again.
    goTo(0);
    expect(held()).toHaveLength(2);
  });

  it("turns a later box the object continued from into an outline in the object's group", () => {
    setUp([shape(0), { ...shape(1), box_id: 'box-1' }], [tracked('a')]);
    useAnnotationStore.setState({
      annotations: [
        {
          id: 'box-1',
          labelId: 'car',
          labelName: 'Car',
          labelColor: '#f00',
          frameNumber: 1,
          type: 'bounding_box',
          geometry: [
            [12, 12],
            [48, 48],
          ],
          groupId: 41,
          instanceId: 1,
          source: 'detected',
          confidence: 0.9,
          createdById: 'me',
          visible: true,
        },
      ],
    });
    renderHook(() => useAcceptTracked(false));
    const first = held().find((a) => a.frameNumber === 0)!;
    goTo(1);
    expect(held().find((a) => a.id === 'box-1')).toMatchObject({
      type: 'polygon',
      source: 'sam2',
      trackId: 'a',
      groupId: first.groupId,
      instanceId: 3,
    });
  });

  it('accepts only the frame a jump lands on, but every frame stepped or played through', () => {
    setUp(
      Array.from({ length: 200 }, (_, f) => shape(f)),
      [tracked('a')],
    );
    renderHook(() => useAcceptTracked(false));
    goTo(100);
    expect(held().map((a) => a.frameNumber)).toEqual([0, 100]);
    goTo(103);
    expect(held().map((a) => a.frameNumber)).toEqual([0, 100, 101, 102, 103]);
    act(() => usePlaybackStore.setState({ isPlaying: true }));
    goTo(150);
    expect(held()).toHaveLength(52);
  });

  // Every move of the playhead counts, the last one included, so playback never skips
  // a frame.
  it('accepts every frame played through, including the frame playback stops on', () => {
    setUp(
      Array.from({ length: 50 }, (_, f) => shape(f)),
      [tracked('a')],
    );
    renderHook(() => useAcceptTracked(false));
    act(() => {
      usePlaybackStore.setState({ isPlaying: true });
      // Two moves before one render: the first must still count.
      usePlaybackStore.setState({ currentFrame: 1 });
      usePlaybackStore.setState({ currentFrame: 3 });
    });
    act(() => usePlaybackStore.setState({ isPlaying: false }));
    // Playback stops one frame further.
    goTo(4);
    expect(held().map((a) => a.frameNumber)).toEqual([0, 1, 2, 3, 4]);
  });

  it('accepts a passed frame once its shapes are loaded', () => {
    setUp([shape(0)], [tracked('a')]);
    renderHook(() => useAcceptTracked(false));
    act(() => usePlaybackStore.setState({ isPlaying: true }));
    goTo(SHAPE_BLOCK_FRAMES + 2);
    goTo(0);
    expect(held().map((a) => a.frameNumber)).toEqual([0]);
    act(() =>
      useTrackingStore
        .getState()
        .putBlock(1, [shape(SHAPE_BLOCK_FRAMES + 1), shape(SHAPE_BLOCK_FRAMES + 2)]),
    );
    expect(held().map((a) => a.frameNumber)).toEqual([0, SHAPE_BLOCK_FRAMES + 2]);
  });

  it("skips other users' objects, and waits while the user's run is in progress", () => {
    setUp(
      [shape(0, 'a'), shape(0, 'b'), shape(1, 'a')],
      [tracked('a'), tracked('b', { owner_id: 'x' })],
    );
    useTrackingStore.setState({
      runs: [{ id: 'r', created_by_id: 'me', status: 'running' } as TrackingRun],
    });
    renderHook(() => useAcceptTracked(false));
    expect(held()).toEqual([]);
    act(() =>
      useTrackingStore.setState({
        runs: [{ id: 'r', created_by_id: 'me', status: 'done' } as TrackingRun],
      }),
    );
    expect(held().map((a) => a.trackId)).toEqual(['a']);
  });

  it('adds nothing while paused, read-only, or with the tracked shapes hidden', () => {
    setUp([shape(0)], [tracked('a')]);
    const { rerender } = renderHook(({ paused }) => useAcceptTracked(paused), {
      initialProps: { paused: true },
    });
    expect(held()).toEqual([]);
    act(() => useTrackingStore.setState({ shown: false }));
    rerender({ paused: false });
    expect(held()).toEqual([]);
    act(() => {
      useTrackingStore.setState({ shown: true });
      useAnnotationStore.setState({ readOnly: true });
    });
    expect(held()).toEqual([]);
    act(() => useAnnotationStore.setState({ readOnly: false }));
    expect(held()).toHaveLength(1);
  });

  it('does not accept a deleted shape again, and deletes it on the server', async () => {
    useTrackingStore.setState({ declined: new Set(), toDelete: new Map() });
    setUp([shape(0)], [tracked('a')]);
    renderHook(() => useAcceptTracked(false));
    expect(held()).toHaveLength(1);
    act(() => useAnnotationStore.getState().removeAnnotation(held()[0]!.id));
    expect(held()).toEqual([]);
    expect(deleteShapes).toHaveBeenCalledWith('a', [0]);
    expect(useTrackingStore.getState().toDelete.size).toBe(0);
    // A block loaded before the server deleted the shape shows it again: still not accepted.
    act(() => useTrackingStore.getState().putBlock(0, [shape(0)]));
    expect(held()).toEqual([]);
  });
});

// In the final set, the person who has it adds the final set's tracked shapes
// to it as they see their frames, as an annotator does in their own layer.
describe('useAcceptTracked in the final set', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'me' } } as never);
    useAnnotationStore.setState({
      annotations: [],
      undoStack: [],
      redoStack: [],
      isDirty: false,
      readOnly: false,
      readOnlyTransient: false,
      finalLayer: true,
      instanceCounters: {},
      nextGroupId: 1,
    });
    useEditorUIStore.setState({ workspaceMode: 'standard', hiddenAnnotatorIds: new Set() });
    usePlaybackStore.setState({ currentFrame: 0, isPlaying: false, clips: null });
    return () => useAnnotationStore.setState({ finalLayer: false });
  });

  it("adds only the final set's shapes, into the final set, with its object's group", () => {
    setUp(
      [shape(0, 'f'), shape(0, 'o'), shape(1, 'f')],
      [tracked('f', { is_final: true }), tracked('o')],
    );
    // A final-set shape of the object, with its group and text.
    useAnnotationStore.setState({
      annotations: [
        {
          id: 'k',
          labelId: 'car',
          labelName: 'Car',
          labelColor: '#f00',
          frameNumber: 5,
          type: 'polygon',
          geometry: [],
          source: 'manual',
          trackId: 'f',
          groupId: 7,
          instanceId: 3,
          text: 'left hand',
          isFinal: true,
          createdById: 'me',
          visible: true,
        },
      ],
    });
    renderHook(() => useAcceptTracked(false));
    const added = held().filter((a) => a.id !== 'k');
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      frameNumber: 0,
      trackId: 'f',
      source: 'propagated',
      isFinal: true,
      groupId: 7,
      text: 'left hand',
    });
    goTo(1);
    expect(held().filter((a) => a.trackId === 'f' && a.isFinal)).toHaveLength(3);
    expect(held().some((a) => a.trackId === 'o')).toBe(false);
  });

  it("adds the user's own objects only outside the final set", () => {
    useAnnotationStore.setState({ finalLayer: false });
    setUp([shape(0, 'f'), shape(0, 'o')], [tracked('f', { is_final: true }), tracked('o')]);
    renderHook(() => useAcceptTracked(false));
    expect(held().map((a) => [a.trackId, a.isFinal])).toEqual([['o', false]]);
  });
});
