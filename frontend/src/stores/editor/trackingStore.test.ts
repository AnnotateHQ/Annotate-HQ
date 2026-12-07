import { describe, it, expect, beforeEach } from 'vitest';
import {
  SHAPE_BLOCK_FRAMES,
  isTrackedObject,
  shapesOnFrame,
  groupOfObject,
  shapesToAccept,
  trackedFramesIn,
  trackedUnder,
  useTrackingStore,
  visibleShapes,
} from './trackingStore';
import type { EditorAnnotation } from './types';
import type { Point } from '@/lib/geometry';
import type { TrackedObject, TrackedShape } from '../../api/tracking';

const shape = (frame: number, object_id = 'a'): TrackedShape => ({ object_id, frame, rings: [] });
const object = (id: string, step = 1, end_frame: number | null = null) => ({
  id,
  step,
  end_frame,
  owner_id: 'me',
});

describe('trackingStore', () => {
  beforeEach(() => useTrackingStore.getState().reset());

  it('finds shapes by frame across blocks', () => {
    const { putBlock } = useTrackingStore.getState();
    putBlock(0, [shape(10), shape(10, 'b'), shape(20)]);
    putBlock(1, [shape(SHAPE_BLOCK_FRAMES + 1)]);
    const { blocks } = useTrackingStore.getState();
    const objects = [object('a'), object('b')];
    expect(shapesOnFrame(blocks, 10, objects).map((s) => s.object_id)).toEqual(['a', 'b']);
    expect(shapesOnFrame(blocks, SHAPE_BLOCK_FRAMES + 1, objects)).toHaveLength(1);
    expect(shapesOnFrame(blocks, 11, objects)).toEqual([]);
  });

  it('shows the last shape on the frames between those tracked every few frames', () => {
    useTrackingStore.getState().putBlock(0, [shape(10)]);
    const { blocks } = useTrackingStore.getState();
    expect(shapesOnFrame(blocks, 14, [object('a', 5)])).toHaveLength(1);
    expect(shapesOnFrame(blocks, 15, [object('a', 5)])).toEqual([]);
  });

  it("keeps each object's last shape for its own step, whatever else is on the frames between", () => {
    useTrackingStore.getState().putBlock(0, [shape(10, 'a'), shape(10, 'b'), shape(12, 'b')]);
    const { blocks } = useTrackingStore.getState();
    const on13 = shapesOnFrame(blocks, 13, [object('a', 5), object('b', 2)]);
    expect(on13.map((s) => [s.object_id, s.frame])).toEqual([
      ['b', 12],
      ['a', 10],
    ]);
  });

  // Clips 102-198 and 201-300, tracked every 10th frame: clip 1's shape of
  // frame 192 must not show on frame 201, or a fix of it would tie clip 2's
  // object to clip 1's.
  it("does not show the previous clip's shape on the next clip", () => {
    useTrackingStore.getState().putBlock(0, [shape(192)]);
    const { blocks } = useTrackingStore.getState();
    const clips: [number, number][] = [
      [102, 198],
      [201, 300],
    ];
    expect(shapesOnFrame(blocks, 198, [object('a', 10)], clips)).toHaveLength(1);
    expect(shapesOnFrame(blocks, 201, [object('a', 10)], clips)).toEqual([]);
    expect(shapesOnFrame(blocks, 201, [object('a', 10)])).toHaveLength(1);
  });

  it('shows nothing past the frame where an object was ended', () => {
    useTrackingStore.getState().putBlock(0, [shape(10)]);
    const { blocks } = useTrackingStore.getState();
    expect(shapesOnFrame(blocks, 12, [object('a', 5, 11)])).toEqual([]);
    expect(shapesOnFrame(blocks, 11, [object('a', 5, 11)])).toHaveLength(1);
  });

  it('leaves out shapes while tracked shapes are hidden, in a hidden layer, or fixed by hand', () => {
    useTrackingStore.getState().putBlock(0, [shape(10, 'a'), shape(10, 'b')]);
    const { blocks } = useTrackingStore.getState();
    const objects = [
      { ...object('a'), owner_id: 'me' },
      { ...object('b'), owner_id: 'other' },
    ] as TrackedObject[];
    const state = { blocks, objects, shown: true };
    expect(visibleShapes(state, 10, [], new Set())).toHaveLength(2);
    expect(visibleShapes(state, 10, [], new Set(['other'])).map((s) => s.object_id)).toEqual(['a']);
    expect(visibleShapes(state, 10, [{ trackId: 'a' }], new Set()).map((s) => s.object_id)).toEqual(
      ['b'],
    );
    expect(visibleShapes({ ...state, shown: false }, 10, [], new Set())).toEqual([]);
  });

  it('forgets the oldest blocks past its limit, however long the video', () => {
    const { putBlock } = useTrackingStore.getState();
    for (let b = 0; b < 40; b++) putBlock(b, []);
    const { blocks } = useTrackingStore.getState();
    expect(blocks.size).toBe(12);
    expect(blocks.has(39)).toBe(true);
    expect(blocks.has(0)).toBe(false);
  });

  it('keeps a block used again', () => {
    const { putBlock } = useTrackingStore.getState();
    for (let b = 0; b < 12; b++) putBlock(b, []);
    putBlock(0, []);
    putBlock(12, []);
    const { blocks } = useTrackingStore.getState();
    expect(blocks.has(0)).toBe(true);
    expect(blocks.has(1)).toBe(false);
  });

  it('forgets blocks a run may have written to, keeping those before', () => {
    const { putBlock, forgetBlocks } = useTrackingStore.getState();
    putBlock(0, []);
    putBlock(1, []);
    putBlock(2, []);
    forgetBlocks(SHAPE_BLOCK_FRAMES + 1);
    expect([...useTrackingStore.getState().blocks.keys()]).toEqual([0]);
  });
});

