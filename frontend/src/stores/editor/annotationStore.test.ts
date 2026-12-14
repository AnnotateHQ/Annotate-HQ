import { describe, it, expect, beforeEach } from 'vitest';
import {
  useAnnotationStore,
  annotationMatchesRange,
  ownTagOnFrame,
  sampledTagStretches,
} from './annotationStore';
import { hiddenChangeSummary } from '@/lib/editorMode';
import { useAuthStore } from '../authStore';
import type { EditorAnnotation } from './types';
import { MAX_ANNOTATIONS_PER_PERSON, RANGE_OVER_LIMIT } from '@/lib/saveLimits';
import { useTrackingStore } from './trackingStore';
import type { TrackedObject } from '../../api/tracking';

function ann(id: string, over: Partial<EditorAnnotation> = {}): EditorAnnotation {
  return {
    id,
    labelId: 'l1',
    labelName: 'L',
    labelColor: '#fff',
    frameNumber: 0,
    type: 'point',
    geometry: [[1, 1]],
    groupId: null,
    instanceId: null,
    source: 'manual',
    visible: true,
    createdById: 'u1',
    ...over,
  };
}

const reset = () =>
  useAnnotationStore.setState({
    annotations: [],
    selectedAnnotationId: null,
    undoStack: [],
    redoStack: [],
    isDirty: false,
    readOnly: false,
    instanceCounters: {},
    nextGroupId: 1,
  });

describe('annotationStore', () => {
  beforeEach(reset);

  it('add marks dirty and undo/redo restore state', () => {
    const s = useAnnotationStore.getState();
    s.addAnnotation(ann('a'));
    expect(useAnnotationStore.getState().annotations).toHaveLength(1);
    expect(useAnnotationStore.getState().isDirty).toBe(true);

    useAnnotationStore.getState().undo();
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
    useAnnotationStore.getState().redo();
    expect(useAnnotationStore.getState().annotations).toHaveLength(1);
  });

  it('visibility toggle is view-only and does NOT mark the sample dirty', () => {
    useAnnotationStore.getState().setAnnotations([ann('a')]);
    useAnnotationStore.getState().setIsDirty(false);
    useAnnotationStore.getState().setAnnotationVisibility('a', false);
    expect(useAnnotationStore.getState().annotations[0]!.visible).toBe(false);
    expect(useAnnotationStore.getState().isDirty).toBe(false);
  });

  it('getNextGroupAndInstance increments instances per label and group globally', () => {
    const a = useAnnotationStore.getState().getNextGroupAndInstance('l1');
    const b = useAnnotationStore.getState().getNextGroupAndInstance('l1');
    const c = useAnnotationStore.getState().getNextGroupAndInstance('l2');
    expect(a.instanceId).toBe(1);
    expect(b.instanceId).toBe(2);
    expect(c.instanceId).toBe(1);
    expect(new Set([a.groupId, b.groupId, c.groupId]).size).toBe(3);
  });

  // A label renamed or recoloured while the page is open: its shapes take the
  // new look, in the undo history too, and nothing is to save.
  it('gives a renamed label its new name and colour, without an edit', () => {
    const liver = ann('a', { labelName: 'Liver', labelColor: '#f00' });
    const other = ann('b', { labelId: 'l2', labelName: 'Spleen' });
    useAnnotationStore.setState({
      annotations: [liver, other],
      undoStack: [{ annotations: [liver] }],
      isDirty: false,
    });
    const looks = new Map([['l1', { name: 'Hepar', color: '#00f' }]]);
    useAnnotationStore.getState().applyLabelLooks(looks);
    const s = useAnnotationStore.getState();
    expect(s.annotations.map((a) => [a.labelName, a.labelColor])).toEqual([
      ['Hepar', '#00f'],
      ['Spleen', '#fff'],
    ]);
    expect(s.annotations[1]).toBe(other);
    // The snapshot shares the new object, so an undo keeps the new look.
    expect(s.undoStack[0]!.annotations[0]).toBe(s.annotations[0]);
    expect(s.isDirty).toBe(false);
    // Nothing more to change: the state stays the same object.
    useAnnotationStore.getState().applyLabelLooks(looks);
    expect(useAnnotationStore.getState()).toBe(s);
  });
});

describe('delete across frames', () => {
  beforeEach(reset);

  it('matches shapes by label and frame', () => {
    expect(annotationMatchesRange(ann('a', { frameNumber: 5 }), 'l1', 4, 6)).toBe(true);
    expect(annotationMatchesRange(ann('a', { frameNumber: 5 }), 'l1', 6, 9)).toBe(false);
    expect(annotationMatchesRange(ann('a', { frameNumber: 5, labelId: 'x' }), 'l1', 4, 6)).toBe(
      false,
    );
  });

  it('matches events (tags) when their span overlaps the window', () => {
    const ev = ann('e', { type: 'tag', frameStart: 10, frameEnd: 20, frameNumber: 10 });
    expect(annotationMatchesRange(ev, 'l1', 15, 16)).toBe(true); // inside
    expect(annotationMatchesRange(ev, 'l1', 0, 10)).toBe(true); // touches start
    expect(annotationMatchesRange(ev, 'l1', 21, 30)).toBe(false); // after
  });

  it('deleteAnnotationsInRange removes only matches and is undoable', () => {
    useAuthStore.setState({ user: { id: 'u1' } } as never);
    useAnnotationStore
      .getState()
      .setAnnotations([
        ann('keep-before', { frameNumber: 1 }),
        ann('del-1', { frameNumber: 5 }),
        ann('del-2', { frameNumber: 8 }),
        ann('keep-otherlabel', { frameNumber: 6, labelId: 'l2' }),
        ann('keep-after', { frameNumber: 20 }),
      ]);
    const removed = useAnnotationStore.getState().deleteAnnotationsInRange('l1', 4, 9);
    expect(removed).toBe(2);
    expect(useAnnotationStore.getState().annotations.map((a) => a.id)).toEqual([
      'keep-before',
      'keep-otherlabel',
      'keep-after',
    ]);
    useAnnotationStore.getState().undo();
    expect(useAnnotationStore.getState().annotations).toHaveLength(5);
  });

  it('is a no-op (returns 0) when nothing matches', () => {
    useAnnotationStore.getState().setAnnotations([ann('a', { frameNumber: 100 })]);
    expect(useAnnotationStore.getState().deleteAnnotationsInRange('l1', 0, 10)).toBe(0);
    expect(useAnnotationStore.getState().annotations).toHaveLength(1);
  });

  // A range is one tag, so deleting part of it must leave the rest tagged.
  it('cuts a tag spanning the window instead of removing all of it', () => {
    useAuthStore.setState({ user: { id: 'u1' } } as never);
    const span = {
      type: 'tag' as const,
      geometry: [],
      frameNumber: 0,
      frameStart: 0,
      frameEnd: 100,
    };
    useAnnotationStore.getState().setAnnotations([ann('ev', span)]);
    expect(useAnnotationStore.getState().deleteAnnotationsInRange('l1', 40, 59)).toBe(1);
    const parts = useAnnotationStore.getState().annotations;
    expect(parts.map((a) => [a.frameStart, a.frameEnd])).toEqual([
      [0, 39],
      [60, 100],
    ]);
    // The part before keeps the tag's identity; the part after is new.
    expect(parts[0]!.id).toBe('ev');
    expect(parts[1]!.id).not.toBe('ev');
    expect(parts[1]!.frameNumber).toBe(60);
    useAnnotationStore.getState().undo();
    expect(useAnnotationStore.getState().annotations.map((a) => a.id)).toEqual(['ev']);
  });

  it('cuts a span to a one-frame tag, keeps its id when only its start goes', () => {
    useAuthStore.setState({ user: { id: 'u1' } } as never);
    const span = (s: number, e: number) => ({
      type: 'tag' as const,
      geometry: [],
      frameNumber: s,
      frameStart: s,
      frameEnd: e,
    });
    useAnnotationStore.getState().setAnnotations([ann('a', span(0, 10)), ann('b', span(20, 30))]);
    useAnnotationStore.getState().deleteAnnotationsInRange('l1', 1, 25);
    const left = useAnnotationStore.getState().annotations;
    expect(left.map((a) => [a.id, a.frameNumber, a.frameStart, a.frameEnd])).toEqual([
      ['a', 0, null, null],
      ['b', 26, 26, 30],
    ]);
  });
});

