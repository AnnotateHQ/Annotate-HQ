import React, { useRef, useCallback, useMemo, useState, useEffect, useLayoutEffect } from 'react';
import type Konva from 'konva';
import {
  useAnnotationStore,
  usePlaybackStore,
  useViewportStore,
  useEditorUIStore,
  type EditorAnnotation,
  type ToolId,
} from '../../stores/editor';
import { useAuthStore } from '../../stores/authStore';
import { editorTakesKey } from './keyGuard';
import { splitPolygonByLine, type Point } from '../../lib/geometry';
import {
  followPanDrag,
  viewTransform,
  videoPointFromScreen,
  hitTestVertex as libHitTestVertex,
  hitTestAnnotation as libHitTestAnnotation,
  hitTestEdge as libHitTestEdge,
  mergePolygonBoundary,
} from '../../lib/canvasGeometry';
import type { ShapeRenderCtx } from '../../components/editor/annotationShapes';
import { isOwnAnnotation, isOthersAnnotation } from '@/lib/annotationOwnership';
import { belongsToMode } from '@/lib/editorMode';
import { refusedAsOthers, refusedAsReadOnly, refusedAsShapesLocked } from './readOnlyNotice';
import { useToastStore } from '../../stores/toastStore';
import { clampMove, clampToFrame, isTooSmallForBox } from './frameBounds';
import { annotatorColor, authorOrder } from '@/lib/annotatorColor';
import { annotationsOnFrame } from '@/lib/annotationIndex';
import { groupColor, instanceColor } from '@/lib/objectColor';
import { useEscapeKey } from '../useEscapeKey';
import { hasAIPromptHandler, sendAIPrompt, type PromptIntent } from '../../lib/aiPromptBridge';
import { newId } from '@/lib/newId';

/** The least distance, in screen pixels, between two dots drawn on an outline. */
const DOT_GAP = 14;

/** Handles a press on the canvas for one tool. `pos` is the point under the pointer;
 *  `drawPos` is the same point moved onto the frame. */
type PointerDown = (e: React.MouseEvent<HTMLDivElement>, pos: Point, drawPos: Point) => void;

/** Returns the points without any point that equals the point before it. */
function withoutRepeats(points: Point[]): Point[] {
  return points.filter((p, i) => {
    const prev = points[i - 1];
    return !prev || prev[0] !== p[0] || prev[1] !== p[1];
  });
}

/**
 * Owns all of the annotation canvas's interaction state and logic: refs, draw/
 * edit state, derived transform, hit-testing, the four pointer handlers, and the
 * shape render context. AnnotationCanvas is a thin view over what this returns.
 */
