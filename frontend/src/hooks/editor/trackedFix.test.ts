import { describe, it, expect, beforeEach } from 'vitest';
import { fixTrackedShape } from './trackedFix';
import { useAnnotationStore, type EditorAnnotation } from '../../stores/editor';
import { useTrackingStore } from '../../stores/editor/trackingStore';
import { useToastStore } from '../../stores/toastStore';
import type { TrackedObject, TrackedShape } from '../../api/tracking';

/** "Fix this shape on this frame", on a right-clicked tracked shape. */

const ring = [
  [10, 10],
  [50, 10],
  [50, 50],
];
const object = {
  id: 'obj',
  label_id: 'hand',
  owner_id: 'me',
  number: 2,
  step: 1,
  end_frame: null,
} as TrackedObject;
const shape = (over: Partial<TrackedShape> = {}): TrackedShape => ({
  object_id: 'obj',
  frame: 7,
  rings: [ring],
  ...over,
});
const heldShape: EditorAnnotation = {
  id: 'held',
  labelId: 'hand',
  labelName: 'Hand',
  labelColor: '#f00',
  frameNumber: 3,
  type: 'polygon',
  geometry: [
    [0, 0],
    [5, 0],
    [5, 5],
  ],
  source: 'propagated',
  trackId: 'obj',
  groupId: 4,
  instanceId: 2,
  visible: true,
  isFinal: false,
};

const added = () => useAnnotationStore.getState().annotations.filter((a) => a.id !== 'held');

describe('fixTrackedShape', () => {
  beforeEach(() => {
    useTrackingStore.setState({
      objects: [object],
      labels: { hand: { name: 'Hand', color: '#f00' } },
    });
    useToastStore.setState({ toasts: [] });
    useAnnotationStore.setState({
      annotations: [],
      undoStack: [],
      redoStack: [],
      isDirty: false,
      readOnly: false,
      shapesLocked: null,
      finalLayer: false,
      instanceCounters: {},
      nextGroupId: 1,
    });
  });

  it("adds the user's own shape, not a final-set shape, while the user has the final set", () => {
    useAnnotationStore.setState({ annotations: [heldShape], finalLayer: true });
    fixTrackedShape(shape(), object, 7, 'me');
    expect(added()).toHaveLength(1);
    expect(added()[0]).toMatchObject({
      frameNumber: 7,
      trackId: 'obj',
      source: 'manual',
      groupId: 4,
      instanceId: 2,
      isFinal: false,
    });
    expect(useAnnotationStore.getState().undoStack).toHaveLength(1);
  });

  it("adds a final-set shape for an object of the final set, in the object's group", () => {
    const finalObject = { ...object, is_final: true };
    useTrackingStore.setState({ objects: [finalObject] });
    useAnnotationStore.setState({
      annotations: [
        { ...heldShape, isFinal: true, groupId: 9, text: 'left hand' },
        { ...heldShape, id: 'own', groupId: 4, text: 'right hand' },
      ],
      finalLayer: true,
    });
    fixTrackedShape(shape(), finalObject, 7, 'me');
    const copy = useAnnotationStore.getState().annotations.at(-1)!;
    expect(copy).toMatchObject({
      frameNumber: 7,
      trackId: 'obj',
      source: 'manual',
      groupId: 9,
      text: 'left hand',
      isFinal: true,
    });
  });

  it("takes the object's text from the user's own shapes, else from the run", () => {
    useAnnotationStore.setState({ annotations: [{ ...heldShape, text: 'right hand' }] });
    fixTrackedShape(shape({ text: 'left hand' }), object, 7, 'me');
    expect(added()[0]!.text).toBe('right hand');

    // Text the user cleared on their own shapes stays cleared: the run's text is not used.
    useAnnotationStore.setState({ annotations: [heldShape] });
    fixTrackedShape(shape({ text: 'left hand' }), object, 7, 'me');
    expect(added()[0]).not.toHaveProperty('text');

    useAnnotationStore.setState({ annotations: [] });
    fixTrackedShape(shape({ text: 'left hand' }), object, 7, 'me');
    expect(added()[0]!.text).toBe('left hand');

    useAnnotationStore.setState({ annotations: [] });
    fixTrackedShape(shape(), object, 7, 'me');
    expect(added()[0]).not.toHaveProperty('text');
  });

  it('is refused while shapes are locked, and leaves no empty undo step', () => {
    useAnnotationStore.setState({ shapesLocked: 'Your Track run is going.' });
    fixTrackedShape(shape(), object, 7, 'me');
    expect(added()).toEqual([]);
    expect(useAnnotationStore.getState().undoStack).toEqual([]);
    expect(useToastStore.getState().toasts.map((t) => t.message)).toContain(
      'Your Track run is going.',
    );
  });
});