describe('addEventRange (one tag per event)', () => {
  beforeEach(reset);
  const label = { id: 'evt1', name: 'Fall', color: '#f00' };

  it('tags each clip on its own, and nothing between them', () => {
    const n = useAnnotationStore.getState().addEventRange(label, 150, 420, null, [
      [100, 199],
      [250, 260],
      [400, 449],
      [600, 610],
    ]);
    expect(n).toBe(50 + 11 + 21);
    const spans = useAnnotationStore.getState().annotations.map((a) => [a.frameStart, a.frameEnd]);
    expect(spans).toEqual([
      [150, 199],
      [250, 260],
      [400, 420],
    ]);
  });

  it('creates one tag spanning the range', () => {
    const n = useAnnotationStore.getState().addEventRange(label, 10, 13);
    expect(n).toBe(4);
    const anns = useAnnotationStore.getState().annotations;
    expect(anns).toHaveLength(1);
    expect(anns[0]).toMatchObject({ type: 'tag', frameNumber: 10, frameStart: 10, frameEnd: 13 });
  });

  it('handles a reversed range (end flag before start frame)', () => {
    const n = useAnnotationStore.getState().addEventRange(label, 13, 10);
    expect(n).toBe(4);
    expect(useAnnotationStore.getState().annotations[0]).toMatchObject({
      frameStart: 10,
      frameEnd: 13,
    });
  });

  it('a one-frame range is a plain tag of that frame', () => {
    expect(useAnnotationStore.getState().addEventRange(label, 7, 7)).toBe(1);
    const t = useAnnotationStore.getState().annotations[0]!;
    expect([t.frameNumber, t.frameStart ?? null, t.frameEnd ?? null]).toEqual([7, null, null]);
  });

  // No limit on its length: a whole video at 60 fps is one tag.
  it('tags an event of any length as one annotation', () => {
    const n = useAnnotationStore.getState().addEventRange(label, 0, 1_000_000);
    expect(n).toBe(1_000_001);
    expect(useAnnotationStore.getState().annotations).toHaveLength(1);
  });

  it('tags only the sampled keyframes when allowedFrames is set, one tag each', () => {
    const n = useAnnotationStore.getState().addEventRange(label, 0, 100, [0, 30, 60, 90, 120]);
    expect(n).toBe(4);
    const anns = useAnnotationStore.getState().annotations;
    expect(anns.map((a) => a.frameNumber)).toEqual([0, 30, 60, 90]);
    expect(anns.every((a) => a.frameStart == null && a.frameEnd == null)).toBe(true);
    expect(new Set(anns.map((a) => a.groupId)).size).toBe(1);
  });

  it('undoes the whole range as one step', () => {
    const s = useAnnotationStore.getState();
    s.addAnnotation(ann('pre'));
    s.addEventRange(label, 0, 9);
    expect(useAnnotationStore.getState().annotations).toHaveLength(2);
    useAnnotationStore.getState().undo();
    const anns = useAnnotationStore.getState().annotations;
    expect(anns).toHaveLength(1);
    expect(anns[0]!.id).toBe('pre');
  });

  // The server refuses a save that takes one person past the per-sample
  // annotation limit, so a range that would do so is refused here instead of
  // making the save fail. Only a sampled clip, with one tag per frame, can
  // reach the limit.
  it('refuses a range that would exceed the per-person annotation limit', () => {
    useAuthStore.setState({ user: { id: 'u1' } } as never);
    const mine = Array.from({ length: MAX_ANNOTATIONS_PER_PERSON - 1_000 }, (_, i) =>
      ann(`t${i}`, { type: 'tag', labelId: 'other', frameNumber: i, geometry: [] }),
    );
    // Another rater's work does not count towards this person's.
    const theirs = Array.from({ length: 2_000 }, (_, i) =>
      ann(`o${i}`, { type: 'tag', frameNumber: i, geometry: [], createdById: 'u2' }),
    );
    useAnnotationStore.setState({ annotations: [...mine, ...theirs] });
    const sampled = Array.from({ length: 2_000 }, (_, i) => i);
    expect(useAnnotationStore.getState().addEventRange(label, 0, 1_000, sampled)).toBe(
      RANGE_OVER_LIMIT,
    );
    expect(useAnnotationStore.getState().annotations).toHaveLength(
      MAX_ANNOTATIONS_PER_PERSON + 1_000,
    );
    expect(useAnnotationStore.getState().addEventRange(label, 0, 999, sampled)).toBe(1_000);
    // At the limit, even one more tag is refused, however short.
    expect(useAnnotationStore.getState().addEventRange(label, 5_000, 90_000)).toBe(
      RANGE_OVER_LIMIT,
    );
  });
});

describe('a box a detector found', () => {
  beforeEach(reset);

  // Running detection again over its frames replaces what it found, so a box
  // the person corrected must not be replaced with it.
  it("becomes the person's once moved, reshaped or relabelled", () => {
    const found = ann('d1', { source: 'detected', confidence: 0.9 });
    useAnnotationStore.setState({ annotations: [found] });
    const store = useAnnotationStore.getState();
    store.updateAnnotation('d1', { visible: false });
    expect(useAnnotationStore.getState().annotations[0]!.source).toBe('detected');
    store.updateAnnotationSilent('d1', {
      geometry: [
        [5, 5],
        [9, 9],
      ],
    });
    expect(useAnnotationStore.getState().annotations[0]).toMatchObject({
      source: 'manual',
      confidence: null,
    });
    useAnnotationStore.setState({ annotations: [found] });
    useAnnotationStore.getState().updateAnnotation('d1', { labelId: 'other' });
    expect(useAnnotationStore.getState().annotations[0]!.source).toBe('manual');
  });
});

