import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TrackedObject } from '../../api/tracking';
import { useAuthStore } from '../../stores/authStore';
import { useAnnotationStore, type EditorAnnotation } from '../../stores/editor';
import { useTrackingStore } from '../../stores/editor/trackingStore';
import { useToastStore } from '../../stores/toastStore';
import { deleteObjectShapes, objectOfShape, trackedObjectName } from './trackedObjectDelete';

const end = vi.fn();
const remove = vi.fn();
vi.mock('../../api/tracking', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  endTrackedObject: (...a: unknown[]) => end(...a),
  deleteTrackedObject: (...a: unknown[]) => remove(...a),
}));
const refresh = vi.fn();
vi.mock('../useTracking', () => ({ refreshTracking: (...a: unknown[]) => refresh(...a) }));

const object = (over: Partial<TrackedObject> = {}) =>
  ({
    id: 'o2',
    label_id: 'tool',
    number: 2,
    owner_id: 'me',
    start_frame: 420,
    end_frame: null,
    step: 30,
    ...over,
  }) as TrackedObject;

/** One part (polygon) of tracked object `trackId` on `frame`. */
function part(id: string, frame: number, trackId: string | null = 'o2', over = {}) {
  return {
    id,
    labelId: 'tool',
    labelName: 'Suction Tool',
    labelColor: '#f00',
    frameNumber: frame,
    type: 'polygon',
    geometry: [
      [0, 0],
      [10, 0],
      [10, 10],
    ],
    groupId: 283,
    instanceId: 2,
    trackId,
    source: 'propagated',
    createdById: 'me',
    visible: true,
    ...over,
  } as EditorAnnotation;
}

/** The object argument in the form the context menu passes it. */
const of = (o: TrackedObject) => ({ trackId: o.id, object: o });

const left = () =>
  useAnnotationStore
    .getState()
    .annotations.map((a) => a.id)
    .sort();