describe('visibleShapes', () => {
  it('hides a tracked shape on the keyframe drawn over it, not one beside it', () => {
    const ring = [
      [100, 100],
      [200, 100],
      [200, 200],
      [100, 200],
    ];
    const blocks = new Map([[0, new Map([[10, [{ object_id: 'a', frame: 10, rings: [ring] }]]])]]);
    const objects = [
      {
        id: 'a',
        label_id: 'l',
        owner_id: 'me',
        number: 1,
        start_frame: 10,
        end_frame: null,
        step: 1,
        tracked_frames: 1,
        first_frame: 10,
        last_frame: 10,
      },
    ];
    const state = { blocks, objects, shown: true };
    const drawn = (geometry: number[][], over = {}) => ({
      trackId: null,
      type: 'polygon' as const,
      source: 'manual' as const,
      labelId: 'l',
      createdById: 'me',
      geometry: geometry as [number, number][],
      ...over,
    });
    expect(visibleShapes(state, 10, [drawn(ring)], new Set())).toEqual([]);
    const beside = [
      [190, 100],
      [400, 100],
      [400, 300],
      [190, 300],
    ];
    expect(visibleShapes(state, 10, [drawn(beside)], new Set())).toHaveLength(1);
    expect(visibleShapes(state, 10, [drawn(ring, { labelId: 'x' })], new Set())).toHaveLength(1);
    expect(
      visibleShapes(state, 10, [drawn(ring, { source: 'propagated' })], new Set()),
    ).toHaveLength(1);
  });
});