describe('a tracked shape the person accepted', () => {
  beforeEach(() => {
    reset();
    useTrackingStore.getState().reset();
  });

  const moved = {
    geometry: [
      [5, 5],
      [9, 9],
      [5, 9],
    ] as [number, number][],
  };

  // Once changed, it is a fix of the object, which a later Track run
  // continues from instead of replacing.
  it("becomes the person's once changed, as a fix of its object", () => {
    useTrackingStore.setState({ objects: [{ id: 't1' } as TrackedObject] });
    useAnnotationStore.setState({
      annotations: [ann('p1', { source: 'propagated', trackId: 't1', type: 'polygon' })],
    });
    useAnnotationStore.getState().updateAnnotation('p1', { visible: false });
    expect(useAnnotationStore.getState().annotations[0]!.source).toBe('propagated');
    useAnnotationStore.getState().updateAnnotation('p1', moved);
    expect(useAnnotationStore.getState().annotations[0]!.source).toBe('manual');
  });

  // Every model's shape becomes the person's once changed, as above.
  it("makes a shape of Propagate or AI Segment the person's once changed", () => {
    useAnnotationStore.setState({
      annotations: [
        ann('p1', { source: 'propagated', trackId: 'local', type: 'polygon' }),
        ann('s1', { source: 'sam2', type: 'polygon' }),
      ],
    });
    useAnnotationStore.getState().updateAnnotation('s1', { visible: false });
    expect(useAnnotationStore.getState().annotations[1]!.source).toBe('sam2');
    useAnnotationStore.getState().updateAnnotation('p1', moved);
    useAnnotationStore.getState().updateAnnotation('s1', { labelId: 'other' });
    expect(useAnnotationStore.getState().annotations.map((a) => a.source)).toEqual([
      'manual',
      'manual',
    ]);
  });

  it('is added to the own layer with no undo entry, and marks the work unsaved', () => {
    useAuthStore.setState({ user: { id: 'u1' } } as never);
    const ok = useAnnotationStore
      .getState()
      .acceptTracked([ann('a1', { source: 'propagated', trackId: 't1', isFinal: true })]);
    expect(ok).toBe(true);
    const s = useAnnotationStore.getState();
    expect(s.annotations).toHaveLength(1);
    expect(s.annotations[0]!.isFinal).toBe(false);
    expect(s.isDirty).toBe(true);
    expect(s.undoStack).toHaveLength(0);
  });

  it('is refused on a read-only sample, but not while a frame loads', () => {
    useAnnotationStore.setState({ readOnly: true, readOnlyTransient: false });
    expect(useAnnotationStore.getState().acceptTracked([ann('a1')])).toBe(false);
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
    useAnnotationStore.setState({ readOnly: true, readOnlyTransient: true });
    expect(useAnnotationStore.getState().acceptTracked([ann('a1')])).toBe(true);
  });

  // If the tracked shape were not declined, it would be accepted again at once.
  it('takes its tracked shape with it when deleted', () => {
    useAuthStore.setState({ user: { id: 'u1' } } as never);
    useTrackingStore.setState({ objects: [{ id: 't1' } as TrackedObject] });
    const piece = (id: string, frameNumber: number, over: Partial<EditorAnnotation> = {}) =>
      ann(id, { source: 'propagated', trackId: 't1', type: 'polygon', frameNumber, ...over });
    useAnnotationStore.setState({
      annotations: [piece('a', 5), piece('b', 5), piece('c', 6), piece('d', 7, { trackId: 'x' })],
    });
    const store = useAnnotationStore.getState();
    // Only one of its two outlines on frame 5 is deleted, so the frame still
    // has the object.
    store.removeAnnotation('a');
    expect(useTrackingStore.getState().declined.size).toBe(0);
    useAnnotationStore.getState().removeAnnotation('b');
    useAnnotationStore.getState().removeAnnotation('d');
    expect([...useTrackingStore.getState().declined]).toEqual(['t1:5']);
    expect([...useTrackingStore.getState().toDelete.get('t1')!]).toEqual([5]);
    useAnnotationStore.getState().deleteAnnotationsInRange('l1', 6, 6);
    expect([...useTrackingStore.getState().declined]).toEqual(['t1:5', 't1:6']);
  });

  // If the tracked shape matching a shape drawn on a keyframe were not
  // declined, it would take the drawn shape's place at once.
  it('declines the tracked shape under a drawn shape that is deleted', () => {
    useAuthStore.setState({ user: { id: 'u1' } } as never);
    const ring = [
      [10, 10],
      [50, 10],
      [50, 50],
      [10, 50],
    ] as [number, number][];
    useTrackingStore.setState({
      objects: [{ id: 't1', owner_id: 'u1', label_id: 'l1', step: 1 } as TrackedObject],
    });
    useTrackingStore.getState().putBlock(0, [{ object_id: 't1', frame: 0, rings: [ring] }]);
    useAnnotationStore.setState({
      annotations: [ann('k', { type: 'polygon', source: 'sam2', geometry: ring })],
    });
    useAnnotationStore.getState().removeAnnotation('k');
    expect([...useTrackingStore.getState().declined]).toEqual(['t1:0']);
  });

  it("deletes a label's tracked shapes across frames, for the person's own objects only", () => {
    useAuthStore.setState({ user: { id: 'u1' } } as never);
    useTrackingStore.setState({
      objects: [
        { id: 't1', owner_id: 'u1', label_id: 'l1', step: 1 },
        { id: 't2', owner_id: 'u1', label_id: 'l2', step: 1 },
        { id: 't3', owner_id: 'other', label_id: 'l1', step: 1 },
      ] as TrackedObject[],
      frames: { t1: [[0, 9, 1]], t2: [[0, 9, 1]], t3: [[0, 9, 1]] },
    });
    useAnnotationStore.setState({
      annotations: [ann('a', { trackId: 't1', source: 'propagated', frameNumber: 3 })],
    });
    // Frame 3's accepted shape and t1's tracked frames 2 to 5 make four, with
    // frame 3 counted once.
    expect(useAnnotationStore.getState().deleteAnnotationsInRange('l1', 2, 5)).toBe(4);
    expect([...useTrackingStore.getState().declined].sort()).toEqual([
      't1:2',
      't1:3',
      't1:4',
      't1:5',
    ]);
  });

  it("is deleted with its object on every frame, the person's own only", () => {
    useAuthStore.setState({ user: { id: 'u1' } } as never);
    useAnnotationStore.setState({
      annotations: [
        ann('a', { trackId: 't1', source: 'propagated' }),
        ann('b', { trackId: 't1', source: 'manual', frameNumber: 9 }),
        ann('c', { trackId: 't1', createdById: 'other' }),
        ann('d', { trackId: 't2' }),
      ],
    });
    expect(useAnnotationStore.getState().removeTrack('t1')).toBe(2);
    const s = useAnnotationStore.getState();
    expect(s.annotations.map((a) => a.id)).toEqual(['c', 'd']);
    expect(s.undoStack).toHaveLength(1);
    expect(s.isDirty).toBe(true);
  });

  it('removes only the shapes the filter accepts, when one is given', () => {
    useAuthStore.setState({ user: { id: 'u1' } } as never);
    useAnnotationStore.setState({
      annotations: [
        ann('a', { trackId: 't1', source: 'propagated' }),
        ann('b', { trackId: 't1', source: 'manual', frameNumber: 9 }),
      ],
    });
    const madeByModel = (a: { source?: string }) => a.source === 'propagated';
    expect(useAnnotationStore.getState().removeTrack('t1', 0, 20, false, madeByModel)).toBe(1);
    expect(useAnnotationStore.getState().annotations.map((a) => a.id)).toEqual(['b']);
  });

  it('is refused when it would exceed the per-person annotation limit', () => {
    useAuthStore.setState({ user: { id: 'u1' } } as never);
    const full = Array.from({ length: MAX_ANNOTATIONS_PER_PERSON }, (_, i) => ann(`x${i}`));
    useAnnotationStore.setState({ annotations: full });
    expect(useAnnotationStore.getState().acceptTracked([ann('a1')])).toBe(false);
    expect(useAnnotationStore.getState().annotations).toHaveLength(MAX_ANNOTATIONS_PER_PERSON);
  });
});

