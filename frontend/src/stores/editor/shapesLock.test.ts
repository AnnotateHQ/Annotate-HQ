import { describe, it, expect, beforeEach } from 'vitest';
import { useAnnotationStore } from './annotationStore';
import { useEditorUIStore } from './editorUIStore';
import { useAuthStore } from '../authStore';
import { useToastStore } from '../toastStore';
import type { EditorAnnotation } from './types';

// While the user's Track run is running, their shapes are locked, but events
// and texts can still be changed. The run reads and writes the user's shapes
// as it goes, and a shape drawn on frames ahead of it would be picked up by
// the run.

const LOCK = 'Your Track run is going: shapes cannot be used until it ends.';

function ann(over: Partial<EditorAnnotation>): EditorAnnotation {
  return {
    id: over.id ?? crypto.randomUUID(),
    labelId: 'l1',
    labelName: 'Car',
    labelColor: '#f00',
    frameNumber: 3,
    type: 'polygon',
    geometry: [
      [0, 0],
      [10, 0],
      [10, 10],
    ],
    groupId: null,
    instanceId: null,
    source: 'manual',
    visible: true,
    createdById: 'me',
    ...over,
  };
}

const store = () => useAnnotationStore.getState();
const ids = () => store().annotations.map((a) => a.id);
const warned = () => useToastStore.getState().toasts.map((t) => t.message);

describe('shapes locked while the person tracks', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'me' } } as never);
    useToastStore.setState({ toasts: [] });
    useAnnotationStore.setState({
      annotations: [ann({ id: 'shape' }), ann({ id: 'tag', type: 'tag', labelId: 'ev' })],
      undoStack: [],
      redoStack: [],
      readOnly: false,
      finalLayer: false,
      shapesLocked: null,
      isDirty: false,
    });
    useEditorUIStore.setState({ activeTool: 'select' });
  });

  it('refuses a shape drawn, changed or deleted, and says why', () => {
    store().setShapesLocked(LOCK);
    store().addAnnotation(ann({ id: 'new' }));
    store().updateAnnotation('shape', { frameNumber: 9 });
    store().removeAnnotation('shape');
    expect(ids()).toEqual(['shape', 'tag']);
    expect(store().annotations[0]!.frameNumber).toBe(3);
    expect(warned()).toEqual([LOCK]);
    expect(store().isDirty).toBe(false);
  });

  it('still allows changes to events and texts', () => {
    store().setShapesLocked(LOCK);
    store().addAnnotation(ann({ id: 'text', type: 'text', labelId: 'free' }));
    store().updateAnnotation('tag', { frameEnd: 5 });
    store().removeAnnotation('tag');
    expect(ids()).toEqual(['shape', 'text']);
    expect(warned()).toEqual([]);
  });

  it('undoes a text change but not a shape change', () => {
    store().addAnnotation(ann({ id: 'drawn' }));
    store().setShapesLocked(LOCK);
    expect(store().undo()).toBeNull();
    expect(ids()).toContain('drawn');
    store().setShapesLocked(null);
    store().addAnnotation(ann({ id: 'words', type: 'text', labelId: 'free' }));
    store().setShapesLocked(LOCK);
    store().undo();
    expect(ids()).not.toContain('words');
    expect(ids()).toContain('drawn');
  });

  it("deletes a label's events across frames, not its shapes", () => {
    store().setShapesLocked(LOCK);
    expect(store().deleteAnnotationsInRange('l1', 0, 10)).toBe(0);
    expect(ids()).toContain('shape');
    expect(store().deleteAnnotationsInRange('ev', 0, 10)).toBe(1);
    expect(ids()).not.toContain('tag');
  });

  it('refuses a tool that makes shapes, and allows them again after', () => {
    store().setShapesLocked(LOCK);
    useEditorUIStore.getState().setActiveTool('polygon');
    expect(useEditorUIStore.getState().activeTool).toBe('select');
    useEditorUIStore.getState().setActiveTool('issue');
    expect(useEditorUIStore.getState().activeTool).toBe('issue');
    store().setShapesLocked(null);
    useEditorUIStore.getState().setActiveTool('polygon');
    expect(useEditorUIStore.getState().activeTool).toBe('polygon');
    store().addAnnotation(ann({ id: 'after' }));
    expect(ids()).toContain('after');
  });

  // A run of one label locked every label's shapes, so nothing else could be drawn.
  it('locks only the shapes of the labels a run tracks', () => {
    const other = ann({ id: 'other', labelId: 'l2' });
    useAnnotationStore.setState({ annotations: [...store().annotations, other] });
    store().setShapesLocked('Your Track run is going: tracked labels are locked until it ends.', [
      'l1',
    ]);
    // The tracked label: refused.
    store().addAnnotation(ann({ id: 'new-car' }));
    store().updateAnnotation('shape', { frameNumber: 9 });
    store().removeAnnotation('shape');
    expect(ids()).not.toContain('new-car');
    expect(store().annotations.find((a) => a.id === 'shape')!.frameNumber).toBe(3);
    // Another label: drawn, changed and deleted as usual.
    store().addAnnotation(ann({ id: 'new-tool', labelId: 'l2' }));
    store().updateAnnotation('other', { frameNumber: 9 });
    expect(ids()).toContain('new-tool');
    expect(store().annotations.find((a) => a.id === 'other')!.frameNumber).toBe(9);
    store().removeAnnotation('new-tool');
    expect(ids()).not.toContain('new-tool');
    // Moving a shape into the tracked label is refused.
    store().updateAnnotation('other', { labelId: 'l1' });
    expect(store().annotations.find((a) => a.id === 'other')!.labelId).toBe('l2');
    // The tools stay usable for the other labels.
    useEditorUIStore.getState().setActiveTool('polygon');
    expect(useEditorUIStore.getState().activeTool).toBe('polygon');
  });

  it('undoes a change of another label, not one of the tracked label', () => {
    store().addAnnotation(ann({ id: 'tool', labelId: 'l2' }));
    store().setShapesLocked('locked', ['l1']);
    store().undo();
    expect(ids()).not.toContain('tool');
    store().setShapesLocked(null);
    store().addAnnotation(ann({ id: 'car' }));
    store().setShapesLocked('locked', ['l1']);
    store().undo();
    expect(ids()).toContain('car');
  });
});
