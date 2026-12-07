import { describe, it, expect, beforeEach } from 'vitest';
import { useEditorUIStore } from './editorUIStore';
import { useAnnotationStore } from './annotationStore';
import type { EditorAnnotation } from './types';

const reset = () =>
  useEditorUIStore.setState({
    hiddenAnnotatorIds: new Set<string>(),
    activeTool: 'select',
    previousTool: null,
  });

describe('editorUIStore', () => {
  beforeEach(reset);

  it('opens the Labels tab in Events and Text mode, the Objects tab in Standard mode', () => {
    const s = useEditorUIStore.getState();
    s.openMode('text');
    expect(useEditorUIStore.getState().sidebarTab).toBe('labels');
    s.openMode('standard');
    expect(useEditorUIStore.getState().sidebarTab).toBe('objects');
    s.openMode('events');
    expect(useEditorUIStore.getState().sidebarTab).toBe('labels');
  });

  it('counts each request to note a text label, so the same label asked twice is seen twice', () => {
    useEditorUIStore.setState({ textNoteAsked: { labelId: '', n: 0 } });
    useEditorUIStore.getState().askTextNote('t1');
    useEditorUIStore.getState().askTextNote('t1');
    expect(useEditorUIStore.getState().textNoteAsked).toEqual({ labelId: 't1', n: 2 });
  });

  it('toggles and clears hidden annotator layers', () => {
    const s = useEditorUIStore.getState();
    s.toggleAnnotatorVisibility('u1');
    expect(useEditorUIStore.getState().hiddenAnnotatorIds.has('u1')).toBe(true);
    s.toggleAnnotatorVisibility('u1');
    expect(useEditorUIStore.getState().hiddenAnnotatorIds.has('u1')).toBe(false);

    s.toggleAnnotatorVisibility('u2');
    s.toggleAnnotatorVisibility('u3');
    useEditorUIStore.getState().clearHiddenAnnotators();
    expect(useEditorUIStore.getState().hiddenAnnotatorIds.size).toBe(0);
  });

  it('remembers the previous drawing tool when switching to select', () => {
    useEditorUIStore.getState().setActiveTool('polygon');
    useEditorUIStore.getState().setActiveTool('select');
    expect(useEditorUIStore.getState().previousTool).toBe('polygon');
  });
});

describe('switching tools in the middle of a drawing', () => {
  beforeEach(() => {
    reset();
    useAnnotationStore.setState({
      annotations: [],
      drawingPoints: [],
      extendSource: null,
      undoStack: [],
      redoStack: [],
      readOnly: false,
      isShiftDrawing: false,
    });
  });

  it('drops the vertices of the abandoned polygon', () => {
    // If kept, the rectangle tool would start its box at the polygon's first
    // vertex, and the old vertices would come back in the polygon tool.
    useEditorUIStore.getState().setActiveTool('polygon');
    useAnnotationStore.getState().addDrawingPoint([10, 10]);
    useAnnotationStore.getState().addDrawingPoint([50, 10]);
    useAnnotationStore.setState({ isShiftDrawing: true });
    useEditorUIStore.getState().setActiveTool('rectangle');
    expect(useAnnotationStore.getState().drawingPoints).toHaveLength(0);
    expect(useAnnotationStore.getState().isShiftDrawing).toBe(false);
  });

  it('puts a polygon being extended back as it was', () => {
    const poly = {
      id: 'p',
      labelId: 'l',
      labelName: 'L',
      labelColor: '#fff',
      frameNumber: 0,
      type: 'polygon',
      geometry: [
        [0, 0],
        [4, 0],
        [4, 4],
      ],
      source: 'manual',
      visible: true,
    } as EditorAnnotation;
    useAnnotationStore.setState({ annotations: [poly] });
    useEditorUIStore.getState().setActiveTool('polygon');
    useAnnotationStore.getState().startExtension(poly, poly.geometry);
    useEditorUIStore.getState().setActiveTool('point');
    const after = useAnnotationStore.getState();
    expect(after.annotations.map((a) => a.id)).toEqual(['p']);
    expect(after.extendSource).toBeNull();
    expect(after.drawingPoints).toHaveLength(0);
  });

  it('keeps the drawing when the same tool is chosen again (a label picked for it)', () => {
    useEditorUIStore.getState().setActiveTool('polygon');
    useAnnotationStore.getState().addDrawingPoint([10, 10]);
    useEditorUIStore.getState().setActiveTool('polygon');
    expect(useAnnotationStore.getState().drawingPoints).toHaveLength(1);
  });
});