// The person who has the final set tracks in it: what they accept goes into
// the final set, and deleting an object or a stretch of a label works on the
// final set's objects.
describe('a tracked shape of the final set', () => {
  beforeEach(() => {
    reset();
    useTrackingStore.getState().reset();
    useAuthStore.setState({ user: { id: 'u1' } } as never);
    useAnnotationStore.setState({ finalLayer: true });
    return () => useAnnotationStore.setState({ finalLayer: false });
  });

  it('is added to the final set while the user has it', () => {
    const ok = useAnnotationStore
      .getState()
      .acceptTracked([ann('a1', { source: 'propagated', trackId: 'f1' })]);
    expect(ok).toBe(true);
    expect(useAnnotationStore.getState().annotations[0]!.isFinal).toBe(true);
  });

  it("is deleted with its object on every frame, the final set's rows only", () => {
    useAnnotationStore.setState({
      annotations: [
        ann('a', { trackId: 'f1', source: 'propagated', isFinal: true }),
        ann('b', { trackId: 'f1', source: 'manual', isFinal: true, frameNumber: 9 }),
        ann('c', { trackId: 'f1', createdById: 'ann' }),
        ann('d', { trackId: 'f2', isFinal: true }),
      ],
    });
    expect(useAnnotationStore.getState().removeTrack('f1')).toBe(2);
    expect(useAnnotationStore.getState().annotations.map((a) => a.id)).toEqual(['c', 'd']);
  });

  it('leaves the final set alone for someone who does not have it', () => {
    useAnnotationStore.setState({
      finalLayer: false,
      annotations: [ann('a', { trackId: 'f1', source: 'propagated', isFinal: true })],
    });
    expect(useAnnotationStore.getState().removeTrack('f1')).toBe(0);
  });

  it("deletes a label's tracked shapes across frames, of the final set's objects only", () => {
    useTrackingStore.setState({
      objects: [
        { id: 'f1', owner_id: 'u1', label_id: 'l1', step: 1, is_final: true },
        { id: 'o1', owner_id: 'u1', label_id: 'l1', step: 1 },
      ] as TrackedObject[],
      frames: { f1: [[0, 9, 1]], o1: [[0, 9, 1]] },
    });
    expect(useAnnotationStore.getState().deleteAnnotationsInRange('l1', 2, 3)).toBe(2);
    expect([...useTrackingStore.getState().declined].sort()).toEqual(['f1:2', 'f1:3']);
  });

  it('becomes a correction once changed, as in the own annotations', () => {
    useTrackingStore.setState({ objects: [{ id: 'f1', is_final: true } as TrackedObject] });
    useAnnotationStore.setState({
      annotations: [
        ann('p1', { source: 'propagated', trackId: 'f1', type: 'polygon', isFinal: true }),
      ],
    });
    useAnnotationStore.getState().updateAnnotation('p1', {
      geometry: [
        [5, 5],
        [9, 9],
        [5, 9],
      ],
    });
    expect(useAnnotationStore.getState().annotations[0]!.source).toBe('manual');
  });
});

describe("a reviewer's bulk delete", () => {
  beforeEach(reset);

  // A reviewer sees every rater's layer, but the save never sends other
  // people's annotations, so a bulk delete must not remove them from the
  // screen either.
  it("removes only the caller's own annotations", () => {
    useAuthStore.setState({ user: { id: 'reviewer' } } as never);
    useAnnotationStore
      .getState()
      .setAnnotations([
        ann('mine', { frameNumber: 5, createdById: 'reviewer' }),
        ann('unsaved', { frameNumber: 6, createdById: null }),
        ann('annotators', { frameNumber: 7, createdById: 'annotator' }),
      ]);
    expect(useAnnotationStore.getState().deleteAnnotationsInRange('l1', 0, 10)).toBe(2);
    expect(useAnnotationStore.getState().annotations.map((a) => a.id)).toEqual(['annotators']);
  });
});

describe('undo/redo bookkeeping', () => {
  beforeEach(reset);

  it('a new action clears the redo stack (no branching history)', () => {
    const s = useAnnotationStore.getState();
    s.addAnnotation(ann('a'));
    useAnnotationStore.getState().undo();
    expect(useAnnotationStore.getState().redoStack).toHaveLength(1);
    useAnnotationStore.getState().addAnnotation(ann('b'));
    expect(useAnnotationStore.getState().redoStack).toHaveLength(0);
  });

  it('updateAnnotationSilent edits without an undo entry (drag previews)', () => {
    const s = useAnnotationStore.getState();
    s.addAnnotation(ann('a'));
    const before = useAnnotationStore.getState().undoStack.length;
    useAnnotationStore.getState().updateAnnotationSilent('a', { frameNumber: 9 });
    expect(useAnnotationStore.getState().undoStack).toHaveLength(before);
    expect(useAnnotationStore.getState().annotations[0]!.frameNumber).toBe(9);
  });

  it('the undo stack is capped so a long session cannot exhaust memory', () => {
    const s = useAnnotationStore.getState();
    for (let i = 0; i < 30; i++) s.addAnnotation(ann(`a${i}`));
    expect(useAnnotationStore.getState().undoStack.length).toBeLessThanOrEqual(20);
  });

  it('deleteAnnotationsInRange with a groupId leaves other groups alone', () => {
    useAuthStore.setState({ user: { id: 'u1' } } as never);
    const s = useAnnotationStore.getState();
    s.addAnnotation(ann('g1', { groupId: 1, frameNumber: 5 }));
    useAnnotationStore.getState().addAnnotation(ann('g2', { groupId: 2, frameNumber: 5 }));
    const removed = useAnnotationStore.getState().deleteAnnotationsInRange('l1', 0, 10, 1);
    expect(removed).toBe(1);
    expect(useAnnotationStore.getState().annotations[0]!.id).toBe('g2');
  });
});

describe('removeAnnotation with a missing id', () => {
  beforeEach(reset);

  it('is a true no-op: no history entry, no dirty flag', () => {
    // A stale hover or a second press passes an id that is already gone.
    // Deleting nothing must not add an empty undo entry or mark the page as
    // having unsaved changes.
    useAnnotationStore.getState().setAnnotations([ann('a')]);
    useAnnotationStore.getState().setIsDirty(false);
    useAnnotationStore.getState().removeAnnotation('no-such-id');
    expect(useAnnotationStore.getState().annotations).toHaveLength(1);
    expect(useAnnotationStore.getState().undoStack).toHaveLength(0);
    expect(useAnnotationStore.getState().isDirty).toBe(false);
  });
});

describe('undo/redo report what changed', () => {
  beforeEach(reset);

  it('returns the annotations a step removed and restores them symmetrically', () => {
    // The diff feeds the toast that reports a change in the mode not shown:
    // history covers both modes, and a step that only changes the hidden one
    // changes nothing on screen.
    const a = ann('t', { type: 'tag' });
    useAnnotationStore.getState().addAnnotation(a);

    const undone = useAnnotationStore.getState().undo();
    expect(undone?.removed.map((x) => x.id)).toEqual(['t']);
    expect(undone?.added).toHaveLength(0);

    const redone = useAnnotationStore.getState().redo();
    expect(redone?.added.map((x) => x.id)).toEqual(['t']);
    expect(redone?.removed).toHaveLength(0);
  });

  it('returns null when there is nothing to step', () => {
    expect(useAnnotationStore.getState().undo()).toBeNull();
    expect(useAnnotationStore.getState().redo()).toBeNull();
  });
});

