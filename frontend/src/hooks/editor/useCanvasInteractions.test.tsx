import { describe, it, expect, beforeEach } from 'vitest';
import type React from 'react';
import { renderHook, act } from '@testing-library/react';
import { useCanvasInteractions } from './useCanvasInteractions';
import {
  useAnnotationStore,
  useEditorUIStore,
  usePlaybackStore,
  useViewportStore,
  type EditorAnnotation,
} from '../../stores/editor';
import { useAuthStore } from '../../stores/authStore';
import { useToastStore } from '../../stores/toastStore';

/**
 * The canvas gestures, called in the same way as the canvas calls them. The
 * stage is as big as the 1920x1080 frame at zoom 1, so a screen pixel is an
 * annotation pixel and a click above the frame has a negative y.
 */

const mouse = (x: number, y: number, over: Partial<React.MouseEvent> = {}) =>
  ({
    clientX: x,
    clientY: y,
    button: 0,
    buttons: 1,
    altKey: false,
    shiftKey: false,
    ...over,
  }) as unknown as React.MouseEvent<HTMLDivElement>;

function setup(labelPromptOpen = false) {
  const hook = renderHook(() => useCanvasInteractions(1920, 1080, labelPromptOpen));
  const wrapper = document.createElement('div');
  wrapper.getBoundingClientRect = () => ({ left: 0, top: 0 }) as DOMRect;
  (hook.result.current.wrapperRef as { current: HTMLDivElement | null }).current = wrapper;
  return hook;
}