describe('event range + active label', () => {
  it('setActiveLabel stores the id, name, and color together', () => {
    useEditorUIStore.getState().setActiveLabel('l9', 'Car', '#123456');
    const s = useEditorUIStore.getState();
    expect([s.activeLabelId, s.activeLabelName, s.activeLabelColor]).toEqual([
      'l9',
      'Car',
      '#123456',
    ]);
  });

  it('eventRangeStart arms and disarms', () => {
    useEditorUIStore.getState().setEventRangeStart(42);
    expect(useEditorUIStore.getState().eventRangeStart).toBe(42);
    useEditorUIStore.getState().setEventRangeStart(null);
    expect(useEditorUIStore.getState().eventRangeStart).toBeNull();
  });
});

describe('switching workspace mode', () => {
  const ann = (type: EditorAnnotation['type']): EditorAnnotation => ({
    id: `a-${type}`,
    labelId: 'l1',
    labelName: 'Thing',
    labelColor: '#123456',
    frameNumber: 0,
    type,
    geometry: [],
    source: 'manual',
    visible: true,
  });

  beforeEach(() => {
    useAnnotationStore.getState().setAnnotations([ann('polygon'), ann('tag')]);
  });

  it('drops a selection the new mode cannot show', () => {
    // An invisible selection would still respond to Delete or Backspace, so
    // selecting a shape and switching to Events would let the user delete
    // something no longer on screen.
    useAnnotationStore.getState().setSelectedAnnotationId('a-polygon');
    useEditorUIStore.getState().setWorkspaceMode('events');
    expect(useAnnotationStore.getState().selectedAnnotationId).toBeNull();
  });

  it('keeps a selection the new mode still shows', () => {
    useAnnotationStore.getState().setSelectedAnnotationId('a-tag');
    useEditorUIStore.getState().setWorkspaceMode('events');
    expect(useAnnotationStore.getState().selectedAnnotationId).toBe('a-tag');
  });

  it('always drops the hover: nothing is hovered in a view that just changed', () => {
    // Only canvas hit-testing sets the hover, and R deletes whatever is
    // hovered. A hover kept across the switch would point at something
    // invisible.
    useAnnotationStore.getState().setHoveredAnnotationId('a-polygon');
    useAnnotationStore.getState().setHoveredVertex({ annotationId: 'a-polygon', index: 1 });
    useEditorUIStore.getState().setWorkspaceMode('events');
    expect(useAnnotationStore.getState().hoveredAnnotationId).toBeNull();
    expect(useAnnotationStore.getState().hoveredVertex).toBeNull();
  });

  it('disarms a pending event range', () => {
    useEditorUIStore.getState().setEventRangeStart(42);
    useEditorUIStore.getState().setWorkspaceMode('standard');
    expect(useEditorUIStore.getState().eventRangeStart).toBeNull();
  });
});

describe('entering a workspace', () => {
  beforeEach(() => {
    useEditorUIStore.setState({ editorWorkspaceId: null });
  });

  it('resets the active label, remembered tool and mode when the workspace changes', () => {
    // Labels belong to a workspace: a stale active label from workspace A
    // would make the server reject the whole save in workspace B with a 400,
    // and W could draw with it again. An Events mode kept from another
    // workspace would show shapes-only samples as blank.
    const ui = useEditorUIStore.getState();
    ui.enterWorkspace('ws-a');
    ui.setActiveLabel('label-from-a', 'Skin', '#00ff00');
    useEditorUIStore.setState({ previousTool: 'polygon', previousLabelId: 'label-from-a' });
    ui.setWorkspaceMode('events');

    useEditorUIStore.getState().enterWorkspace('ws-b');

    const s = useEditorUIStore.getState();
    expect(s.activeLabelId).toBeNull();
    expect(s.previousTool).toBeNull();
    expect(s.previousLabelId).toBeNull();
    expect(s.workspaceMode).toBe('standard');
    expect(s.timelineFilterMode).toBe('shapes');
  });

  it('keeps the session state when re-entering the same workspace', () => {
    // Moving from sample to sample inside one workspace keeps the state: an
    // annotator tagging events across samples keeps their mode.
    const ui = useEditorUIStore.getState();
    ui.enterWorkspace('ws-a');
    ui.setActiveLabel('l1', 'Skin', '#00ff00');
    ui.setWorkspaceMode('events');

    useEditorUIStore.getState().enterWorkspace('ws-a');

    const s = useEditorUIStore.getState();
    expect(s.activeLabelId).toBe('l1');
    expect(s.workspaceMode).toBe('events');
  });
});