describe('addEventRange dedup', () => {
  beforeEach(() => {
    reset();
    useAuthStore.setState({ user: null });
  });
  const label = { id: 'evt1', name: 'Fall', color: '#f00' };

  it('repeating the same range adds nothing instead of duplicating', () => {
    // Tags created out of view are invisible, so a user may mark the same
    // range again; duplicates would only show up in exports and agreement
    // statistics.
    expect(useAnnotationStore.getState().addEventRange(label, 10, 14)).toBe(5);
    expect(useAnnotationStore.getState().addEventRange(label, 10, 14)).toBe(0);
    expect(useAnnotationStore.getState().annotations).toHaveLength(1);
  });

  it('tags only the untagged part of an overlapping range', () => {
    expect(useAnnotationStore.getState().addEventRange(label, 10, 14)).toBe(5);
    expect(useAnnotationStore.getState().addEventRange(label, 13, 16)).toBe(2);
    const spans = useAnnotationStore.getState().annotations.map((a) => [a.frameStart, a.frameEnd]);
    expect(spans).toEqual([
      [10, 14],
      [15, 16],
    ]);
  });

  it('tags each untagged stretch of a range around tags already there', () => {
    useAuthStore.setState({ user: { id: 'u1' } } as never);
    useAnnotationStore.getState().setAnnotations([
      ann('one', { type: 'tag', labelId: label.id, frameNumber: 5, geometry: [] }),
      ann('span', {
        type: 'tag',
        labelId: label.id,
        frameNumber: 10,
        frameStart: 10,
        frameEnd: 20,
        geometry: [],
      }),
    ]);
    expect(useAnnotationStore.getState().addEventRange(label, 0, 25)).toBe(26 - 1 - 11);
    const added = useAnnotationStore.getState().annotations.slice(2);
    expect(added.map((a) => [a.frameNumber, a.frameStart ?? null, a.frameEnd ?? null])).toEqual([
      [0, 0, 4],
      [6, 6, 9],
      [21, 21, 25],
    ]);
  });

  it('does not treat another rater\u2019s tags as its own', () => {
    // A reviewer tagging frames the annotator already tagged adds to a second
    // layer, not a duplicate, so deduplication must never merge the two.
    useAuthStore.setState({ user: { id: 'me' } as never });
    useAnnotationStore
      .getState()
      .setAnnotations([
        ann('theirs', { type: 'tag', labelId: label.id, frameNumber: 10, createdById: 'other' }),
      ]);
    expect(useAnnotationStore.getState().addEventRange(label, 10, 10)).toBe(1);
  });
});

describe('undo diff sees geometry edits', () => {
  beforeEach(() => {
    reset();
    useAuthStore.setState({ user: { id: 'u1' } } as never);
  });

  it('reports an edit that keeps the id as modified', () => {
    const store = () => useAnnotationStore.getState();
    store().setAnnotations([ann('a1', { geometry: [[0, 0]] })]);
    store().pushUndo();
    store().updateAnnotationSilent('a1', { geometry: [[9, 9]] });

    const diff = store().undo()!;
    expect(diff.added).toHaveLength(0);
    expect(diff.removed).toHaveLength(0);
    expect(diff.modified.map((a) => a.id)).toEqual(['a1']);
  });

  it('untouched annotations share references across snapshots and stay out of the diff', () => {
    const store = () => useAnnotationStore.getState();
    store().setAnnotations([ann('a1'), ann('a2')]);
    store().pushUndo();
    store().updateAnnotationSilent('a1', { geometry: [[5, 5]] });

    const diff = store().undo()!;
    expect(diff.modified.map((a) => a.id)).toEqual(['a1']); // a2 untouched
  });
});

describe('applyServerIds: a save renames identities, history included', () => {
  // A save renames ids in the current set and in the undo history. Otherwise
  // the first Ctrl+Z after Ctrl+S would report the whole saved set as changed
  // (for example 101 event tags for one) and restore ids the server does not
  // know.
  beforeEach(() => {
    reset();
    useAuthStore.setState({ user: { id: 'u1' } } as never);
  });

  const label = { id: 'l1', name: 'blink', color: '#ff0000' };

  /** What handleSave does: pair each own annotation with its server row. */
  const saveRemap = () => {
    const store = useAnnotationStore.getState();
    const assigned = new Map<string, { id: string; createdById: string | null }>();
    store.annotations.forEach((a, i) => assigned.set(a.id, { id: `srv-${i}`, createdById: 'u1' }));
    store.applyServerIds(assigned);
    store.setIsDirty(false);
    return assigned;
  };

  it('undo after a save reports the one step that was undone, not the save', () => {
    const store = () => useAnnotationStore.getState();
    // step 1: 50 tags (a sampled clip's frames, one tag each)
    store().addEventRange(
      label,
      0,
      49,
      Array.from({ length: 50 }, (_, i) => i),
    );
    store().addEventRange(label, 60, 60); // step 2: 1 tag
    saveRemap();

    const diff = store().undo()!; // undoes step 2 only
    expect(store().annotations).toHaveLength(50);
    expect(diff.added).toHaveLength(0);
    expect(diff.removed).toHaveLength(1);
    // The rename is cached per source object, so the 50 renamed annotations
    // keep sharing one instance between history and the current set, and the
    // save does not show up as every annotation being modified.
    expect(diff.modified).toHaveLength(0);
    // The toast (viewer in Shapes mode) names one hidden tag, not 101.
    expect(hiddenChangeSummary(diff, 'standard')).toEqual({
      count: 1,
      noun: 'event tag',
      otherMode: 'events',
    });
  });

  it('undo after a save restores server ids, not stale client ids', () => {
    const store = () => useAnnotationStore.getState();
    store().addEventRange(label, 0, 4);
    store().addEventRange(label, 10, 10);
    const assigned = saveRemap();
    const serverIds = new Set([...assigned.values()].map((v) => v.id));

    store().undo();
    // Every annotation the undo restored is one the server knows.
    expect(store().annotations.every((a) => serverIds.has(a.id))).toBe(true);
  });

  it('a purely hidden step still gets its toast when shapes were saved too', () => {
    const store = () => useAnnotationStore.getState();
    store().setAnnotations([ann('client-poly', { type: 'polygon', createdById: null })]);
    store().addEventRange(label, 60, 60); // hidden in standard mode
    saveRemap();

    const diff = store().undo()!;
    // A diff of the whole saved set would include the renamed polygon, count
    // as a visible change, and suppress the warning.
    expect(hiddenChangeSummary(diff, 'standard')).toEqual({
      count: 1,
      noun: 'event tag',
      otherMode: 'events',
    });
  });

  it('renames selection, hover, and redo history along with the set', () => {
    const store = () => useAnnotationStore.getState();
    store().setAnnotations([ann('c1'), ann('c2')]);
    store().pushUndo();
    store().removeAnnotation('c2');
    store().undo(); // puts {c1,c2} back, leaves a redo entry with [c1]
    store().setSelectedAnnotationId('c1');
    store().setHoveredAnnotationId('c2');
    store().setHoveredVertex({ annotationId: 'c1', index: 0 });

    const assigned = new Map([
      ['c1', { id: 's1', createdById: 'u1' }],
      ['c2', { id: 's2', createdById: 'u1' }],
    ]);
    store().applyServerIds(assigned);

    expect(store().selectedAnnotationId).toBe('s1');
    expect(store().hoveredAnnotationId).toBe('s2');
    // The renames themselves are kept too, for a gesture in progress when they
    // arrive (useCanvasInteractions uses them to follow its shape).
    expect(store().renamedIds).toEqual({ c1: 's1', c2: 's2' });
    expect(store().hoveredVertex).toEqual({ annotationId: 's1', index: 0 });
    expect(store().redoStack.every((h) => h.annotations.every((a) => a.id.startsWith('s')))).toBe(
      true,
    );
  });

  // The server answers a new tag or text that is identical to one it has
  // (saved from another tab) with that existing row. The page already has the
  // row, so renaming the new tag onto its id would show the tag twice, and
  // deleting one would delete both.
  it('drops a new tag the server matched to a row already on the page', () => {
    const store = () => useAnnotationStore.getState();
    const loaded = ann('srv-old', { type: 'tag', geometry: [], frameNumber: 7 });
    const fresh = ann('new-tag', { type: 'tag', geometry: [], frameNumber: 7 });
    store().setAnnotations([loaded]);
    store().pushUndo();
    store().setAnnotations([loaded, fresh]);
    store().pushUndo();
    store().setAnnotations([loaded, fresh, ann('box')]);
    store().applyServerIds(new Map([['new-tag', { id: 'srv-old', createdById: 'u1' }]]));
    expect(store().annotations.map((a) => a.id)).toEqual(['srv-old', 'box']);
    expect(store().annotations[0]).toBe(loaded);
    // The same in the history: no snapshot has the row twice.
    expect(store().undoStack.map((h) => h.annotations.map((a) => a.id))).toEqual([
      ['srv-old'],
      ['srv-old'],
    ]);
  });

  it('renames adjudication pointers between own annotations', () => {
    const store = () => useAnnotationStore.getState();
    store().setAnnotations([ann('c1'), ann('c2', { adjudicatesId: 'c1' })]);
    store().applyServerIds(
      new Map([
        ['c1', { id: 's1', createdById: 'u1' }],
        ['c2', { id: 's2', createdById: 'u1' }],
      ]),
    );
    const corrected = store().annotations.find((a) => a.id === 's2')!;
    expect(corrected.adjudicatesId).toBe('s1');
  });
});