describe('shapesToAccept', () => {
  beforeEach(() => useTrackingStore.getState().reset());

  const ring: Point[] = [
    [10, 10],
    [50, 10],
    [50, 50],
    [10, 50],
  ];
  const at = (frame: number, object_id = 'a'): TrackedShape => ({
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
      label_id: 'l1',
      number: 1,
      ...over,
    }) as TrackedObject;
  const mine = (frame: number, over: Partial<EditorAnnotation> = {}) =>
    ({
      id: `m${frame}`,
      labelId: 'l1',
      frameNumber: frame,
      type: 'polygon',
      geometry: ring,
      source: 'manual',
      createdById: 'me',
      ...over,
    }) as EditorAnnotation;

  function state(shapes: TrackedShape[], objects: TrackedObject[]) {
    useTrackingStore.getState().putBlock(0, shapes);
    return { blocks: useTrackingStore.getState().blocks, objects };
  }

  it("takes the person's own shapes on the frames shown, not someone else's", () => {
    const s = state([at(5), at(5, 'b')], [tracked('a'), tracked('b', { owner_id: 'other' })]);
    const found = shapesToAccept(s, [5], [], 'me');
    expect(found.map((f) => [f.object.id, f.shape.frame])).toEqual([['a', 5]]);
    expect(shapesToAccept(s, [6], [], 'me')).toEqual([]);
  });

  it('skips a frame where the person already has a shape of the object', () => {
    const s = state([at(5)], [tracked('a')]);
    expect(shapesToAccept(s, [5], [mine(5, { trackId: 'a', source: 'propagated' })], 'me')).toEqual(
      [],
    );
    // Someone else's shape of it does not count.
    expect(
      shapesToAccept(s, [5], [mine(5, { trackId: 'a', createdById: 'other' })], 'me'),
    ).toHaveLength(1);
  });

  it('leaves the keyframe the person drew, which is the same object', () => {
    const s = state([at(0)], [tracked('a')]);
    expect(shapesToAccept(s, [0], [mine(0)], 'me')).toEqual([]);
    const away = mine(0, {
      geometry: [
        [300, 300],
        [340, 300],
        [340, 340],
      ],
    });
    expect(shapesToAccept(s, [0], [away], 'me')).toHaveLength(1);
  });

  // An object drawn in two pieces on its keyframe must not show twice: each
  // piece alone is too unlike the tracked shape of both.
  it('leaves a keyframe drawn in pieces: the pieces together are the object', () => {
    const left = [
      [10, 10],
      [50, 10],
      [50, 50],
      [10, 50],
    ];
    const right = [
      [200, 10],
      [240, 10],
      [240, 50],
      [200, 50],
    ];
    const s = state([{ object_id: 'a', frame: 0, rings: [left, right] }], [tracked('a')]);
    const piece = (id: string, geometry: number[][], groupId: number | null) =>
      mine(0, { id, geometry: geometry as EditorAnnotation['geometry'], groupId });
    expect(shapesToAccept(s, [0], [piece('p1', left, 7), piece('p2', right, 7)], 'me')).toEqual([]);
    expect(
      visibleShapes(
        { ...s, shown: true },
        0,
        [piece('p1', left, 7), piece('p2', right, 7)],
        new Set(),
      ),
    ).toEqual([]);
    // Two shapes of two objects (two groups) are not one.
    expect(
      shapesToAccept(s, [0], [piece('p1', left, 7), piece('p2', right, 8)], 'me'),
    ).toHaveLength(1);
    // Nor are someone else's pieces with the same group number.
    expect(
      shapesToAccept(
        s,
        [0],
        [piece('p1', left, 7), { ...piece('p2', right, 7), createdById: 'other' }],
        'me',
      ),
    ).toHaveLength(1);
  });

  it('finds the tracked shape under one piece of a keyframe drawn in pieces', () => {
    const left = [
      [10, 10],
      [50, 10],
      [50, 50],
      [10, 50],
    ];
    const right = [
      [200, 10],
      [240, 10],
      [240, 50],
      [200, 50],
    ];
    state([{ object_id: 'a', frame: 0, rings: [left, right] }], [tracked('a')]);
    useTrackingStore.setState({ objects: [tracked('a')] });
    const p1 = mine(0, { id: 'p1', geometry: left as EditorAnnotation['geometry'], groupId: 7 });
    const p2 = mine(0, { id: 'p2', geometry: right as EditorAnnotation['geometry'], groupId: 7 });
    expect(trackedUnder(p1, 'me', [p1, p2])).toEqual([['a', 0]]);
    // Alone it is too unlike the whole.
    expect(trackedUnder(p1, 'me')).toEqual([]);
  });

  it('takes a piece not saved yet with its saved siblings: one person, one object', () => {
    const left = [
      [10, 10],
      [50, 10],
      [50, 50],
      [10, 50],
    ];
    const right = [
      [200, 10],
      [240, 10],
      [240, 50],
      [200, 50],
    ];
    const s = state([{ object_id: 'a', frame: 0, rings: [left, right] }], [tracked('a')]);
    useTrackingStore.setState({ objects: [tracked('a')] });
    const saved = mine(0, { id: 'p1', geometry: left as EditorAnnotation['geometry'], groupId: 7 });
    const unsaved = mine(0, {
      id: 'p2',
      geometry: right as EditorAnnotation['geometry'],
      groupId: 7,
      createdById: undefined,
    });
    expect(shapesToAccept(s, [0], [saved, unsaved], 'me')).toEqual([]);
    expect(visibleShapes({ ...s, shown: true }, 0, [saved, unsaved], new Set())).toEqual([]);
    expect(trackedUnder(saved, 'me', [saved, unsaved])).toEqual([['a', 0]]);
    expect(trackedUnder(unsaved, 'me', [saved, unsaved])).toEqual([['a', 0]]);
  });

  // When a run starts an object from a box, SAM2's outline replaces that box
  // on the keyframe.
  it('returns the box an object started from, so its outline replaces it', () => {
    const s = state([{ ...at(0), box_id: 'm0' }], [tracked('a')]);
    const box = mine(0, { type: 'bounding_box', source: 'detected', geometry: ring });
    const found = shapesToAccept(s, [0], [box], 'me');
    expect(found).toHaveLength(1);
    expect(found[0]!.box?.id).toBe('m0');
    // A drawn outline stays, even with a box there too.
    expect(shapesToAccept(s, [0], [box, mine(0, { id: 'p0' })], 'me')).toEqual([]);
  });

  // Other boxes stay boxes, whether drawn by hand or found by the detector.
  // Only the box a run started an object from becomes an outline.
  it('leaves a box the run did not start from: drawn or found after, it stays a box', () => {
    const box = mine(0, { type: 'bounding_box', source: 'detected', geometry: ring });
    // The shape names no box, or another one.
    expect(shapesToAccept(state([at(0)], [tracked('a')]), [0], [box], 'me')).toEqual([]);
    expect(
      shapesToAccept(state([{ ...at(0), box_id: 'other' }], [tracked('a')]), [0], [box], 'me'),
    ).toEqual([]);
  });

  it('takes a shape on its own frame, once, for an object tracked every few frames', () => {
    const s = state([at(10)], [tracked('a', { step: 5 })]);
    const found = shapesToAccept(s, [11, 12, 13], [], 'me');
    expect(found.map((f) => f.shape.frame)).toEqual([10]);
    expect(shapesToAccept(s, [12], [mine(10, { trackId: 'a' })], 'me')).toEqual([]);
  });

  it('leaves a shape the person deleted, until a run tracks its frame again', () => {
    const s = state([at(5), at(6)], [tracked('a')]);
    const store = useTrackingStore.getState();
    store.decline([['a', 5]]);
    const declined = useTrackingStore.getState().declined;
    expect(shapesToAccept({ ...s, declined }, [5, 6], [], 'me').map((f) => f.shape.frame)).toEqual([
      6,
    ]);
    expect(
      visibleShapes({ ...s, shown: true, declined }, 5, [], new Set()).map((x) => x.frame),
    ).toEqual([]);
    expect([...useTrackingStore.getState().takeDeletes()]).toEqual([['a', new Set([5])]]);
    expect(useTrackingStore.getState().toDelete.size).toBe(0);
    useTrackingStore.getState().undecline([[0, 4]]);
    expect(useTrackingStore.getState().declined.size).toBe(1);
    useTrackingStore.getState().undecline([[5, 9]]);
    expect(useTrackingStore.getState().declined.size).toBe(0);
  });

  it('knows the ids of the tracked objects', () => {
    useTrackingStore.setState({ objects: [tracked('a')] });
    expect(isTrackedObject('a')).toBe(true);
    expect(isTrackedObject('b')).toBe(false);
    expect(isTrackedObject(null)).toBe(false);
  });
});