export function useCanvasInteractions(width: number, height: number, labelPromptOpen = false) {
  const stageRef = useRef<Konva.Stage>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const lastDrawnScreenPtRef = useRef<{ x: number; y: number } | null>(null);
  const [drawCurrent, setDrawCurrent] = useState<Point | null>(null);

  // Right-click context menu
  const [ctxMenu, setCtxMenu] = useState<{
    x: number;
    y: number;
    annotationId: string;
    vertexIndex?: number;
  } | null>(null);

  // ── Polygon boundary edit: Shift+click vertex A → draw → click vertex B ──
  const polyEditRef = useRef<{
    annotationId: string;
    startVertexIdx: number;
    originalGeometry: Point[];
  } | null>(null);
  // The shape whose boundary is being redrawn, for drawing the preview; null when none is.
  const [polyEditId, setPolyEditId] = useState<string | null>(null);
  const polyEditActive = polyEditId !== null;

  // ── Drag refs: mutable, always current, no stale closures ──
  const dragGeoRef = useRef<{ id: string; geometry: Point[] } | null>(null);
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);
  const editingShapeRef = useRef<{ id: string; type: string; vertexIndex?: number } | null>(null);
  /** Grabbing a vertex, a handle or a point pushes its undo step only once the
   *  pointer moves. Pushing it on the press would make a click that only
   *  selects clear the redo history and add an undo step that does nothing. */
  const undoOnMoveRef = useRef(false);
  /** Where a grab on a shape began while the editor is read-only. The click
   *  still selects; the read-only notice waits until the pointer moves, so
   *  selecting a shape shows nothing, and trying to drag it shows why it does
   *  not move. */
  const readOnlyGrabRef = useRef<{ x: number; y: number } | null>(null);
  const rafRef = useRef<number>(0);
  const [dragTick, setDragTick] = useState(0);

  // ── Group tool: first-click source annotation ──
  const groupSourceRef = useRef<EditorAnnotation | null>(null);

  // ── Slice tool: two-point cutting line ──
  const [sliceStart, setSliceStart] = useState<Point | null>(null);

  // Clean up rAF on unmount
  useEffect(
    () => () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    },
    [],
  );

  // When a save returns, the saved annotations get the server's ids
  // (applyServerIds). A gesture in progress keeps the old id in these refs, so
  // they are updated here; otherwise a drag in progress when the reply arrives
  // would find nothing to move and be lost on release.
  useEffect(
    () =>
      useAnnotationStore.subscribe((s, prev) => {
        if (s.renamedIds === prev.renamedIds) return;
        const to = (id: string) => s.renamedIds[id] ?? id;
        const es = editingShapeRef.current;
        if (es) editingShapeRef.current = { ...es, id: to(es.id) };
        const dg = dragGeoRef.current;
        if (dg) dragGeoRef.current = { ...dg, id: to(dg.id) };
        const pe = polyEditRef.current;
        if (pe) polyEditRef.current = { ...pe, annotationId: to(pe.annotationId) };
        setPolyEditId((id) => (id === null ? id : to(id)));
        const gs = groupSourceRef.current;
        if (gs) groupSourceRef.current = { ...gs, id: to(gs.id) };
        setCtxMenu((m) => (m ? { ...m, annotationId: to(m.annotationId) } : m));
      }),
    [],
  );

  // Helper: schedule a single render per animation frame during drag
  const scheduleDragRender = useCallback(() => {
    if (rafRef.current) return; // already scheduled
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      setDragTick((t) => t + 1);
    });
  }, []);

  /* ── Store selectors ── */
  const activeTool = useEditorUIStore((s) => s.activeTool);
  const workspaceMode = useEditorUIStore((s) => s.workspaceMode);

  // Reset group/slice state when switching tools: the drawing state during
  // render, the group tool's first click after it.
  const [toolSeen, setToolSeen] = useState(activeTool);
  if (toolSeen !== activeTool) {
    setToolSeen(activeTool);
    setSliceStart(null);
    setDrawCurrent(null);
  }
  useEffect(() => {
    groupSourceRef.current = null;
  }, [activeTool]);

  const currentFrame = usePlaybackStore((s) => s.currentFrame);
  const isSeeking = usePlaybackStore((s) => s.isSeeking);
  const annotations = useAnnotationStore((s) => s.annotations);
  const selectedAnnotationId = useAnnotationStore((s) => s.selectedAnnotationId);
  const setSelectedAnnotationId = useAnnotationStore((s) => s.setSelectedAnnotationId);
  const drawingPoints = useAnnotationStore((s) => s.drawingPoints);
  const outlinePreview = useAnnotationStore((s) => s.outlinePreview);
  const addDrawingPoint = useAnnotationStore((s) => s.addDrawingPoint);
  const clearDrawingPoints = useAnnotationStore((s) => s.clearDrawingPoints);
  const addAnnotation = useAnnotationStore((s) => s.addAnnotation);
  const addAnnotationSilent = useAnnotationStore((s) => s.addAnnotationSilent);
  const updateAnnotationSilent = useAnnotationStore((s) => s.updateAnnotationSilent);
  const removeAnnotation = useAnnotationStore((s) => s.removeAnnotation);
  const videoSize = useViewportStore((s) => s.videoSize);
  const labelOpacity = useViewportStore((s) => s.labelOpacity);
  const showLabelNames = useViewportStore((s) => s.showLabelNames);
  const activeLabelId = useEditorUIStore((s) => s.activeLabelId);
  const activeLabelName = useEditorUIStore((s) => s.activeLabelName);
  const activeLabelColor = useEditorUIStore((s) => s.activeLabelColor);
  const colorBy = useViewportStore((s) => s.colorBy);

  // Zoom & pan
  const zoom = useViewportStore((s) => s.zoom);
  const stagePosition = useViewportStore((s) => s.stagePosition);
  const setZoom = useViewportStore((s) => s.setZoom);
  const setStagePosition = useViewportStore((s) => s.setStagePosition);
  /** True while a left-drag is moving the view, so the cursor can show it. */
  const [isPanning, setIsPanning] = useState(false);

  // Hover state
  const hoveredAnnotationId = useAnnotationStore((s) => s.hoveredAnnotationId);
  const setHoveredAnnotationId = useAnnotationStore((s) => s.setHoveredAnnotationId);
  const hoveredVertex = useAnnotationStore((s) => s.hoveredVertex);
  const setHoveredVertex = useAnnotationStore((s) => s.setHoveredVertex);

  // Editing state: write-through helpers for Zustand (used for the cursor, etc.)
  const editingShape = useAnnotationStore((s) => s.editingShape);
  const setEditingShape = useAnnotationStore((s) => s.setEditingShape);

  // Freehand & issue regions
  const isShiftDrawing = useAnnotationStore((s) => s.isShiftDrawing);
  const setIsShiftDrawing = useAnnotationStore((s) => s.setIsShiftDrawing);
  const startExtension = useAnnotationStore((s) => s.startExtension);
  const isSelectingIssueRegion = useEditorUIStore((s) => s.isSelectingIssueRegion);
  const setIsSelectingIssueRegion = useEditorUIStore((s) => s.setIsSelectingIssueRegion);
  const issueRegionStart = useEditorUIStore((s) => s.issueRegionStart);
  const setIssueRegionStart = useEditorUIStore((s) => s.setIssueRegionStart);
  const setPendingIssueRegion = useEditorUIStore((s) => s.setPendingIssueRegion);
  const setShowIssueDialog = useEditorUIStore((s) => s.setShowIssueDialog);
  const pendingIssueRegion = useEditorUIStore((s) => s.pendingIssueRegion);
  const propagationPreview = useEditorUIStore((s) => s.propagationPreview);
  const issueRegions = useEditorUIStore((s) => s.issueRegions);
  const setSidebarTab = useEditorUIStore((s) => s.setSidebarTab);
  const setSelectedIssueId = useEditorUIStore((s) => s.setSelectedIssueId);
  const setSidebarCollapsed = useEditorUIStore((s) => s.setSidebarCollapsed);

  // Auto group/instance
  const getNextGroupAndInstance = useAnnotationStore((s) => s.getNextGroupAndInstance);
  const pushUndo = useAnnotationStore((s) => s.pushUndo);

  // Current user, for distinguishing own annotations from others'
  const currentUserId = useAuthStore((s) => s.user?.id);
  const hiddenAnnotatorIds = useEditorUIStore((s) => s.hiddenAnnotatorIds);

  /* ── Derived ── */
  // Keep showing the previous frame's annotations until the video element
  // finishes seeking: the frame of the last render made while no seek was under way.
  const [confirmedFrame, setConfirmedFrame] = useState(currentFrame);
  if (!isSeeking && confirmedFrame !== currentFrame) setConfirmedFrame(currentFrame);
  const displayFrame = isSeeking ? confirmedFrame : currentFrame;

  // The right-click menu belongs to the frame it was opened on, so it closes
  // when the frame changes; otherwise its "Delete shape" would remove a shape
  // on a frame that is no longer shown. Escape closes it, as it does the other
  // pop-ups.
  const [menuFrame, setMenuFrame] = useState(currentFrame);
  if (menuFrame !== currentFrame) {
    setMenuFrame(currentFrame);
    setCtxMenu(null);
  }
  const closeCtxMenu = useCallback(() => setCtxMenu(null), []);
  useEscapeKey(closeCtxMenu, ctxMenu !== null);

  // Only the annotations of the current mode. In Events mode the shapes are
  // removed from the canvas entirely, instead of staying behind the tags where
  // they cannot be clicked.
  const frameAnnotations = useMemo(
    () =>
      annotationsOnFrame(annotations, displayFrame).filter(
        (a) =>
          a.visible &&
          belongsToMode(a.type, workspaceMode) &&
          !(a.createdById && !a.isFinal && hiddenAnnotatorIds.has(a.createdById)),
      ),
    [annotations, displayFrame, hiddenAnnotatorIds, workspaceMode],
  );

  const framePreviews = useMemo(
    () => propagationPreview.filter((p) => p.frameIndex === displayFrame),
    [propagationPreview, displayFrame],
  );

  const frameIssueRegions = useMemo(
    () => issueRegions.filter((r) => r.frameNumber === displayFrame && !r.resolved),
    [issueRegions, displayFrame],
  );

  // Where the video sits in the canvas, computed in the same way as for the
  // video layer under the shapes, so the two cannot drift apart.
  const view = viewTransform({ width, height }, videoSize, zoom, stagePosition);
  const totalScale = view.scale;
  const invScale = 1 / totalScale;
  const videoOffsetX = view.left;
  const videoOffsetY = view.top;

  const opacityHex = Math.round((labelOpacity / 100) * 255)
    .toString(16)
    .padStart(2, '0');

  // Authors in a fixed order, for one colour per annotator.
  const authors = useMemo(
    () => authorOrder(annotations, currentUserId),
    [annotations, currentUserId],
  );

  /* ── Color-by mode ── */
  const getAnnColor = useCallback(
    (ann: EditorAnnotation): string => {
      if (colorBy === 'annotator') return annotatorColor(ann, authors, currentUserId);
      if (colorBy === 'group') return groupColor(ann.groupId);
      if (colorBy === 'instance') return instanceColor(ann);
      return ann.labelColor;
    },
    [colorBy, authors, currentUserId],
  );

  // Escape cancels poly-edit mode and goes to select. Ctrl+Z takes back the
  // last point drawn, like a right-click, and on the start vertex cancels.
  useEffect(() => {
    if (!polyEditActive) return;
    const handler = (e: KeyboardEvent) => {
      if (!editorTakesKey(e)) return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        polyEditRef.current = null;
        setPolyEditId(null);
        clearDrawingPoints();
        setDrawCurrent(null);
        useEditorUIStore.getState().setActiveTool('select');
      } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        e.stopPropagation();
        const pts = useAnnotationStore.getState().drawingPoints;
        if (pts.length > 1) {
          useAnnotationStore.getState().setDrawingPoints(pts.slice(0, -1));
        } else {
          polyEditRef.current = null;
          setPolyEditId(null);
          clearDrawingPoints();
          setDrawCurrent(null);
        }
      }
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, [polyEditActive, clearDrawingPoints]);

  // The shape bar shows how to redraw while a redraw is under way.
  useEffect(() => {
    useEditorUIStore.getState().setRedrawing(polyEditActive);
  }, [polyEditActive]);
  useEffect(() => () => useEditorUIStore.getState().setRedrawing(false), []);

  // A boundary redraw ends when its drawing is cleared from elsewhere (a tool
  // switch, or the Undo button removing its last point). If it stayed on, the
  // next click would draw a boundary with no start vertex. The state ends during
  // render, its ref after it.
  if (polyEditActive && drawingPoints.length === 0) {
    setPolyEditId(null);
    setDrawCurrent(null);
  }
  useEffect(() => {
    if (!polyEditActive) polyEditRef.current = null;
  }, [polyEditActive]);

  /** Moves a drawn or dragged point onto the frame (see frameBounds). */
  const onFrame = useCallback((pt: Point): Point => clampToFrame(pt, videoSize), [videoSize]);

  /** A drawing started during playback stays on the frame where it began:
   *  the video stops at the first point, so the shape is stored on that frame. */
  const stayOnFrame = useCallback(() => {
    const pb = usePlaybackStore.getState();
    if (pb.isPlaying) pb.setIsPlaying(false);
  }, []);

  /* ── Coordinate helpers (manual getBoundingClientRect) ── */
  const getPointerPosition = useCallback(
    (e: React.MouseEvent): Point | null => {
      const wrapper = wrapperRef.current;
      if (!wrapper) return null;
      const rect = wrapper.getBoundingClientRect();
      return videoPointFromScreen(
        e.clientX - rect.left,
        e.clientY - rect.top,
        videoOffsetX,
        videoOffsetY,
        totalScale,
      );
    },
    [totalScale, videoOffsetX, videoOffsetY],
  );

  const getScreenPointerPosition = useCallback(
    (e: React.MouseEvent): { x: number; y: number } | null => {
      const wrapper = wrapperRef.current;
      if (!wrapper) return null;
      const rect = wrapper.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    },
    [],
  );

  /* ── Hit-test: find which vertex or annotation is under pointer (logic in lib/canvasGeometry) ── */
  // Only the dots drawn can be grabbed: on a dense outline, those at least
  // DOT_GAP screen pixels apart (shownVertices).
  const dotGap = DOT_GAP * invScale;
  const hitTestVertex = useCallback(
    (videoPt: Point) => libHitTestVertex(videoPt, frameAnnotations, 8 * invScale, dotGap),
    [frameAnnotations, invScale, dotGap],
  );

  const hitTestAnnotation = useCallback(
    (videoPt: Point): EditorAnnotation | null =>
      libHitTestAnnotation(videoPt, frameAnnotations, 10 * invScale),
    [frameAnnotations, invScale],
  );

  const hitTestEdge = useCallback(
    (videoPt: Point) =>
      libHitTestEdge(
        videoPt,
        frameAnnotations.find((a) => a.id === selectedAnnotationId),
        8 * invScale,
      ),
    [frameAnnotations, selectedAnnotationId, invScale],
  );

  /* ── Poly-edit helpers (boundary redraw) ── */
  const cancelPolyEdit = useCallback(() => {
    polyEditRef.current = null;
    setPolyEditId(null);
    clearDrawingPoints();
    setDrawCurrent(null);
    setIsShiftDrawing(false);
    lastDrawnScreenPtRef.current = null;
  }, [clearDrawingPoints, setIsShiftDrawing]);

  const finishPolyEdit = useCallback(
    (endVertexIdx: number) => {
      const edit = polyEditRef.current;
      if (!edit) return;
      const { annotationId, startVertexIdx, originalGeometry } = edit;
      const drawnPts = useAnnotationStore.getState().drawingPoints;

      const newGeo = mergePolygonBoundary(originalGeometry, startVertexIdx, endVertexIdx, drawnPts);
      if (!newGeo) {
        cancelPolyEdit();
        return;
      }

      pushUndo();
      updateAnnotationSilent(annotationId, { geometry: newGeo });
      cancelPolyEdit();
    },
    [cancelPolyEdit, pushUndo, updateAnnotationSilent],
  );

  /* ── Annotation creation helper ── */
  const makeAnnotation = useCallback(
    (type: EditorAnnotation['type'], geometry: Point[]): EditorAnnotation => {
      const { groupId, instanceId } = getNextGroupAndInstance(activeLabelId || '');
      return {
        id: newId(),
        labelId: activeLabelId || '',
        labelName: activeLabelName,
        labelColor: activeLabelColor,
        frameNumber: currentFrame,
        type,
        geometry,
        groupId,
        instanceId,
        source: 'manual',
        visible: true,
      };
    },
    [activeLabelId, activeLabelName, activeLabelColor, currentFrame, getNextGroupAndInstance],
  );

  /** Closes the polygon being drawn. An extension updates the polygon it
   *  extends (same id, one undo step); otherwise a new polygon is added. */
  const finishPolygon = useCallback(
    (points: Point[]) => {
      if (!useAnnotationStore.getState().finishExtension(points)) {
        addAnnotation(makeAnnotation('polygon', points));
      }
      clearDrawingPoints();
      setDrawCurrent(null);
      setIsShiftDrawing(false);
      lastDrawnScreenPtRef.current = null;
    },
    [addAnnotation, makeAnnotation, clearDrawingPoints, setIsShiftDrawing],
  );

  /* ── Panning ──
   * Drag the view with the plain left button. This works only from empty
   * canvas, in the select tool, and only when zoomed in past fit; together
   * these three conditions make the gesture unambiguous. Nothing was hit, so
   * the drag cannot be a reshape; the select tool gives empty space no other
   * meaning (in a drawing tool a click there adds a point); and below fit
   * there is nothing off-screen to reach. Alt+drag and middle-drag still pan
   * from anywhere, at any zoom, which is why this path deliberately does
   * nothing while Alt is pressed. */
  const beginPan = useCallback(
    (e: React.MouseEvent) => {
      // Read the origin from the store rather than the render's closure: a pan
      // that starts right after a wheel-zoom must not spring back to a stale
      // offset.
      setIsPanning(true);
      followPanDrag(e, useViewportStore.getState().stagePosition, setStagePosition, () =>
        setIsPanning(false),
      );
    },
    [setStagePosition],
  );

  /* ── MOUSE DOWN, one handler per tool ── */

  /** Starts dragging a vertex, a handle or a point of `id`, from `pos`. */
  const beginShapeDrag = useCallback(
    (
      shape: { id: string; type: 'move' | 'resize' | 'vertex'; vertexIndex?: number },
      pos: Point,
    ) => {
      editingShapeRef.current = shape;
      dragStartRef.current = { x: pos[0], y: pos[1] };
      dragGeoRef.current = null;
      setEditingShape(shape);
    },
    [setEditingShape],
  );

  // An edit gesture can change only the user's own shapes. Someone else's shape
  // stays as they drew it (the final set is built from an annotator's work in
  // the Final tab and is never reshaped), and only the reviewer who has the
  // final set can change it. In those cases a toast explains why, instead of
  // nothing happening. This is called only from edit gestures, so selecting a
  // shape just to look at it shows no toast.
  const takeForEdit = useCallback(
    (annId: string): EditorAnnotation | null => {
      // Reshaping is refused while read-only, and the reason is shown at the grab.
      if (refusedAsReadOnly()) return null;
      const target = useAnnotationStore.getState().annotations.find((x) => x.id === annId);
      if (!target) return null;
      // The labels a Track run of the user tracks are locked while it runs:
      // refuse at the grab, not halfway through a drag.
      if (refusedAsShapesLocked([target.labelId])) return null;
      if (isOwnAnnotation(target, currentUserId)) {
        // The shape being reshaped stays on screen (see stayOnFrame).
        stayOnFrame();
        return target;
      }
      refusedAsOthers(target);
      return null;
    },
    [currentUserId, stayOnFrame],
  );

  /* ── Poly-edit mode: adding points or finishing boundary redraw ── */
  const downInPolyEdit = useCallback<PointerDown>(
    (e, pos, drawPos) => {
      const edit = polyEditRef.current;
      if (!edit) return;
      // Right-click: undo last drawn point
      if (e.button === 2) {
        const pts = useAnnotationStore.getState().drawingPoints;
        if (pts.length > 1) {
          useAnnotationStore.getState().setDrawingPoints(pts.slice(0, -1));
        } else {
          cancelPolyEdit();
        }
        return;
      }
      // Check if clicking a vertex on the source polygon → finish edit
      const vh = hitTestVertex(pos);
      if (vh && vh.annotationId === edit.annotationId && vh.type === 'vertex') {
        if (vh.index === edit.startVertexIdx) {
          // Clicked the start vertex again → cancel
          cancelPolyEdit();
          return;
        }
        const pts = useAnnotationStore.getState().drawingPoints;
        if (pts.length >= 2) {
          finishPolyEdit(vh.index);
          return;
        }
      }
      // Shift+click starts freehand in poly-edit too
      if (e.shiftKey) {
        setIsShiftDrawing(true);
        lastDrawnScreenPtRef.current = getScreenPointerPosition(e);
      }
      // Otherwise add point to drawn boundary
      addDrawingPoint(drawPos);
      setDrawCurrent(drawPos);
    },
    [
      cancelPolyEdit,
      finishPolyEdit,
      hitTestVertex,
      setIsShiftDrawing,
      getScreenPointerPosition,
      addDrawingPoint,
    ],
  );

  /* ── Issue tool: start region selection ── */
  const downWithIssue = useCallback<PointerDown>(
    (_e, _pos, drawPos) => {
      setIsSelectingIssueRegion(true);
      setIssueRegionStart({ x: drawPos[0], y: drawPos[1] });
      setDrawCurrent(drawPos);
    },
    [setIsSelectingIssueRegion, setIssueRegionStart],
  );

  /* ── Select tool: check for vertex/handle/annotation click ── */
  const downWithSelect = useCallback<PointerDown>(
    (e, pos) => {
      // Dismiss context menu on any click
      setCtxMenu(null);

      // Read-only: a click on a vertex, a handle or a shape still selects.
      // Alt and Shift on a vertex are edits in themselves (delete it, redraw
      // from it) and are refused at once; a left-button drag is refused once
      // it moves (in the mouse move handler). Alt elsewhere is the pan gesture,
      // and the right button opens the menu, so neither shows a warning. A
      // click on empty space continues below as usual (deselect, pan).
      if (useAnnotationStore.getState().readOnly) {
        const vertex = hitTestVertex(pos);
        const body = vertex ? null : hitTestAnnotation(pos);
        const grabbed = vertex?.annotationId ?? body?.id;
        if (grabbed) {
          setSelectedAnnotationId(grabbed);
          if (vertex?.type === 'vertex' && (e.altKey || e.shiftKey)) refusedAsReadOnly();
          // Only what a drag would move: a vertex, a handle, a point. The
          // body of a polygon or a box does not move when dragged.
          else if (e.button === 0 && !e.altKey && (vertex || body?.type === 'point')) {
            readOnlyGrabRef.current = { x: pos[0], y: pos[1] };
          }
          return;
        }
        // An edge would insert a vertex and drag it: refused once it moves.
        if (hitTestEdge(pos)) {
          if (e.button === 0 && !e.altKey) readOnlyGrabRef.current = { x: pos[0], y: pos[1] };
          return;
        }
      }

      // Check vertex/resize handle first
      const vh = hitTestVertex(pos);
      if (vh) {
        const ann = takeForEdit(vh.annotationId);
        if (!ann) return;
        if (e.altKey && vh.type === 'vertex') {
          // Alt+click: Delete vertex
          if (ann.type === 'polygon' || ann.type === 'polyline') {
            const newPts = ann.geometry.filter((_, i) => i !== vh.index);
            if (newPts.length >= (ann.type === 'polygon' ? 3 : 2)) {
              pushUndo();
              updateAnnotationSilent(ann.id, { geometry: newPts });
            }
          }
          return;
        }
        const redrawArmed = useEditorUIStore.getState().redrawArmed;
        if ((e.shiftKey || redrawArmed) && vh.type === 'vertex') {
          // Shift+click, or a click after Redraw part on the shape bar: start
          // redrawing the outline from this vertex.
          if (ann.type === 'polygon' && ann.geometry.length >= 3) {
            if (redrawArmed) useEditorUIStore.getState().setRedrawArmed(false);
            polyEditRef.current = {
              annotationId: ann.id,
              startVertexIdx: vh.index,
              originalGeometry: [...ann.geometry],
            };
            setPolyEditId(ann.id);
            clearDrawingPoints();
            // vh.index was hit-tested on this same geometry an instant ago.
            const grabbed = ann.geometry[vh.index];
            if (grabbed) addDrawingPoint(grabbed);
            setDrawCurrent(pos);
            return;
          }
        }
        setSelectedAnnotationId(ann.id);
        undoOnMoveRef.current = true; // snapshot once the drag moves
        beginShapeDrag({ id: ann.id, type: vh.type, vertexIndex: vh.index }, pos);
        return;
      }

      // Edge click: insert vertex on selected polygon edge
      const edgeHit = hitTestEdge(pos);
      if (edgeHit) {
        const ann = takeForEdit(edgeHit.annotationId);
        if (ann) {
          pushUndo();
          const newGeo = [...ann.geometry];
          newGeo.splice(edgeHit.edgeIndex + 1, 0, edgeHit.insertPt);
          updateAnnotationSilent(ann.id, { geometry: newGeo });
          beginShapeDrag({ id: ann.id, type: 'vertex', vertexIndex: edgeHit.edgeIndex + 1 }, pos);
        }
        return;
      }

      // Check annotation body. A point IS its position, so points stay draggable.
      // Polygons and boxes are NOT moved by dragging their body (a common source
      // of accidental edits); they are reshaped by dragging their vertices or
      // handles.
      const hitAnn = hitTestAnnotation(pos);
      if (hitAnn) {
        setSelectedAnnotationId(hitAnn.id);
        // A point has no vertices to grab, so dragging its body IS the edit
        // gesture and is taken like one. Bodies of other shapes only select.
        const draggable = hitAnn.type === 'point' ? takeForEdit(hitAnn.id) : null;
        if (draggable) {
          setSelectedAnnotationId(draggable.id);
          undoOnMoveRef.current = true; // snapshot once the drag moves
          beginShapeDrag({ id: draggable.id, type: 'move' }, pos);
        }
        return;
      }

      // Empty space: deselect, and take the drag as a pan while zoomed in.
      // Both hit tests above already returned, so nothing is under the cursor.
      // A click that never moves still just deselects, because the pan only
      // writes a new offset once the mouse actually travels.
      setSelectedAnnotationId(null);
      if (e.button === 0 && !e.altKey && zoom > 1) beginPan(e);
    },
    [
      hitTestVertex,
      hitTestAnnotation,
      hitTestEdge,
      takeForEdit,
      beginShapeDrag,
      setSelectedAnnotationId,
      pushUndo,
      updateAnnotationSilent,
      clearDrawingPoints,
      addDrawingPoint,
      zoom,
      beginPan,
    ],
  );

  /* ── Group tool: click first annotation (source), click second to assign same group ── */
  const downWithGroup = useCallback<PointerDown>(
    (_e, pos) => {
      const hitAnn = hitTestAnnotation(pos);
      if (!hitAnn) return;
      // Block grouping other users' annotations
      const hitIsReadOnly = isOthersAnnotation(hitAnn, currentUserId);
      if (!groupSourceRef.current) {
        // First click: select the source.
        groupSourceRef.current = hitAnn;
        setSelectedAnnotationId(hitAnn.id);
      } else {
        // Second click: assign the source's groupId to the target.
        if (hitAnn.id !== groupSourceRef.current.id && !hitIsReadOnly) {
          pushUndo();
          updateAnnotationSilent(hitAnn.id, { groupId: groupSourceRef.current.groupId });
        }
        groupSourceRef.current = null;
        setSelectedAnnotationId(null);
      }
    },
    [hitTestAnnotation, currentUserId, setSelectedAnnotationId, pushUndo, updateAnnotationSilent],
  );

  /* ── Slice tool: click two points to define a cut line across a polygon or box ── */
  const downWithSlice = useCallback<PointerDown>(
    (_e, pos) => {
      if (!sliceStart) {
        setSliceStart(pos);
        setDrawCurrent(pos);
        return;
      }
      // Find the shape that the cut line intersects
      const midX = (sliceStart[0] + pos[0]) / 2;
      const midY = (sliceStart[1] + pos[1]) / 2;
      const hitAnn = hitTestAnnotation([midX, midY]);
      if (
        hitAnn &&
        (hitAnn.type === 'polygon' || hitAnn.type === 'bounding_box') &&
        isOwnAnnotation(hitAnn, currentUserId)
      ) {
        const result = splitPolygonByLine(hitAnn.geometry, sliceStart, pos);
        if (result) {
          const [leftPoly, rightPoly] = result;
          // One snapshot for the whole cut, so one Ctrl+Z gives the shape
          // back whole (both halves are written without their own snapshot).
          pushUndo();
          // Replace original with left half, create new annotation for right
          // half. A box cut in two is two polygons: a slanted cut leaves
          // pieces no box can describe.
          updateAnnotationSilent(hitAnn.id, { geometry: leftPoly, type: 'polygon' });
          const { groupId, instanceId } = getNextGroupAndInstance(hitAnn.labelId);
          addAnnotationSilent({
            id: newId(),
            labelId: hitAnn.labelId,
            labelName: hitAnn.labelName,
            labelColor: hitAnn.labelColor,
            frameNumber: hitAnn.frameNumber,
            type: 'polygon',
            geometry: rightPoly,
            groupId,
            instanceId,
            source: 'manual',
            visible: true,
            // Both halves stay where the shape was: in the final set, or not.
            isFinal: hitAnn.isFinal ?? false,
          });
        }
      }
      setSliceStart(null);
      setDrawCurrent(null);
    },
    [
      sliceStart,
      hitTestAnnotation,
      currentUserId,
      pushUndo,
      updateAnnotationSilent,
      getNextGroupAndInstance,
      addAnnotationSilent,
    ],
  );

  /* ── AI Segment tool: forward click to AISegmentTool through the prompt bridge ── */
  const downWithAI = useCallback<PointerDown>(
    (e, _pos, drawPos) => {
      if (!hasAIPromptHandler()) return;
      stayOnFrame();
      // Left-click = positive (1), right-click = negative (0)
      const label: PromptIntent = e.button === 2 ? 0 : 1;
      sendAIPrompt(drawPos[0], drawPos[1], label);
    },
    [stayOnFrame],
  );

  /* ── Tag tool ── */
  const downWithTag = useCallback<PointerDown>(() => {
    addAnnotation(makeAnnotation('tag', []));
  }, [addAnnotation, makeAnnotation]);

  /* ── Point tool ── */
  const downWithPoint = useCallback<PointerDown>(
    (_e, _pos, drawPos) => {
      stayOnFrame();
      addAnnotation(makeAnnotation('point', [drawPos]));
    },
    [stayOnFrame, addAnnotation, makeAnnotation],
  );

  /* ── Rectangle tool ── */
  const downWithRectangle = useCallback<PointerDown>(
    (_e, _pos, drawPos) => {
      if (drawingPoints.length > 0) return;
      stayOnFrame();
      addDrawingPoint(drawPos);
      setDrawCurrent(drawPos);
    },
    [drawingPoints, stayOnFrame, addDrawingPoint],
  );

  /* ── Polygon / Polyline tool ── */
  const downWithPolygon = useCallback<PointerDown>(
    (e, pos, drawPos) => {
      // Right-click: progressively remove the last drawn point
      if (e.button === 2) {
        if (drawingPoints.length > 0) {
          useAnnotationStore.getState().setDrawingPoints(drawingPoints.slice(0, -1));
          setDrawCurrent(drawPos);
        }
        return;
      }
      // Close polygon if clicking near the first vertex (>= 3 points)
      const first = drawingPoints[0];
      if (drawingPoints.length >= 3 && first) {
        const dx = drawPos[0] - first[0];
        const dy = drawPos[1] - first[1];
        const closeRadius = 10 * invScale;
        if (Math.sqrt(dx * dx + dy * dy) < closeRadius) {
          finishPolygon(drawingPoints);
          return;
        }
      }

      // Vertex extension: a first click on a vertex of one's own polygon of the
      // label being drawn extends that polygon. A polygon of another label is
      // drawn over, as a new shape: an organ's outline often runs where
      // another structure begins.
      if (drawingPoints.length === 0) {
        const vh = hitTestVertex(pos);
        if (vh && vh.type === 'vertex') {
          const ann = frameAnnotations.find((a) => a.id === vh.annotationId);
          if (
            ann &&
            ann.type === 'polygon' &&
            ann.geometry.length >= 3 &&
            ann.labelId === activeLabelId &&
            isOwnAnnotation(ann, currentUserId)
          ) {
            const idx = vh.index;
            const reordered = [...ann.geometry.slice(idx), ...ann.geometry.slice(0, idx)];
            stayOnFrame();
            startExtension(ann, reordered);
            lastDrawnScreenPtRef.current = getScreenPointerPosition(e);
            return;
          }
        }
      }

      if (e.shiftKey && drawingPoints.length > 0) {
        // Freehand start
        setIsShiftDrawing(true);
        lastDrawnScreenPtRef.current = getScreenPointerPosition(e);
      }
      if (drawingPoints.length === 0) stayOnFrame();
      addDrawingPoint(drawPos);
      lastDrawnScreenPtRef.current = getScreenPointerPosition(e);
    },
    [
      drawingPoints,
      invScale,
      finishPolygon,
      hitTestVertex,
      frameAnnotations,
      activeLabelId,
      currentUserId,
      stayOnFrame,
      startExtension,
      getScreenPointerPosition,
      setIsShiftDrawing,
      addDrawingPoint,
    ],
  );

  // The tools a press on the canvas does something with; the others ignore it.
  const downByTool: Partial<Record<ToolId, PointerDown>> = useMemo(
    () => ({
      issue: downWithIssue,
      select: downWithSelect,
      group: downWithGroup,
      slice: downWithSlice,
      ai_tools: downWithAI,
      tag: downWithTag,
      point: downWithPoint,
      rectangle: downWithRectangle,
      polygon: downWithPolygon,
    }),
    [
      downWithIssue,
      downWithSelect,
      downWithGroup,
      downWithSlice,
      downWithAI,
      downWithTag,
      downWithPoint,
      downWithRectangle,
      downWithPolygon,
    ],
  );

  const handleStageMouseDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const pos = getPointerPosition(e);
      if (!pos) return;
      // `pos` is used to find what is under the pointer. New geometry is placed
      // at `drawPos`, which is on the frame however far into the dark area the
      // click landed. (The slice tool's cut line may run past the edge.)
      const drawPos = onFrame(pos);

      // Dismiss context menu on any click, in any tool mode
      if (ctxMenu) {
        setCtxMenu(null);
        return;
      }

      // Middle mouse button → start pan (handled by parent container)
      if (e.button === 1) return;
      // Alt+drag is the pan gesture from anywhere (the container handles it
      // too), so it adds nothing whatever tool is active. In Select,
      // Alt+click on a vertex still deletes it.
      if (e.button === 0 && e.altKey && (activeTool !== 'select' || polyEditActive)) return;
      // The label prompt is open (a tool's number pressed again): nothing is
      // drawn until a label is picked.
      if (labelPromptOpen && activeTool !== 'select') return;

      // Nothing can be drawn while the store is read-only (saved annotations
      // still loading, or a sample under review), and the reason is shown at
      // the click. Selecting and the reviewer's issue tool change no
      // annotation, and Alt+drag is the pan gesture (the container handles it),
      // so these show no warning.
      if (
        activeTool !== 'select' &&
        activeTool !== 'issue' &&
        useAnnotationStore.getState().readOnly
      ) {
        if (!e.altKey) refusedAsReadOnly();
        return;
      }

      // Nothing can be drawn either while the video is still loading the frame
      // just moved to (until the player has shown it). During that moment the
      // old picture and the old frame's shapes are still shown, and a click or
      // a quick drag would save a whole shape on the new frame over them. Only
      // the wait cursor shows this; a longer wait shows "Loading frame" over
      // the video.
      if (activeTool !== 'select' && usePlaybackStore.getState().isSeeking) return;

      if (polyEditActive && polyEditRef.current) {
        downInPolyEdit(e, pos, drawPos);
        return;
      }
      downByTool[activeTool]?.(e, pos, drawPos);
    },
    [
      activeTool,
      getPointerPosition,
      onFrame,
      ctxMenu,
      polyEditActive,
      labelPromptOpen,
      downInPolyEdit,
      downByTool,
    ],
  );

  /* ── MOUSE MOVE ── */
  const handleStageMouseMove = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const pos = getPointerPosition(e);
      if (!pos) return;

      /* ── A drag on a shape while read-only: show why it does not move ── */
      const grab = readOnlyGrabRef.current;
      if (grab) {
        if (e.buttons === 0) {
          readOnlyGrabRef.current = null;
        } else if (Math.hypot(pos[0] - grab.x, pos[1] - grab.y) > 3 * invScale) {
          readOnlyGrabRef.current = null;
          refusedAsReadOnly();
        }
        return;
      }

      // Drawing and dragging use the pointer position moved onto the frame.
      const drawPos = onFrame(pos);

      /* ── Issue region drag ── */
      if (isSelectingIssueRegion) {
        setDrawCurrent(drawPos);
        return;
      }

      /* ── Poly-edit mode: update cursor preview + freehand ── */
      if (polyEditActive) {
        setDrawCurrent(drawPos);
        if (e.shiftKey || isShiftDrawing) {
          setIsShiftDrawing(true);
          const screenPos = getScreenPointerPosition(e);
          const last = lastDrawnScreenPtRef.current;
          if (!last) {
            // First move with Shift pressed: seed the ref so the next move places
            // a point automatically.
            lastDrawnScreenPtRef.current = screenPos;
          } else if (screenPos) {
            const dist = Math.sqrt((screenPos.x - last.x) ** 2 + (screenPos.y - last.y) ** 2);
            if (dist > 8) {
              addDrawingPoint(drawPos);
              lastDrawnScreenPtRef.current = screenPos;
            }
          }
        } else {
          setIsShiftDrawing(false);
        }
        return;
      }

      /* ── Editing: vertex drag, box resize, point move (all through refs) ── */
      const es = editingShapeRef.current;
      const ds = dragStartRef.current;
      if (es && ds) {
        const ann = annotations.find((a) => a.id === es.id);
        if (!ann) return;

        // Always read from the ref (current drag state) or fall back to store geometry
        const dg = dragGeoRef.current;
        const currentGeo = dg && dg.id === ann.id ? dg.geometry : ann.geometry;

        if (es.type === 'vertex' && es.vertexIndex != null) {
          const newGeo = currentGeo.map((pt, i): Point =>
            i === es.vertexIndex ? [drawPos[0], drawPos[1]] : pt,
          );
          dragGeoRef.current = { id: ann.id, geometry: newGeo };
        } else if (
          es.type === 'resize' &&
          es.vertexIndex != null &&
          ann.type === 'bounding_box' &&
          currentGeo.length >= 4
        ) {
          // length >= 4 checked above: corners 0 and 2 exist.
          const [p0, , p2] = currentGeo as [Point, Point, Point, ...Point[]];
          let bx = Math.min(p0[0], p2[0]);
          let by = Math.min(p0[1], p2[1]);
          let bw = Math.abs(p2[0] - p0[0]);
          let bh = Math.abs(p2[1] - p0[1]);
          const hi = es.vertexIndex;

          if (hi === 0) {
            bw += bx - drawPos[0];
            bh += by - drawPos[1];
            bx = drawPos[0];
            by = drawPos[1];
          } else if (hi === 1) {
            bw = drawPos[0] - bx;
            bh += by - drawPos[1];
            by = drawPos[1];
          } else if (hi === 2) {
            bw = drawPos[0] - bx;
            bh = drawPos[1] - by;
          } else if (hi === 3) {
            bw += bx - drawPos[0];
            bx = drawPos[0];
            bh = drawPos[1] - by;
          } else if (hi === 4) {
            bh += by - drawPos[1];
            by = drawPos[1];
          } else if (hi === 5) {
            bw = drawPos[0] - bx;
          } else if (hi === 6) {
            bh = drawPos[1] - by;
          } else if (hi === 7) {
            bw += bx - drawPos[0];
            bx = drawPos[0];
          }

          if (bw > 0 && bh > 0) {
            dragGeoRef.current = {
              id: ann.id,
              geometry: [
                [bx, by],
                [bx + bw, by],
                [bx + bw, by + bh],
                [bx, by + bh],
              ],
            };
          }
        } else if (es.type === 'move') {
          // The move stops at the frame's edge. The grab point moves only as far
          // as the shape did, so the shape follows the pointer again once the
          // pointer comes back to where the shape stopped.
          const [dx, dy] = clampMove(currentGeo, pos[0] - ds.x, pos[1] - ds.y, videoSize);
          dragGeoRef.current = {
            id: ann.id,
            geometry: currentGeo.map(([px, py]) => [px + dx, py + dy]),
          };
          dragStartRef.current = { x: ds.x + dx, y: ds.y + dy };
        }
        // The store still has the shape as it was before the drag (the dragged
        // geometry stays in dragGeoRef until release), so push the undo
        // snapshot now.
        if (dragGeoRef.current && undoOnMoveRef.current) {
          undoOnMoveRef.current = false;
          pushUndo();
        }
        scheduleDragRender();
        return;
      }

      /* ── Freehand polygon drawing (Shift+Drag) ── */
      if (activeTool === 'polygon' && drawingPoints.length > 0) {
        setDrawCurrent(drawPos);
        if (e.shiftKey || isShiftDrawing) {
          setIsShiftDrawing(true);
          const screenPos = getScreenPointerPosition(e);
          const last = lastDrawnScreenPtRef.current;
          if (!last) {
            // First move with Shift pressed: seed the ref so the next move places
            // a point automatically.
            lastDrawnScreenPtRef.current = screenPos;
          } else if (screenPos) {
            const dist = Math.sqrt((screenPos.x - last.x) ** 2 + (screenPos.y - last.y) ** 2);
            if (dist > 8) {
              addDrawingPoint(drawPos);
              lastDrawnScreenPtRef.current = screenPos;
            }
          }
        } else {
          setIsShiftDrawing(false);
        }
      }

      /* ── Rectangle preview ── */
      if (activeTool === 'rectangle' && drawingPoints.length > 0) {
        setDrawCurrent(drawPos);
      }

      /* ── Slice line preview ── */
      if (activeTool === 'slice' && sliceStart) {
        setDrawCurrent(pos);
      }

      /* ── Hover detection (select tool or idle) ── */
      if (activeTool === 'select' && !editingShape) {
        const vh = hitTestVertex(pos);
        if (vh) {
          setHoveredVertex({ annotationId: vh.annotationId, index: vh.index });
          setHoveredAnnotationId(vh.annotationId);
        } else {
          setHoveredVertex(null);
          const hitAnn = hitTestAnnotation(pos);
          setHoveredAnnotationId(hitAnn?.id || null);
        }
      }
    },
    [
      getPointerPosition,
      getScreenPointerPosition,
      isSelectingIssueRegion,
      polyEditActive,
      activeTool,
      drawingPoints,
      isShiftDrawing,
      annotations,
      editingShape,
      invScale,
      scheduleDragRender,
      hitTestVertex,
      hitTestAnnotation,
      addDrawingPoint,
      setDrawCurrent,
      setHoveredAnnotationId,
      setHoveredVertex,
      setIsShiftDrawing,
      sliceStart,
      onFrame,
      videoSize,
      pushUndo,
    ],
  );

  /* ── MOUSE UP ── */
  const handleStageMouseUp = useCallback(() => {
    readOnlyGrabRef.current = null;
    undoOnMoveRef.current = false;
    /* Finish issue region */
    if (isSelectingIssueRegion && issueRegionStart && drawCurrent) {
      const x = Math.min(issueRegionStart.x, drawCurrent[0]);
      const y = Math.min(issueRegionStart.y, drawCurrent[1]);
      const w = Math.abs(drawCurrent[0] - issueRegionStart.x);
      const h = Math.abs(drawCurrent[1] - issueRegionStart.y);
      if (w > 5 && h > 5) {
        setPendingIssueRegion({ x, y, width: w, height: h });
        setShowIssueDialog(true);
      } else {
        // The issue tool needs a drag; a plain click shows how to use it.
        useToastStore
          .getState()
          .add('warning', 'Drag a box around the problem to raise an issue there.');
      }
      setIsSelectingIssueRegion(false);
      setIssueRegionStart(null);
      setDrawCurrent(null);
      return;
    }

    /* Finish rectangle */
    if (activeTool === 'rectangle' && drawingPoints[0] && drawCurrent) {
      const start = drawingPoints[0];
      // A click, or a slight hand movement during a click, does not make a box
      // (see frameBounds).
      if (!isTooSmallForBox(start, drawCurrent, invScale)) {
        const geometry: Point[] = [
          start,
          [drawCurrent[0], start[1]],
          drawCurrent,
          [start[0], drawCurrent[1]],
        ];
        addAnnotation(makeAnnotation('bounding_box', geometry));
      }
      clearDrawingPoints();
      setDrawCurrent(null);
      return;
    }

    /* Finish editing: commit the dragGeo ref to the store */
    if (editingShapeRef.current) {
      const dg = dragGeoRef.current;
      if (dg) {
        updateAnnotationSilent(dg.id, { geometry: dg.geometry });
      }
      dragGeoRef.current = null;
      dragStartRef.current = null;
      editingShapeRef.current = null;
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      setEditingShape(null);
    }

    /* End freehand */
    if (isShiftDrawing) {
      setIsShiftDrawing(false);
      lastDrawnScreenPtRef.current = null;
    }
  }, [
    isSelectingIssueRegion,
    issueRegionStart,
    drawCurrent,
    activeTool,
    drawingPoints,
    isShiftDrawing,
    invScale,
    updateAnnotationSilent,
    addAnnotation,
    clearDrawingPoints,
    makeAnnotation,
    setEditingShape,
    setIsShiftDrawing,
    setIsSelectingIssueRegion,
    setIssueRegionStart,
    setPendingIssueRegion,
    setShowIssueDialog,
  ]);

  // A drag can end with the button released OUTSIDE the canvas (over the
  // sidebar, for example), and that release never reaches the handler above.
  // The shape would keep showing the dragged outline while the store, and so
  // the next save, kept the old one. The window sees every release, so a
  // release outside the canvas finishes the gesture in the same way. Releases
  // inside are left to the canvas's own handler.
  const mouseUpRef = useRef(handleStageMouseUp);
  useLayoutEffect(() => {
    mouseUpRef.current = handleStageMouseUp;
  });
  useEffect(() => {
    const onWindowUp = (ev: MouseEvent) => {
      const wrapper = wrapperRef.current;
      if (wrapper && ev.target instanceof Node && wrapper.contains(ev.target)) return;
      mouseUpRef.current();
    };
    window.addEventListener('mouseup', onWindowUp);
    // The release that ends a reshape may never reach this page (the button
    // released in another tab or window). While a shape is marked as being
    // reshaped, every frame move is refused until the next click on the
    // canvas. So the window losing focus, the browser cancelling the pointer,
    // or a release seen as a pointer event also ends the reshape.
    const onReshapeLost = (ev: Event) => {
      if (!editingShapeRef.current) return;
      const wrapper = wrapperRef.current;
      if (ev.type === 'pointerup' && ev.target instanceof Node && wrapper?.contains(ev.target)) {
        return;
      }
      mouseUpRef.current();
    };
    window.addEventListener('blur', onReshapeLost);
    window.addEventListener('pointercancel', onReshapeLost);
    window.addEventListener('pointerup', onReshapeLost);
    return () => {
      window.removeEventListener('mouseup', onWindowUp);
      window.removeEventListener('blur', onReshapeLost);
      window.removeEventListener('pointercancel', onReshapeLost);
      window.removeEventListener('pointerup', onReshapeLost);
    };
  }, []);

  // If the canvas unmounts during a drag (another page opened with the button
  // still pressed), the store would still mark a shape as being reshaped, and
  // every frame move would be refused on the next page (see playbackStore).
  useEffect(() => () => useAnnotationStore.getState().setEditingShape(null), []);

  /* ── DOUBLE CLICK: finish polygon, or reset the view ── */
  const handleDblClick = useCallback(() => {
    if (activeTool === 'polygon' && drawingPoints.length > 0) {
      // A double-click comes after two mouse-downs on the same spot, and each
      // adds a point, so the repeated last point is removed.
      const points = withoutRepeats(drawingPoints);
      if (points.length < 3) {
        if (points.length !== drawingPoints.length) {
          useAnnotationStore.getState().setDrawingPoints(points);
        }
        return;
      }
      // Checked before finishing, because finishing consumes the polygon being
      // extended: a refused add would lose it, and the next save would delete
      // it. The polygon is also not finished while the video is still loading
      // the frame just moved to.
      if (refusedAsReadOnly() || usePlaybackStore.getState().isSeeking) return;
      finishPolygon(points);
      return;
    }
    // Nothing is being drawn, so the double-click is not part of a shape:
    // treat it as a request to show the whole frame again, as the Reset Zoom
    // button does, without leaving the video to reach for that button. This
    // applies only with an empty drawing buffer, so a double-click while
    // placing polygon points never moves the view under the drawing.
    if (drawingPoints.length === 0) {
      setZoom(1);
      setStagePosition({ x: 0, y: 0 });
    }
  }, [activeTool, drawingPoints, finishPolygon, setZoom, setStagePosition]);

  /* ── Shared render context for annotation shapes (annotationShapes.tsx) ── */
  void dragTick; // re-render on rAF-driven drag ticks
  // Group of the hovered/selected annotation, so the whole object (all its
  // disconnected parts) highlights together rather than a single piece.
  const hoveredGroupId =
    hoveredAnnotationId != null
      ? (frameAnnotations.find((a) => a.id === hoveredAnnotationId)?.groupId ?? null)
      : null;
  const selectedGroupId =
    selectedAnnotationId != null
      ? (frameAnnotations.find((a) => a.id === selectedAnnotationId)?.groupId ?? null)
      : null;
  const shapeCtx: ShapeRenderCtx = {
    dragGeoRef,
    selectedAnnotationId,
    hoveredAnnotationId,
    hoveredGroupId,
    selectedGroupId,
    hoveredVertex,
    draggedVertex:
      editingShape?.type === 'vertex' && editingShape.vertexIndex !== undefined
        ? { annotationId: editingShape.id, index: editingShape.vertexIndex }
        : null,
    dotGap,
    outlinePreview,
    getAnnColor,
    opacityHex,
    invScale,
    currentUserId,
    showLabelNames,
    activeTool,
    setSelectedAnnotationId,
    setHoveredAnnotationId,
  };

  /* ── Drawing previews ── */
  const drawingFlat = drawingPoints.flat();
  const drawingColor = activeLabelColor;

  /* ── Issue region preview ── */
  const issueRect = useMemo(() => {
    if (!isSelectingIssueRegion || !issueRegionStart || !drawCurrent) return null;
    const x = Math.min(issueRegionStart.x, drawCurrent[0]);
    const y = Math.min(issueRegionStart.y, drawCurrent[1]);
    const w = Math.abs(drawCurrent[0] - issueRegionStart.x);
    const h = Math.abs(drawCurrent[1] - issueRegionStart.y);
    return { x, y, w, h };
  }, [isSelectingIssueRegion, issueRegionStart, drawCurrent]);

  /* ── Rectangle preview ── */
  const rectPreview = useMemo(() => {
    const start = drawingPoints[0];
    if (activeTool !== 'rectangle' || !start || !drawCurrent) return null;
    return {
      x: Math.min(start[0], drawCurrent[0]),
      y: Math.min(start[1], drawCurrent[1]),
      w: Math.abs(drawCurrent[0] - start[0]),
      h: Math.abs(drawCurrent[1] - start[1]),
    };
  }, [activeTool, drawingPoints, drawCurrent]);

  /* ── Cursor ── */
  // Waiting for the picture of the frame just moved to: nothing is drawn yet.
  const drawCursor = isSeeking ? 'progress' : 'crosshair';
  const cursorMap: Record<ToolId, string> = {
    select: polyEditActive
      ? 'crosshair'
      : isPanning || editingShape
        ? 'grabbing'
        : hoveredAnnotationId
          ? 'pointer'
          : // Zoomed in past fit, over empty canvas: the open hand is the only
            // hint that a drag pans the view. Over an annotation the pointer
            // cursor above takes precedence, so the cursor never suggests a
            // pan that would not happen.
            zoom > 1
            ? 'grab'
            : 'default',
    polygon: drawCursor,
    rectangle: drawCursor,
    point: drawCursor,
    tag: 'pointer',
    issue: drawCursor,
    group: 'pointer',
    slice: drawCursor,
    ai_tools: drawCursor,
    mark_start: 'pointer',
    mark_end: 'pointer',
    // A scan's brush paints through the scan views' own handlers, which also
    // draw the brush around the mouse (ScanBrushCursor).
    paint: drawCursor,
    erase: drawCursor,
  };

  return {
    wrapperRef,
    stageRef,
    handleStageMouseDown,
    handleStageMouseMove,
    handleStageMouseUp,
    handleDblClick,
    cursorMap,
    activeTool,
    polyEditActive,
    polyEditId,
    drawingPoints,
    drawingFlat,
    drawingColor,
    drawCurrent,
    getPointerPosition,
    hitTestVertex,
    hitTestAnnotation,
    ctxMenu,
    setCtxMenu,
    totalScale,
    videoOffsetX,
    videoOffsetY,
    invScale,
    frameAnnotations,
    displayFrame,
    framePreviews,
    frameIssueRegions,
    shapeCtx,
    rectPreview,
    issueRect,
    pendingIssueRegion,
    sliceStart,
    setSidebarCollapsed,
    setSidebarTab,
    setSelectedIssueId,
    getNextGroupAndInstance,
    currentUserId,
    pushUndo,
    updateAnnotationSilent,
    removeAnnotation,
  };
}