/**
 * Once a sample is handed to review, the server refuses its annotators'
 * writes, so the editor must not let them build up edits that can never be
 * saved. The lock lives in the store because the tools, shortcuts, AI results
 * and undo all change annotations through it.
 */
describe('annotationStore read-only mode', () => {
  beforeEach(() => {
    reset();
    // Signed in as the annotations' author, so the own-only bulk delete below
    // has something it could delete and only the lock stops it.
    useAuthStore.setState({ user: { id: 'u1' } } as never);
    useAnnotationStore.getState().setAnnotations([ann('a1'), ann('a2', { frameNumber: 5 })]);
    useAnnotationStore.getState().setReadOnly(true);
  });

  it('refuses every mutation and never marks the sample dirty', () => {
    const s = useAnnotationStore.getState();
    s.addAnnotation(ann('new'));
    s.updateAnnotation('a1', { frameNumber: 9 });
    s.updateAnnotationSilent('a1', { frameNumber: 9 });
    s.removeAnnotation('a2');
    expect(s.deleteAnnotationsInRange('l1', 0, 10)).toBe(0);
    expect(s.addEventRange({ id: 'l1', name: 'L', color: '#fff' }, 0, 3)).toBe(0);

    const after = useAnnotationStore.getState();
    expect(after.annotations.map((a) => [a.id, a.frameNumber])).toEqual([
      ['a1', 0],
      ['a2', 5],
    ]);
    expect(after.isDirty).toBe(false);
    expect(after.undoStack).toHaveLength(0);
  });

  it('refuses undo and redo, which would also change the set', () => {
    useAnnotationStore.setState({
      undoStack: [{ annotations: [] }],
      redoStack: [{ annotations: [] }],
    });
    expect(useAnnotationStore.getState().undo()).toBeNull();
    expect(useAnnotationStore.getState().redo()).toBeNull();
    expect(useAnnotationStore.getState().annotations).toHaveLength(2);
  });

  it('takes no drawing points and records no undo step', () => {
    // While read-only, a drawing must not collect vertices that can never be
    // saved, and a refused drag must not clear the redo stack.
    useAnnotationStore.setState({ redoStack: [{ annotations: [] }] });
    const s = useAnnotationStore.getState();
    s.addDrawingPoint([1, 1]);
    s.pushUndo();
    const after = useAnnotationStore.getState();
    expect(after.drawingPoints).toHaveLength(0);
    expect(after.undoStack).toHaveLength(0);
    expect(after.redoStack).toHaveLength(1);
  });

  it('still lets annotations be loaded and shown', () => {
    useAnnotationStore.getState().setAnnotations([ann('fresh')]);
    useAnnotationStore.getState().setAnnotationVisibility('fresh', false);
    const [only] = useAnnotationStore.getState().annotations;
    expect(only!.id).toBe('fresh');
    expect(only!.visible).toBe(false);
  });

  it('works normally again once the lock is lifted', () => {
    useAnnotationStore.getState().setReadOnly(false);
    useAnnotationStore.getState().addAnnotation(ann('new'));
    expect(useAnnotationStore.getState().annotations).toHaveLength(3);
    expect(useAnnotationStore.getState().isDirty).toBe(true);
  });
});

describe('object numbering after a reload', () => {
  beforeEach(reset);

  // The counters start above what is loaded, so after a reload a new object
  // never reuses an existing object's group and instance. A reused number
  // would make a propagation from the new object find and overwrite the older
  // object's track.
  it('starts above every group and per-label instance already loaded', () => {
    const s = useAnnotationStore.getState();
    s.seedIdentityCounters([
      ann('a', { labelId: 'L1', groupId: 3, instanceId: 2 }),
      ann('b', { labelId: 'L1', groupId: 7, instanceId: 1 }),
      ann('c', { labelId: 'L2', groupId: 4, instanceId: 5 }),
      ann('d', { labelId: 'L2', groupId: null, instanceId: null }),
    ]);
    expect(useAnnotationStore.getState().getNextGroupAndInstance('L1')).toEqual({
      groupId: 8,
      instanceId: 3,
    });
    expect(useAnnotationStore.getState().getNextGroupAndInstance('L2')).toEqual({
      groupId: 9,
      instanceId: 6,
    });
    expect(useAnnotationStore.getState().getNextGroupAndInstance('L3')).toEqual({
      groupId: 10,
      instanceId: 1,
    });
  });

  it('starts at 1 on a sample with nothing on it', () => {
    useAnnotationStore.getState().seedIdentityCounters([]);
    expect(useAnnotationStore.getState().getNextGroupAndInstance('L1')).toEqual({
      groupId: 1,
      instanceId: 1,
    });
  });
});