describe('in the final set', () => {
  beforeEach(() => useTrackingStore.getState().reset());

  const ring: Point[] = [
    [10, 10],
    [50, 10],
    [50, 50],
    [10, 50],
  ];
  const at = (frame: number, object_id: string): TrackedShape => ({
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
      label_id: 'l1',
      number: 1,
      ...over,
    }) as TrackedObject;
  const row = (frame: number, over: Partial<EditorAnnotation> = {}) =>
    ({
      id: `r${frame}`,
      labelId: 'l1',
      frameNumber: frame,
      type: 'polygon',
      geometry: ring,
      source: 'manual',
      createdById: 'me',
      isFinal: true,
      ...over,
    }) as EditorAnnotation;
  // One object of the final set (f) and one of the user's own (o), both
  // with a shape on frame 5.
  function state() {
    const objects = [tracked('f', { is_final: true }), tracked('o')];
    useTrackingStore.getState().putBlock(0, [at(5, 'f'), at(5, 'o')]);
    useTrackingStore.setState({ objects });
    return { blocks: useTrackingStore.getState().blocks, objects };
  }

  it('accepts only the final set there, and only the own objects elsewhere', () => {
    const s = state();
    expect(shapesToAccept(s, [5], [], 'me', null, true).map((f) => f.object.id)).toEqual(['f']);
    expect(shapesToAccept(s, [5], [], 'me').map((f) => f.object.id)).toEqual(['o']);
  });

  // The build keeps the annotators' source, and their track: such a shape is
  // the final set's keyframe, so the tracked shape on it is not accepted.
  it("counts a built shape as drawn whatever its source, even with an annotator's track", () => {
    const s = state();
    const built = row(5, { source: 'propagated', trackId: 'annotators', built: true });
    expect(shapesToAccept(s, [5], [built], 'me', null, true)).toEqual([]);
    expect(
      visibleShapes({ ...s, shown: true }, 5, [built], new Set(), null, {
        final: true,
        userId: 'me',
      }),
    ).toEqual([]);
    // Outside the final set it is not the user's keyframe.
    expect(shapesToAccept(s, [5], [built], 'me').map((f) => f.object.id)).toEqual(['o']);
  });

  it('skips a frame where the final set has a shape of the object, accepted or tied', () => {
    const s = state();
    const accepted = row(5, { source: 'propagated', trackId: 'f' });
    expect(shapesToAccept(s, [5], [accepted], 'me', null, true)).toEqual([]);
    // A shape made by tracking (accepted from another object, or from an
    // object deleted since) is not a keyframe: it does not hide this object's
    // tracked shape. A shape of the set as it was built is one.
    useTrackingStore.getState().putBlock(0, [at(5, 'f'), at(6, 'f')]);
    const blocks = useTrackingStore.getState().blocks;
    const on6 = (over: Partial<EditorAnnotation>) =>
      shapesToAccept(
        { blocks, objects: s.objects },
        [6],
        [{ ...accepted, frameNumber: 6, ...over }],
        'me',
        null,
        true,
      );
    expect(on6({ trackId: 'g' })).toHaveLength(1);
    expect(on6({ trackId: 'gone' })).toHaveLength(1);
    expect(on6({ trackId: 'annotators', built: true })).toEqual([]);
  });

  it("shows the final set's objects only in the final set, and the own ones only outside it", () => {
    const s = { ...state(), shown: true };
    const ids = (final: boolean) =>
      visibleShapes(s, 5, [], new Set(), null, { final, userId: 'me' }).map((x) => x.object_id);
    expect(ids(true)).toEqual(['f']);
    expect(ids(false)).toEqual(['o']);
    // Another person's object shows in both, as their layer does.
    useTrackingStore.getState().putBlock(0, [at(5, 'f'), at(5, 'o'), at(5, 'p')]);
    const blocks = useTrackingStore.getState().blocks;
    const objects = [...s.objects, tracked('p', { owner_id: 'ann' })];
    for (const final of [true, false]) {
      expect(
        visibleShapes({ blocks, objects, shown: true }, 5, [], new Set(), null, {
          final,
          userId: 'me',
        }).map((x) => x.object_id),
      ).toContain('p');
    }
  });

  it("does not hide the final set's tracked shape under the user's own keyframe", () => {
    const s = { ...state(), shown: true };
    const own = row(5, { isFinal: false });
    expect(
      visibleShapes(s, 5, [own], new Set(), null, { final: true, userId: 'me' }).map(
        (x) => x.object_id,
      ),
    ).toEqual(['f']);
  });

  it("declines with a deleted final-set shape the final set's tracked shape under it", () => {
    state();
    expect(trackedUnder(row(5), 'me')).toEqual([['f', 5]]);
    expect(trackedUnder(row(5, { isFinal: false }), 'me')).toEqual([['o', 5]]);
  });

  it("finds the final set's tracked frames of a label, and its group", () => {
    state();
    useTrackingStore.setState({ frames: { f: [[5, 7, 1]], o: [[5, 5, 1]] } });
    expect(trackedFramesIn('l1', 0, 9, 'me', undefined, true)).toEqual([
      ['f', 5],
      ['f', 6],
      ['f', 7],
    ]);
    expect(trackedFramesIn('l1', 0, 9, 'me')).toEqual([['o', 5]]);
    const rows = [
      row(5, { trackId: 'f', groupId: 3, instanceId: 1 }),
      row(5, { id: 'own', isFinal: false, trackId: 'f', groupId: 9, instanceId: 4 }),
    ];
    expect(groupOfObject(rows, 'f', 'me', true)).toEqual({ groupId: 3, instanceId: 1 });
    expect(groupOfObject(rows, 'f', 'me')).toEqual({ groupId: 9, instanceId: 4 });
  });
});