describe('deleteObjectShapes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    end.mockResolvedValue(undefined);
    remove.mockResolvedValue(undefined);
    useAuthStore.setState({ user: { id: 'me' } } as never);
    useTrackingStore.getState().reset();
    useTrackingStore.setState({
      objects: [object(), object({ id: 'o1', number: 1, start_frame: 0 })],
      labels: { tool: { name: 'Suction Tool', color: '#f00' } },
    });
    useAnnotationStore.setState({
      readOnly: false,
      readOnlyMessage: '',
      shapesLocked: null,
      isDirty: false,
      undoStack: [],
      redoStack: [],
      annotations: [
        // Suction Tool 2 in parts on 600, and on 570 and 630.
        part('a570', 570),
        part('a600', 600),
        part('b600', 600),
        part('c600', 600),
        part('a630', 630),
        // Suction Tool 1, on the same frames: it stays.
        part('one600', 600, 'o1', { groupId: 1, instanceId: 1 }),
        // Another user's shape of the same object (seen in a reviewer's view): never touched.
        part('theirs600', 600, 'o2', { createdById: 'other' }),
      ],
    });
    useToastStore.setState({ toasts: [] });
  });

  it('names it as the Track panel does', () => {
    expect(trackedObjectName(object())).toBe('Suction Tool 2');
  });

  it('on one frame, removes every part there and declines the tracked shape', async () => {
    await deleteObjectShapes(of(object()), 600, 'frame', 's1');
    expect(left()).toEqual(['a570', 'a630', 'one600', 'theirs600']);
    expect(end).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    // Declined, so the frame on screen does not accept it again straight away.
    expect(useTrackingStore.getState().declined.has('o2:600')).toBe(true);
    // One undo step brings them back.
    useAnnotationStore.getState().undo();
    expect(left()).toHaveLength(7);
  });

  it('from a frame on, ends the object on the frame before and removes the rest', async () => {
    await deleteObjectShapes(of(object()), 600, 'on', 's1');
    expect(end).toHaveBeenCalledWith('o2', 599);
    expect(left()).toEqual(['a570', 'one600', 'theirs600']);
    const o2 = useTrackingStore.getState().objects.find((o) => o.id === 'o2');
    expect(o2?.end_frame).toBe(599);
    expect(refresh).toHaveBeenCalledWith('s1');
  });

  it('from its first frame on, or on every frame, deletes the object', async () => {
    await deleteObjectShapes(of(object()), 420, 'on', 's1');
    expect(remove).toHaveBeenCalledWith('o2');
    expect(end).not.toHaveBeenCalled();
    expect(left()).toEqual(['one600', 'theirs600']);
    expect(useTrackingStore.getState().objects.map((o) => o.id)).toEqual(['o1']);
  });

  it('never ends an object later than it already ends', async () => {
    await deleteObjectShapes(of(object({ end_frame: 580 })), 600, 'on', 's1');
    expect(end).not.toHaveBeenCalled();
    expect(left()).toEqual(['a570', 'one600', 'theirs600']);
  });

  it('keeps everything and shows an error when the server request fails', async () => {
    remove.mockRejectedValue(new Error('down'));
    await deleteObjectShapes(of(object()), 600, 'all', 's1');
    expect(left()).toHaveLength(7);
    expect(useToastStore.getState().toasts.map((t) => t.type)).toEqual(['error']);
  });

  // Shapes from a Propagate run, and from a Track object that was accepted all at once
  // (the server deletes such an object), have no Track object. Only the user's shapes
  // are removed, and nothing is sent to the server.
  it('works the same on an object with no Track object behind it', async () => {
    useAnnotationStore.setState({
      annotations: [
        part('p10', 10, 'prop'),
        part('p20', 20, 'prop'),
        part('p30', 30, 'prop'),
        part('q20', 20, 'other-prop'),
      ],
    });
    const target = objectOfShape(part('p20', 20, 'prop'), 'me')!;
    expect(target).toEqual({ trackId: 'prop', object: null, name: 'Suction Tool 2' });
    await deleteObjectShapes(target, 20, 'on', 's1');
    expect(left()).toEqual(['p10', 'q20']);
    await deleteObjectShapes(target, 10, 'all', 's1');
    expect(left()).toEqual(['q20']);
    expect(end).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  // A group of shapes on several frames with no trackId, as each structure
  // TotalSegmentator finds, is an object too. Only the user's own shapes of
  // that label and group go.
  it('works on a group of shapes on several frames', async () => {
    const organ = (id: string, frame: number, over = {}) =>
      part(id, frame, null, { groupId: 7, instanceId: 1, labelName: 'Kidney', ...over });
    useAnnotationStore.setState({
      annotations: [
        organ('k10', 10),
        organ('k20', 20),
        organ('k20b', 20),
        organ('k30', 30),
        organ('other-label20', 20, { labelId: 'liver' }),
        organ('other-group20', 20, { groupId: 8 }),
        organ('theirs20', 20, { createdById: 'other' }),
      ],
    });
    const target = objectOfShape(organ('k20', 20), 'me')!;
    expect(target).toEqual({
      trackId: null,
      object: null,
      name: 'Kidney 1',
      group: { labelId: 'tool', groupId: 7 },
    });
    await deleteObjectShapes(target, 20, 'frame', 's1');
    expect(left()).toEqual(['k10', 'k30', 'other-group20', 'other-label20', 'theirs20']);
    useAnnotationStore.getState().undo();
    await deleteObjectShapes(target, 20, 'on', 's1');
    expect(left()).toEqual(['k10', 'other-group20', 'other-label20', 'theirs20']);
    await deleteObjectShapes(target, 20, 'all', 's1');
    expect(left()).toEqual(['other-group20', 'other-label20', 'theirs20']);
    expect(end).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('is not offered on a group with shapes on one frame only, or someone else’s', () => {
    useAnnotationStore.setState({
      annotations: [
        part('g1', 5, null, { groupId: 9 }),
        part('g2', 5, null, { groupId: 9 }),
        part('t1', 5, null, { groupId: 4, createdById: 'other' }),
        part('t2', 6, null, { groupId: 4, createdById: 'other' }),
      ],
    });
    expect(objectOfShape(part('g1', 5, null, { groupId: 9 }), 'me')).toBeNull();
    expect(
      objectOfShape(part('t1', 5, null, { groupId: 4, createdById: 'other' }), 'me'),
    ).toBeNull();
  });

  it('is offered only on the user’s own shapes of an object', () => {
    expect(objectOfShape(part('x', 1, null, { groupId: null }), 'me')).toBeNull();
    expect(objectOfShape(part('x', 1, 'o2', { createdById: 'other' }), 'me')).toBeNull();
    expect(objectOfShape(part('x', 1, 'o2', { isFinal: true }), 'me')).toBeNull();
    expect(objectOfShape(part('x', 1, 'o2'), 'me')).toMatchObject({
      trackId: 'o2',
      name: 'Suction Tool 2',
      object: { id: 'o2' },
    });
  });

  // While the user has the final set, a final-set shape of one of its Track
  // objects can be deleted with its object; a shape kept from the build with
  // an annotator's track cannot.
  it("is offered on the final set's shapes of its objects while the user has it", () => {
    useTrackingStore.setState({ objects: [object({ id: 'f2', is_final: true }), object()] });
    const finalPart = part('x', 1, 'f2', { isFinal: true });
    expect(objectOfShape(finalPart, 'me')).toBeNull();
    useAnnotationStore.setState({ finalLayer: true });
    try {
      expect(objectOfShape(finalPart, 'me')).toMatchObject({ trackId: 'f2', object: { id: 'f2' } });
      expect(objectOfShape(part('x', 1, 'ann-track', { isFinal: true }), 'me')).toBeNull();
      // An own shape tied to the final set's object is not the object's.
      expect(objectOfShape(part('x', 1, 'f2'), 'me')).toMatchObject({ object: null });
    } finally {
      useAnnotationStore.setState({ finalLayer: false });
    }
  });

  it('is refused during the user’s Track run, and on a read-only sample', async () => {
    useAnnotationStore.setState({ shapesLocked: 'Your Track run is going.' });
    await deleteObjectShapes(of(object()), 600, 'all', 's1');
    expect(remove).not.toHaveBeenCalled();
    expect(left()).toHaveLength(7);
    useAnnotationStore.setState({ shapesLocked: null, readOnly: true, readOnlyMessage: 'No.' });
    await deleteObjectShapes(of(object()), 600, 'frame', 's1');
    expect(left()).toHaveLength(7);
  });
});