describe('extending a polygon', () => {
  beforeEach(reset);

  it('puts the original back when the extension is abandoned', () => {
    useAuthStore.setState({ user: { id: 'u1' } } as never);
    const original = ann('poly', {
      type: 'polygon',
      geometry: [
        [0, 0],
        [4, 0],
        [4, 4],
      ],
    });
    const s = useAnnotationStore.getState();
    s.setAnnotations([original]);
    // What the canvas does when a new polygon starts on an existing vertex.
    s.startExtension(original, original.geometry);
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);

    useAnnotationStore.getState().clearDrawingPoints(); // Escape
    const after = useAnnotationStore.getState();
    expect(after.annotations.map((a) => a.id)).toEqual(['poly']);
    expect(after.extendSource).toBeNull();
    expect(after.drawingPoints).toHaveLength(0);
    // An abandoned extension leaves no undo step behind.
    expect(after.undoStack).toHaveLength(0);
  });

  it('abandoned, puts the polygon back in its own place in the list', () => {
    useAuthStore.setState({ user: { id: 'u1' } } as never);
    const tri = (id: string) =>
      ann(id, {
        type: 'polygon',
        geometry: [
          [0, 0],
          [4, 0],
          [4, 4],
        ],
      });
    const s = useAnnotationStore.getState();
    s.setAnnotations([tri('a'), tri('b'), tri('c')]);
    s.startExtension(useAnnotationStore.getState().annotations[1]!, tri('b').geometry);
    useAnnotationStore.getState().clearDrawingPoints();
    expect(useAnnotationStore.getState().annotations.map((a) => a.id)).toEqual(['a', 'b', 'c']);
  });

  it('finished, is ONE undo step: one Ctrl+Z gives the polygon back as it was', () => {
    // The extension is a single undo step, so one Ctrl+Z restores the polygon
    // instead of showing the set without it (which a save would then delete
    // on the server).
    useAuthStore.setState({ user: { id: 'u1' } } as never);
    const original = ann('poly', {
      type: 'polygon',
      geometry: [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
      groupId: 2,
    });
    const s = useAnnotationStore.getState();
    s.addAnnotation(ann('other'));
    s.addAnnotation(original);
    const depth = useAnnotationStore.getState().undoStack.length;
    s.startExtension(original, original.geometry);
    expect(useAnnotationStore.getState().finishExtension([...original.geometry, [2, 6]])).toBe(
      true,
    );
    let now = useAnnotationStore.getState();
    expect(now.undoStack).toHaveLength(depth + 1);
    expect(now.extendSource).toBeNull();
    expect(now.drawingPoints).toHaveLength(0);
    const extended = now.annotations.find((a) => a.id === 'poly')!;
    expect(extended.geometry).toHaveLength(5);
    expect(extended.groupId).toBe(2);

    useAnnotationStore.getState().undo();
    now = useAnnotationStore.getState();
    expect(now.annotations.map((a) => a.id)).toEqual(['other', 'poly']);
    expect(now.annotations.find((a) => a.id === 'poly')!.geometry).toHaveLength(4);
    // And redo brings the extension back, not a copy beside the original.
    useAnnotationStore.getState().redo();
    now = useAnnotationStore.getState();
    expect(now.annotations.filter((a) => a.id === 'poly')).toHaveLength(1);
    expect(now.annotations.find((a) => a.id === 'poly')!.geometry).toHaveLength(5);
  });

  it('finishExtension with no extension under way does nothing', () => {
    expect(useAnnotationStore.getState().finishExtension([[0, 0]])).toBe(false);
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
  });

  it('is refused while read-only, with no step recorded', () => {
    const original = ann('poly', { type: 'polygon' });
    useAnnotationStore.setState({ annotations: [original], readOnly: true });
    useAnnotationStore.getState().startExtension(original, [[1, 1]]);
    const after = useAnnotationStore.getState();
    expect(after.annotations).toHaveLength(1);
    expect(after.extendSource).toBeNull();
    expect(after.undoStack).toHaveLength(0);
  });
});

describe('an operation that changes several annotations is one undo step', () => {
  beforeEach(reset);

  it('a slice (cut in two) comes back whole with one Ctrl+Z', () => {
    // What the slice tool does: one snapshot, the left half in place of the
    // shape, and the right half added without a snapshot of its own. A second
    // snapshot would make one Ctrl+Z leave only the left half.
    const box = ann('box', {
      type: 'bounding_box',
      geometry: [
        [0, 0],
        [10, 0],
        [10, 10],
        [0, 10],
      ],
    });
    useAnnotationStore.getState().addAnnotation(box);
    const s = useAnnotationStore.getState();
    s.pushUndo();
    s.updateAnnotationSilent('box', {
      type: 'polygon',
      geometry: [
        [0, 0],
        [5, 0],
        [5, 10],
        [0, 10],
      ],
    });
    s.addAnnotationSilent(
      ann('right', {
        type: 'polygon',
        geometry: [
          [5, 0],
          [10, 0],
          [10, 10],
          [5, 10],
        ],
      }),
    );
    expect(useAnnotationStore.getState().annotations).toHaveLength(2);
    useAnnotationStore.getState().undo();
    const after = useAnnotationStore.getState().annotations;
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: 'box', type: 'bounding_box' });
  });

  it('addAnnotationSilent marks the sample dirty, joins the final set it is drawn in, and is refused read-only', () => {
    useAnnotationStore.setState({ finalLayer: true });
    useAnnotationStore.getState().addAnnotationSilent(ann('a'));
    const s = useAnnotationStore.getState();
    expect(s.isDirty).toBe(true);
    expect(s.undoStack).toHaveLength(0);
    expect(s.annotations[0]!.isFinal).toBe(true);
    useAnnotationStore.setState({ finalLayer: false, readOnly: true });
    useAnnotationStore.getState().addAnnotationSilent(ann('b'));
    expect(useAnnotationStore.getState().annotations).toHaveLength(1);
  });
});

describe('undo while a shape is being drawn', () => {
  beforeEach(() => {
    reset();
    useAnnotationStore.setState({ drawingPoints: [], extendSource: null });
  });

  it('takes back the last point, not the shape finished before it', () => {
    // Undoing the previous shape instead could change a shape on another
    // frame, out of sight, while the half-drawn polygon stayed on screen.
    useAnnotationStore.getState().addAnnotation(ann('earlier'));
    const s = useAnnotationStore.getState();
    s.addDrawingPoint([1, 1]);
    s.addDrawingPoint([5, 1]);
    s.addDrawingPoint([5, 5]);
    expect(useAnnotationStore.getState().undo()).toBeNull();
    expect(useAnnotationStore.getState().drawingPoints).toEqual([
      [1, 1],
      [5, 1],
    ]);
    expect(useAnnotationStore.getState().annotations.map((a) => a.id)).toEqual(['earlier']);
    useAnnotationStore.getState().undo();
    useAnnotationStore.getState().undo(); // the last point: the drawing is gone
    expect(useAnnotationStore.getState().drawingPoints).toHaveLength(0);
    expect(useAnnotationStore.getState().annotations.map((a) => a.id)).toEqual(['earlier']);
    // With nothing drawn, undo is history again.
    useAnnotationStore.getState().undo();
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
  });
});

describe('ownTagOnFrame', () => {
  const tag = (id: string, over: Partial<EditorAnnotation> = {}) =>
    ann(id, { type: 'tag', geometry: [], labelId: 'ev', frameNumber: 5, ...over });

  it("finds this person's single-frame tag of the label on the frame", () => {
    const t = tag('t');
    expect(ownTagOnFrame([t], 'ev', 5, 'u1')).toEqual({ single: t, inRange: false });
    expect(ownTagOnFrame([t], 'ev', 6, 'u1')).toEqual({ single: null, inRange: false });
    expect(ownTagOnFrame([t], 'other', 5, 'u1').single).toBeNull();
  });

  it('says when a tag spanning several frames covers it', () => {
    const span = tag('s', { frameStart: 2, frameEnd: 9 });
    expect(ownTagOnFrame([span], 'ev', 5, 'u1')).toEqual({ single: null, inRange: true });
  });

  it("does not count another rater's tags", () => {
    expect(ownTagOnFrame([tag('t', { createdById: 'u2' })], 'ev', 5, 'u1').single).toBeNull();
  });
});

describe('the read-only reason', () => {
  beforeEach(reset);

  it('is what the refused action reports', () => {
    const s = useAnnotationStore.getState();
    s.setReadOnly(true, 'Saved annotations are still loading.');
    expect(useAnnotationStore.getState().readOnlyMessage).toBe(
      'Saved annotations are still loading.',
    );
    s.setReadOnly(true);
    expect(useAnnotationStore.getState().readOnlyMessage).not.toMatch(/loading/);
  });
});

