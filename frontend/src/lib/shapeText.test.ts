import { describe, it, expect, beforeEach } from 'vitest';
import { shapesOfObject, textOfObject, withText, SHAPE_TEXT_MAX } from './shapeText';
import type { EditorAnnotation } from '../stores/editor/types';
import { useAnnotationStore } from '../stores/editor';
import { useAuthStore } from '../stores/authStore';
import { useTrackingStore } from '../stores/editor/trackingStore';
import type { TrackedObject } from '../api/tracking';

/** Words on a shape, such as "left hand". */

const square: [number, number][] = [
  [0, 0],
  [10, 0],
  [10, 10],
];
const ann = (id: string, over: Partial<EditorAnnotation> = {}): EditorAnnotation => ({
  id,
  labelId: 'hand',
  labelName: 'Hand',
  labelColor: '#f00',
  frameNumber: 0,
  type: 'polygon',
  geometry: square,
  source: 'manual',
  createdById: 'me',
  visible: true,
  ...over,
});

describe('shapesOfObject', () => {
  it('is every shape of the object: its track, and the pieces of its group', () => {
    const all = [
      ann('a', { trackId: 't', groupId: 1 }),
      ann('b', { trackId: 't', groupId: 1, frameNumber: 5, source: 'propagated' }),
      ann('c', { groupId: 1, frameNumber: 9 }),
      ann('d', { trackId: 't2', groupId: 2 }),
      ann('e', { trackId: 't', labelId: 'tool' }),
      ann('f', { trackId: 't', createdById: 'someone' }),
      ann('g', { trackId: 't', isFinal: true }),
      ann('h', { trackId: 't', type: 'tag' }),
    ];
    expect([...shapesOfObject(all, all[0]!, 'me')].sort()).toEqual(['a', 'b', 'c']);
    // A shape on its own is the only one.
    expect([...shapesOfObject([ann('x'), ann('y')], ann('x'), 'me')]).toEqual(['x']);
  });

  it('takes in the shapes of the object not saved yet, which have no author yet', () => {
    const all = [
      ann('a', { trackId: 't' }),
      ann('b', { trackId: 't', frameNumber: 5, source: 'propagated', createdById: undefined }),
      ann('c', { groupId: 1, frameNumber: 6, createdById: null }),
      ann('d', { trackId: 't', groupId: 1, frameNumber: 7 }),
    ];
    expect([...shapesOfObject(all, all[0]!, 'me')].sort()).toEqual(['a', 'b', 'd']);
    expect([...shapesOfObject(all, all[1]!, 'me')].sort()).toEqual(['a', 'b', 'd']);
    expect([...shapesOfObject(all, all[2]!, 'me')].sort()).toEqual(['c', 'd']);
    // Someone else's shape is not one object with the person's of the same group.
    const theirs = ann('o', { groupId: 1, createdById: 'someone' });
    expect([...shapesOfObject([theirs, ...all], theirs, 'me')]).toEqual(['o']);
  });

  it('reads the words from any shape of the object', () => {
    const all = [ann('a', { trackId: 't' }), ann('b', { trackId: 't', text: 'left hand' })];
    expect(textOfObject(all, all[0]!, 'me')).toBe('left hand');
    expect(textOfObject([ann('x')], ann('x'), 'me')).toBe('');
  });

  it('takes the words off when empty', () => {
    expect(withText(ann('a', { text: 'left hand' }), '')).not.toHaveProperty('text');
    expect(withText(ann('a'), 'right hand').text).toBe('right hand');
  });
});

describe('setObjectText', () => {
  const object = {
    id: 't',
    owner_id: 'me',
    label_id: 'hand',
    number: 1,
    step: 1,
    end_frame: null,
  } as TrackedObject;

  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'me' } } as never);
    useTrackingStore.setState({ objects: [object] });
    useAnnotationStore.setState({
      annotations: [
        ann('a', { trackId: 't', groupId: 1, source: 'sam2' }),
        ann('b', { trackId: 't', groupId: 1, frameNumber: 5, source: 'propagated' }),
        ann('c', { groupId: 9, frameNumber: 5 }),
      ],
      undoStack: [],
      redoStack: [],
      isDirty: false,
      readOnly: false,
      shapesLocked: null,
    });
  });

  it('writes on every frame of the object, as one step, and changes no shape', () => {
    expect(useAnnotationStore.getState().setObjectText('b', '  left hand ')).toBe(2);
    const after = useAnnotationStore.getState().annotations;
    expect(after.map((a) => a.text)).toEqual(['left hand', 'left hand', undefined]);
    // A tracked shape stays the model's: it does not become a keyframe.
    expect(after[1]!.source).toBe('propagated');
    expect(useAnnotationStore.getState().isDirty).toBe(true);
    useAnnotationStore.getState().undo();
    expect(useAnnotationStore.getState().annotations.every((a) => !a.text)).toBe(true);
  });

  it('takes them off, and cuts them to a few words', () => {
    useAnnotationStore.getState().setObjectText('a', 'x'.repeat(SHAPE_TEXT_MAX + 50));
    expect(useAnnotationStore.getState().annotations[0]!.text).toHaveLength(SHAPE_TEXT_MAX);
    useAnnotationStore.getState().setObjectText('a', '');
    expect(useAnnotationStore.getState().annotations[0]).not.toHaveProperty('text');
  });

  it('is refused on someone else’s shape, read-only, or while shapes are locked', () => {
    useAnnotationStore.setState({
      annotations: [ann('o', { createdById: 'someone' })],
    });
    expect(useAnnotationStore.getState().setObjectText('o', 'left hand')).toBe(0);
    useAnnotationStore.setState({ annotations: [ann('a')], readOnly: true });
    expect(useAnnotationStore.getState().setObjectText('a', 'left hand')).toBe(0);
    useAnnotationStore.setState({ readOnly: false, shapesLocked: 'Your Track run is going.' });
    expect(useAnnotationStore.getState().setObjectText('a', 'left hand')).toBe(0);
    expect(useAnnotationStore.getState().annotations[0]!.text).toBeUndefined();
  });
});