describe('useCanvasInteractions', () => {
  beforeEach(() => {
    useAuthStore.setState({ user: { id: 'u1' } } as never);
    useViewportStore.setState({
      videoSize: { width: 1920, height: 1080 },
      zoom: 1,
      stagePosition: { x: 0, y: 0 },
    });
    usePlaybackStore.setState({
      currentFrame: 4,
      totalFrames: 100,
      isPlaying: false,
      capturing: false,
      isSeeking: false,
    });
    useEditorUIStore.setState({
      activeTool: 'select',
      activeLabelId: 'l1',
      activeLabelName: 'Car',
      activeLabelColor: '#0f0',
      workspaceMode: 'standard',
    });
    useAnnotationStore.setState({
      annotations: [],
      drawingPoints: [],
      editingShape: null,
      extendSource: null,
      undoStack: [],
      redoStack: [],
      readOnly: false,
      finalLayer: false,
    });
  });

  it('shows that the Issue tool needs a drag when it is only clicked', () => {
    useToastStore.setState({ toasts: [] });
    useEditorUIStore.setState({ activeTool: 'issue' });
    const { result, rerender } = setup();
    act(() => result.current.handleStageMouseDown(mouse(500, 500)));
    rerender();
    act(() => result.current.handleStageMouseUp());
    expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual([
      'Drag a box around the problem to raise an issue there.',
    ]);
  });

  // Left open on another frame, the menu's "Delete shape" would remove a shape
  // that is no longer shown.
  it('closes the right-click menu on Escape and when the frame changes', () => {
    useAuthStore.setState({ status: 'authenticated' });
    const { result } = setup();
    act(() => result.current.setCtxMenu({ x: 10, y: 10, annotationId: 'a1' }));
    expect(result.current.ctxMenu).not.toBeNull();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(result.current.ctxMenu).toBeNull();
    act(() => result.current.setCtxMenu({ x: 10, y: 10, annotationId: 'a1' }));
    act(() => usePlaybackStore.setState({ currentFrame: 15 }));
    expect(result.current.ctxMenu).toBeNull();
  });

  // Alt+drag pans, and must not also add a point or a tiny box where it began.
  it('draws nothing on an Alt+drag, whatever the tool', () => {
    for (const tool of ['point', 'rectangle', 'polygon', 'issue'] as const) {
      useEditorUIStore.setState({ activeTool: tool });
      const { result, rerender, unmount } = setup();
      act(() => result.current.handleStageMouseDown(mouse(600, 400, { altKey: true })));
      rerender();
      act(() => result.current.handleStageMouseMove(mouse(500, 300, { altKey: true })));
      rerender();
      act(() => result.current.handleStageMouseUp());
      unmount();
    }
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
    expect(useAnnotationStore.getState().drawingPoints).toHaveLength(0);
    expect(useEditorUIStore.getState().pendingIssueRegion).toBeNull();
  });

  // Pressing 2 again opens the label prompt with Rectangle still active; a drag
  // must not draw a box with the previous label then.
  it('draws nothing while the label prompt is open', () => {
    for (const tool of ['point', 'rectangle', 'polygon'] as const) {
      useEditorUIStore.setState({ activeTool: tool });
      const { result, rerender, unmount } = setup(true);
      act(() => result.current.handleStageMouseDown(mouse(600, 400)));
      rerender();
      act(() => result.current.handleStageMouseMove(mouse(900, 700)));
      rerender();
      act(() => result.current.handleStageMouseUp());
      unmount();
    }
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
    expect(useAnnotationStore.getState().drawingPoints).toHaveLength(0);
  });

  it('puts a point clicked above the frame on its top edge', () => {
    useEditorUIStore.setState({ activeTool: 'point' });
    const { result } = setup();
    act(() => result.current.handleStageMouseDown(mouse(600, -34)));
    expect(useAnnotationStore.getState().annotations[0]!.geometry).toEqual([[600, 0]]);
  });

  // In the first moments after a frame move the old picture is still on screen;
  // clicks and quick drags then must not save shapes on the new frame.
  it('draws nothing until the picture of the frame moved to is on screen', () => {
    useToastStore.setState({ toasts: [] });
    usePlaybackStore.setState({ isSeeking: true });
    for (const tool of ['point', 'rectangle', 'polygon', 'issue'] as const) {
      useEditorUIStore.setState({ activeTool: tool });
      const { result, rerender, unmount } = setup();
      expect(result.current.cursorMap[tool]).toBe('progress');
      act(() => result.current.handleStageMouseDown(mouse(600, 400)));
      rerender();
      act(() => result.current.handleStageMouseMove(mouse(900, 700)));
      rerender();
      act(() => result.current.handleStageMouseUp());
      unmount();
    }
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
    expect(useAnnotationStore.getState().drawingPoints).toHaveLength(0);
    expect(useEditorUIStore.getState().pendingIssueRegion).toBeNull();
    // No toast is shown for that moment.
    expect(useToastStore.getState().toasts).toEqual([]);
    usePlaybackStore.setState({ isSeeking: false });
    useEditorUIStore.setState({ activeTool: 'point' });
    const { result } = setup();
    act(() => result.current.handleStageMouseDown(mouse(600, 400)));
    expect(useAnnotationStore.getState().annotations).toHaveLength(1);
  });

  // A step pressed while a shape is being drawn does not move the frame, so the
  // shape is saved on the frame it was begun on.
  it('keeps a shape on the frame it was begun on when a step is pressed meanwhile', () => {
    useEditorUIStore.setState({ activeTool: 'rectangle' });
    const { result, rerender } = setup();
    act(() => result.current.handleStageMouseDown(mouse(100, 100)));
    rerender();
    act(() => usePlaybackStore.getState().stepFrame(1));
    act(() => result.current.handleStageMouseMove(mouse(400, 300)));
    rerender();
    act(() => result.current.handleStageMouseUp());
    expect(useAnnotationStore.getState().annotations.map((a) => a.frameNumber)).toEqual([4]);
    expect(usePlaybackStore.getState().currentFrame).toBe(4);
  });

  it('keeps a polygon on its frame when a step is pressed between its points', () => {
    useEditorUIStore.setState({ activeTool: 'polygon' });
    const { result, rerender } = setup();
    for (const [x, y] of [
      [100, 100],
      [300, 100],
    ] as const) {
      act(() => result.current.handleStageMouseDown(mouse(x, y)));
      rerender();
    }
    act(() => usePlaybackStore.getState().stepFrame(10));
    act(() => result.current.handleStageMouseDown(mouse(200, 300)));
    rerender();
    act(() => result.current.handleDblClick());
    expect(useAnnotationStore.getState().annotations.map((a) => a.frameNumber)).toEqual([4]);
    expect(usePlaybackStore.getState().currentFrame).toBe(4);
  });

  // A browser sends two mouse-downs before a double-click; the polygon must not
  // end with its last point twice ([..., [512, 323], [512, 323]]).
  it('finishes a polygon by double-click without a repeated last point', () => {
    useEditorUIStore.setState({ activeTool: 'polygon' });
    const { result, rerender } = setup();
    for (const [x, y] of [
      [100, 100],
      [300, 100],
      [200, 300],
      [200, 300],
    ] as const) {
      act(() => result.current.handleStageMouseDown(mouse(x, y)));
      rerender();
    }
    act(() => result.current.handleDblClick());
    const [shape] = useAnnotationStore.getState().annotations;
    expect(shape?.geometry).toHaveLength(3);
  });

  it('does not finish a two-corner polygon by double-clicking its second point', () => {
    useEditorUIStore.setState({ activeTool: 'polygon' });
    const { result, rerender } = setup();
    for (const [x, y] of [
      [100, 100],
      [300, 100],
      [300, 100],
    ] as const) {
      act(() => result.current.handleStageMouseDown(mouse(x, y)));
      rerender();
    }
    act(() => result.current.handleDblClick());
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
    expect(useAnnotationStore.getState().drawingPoints).toHaveLength(2);
  });

  // A step pressed while a corner is dragged does not move the frame, so the box
  // is reshaped on the frame shown.
  it('keeps a shape being reshaped on its frame when a step is pressed meanwhile', () => {
    useEditorUIStore.setState({ activeTool: 'rectangle' });
    const { result, rerender } = setup();
    act(() => result.current.handleStageMouseDown(mouse(100, 100)));
    rerender();
    act(() => result.current.handleStageMouseMove(mouse(400, 300)));
    rerender();
    act(() => result.current.handleStageMouseUp());
    act(() => useEditorUIStore.setState({ activeTool: 'select' }));
    rerender();
    act(() => result.current.handleStageMouseDown(mouse(400, 300)));
    rerender();
    expect(useAnnotationStore.getState().editingShape).not.toBeNull();
    act(() => usePlaybackStore.getState().stepFrame(1));
    expect(usePlaybackStore.getState().currentFrame).toBe(4);
    act(() => result.current.handleStageMouseMove(mouse(500, 400)));
    rerender();
    act(() => result.current.handleStageMouseUp());
    const [box] = useAnnotationStore.getState().annotations;
    expect(box!.frameNumber).toBe(4);
    expect(box!.geometry).toContainEqual([500, 400]);
    // After the release, frame moves work again.
    act(() => usePlaybackStore.getState().stepFrame(1));
    expect(usePlaybackStore.getState().currentFrame).toBe(5);
  });

  // Clicking a corner or a point to select it must not clear the redo history or
  // add an undo step that does nothing.
  it('leaves undo and redo alone when a corner is clicked without moving', () => {
    const drawBox = (x1: number, y1: number, x2: number, y2: number) => {
      useEditorUIStore.setState({ activeTool: 'rectangle' });
      const { result, rerender, unmount } = setup();
      act(() => result.current.handleStageMouseDown(mouse(x1, y1)));
      rerender();
      act(() => result.current.handleStageMouseMove(mouse(x2, y2)));
      rerender();
      act(() => result.current.handleStageMouseUp());
      unmount();
    };
    drawBox(100, 100, 400, 300);
    drawBox(800, 600, 1000, 800);
    act(() => {
      useAnnotationStore.getState().undo();
    });
    expect(useAnnotationStore.getState().annotations).toHaveLength(1);
    const before = useAnnotationStore.getState();
    expect(before.redoStack).toHaveLength(1);
    const undoSteps = before.undoStack.length;

    useEditorUIStore.setState({ activeTool: 'select' });
    const { result, rerender } = setup();
    act(() => result.current.handleStageMouseDown(mouse(400, 300)));
    rerender();
    act(() => result.current.handleStageMouseUp());
    rerender();
    expect(useAnnotationStore.getState().redoStack).toHaveLength(1);
    expect(useAnnotationStore.getState().undoStack).toHaveLength(undoSteps);

    // A real drag still takes one undo step, which puts the corner back.
    rerender();
    act(() => result.current.handleStageMouseDown(mouse(400, 300)));
    rerender();
    act(() => result.current.handleStageMouseMove(mouse(450, 350)));
    rerender();
    act(() => result.current.handleStageMouseUp());
    const box = () =>
      useAnnotationStore.getState().annotations.find((a) => a.type === 'bounding_box')!;
    expect(box().geometry).toContainEqual([450, 350]);
    act(() => {
      useAnnotationStore.getState().undo();
    });
    expect(box().geometry).toContainEqual([400, 300]);
  });

  it('leaves redo alone when a point is clicked without moving', () => {
    useEditorUIStore.setState({ activeTool: 'point' });
    const tool = setup();
    act(() => tool.result.current.handleStageMouseDown(mouse(500, 500)));
    act(() => tool.result.current.handleStageMouseDown(mouse(900, 700)));
    tool.unmount();
    act(() => {
      useAnnotationStore.getState().undo();
    });
    expect(useAnnotationStore.getState().annotations).toHaveLength(1);
    useEditorUIStore.setState({ activeTool: 'select' });
    const { result, rerender } = setup();
    act(() => result.current.handleStageMouseDown(mouse(500, 500)));
    rerender();
    act(() => result.current.handleStageMouseUp());
    expect(useAnnotationStore.getState().redoStack).toHaveLength(1);
    act(() => {
      useAnnotationStore.getState().redo();
    });
    expect(useAnnotationStore.getState().annotations).toHaveLength(2);
  });

  // If the reshape stayed in progress, every frame move would be refused on the next page.
  it('ends a reshape in progress when the canvas unmounts', () => {
    useEditorUIStore.setState({ activeTool: 'rectangle' });
    const { result, rerender, unmount } = setup();
    act(() => result.current.handleStageMouseDown(mouse(100, 100)));
    rerender();
    act(() => result.current.handleStageMouseMove(mouse(400, 300)));
    rerender();
    act(() => result.current.handleStageMouseUp());
    act(() => useEditorUIStore.setState({ activeTool: 'select' }));
    rerender();
    act(() => result.current.handleStageMouseDown(mouse(400, 300)));
    expect(useAnnotationStore.getState().editingShape).not.toBeNull();
    unmount();
    expect(useAnnotationStore.getState().editingShape).toBeNull();
  });

  // A drag released in another tab or window never sees the release; without
  // these events every frame move would stay refused until the next click on
  // the canvas.
  it.each(['blur', 'pointercancel', 'pointerup'])(
    'ends a reshape whose release is not seen, on %s',
    (lost) => {
      useEditorUIStore.setState({ activeTool: 'rectangle' });
      const { result, rerender } = setup();
      act(() => result.current.handleStageMouseDown(mouse(100, 100)));
      rerender();
      act(() => result.current.handleStageMouseMove(mouse(400, 300)));
      rerender();
      act(() => result.current.handleStageMouseUp());
      act(() => useEditorUIStore.setState({ activeTool: 'select' }));
      rerender();
      act(() => result.current.handleStageMouseDown(mouse(400, 300)));
      rerender();
      expect(useAnnotationStore.getState().editingShape).not.toBeNull();
      act(() => {
        window.dispatchEvent(new Event(lost));
      });
      expect(useAnnotationStore.getState().editingShape).toBeNull();
      act(() => usePlaybackStore.getState().stepFrame(1));
      expect(usePlaybackStore.getState().currentFrame).toBe(5);
    },
  );

  it('keeps a rectangle dragged past the frame inside it', () => {
    useEditorUIStore.setState({ activeTool: 'rectangle' });
    const { result, rerender } = setup();
    act(() => result.current.handleStageMouseDown(mouse(1000, 900)));
    rerender();
    act(() => result.current.handleStageMouseMove(mouse(2100, 1200)));
    rerender();
    act(() => result.current.handleStageMouseUp());
    const box = useAnnotationStore.getState().annotations[0]!;
    expect(box.type).toBe('bounding_box');
    for (const [x, y] of box.geometry) {
      expect(x).toBeLessThanOrEqual(1920);
      expect(y).toBeLessThanOrEqual(1080);
    }
  });

  it('makes no box from a click with the rectangle tool', () => {
    useEditorUIStore.setState({ activeTool: 'rectangle' });
    const { result, rerender } = setup();
    act(() => result.current.handleStageMouseDown(mouse(500, 400)));
    rerender();
    act(() => result.current.handleStageMouseUp());
    expect(useAnnotationStore.getState().annotations).toHaveLength(0);
    expect(useAnnotationStore.getState().drawingPoints).toHaveLength(0);
  });

  it('stops playback at the first vertex, so the polygon lands on the frame it was begun on', () => {
    usePlaybackStore.setState({ isPlaying: true });
    useEditorUIStore.setState({ activeTool: 'polygon' });
    const { result } = setup();
    act(() => result.current.handleStageMouseDown(mouse(100, 100)));
    expect(usePlaybackStore.getState().isPlaying).toBe(false);
    expect(useAnnotationStore.getState().drawingPoints).toEqual([[100, 100]]);
  });

  it('extends a polygon from a vertex and finishes it as one undo step', () => {
    const square = {
      id: 'sq',
      labelId: 'l1',
      labelName: 'Car',
      labelColor: '#0f0',
      frameNumber: 4,
      type: 'polygon' as const,
      geometry: [
        [300, 300],
        [500, 300],
        [500, 500],
        [300, 500],
      ] as [number, number][],
      source: 'manual' as const,
      visible: true,
      createdById: 'u1',
    };
    useAnnotationStore.setState({ annotations: [square] });
    useEditorUIStore.setState({ activeTool: 'polygon' });
    const { result, rerender } = setup();
    act(() => result.current.handleStageMouseDown(mouse(500, 300))); // on a vertex
    rerender();
    act(() => result.current.handleStageMouseDown(mouse(650, 250)));
    rerender();
    act(() => result.current.handleStageMouseDown(mouse(500, 300))); // back on the first: close
    const s = useAnnotationStore.getState();
    expect(s.annotations).toHaveLength(1);
    expect(s.annotations[0]!.geometry).toHaveLength(5);
    expect(s.undoStack).toHaveLength(1);
    act(() => {
      useAnnotationStore.getState().undo();
    });
    expect(useAnnotationStore.getState().annotations[0]!.geometry).toHaveLength(4);
  });

  it('draws a new polygon from a vertex of a polygon of another label', () => {
    const organ = {
      id: 'organ',
      labelId: 'l-liver',
      labelName: 'Liver',
      labelColor: '#f00',
      frameNumber: 4,
      type: 'polygon' as const,
      geometry: [
        [300, 300],
        [500, 300],
        [500, 500],
        [300, 500],
      ] as [number, number][],
      source: 'manual' as const,
      visible: true,
      createdById: 'u1',
    };
    useAnnotationStore.setState({ annotations: [organ] });
    useEditorUIStore.setState({ activeTool: 'polygon' }); // label l1, not the liver's
    const { result, rerender } = setup();
    act(() => result.current.handleStageMouseDown(mouse(500, 300))); // on the liver's vertex
    rerender();
    act(() => result.current.handleStageMouseDown(mouse(650, 300)));
    rerender();
    act(() => result.current.handleStageMouseDown(mouse(650, 450)));
    rerender();
    act(() => result.current.handleStageMouseDown(mouse(500, 300))); // back on the first: close
    const s = useAnnotationStore.getState();
    expect(s.extendSource).toBeNull();
    expect(s.annotations).toHaveLength(2);
    expect(s.annotations.find((a) => a.id === 'organ')!.geometry).toEqual(organ.geometry);
    const drawn = s.annotations.find((a) => a.id !== 'organ')!;
    expect(drawn.labelId).toBe('l1');
    expect(drawn.geometry).toHaveLength(3);
  });

  it('pans while zoomed in by dragging empty canvas, from the pan the view has now', () => {
    useViewportStore.setState({ zoom: 2, stagePosition: { x: 10, y: 20 } });
    const { result, rerender } = setup();
    act(() => result.current.handleStageMouseDown(mouse(100, 100)));
    rerender();
    expect(result.current.cursorMap.select).toBe('grabbing');
    act(() => {
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 150, clientY: 130 }));
    });
    expect(useViewportStore.getState().stagePosition).toEqual({ x: 60, y: 50 });
    act(() => {
      window.dispatchEvent(new MouseEvent('mouseup'));
    });
    rerender();
    expect(result.current.cursorMap.select).toBe('grab');
    act(() => {
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 400, clientY: 400 }));
    });
    expect(useViewportStore.getState().stagePosition).toEqual({ x: 60, y: 50 });
  });

  it('places the video as the video layer does', () => {
    useViewportStore.setState({ zoom: 2, stagePosition: { x: 10, y: -20 } });
    const { result } = setup();
    // 1920x1080 in a 1920x1080 stage at zoom 2: twice as big, centred, then panned.
    expect(result.current.totalScale).toBe(2);
    expect(result.current.videoOffsetX).toBe(-960 + 10);
    expect(result.current.videoOffsetY).toBe(-540 - 20);
  });

  // While the video seeks, the picture still shows the frame left, so the shapes shown are that
  // frame's: the last frame shown with no seek under way.
  it('shows the shapes of the frame on screen until a seek has shown the next one', () => {
    const at = (id: string, frameNumber: number) =>
      ({
        id,
        labelId: 'l1',
        labelName: 'Car',
        labelColor: '#0f0',
        frameNumber,
        type: 'point',
        geometry: [[10, 10]],
        source: 'manual',
        visible: true,
        createdById: 'u1',
      }) as EditorAnnotation;
    useAnnotationStore.setState({
      annotations: [at('a4', 4), at('a15', 15), at('a30', 30), at('a31', 31)],
    });
    const { result } = setup();
    const shown = () => result.current.frameAnnotations.map((a) => a.id);
    expect(shown()).toEqual(['a4']);
    act(() => usePlaybackStore.setState({ currentFrame: 15, isSeeking: true }));
    expect(shown()).toEqual(['a4']);
    act(() => usePlaybackStore.setState({ isSeeking: false }));
    expect(shown()).toEqual(['a15']);
    // The next seek leaves frame 15 on screen, not frame 4.
    act(() => usePlaybackStore.setState({ currentFrame: 30, isSeeking: true }));
    expect(shown()).toEqual(['a15']);
    act(() => usePlaybackStore.setState({ isSeeking: false }));
    expect(shown()).toEqual(['a30']);
    // Frames that move without a seek, as in playback, are shown at once.
    act(() => usePlaybackStore.setState({ currentFrame: 31 }));
    expect(shown()).toEqual(['a31']);
    act(() => usePlaybackStore.setState({ currentFrame: 50, isSeeking: true }));
    expect(result.current.displayFrame).toBe(31);
  });

  it('forgets where a cut began when the tool changes', () => {
    useEditorUIStore.setState({ activeTool: 'slice' });
    const { result } = setup();
    act(() => result.current.handleStageMouseDown(mouse(100, 100)));
    expect(result.current.sliceStart).toEqual([100, 100]);
    act(() => useEditorUIStore.setState({ activeTool: 'select' }));
    expect(result.current.sliceStart).toBeNull();
    expect(result.current.drawCurrent).toBeNull();
  });

  // Shift+click on a vertex redraws the polygon's boundary from there; the preview is drawn in
  // the colour of that polygon, found by its id.
  it('ends a boundary redraw whose drawing is cleared elsewhere, and follows a renamed shape', () => {
    const polygon = {
      id: 'p1',
      labelId: 'l1',
      labelName: 'Car',
      labelColor: '#0f0',
      frameNumber: 4,
      type: 'polygon',
      geometry: [
        [100, 100],
        [300, 100],
        [300, 300],
      ],
      source: 'manual',
      visible: true,
      createdById: 'u1',
    } as EditorAnnotation;
    useAnnotationStore.setState({ annotations: [polygon], selectedAnnotationId: 'p1' });
    const { result } = setup();
    act(() => result.current.handleStageMouseDown(mouse(100, 100, { shiftKey: true })));
    expect(result.current.polyEditActive).toBe(true);
    expect(result.current.polyEditId).toBe('p1');
    act(() => useAnnotationStore.setState({ renamedIds: { p1: 'srv-1' } }));
    expect(result.current.polyEditId).toBe('srv-1');
    act(() => useAnnotationStore.getState().clearDrawingPoints());
    expect(result.current.polyEditActive).toBe(false);
    expect(result.current.polyEditId).toBeNull();
    expect(result.current.drawCurrent).toBeNull();
  });
  // Redraw part on the shape bar: the next plain click on a dot starts the
  // redraw, as Shift+click does, and the bar is told a redraw is under way.
  it('starts a redraw from a plain click on a dot after Redraw part', () => {
    const polygon = {
      id: 'p1',
      labelId: 'l1',
      labelName: 'Car',
      labelColor: '#0f0',
      frameNumber: 4,
      type: 'polygon',
      geometry: [
        [100, 100],
        [300, 100],
        [300, 300],
      ],
      source: 'manual',
      visible: true,
      createdById: 'u1',
    } as EditorAnnotation;
    useAnnotationStore.setState({ annotations: [polygon], selectedAnnotationId: 'p1' });
    useEditorUIStore.setState({ redrawArmed: true, redrawing: false });
    const { result } = setup();
    act(() => result.current.handleStageMouseDown(mouse(300, 100)));
    expect(result.current.polyEditId).toBe('p1');
    expect(useEditorUIStore.getState().redrawArmed).toBe(false);
    expect(useEditorUIStore.getState().redrawing).toBe(true);
    // The polygon did not move: a plain click on a dot would otherwise grab it.
    expect(useAnnotationStore.getState().annotations[0]!.geometry).toEqual(polygon.geometry);
    act(() => result.current.handleStageMouseDown(mouse(200, 50)));
    act(() => result.current.handleStageMouseDown(mouse(100, 100)));
    expect(result.current.polyEditActive).toBe(false);
    expect(useEditorUIStore.getState().redrawing).toBe(false);
  });

  // On a dense outline only dots at least 14 screen pixels apart are drawn,
  // and only those can be grabbed: a press near a hidden one takes the
  // nearest drawn one.
  it('grabs only the dots drawn on a dense outline, until zoomed in', () => {
    const dense = Array.from({ length: 50 }, (_, i) => [100 + i * 2, 100]).concat([
      [200, 200],
      [100, 200],
    ]) as [number, number][];
    const polygon = {
      id: 'd1',
      labelId: 'l1',
      labelName: 'Car',
      labelColor: '#0f0',
      frameNumber: 4,
      type: 'polygon',
      geometry: dense,
      source: 'manual',
      visible: true,
      createdById: 'u1',
    } as EditorAnnotation;
    useAnnotationStore.setState({ annotations: [polygon], selectedAnnotationId: 'd1' });
    const { result } = setup();
    // Point 2 (at x 104) has no dot at zoom 1: point 0 (x 100) and point 7
    // (x 114) do.
    expect(result.current.hitTestVertex([104, 100])?.index).toBe(0);
    expect(result.current.hitTestVertex([109, 100])?.index).toBe(7);
    act(() => useViewportStore.setState({ zoom: 5 }));
    expect(result.current.hitTestVertex([104, 100])?.index).toBe(2);
  });
});