describe('the version each annotation was saved at', () => {
  beforeEach(() => {
    reset();
    useAuthStore.setState({ user: { id: 'u1' } } as never);
  });

  it('is stamped by a save everywhere the annotation appears, history and extension included', () => {
    const s = useAnnotationStore.getState();
    s.addAnnotation(ann('a'));
    s.addAnnotation(
      ann('b', {
        type: 'polygon',
        geometry: [
          [0, 0],
          [4, 0],
          [4, 4],
        ],
      }),
    );
    // An extension of b under way when the save happens.
    const b = useAnnotationStore.getState().annotations.find((x) => x.id === 'b')!;
    useAnnotationStore.getState().startExtension(b, b.geometry);

    useAnnotationStore.getState().applyServerIds(
      new Map([
        ['a', { id: 'a', createdById: 'u1', updatedAt: '2026-10-02T10:00:00Z' }],
        ['b', { id: 'b', createdById: 'u1', updatedAt: '2026-10-02T10:00:01Z' }],
      ]),
    );
    const after = useAnnotationStore.getState();
    expect(after.annotations.find((x) => x.id === 'a')!.serverUpdatedAt).toBe(
      '2026-10-02T10:00:00Z',
    );
    expect(after.extendSource!.serverUpdatedAt).toBe('2026-10-02T10:00:01Z');
    for (const entry of after.undoStack) {
      for (const x of entry.annotations) expect(x.serverUpdatedAt).toBeTruthy();
    }
  });
});

describe('undo and redo while extending a polygon', () => {
  beforeEach(() => {
    reset();
    useAuthStore.setState({ user: { id: 'u1' } } as never);
  });

  const startExtension = () => {
    const original = ann('poly', {
      type: 'polygon',
      geometry: [
        [0, 0],
        [4, 0],
        [4, 4],
      ],
    });
    const s = useAnnotationStore.getState();
    s.addAnnotation(ann('other'));
    s.addAnnotation(original);
    s.startExtension(original, original.geometry);
    return useAnnotationStore.getState().undoStack.length;
  };

  it.each(['undo', 'redo'] as const)('%s only cancels the extension', (step) => {
    const depth = startExtension();
    expect(useAnnotationStore.getState()[step]()).toBeNull();
    const after = useAnnotationStore.getState();
    expect(after.annotations.map((a) => a.id).sort()).toEqual(['other', 'poly']);
    expect(after.extendSource).toBeNull();
    expect(after.drawingPoints).toHaveLength(0);
    // The extension's own step goes with it; the steps before it stay.
    expect(after.undoStack).toHaveLength(depth - 1);
  });

  it('taking back every point ends the extension with the polygon as it was', () => {
    startExtension();
    useAnnotationStore.getState().setDrawingPoints([]);
    const after = useAnnotationStore.getState();
    expect(after.annotations.find((a) => a.id === 'poly')!.geometry).toHaveLength(3);
    expect(after.extendSource).toBeNull();
  });
});

/**
 * While a reviewer has a sample's final set, what they draw goes into it;
 * that is how they add an object nobody drew. A copy of an existing
 * annotation keeps its own isFinal value.
 */
describe('annotationStore final layer', () => {
  beforeEach(() => {
    reset();
    useAnnotationStore.setState({ finalLayer: false });
  });

  it('a new annotation is final while the user has the final set', () => {
    useAnnotationStore.getState().setFinalLayer(true);
    useAnnotationStore.getState().addAnnotation(ann('a'));
    expect(useAnnotationStore.getState().annotations[0]?.isFinal).toBe(true);
  });

  it('and is not otherwise', () => {
    useAnnotationStore.getState().addAnnotation(ann('a'));
    expect(useAnnotationStore.getState().annotations[0]?.isFinal).toBeUndefined();
  });

  it('an annotation that already sets isFinal keeps its value', () => {
    useAnnotationStore.getState().setFinalLayer(true);
    useAnnotationStore.getState().addAnnotation(ann('a', { isFinal: false }));
    expect(useAnnotationStore.getState().annotations[0]?.isFinal).toBe(false);
  });

  it('event tags tagged over a range go into it too', () => {
    useAnnotationStore.getState().setFinalLayer(true);
    const n = useAnnotationStore
      .getState()
      .addEventRange({ id: 'ev', name: 'Moving', color: '#0f0' }, 3, 5);
    expect(n).toBe(3);
    expect(useAnnotationStore.getState().annotations.every((a) => a.isFinal)).toBe(true);
  });

  it('a change of final-set owner also applies to the undo and redo history', () => {
    // Otherwise an undo after an approval or a takeover would bring the final
    // rows back as the previous owner's, editable again, with edits the save
    // would leave out.
    useAnnotationStore.setState({
      annotations: [ann('f', { isFinal: true, createdById: 'rev' })],
    });
    useAnnotationStore.getState().pushUndo();
    useAnnotationStore.getState().updateAnnotation('f', { labelName: 'moved' });
    useAnnotationStore.getState().assignFinal('nobody');
    const s = useAnnotationStore.getState();
    expect(s.annotations[0]?.createdById).toBe('nobody');
    expect(s.undoStack.flatMap((h) => h.annotations).map((a) => a.createdById)).toEqual([
      'nobody',
      'nobody',
    ]);
    useAnnotationStore.getState().undo();
    expect(useAnnotationStore.getState().annotations[0]?.createdById).toBe('nobody');
  });
});

// While the video loads a frame, drawing is blocked for a moment. The
// read-only state is marked as transient, so a propagation's masks that
// finish meanwhile are not discarded.
describe('a transient read-only state', () => {
  beforeEach(reset);

  it('refuses edits like any read-only state, and is marked as transient', () => {
    const s = useAnnotationStore.getState();
    s.setReadOnly(true, 'Loading frame 3000… Drawing resumes once it shows.', true);
    expect(useAnnotationStore.getState().readOnlyTransient).toBe(true);
    useAnnotationStore.getState().addAnnotation(ann('a'));
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
    s.setReadOnly(true, 'This sample is read-only while it is under review.');
    expect(useAnnotationStore.getState().readOnlyTransient).toBe(false);
    s.setReadOnly(false, undefined, true);
    expect(useAnnotationStore.getState().readOnlyTransient).toBe(false);
  });
});

describe('sampledTagStretches', () => {
  const tagAt = (from: number, to = from): EditorAnnotation =>
    ann(`t${from}`, {
      type: 'tag',
      geometry: [],
      frameNumber: from,
      frameStart: to > from ? from : null,
      frameEnd: to > from ? to : null,
    });

  it('joins tags on neighbouring sampled frames, up to the next sampled frame', () => {
    const frames = [40, 0, 10, 20, 30];
    expect(sampledTagStretches([tagAt(10), tagAt(20), tagAt(40)], frames, 49)).toEqual([
      [10, 29],
      [40, 49],
    ]);
  });

  it('keeps a tag on no sampled frame as it is', () => {
    expect(sampledTagStretches([tagAt(0), tagAt(13, 15)], [0, 10, 20], 29)).toEqual([
      [0, 9],
      [13, 15],
    ]);
  });

  it('ends at the last sampled frame while the length of the video is unknown', () => {
    expect(sampledTagStretches([tagAt(20)], [0, 10, 20], Infinity)).toEqual([[20, 20]]);
  });
});
