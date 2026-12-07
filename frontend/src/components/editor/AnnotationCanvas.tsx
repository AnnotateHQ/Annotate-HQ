import { frameNaming } from '../../lib/frameNaming';
import React, { useCallback, useState } from 'react';
import { Stage, Layer, Line, Rect, Circle, Text } from 'react-konva';
import { useEditorUIStore, usePlaybackStore } from '../../stores/editor';
import AISegmentTool from './AISegmentTool';
import { renderAnnotation } from './annotationShapes';
import { useCanvasInteractions } from '../../hooks/editor/useCanvasInteractions';
import { isOthersAnnotation } from '@/lib/annotationOwnership';
import { objectInLayer } from '@/lib/trackLayer';
import { refusedAsReadOnly } from '../../hooks/editor/readOnlyNotice';
import { isPropagatable } from '../../hooks/propagationResults';
import { withAlpha } from '../../lib/labelColor';
import TrackedShapesLayer from './TrackedShapesLayer';
import { useAnnotationStore } from '../../stores/editor';
import { useScanStore } from '../../stores/editor/scanStore';
import { useTrackingStore, visibleShapes } from '../../stores/editor/trackingStore';
import type { TrackedObject, TrackedShape } from '../../api/tracking';
import { isPointInPolygon, type Point } from '@/lib/geometry';
import { useParams } from 'react-router';
import {
  deleteObjectShapes,
  objectOfShape,
  type ObjectDelete,
  type ShapeObject,
} from '../../hooks/editor/trackedObjectDelete';
import ConfirmDialog from '../ui/ConfirmDialog';
import FloatingMenu from '../ui/FloatingMenu';
import { fixTrackedShape } from '../../hooks/editor/trackedFix';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { textOfObject } from '@/lib/shapeText';

interface AnnotationCanvasProps {
  width: number;
  height: number;
  /** True while the label prompt is open. A click or a drag then draws
   *  nothing until a label is picked. */
  labelPromptOpen?: boolean;
}

export default function AnnotationCanvas({
  width,
  height,
  labelPromptOpen = false,
}: AnnotationCanvasProps) {
  const {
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
  } = useCanvasInteractions(width, height, labelPromptOpen);
  const measuring = useScanStore((s) => s.measureTool !== null);

  const { sampleId } = useParams();
  // The menu opened by a right click on a tracked shape. It offers to fix the
  // shape on this frame or to end the object here.
  const [trackedMenu, setTrackedMenu] = useState<{
    x: number;
    y: number;
    shape: TrackedShape;
    object: TrackedObject;
  } | null>(null);

  // A deletion of a whole object (or of its frames from one on) waiting for
  // a yes, with the question asked.
  const [objectDeleteAsk, setObjectDeleteAsk] = useState<{
    object: ShapeObject;
    frame: number;
    how: ObjectDelete;
    question: string;
  } | null>(null);

  // The menu belongs to the frame it was opened on, and Escape closes it.
  const [trackedMenuFrame, setTrackedMenuFrame] = useState(displayFrame);
  if (trackedMenuFrame !== displayFrame) {
    setTrackedMenuFrame(displayFrame);
    setTrackedMenu(null);
  }
  const closeTrackedMenu = useCallback(() => setTrackedMenu(null), []);
  useEscapeKey(closeTrackedMenu, trackedMenu !== null);

  /** The tracked shape of the user's layer under a point (their own objects,
   *  or the final set's while they have it), among the shapes on screen. */
  const hitTracked = (pos: Point) => {
    const { hiddenAnnotatorIds, workspaceMode } = useEditorUIStore.getState();
    if (workspaceMode !== 'standard') return null;
    const tracking = useTrackingStore.getState();
    const { objects } = tracking;
    const { clips } = usePlaybackStore.getState();
    const layer = { final: useAnnotationStore.getState().finalLayer, userId: currentUserId };
    const shapes = visibleShapes(
      tracking,
      displayFrame,
      frameAnnotations,
      hiddenAnnotatorIds,
      clips,
      layer,
    );
    for (const shape of shapes) {
      const object = objects.find((o) => o.id === shape.object_id);
      if (!object || !objectInLayer(object, layer)) continue;
      if (shape.rings.some((ring) => isPointInPolygon(pos, ring as Point[]))) {
        return object ? { shape, object } : null;
      }
    }
    return null;
  };

  return (
    <div
      ref={wrapperRef}
      data-testid="annotation-canvas"
      style={{
        position: 'absolute',
        inset: 0,
        // A scan's measuring tool takes the left button from the drawing tool.
        cursor: measuring ? 'crosshair' : cursorMap[activeTool],
      }}
      onMouseDown={(e) => {
        setTrackedMenu(null);
        handleStageMouseDown(e);
      }}
      onMouseMove={handleStageMouseMove}
      onMouseUp={handleStageMouseUp}
      onDoubleClick={handleDblClick}
      onContextMenu={(e) => {
        e.preventDefault();
        if (polyEditActive) return; // right-click used for undo in poly-edit mode
        // While drawing a polygon, right-click removes the last point (handled in mousedown)
        if (activeTool === 'polygon' && drawingPoints.length > 0) return;
        // With AI Segment, a right click is an exclude point (handled in mousedown).
        if (activeTool === 'ai_tools') return;
        const pos = getPointerPosition(e);
        if (!pos) return;
        // The menus open at the pointer, in window coordinates (FloatingMenu).
        const screenPos = { x: e.clientX, y: e.clientY };
        const vh = hitTestVertex(pos);
        if (vh && vh.type === 'vertex') {
          setCtxMenu({
            x: screenPos.x,
            y: screenPos.y,
            annotationId: vh.annotationId,
            vertexIndex: vh.index,
          });
          return;
        }
        const hitAnn = hitTestAnnotation(pos);
        if (hitAnn) {
          setTrackedMenu(null);
          setCtxMenu({ x: screenPos.x, y: screenPos.y, annotationId: hitAnn.id });
          return;
        }
        setCtxMenu(null);
        const hit = hitTracked(pos);
        setTrackedMenu(hit ? { x: screenPos.x, y: screenPos.y, ...hit } : null);
      }}
    >
      <Stage ref={stageRef} width={width} height={height}>
        <Layer scaleX={totalScale} scaleY={totalScale} x={videoOffsetX} y={videoOffsetY}>
          <TrackedShapesLayer
            frame={displayFrame}
            annotations={frameAnnotations}
            invScale={invScale}
          />
          {frameAnnotations.map((ann) => renderAnnotation(ann, shapeCtx))}

          {/* Propagation preview: ghost polygons shown before Accept */}
          {framePreviews.map((p, i) => (
            <Line
              key={`prop-preview-${i}`}
              points={p.polygon.flat()}
              fill={withAlpha(p.color, '33')}
              stroke={p.color}
              strokeWidth={2 * invScale}
              dash={[8 * invScale, 4 * invScale]}
              closed
              listening={false}
            />
          ))}

          {/* Polygon drawing preview */}
          {drawingPoints.length > 0 && activeTool === 'polygon' && (
            <>
              <Line
                points={[...drawingFlat, ...(drawCurrent || [])]}
                stroke={drawingColor}
                strokeWidth={2 * invScale}
                dash={[6 * invScale, 4 * invScale]}
                closed={false}
              />
              {drawingPoints.map((pt, i) =>
                i === 0 ? (
                  // First vertex: larger square so user knows where to click to close
                  <Rect
                    key={i}
                    x={pt[0] - 6 * invScale}
                    y={pt[1] - 6 * invScale}
                    width={12 * invScale}
                    height={12 * invScale}
                    fill={drawingColor}
                    stroke="#ffffff"
                    strokeWidth={1.5 * invScale}
                    cornerRadius={2 * invScale}
                  />
                ) : (
                  <Circle key={i} x={pt[0]} y={pt[1]} radius={4 * invScale} fill={drawingColor} />
                ),
              )}
            </>
          )}

          {/* Poly-edit boundary preview (Shift+click vertex editing) */}
          {polyEditActive &&
            drawingPoints.length > 0 &&
            (() => {
              const ann = frameAnnotations.find((a) => a.id === polyEditId);
              const color = ann?.labelColor || '#059669';
              return (
                <>
                  <Line
                    points={[...drawingFlat, ...(drawCurrent || [])]}
                    stroke={color}
                    strokeWidth={2.5 * invScale}
                    dash={[8 * invScale, 4 * invScale]}
                    closed={false}
                  />
                  {drawingPoints.map((pt, i) => (
                    <Circle
                      key={i}
                      x={pt[0]}
                      y={pt[1]}
                      radius={i === 0 ? 6 * invScale : 4 * invScale}
                      fill={i === 0 ? color : '#ffffff'}
                      stroke={i === 0 ? '#ffffff' : color}
                      strokeWidth={1.5 * invScale}
                    />
                  ))}
                </>
              );
            })()}

          {/* Rectangle drawing preview */}
          {rectPreview && (
            <Rect
              x={rectPreview.x}
              y={rectPreview.y}
              width={rectPreview.w}
              height={rectPreview.h}
              stroke={drawingColor}
              strokeWidth={2 * invScale}
              dash={[6 * invScale, 4 * invScale]}
              fill={withAlpha(drawingColor, '33')}
            />
          )}

          {/* Slice line preview */}
          {sliceStart && drawCurrent && activeTool === 'slice' && (
            <Line
              points={[sliceStart[0], sliceStart[1], drawCurrent[0], drawCurrent[1]]}
              stroke="#ef4444"
              strokeWidth={2 * invScale}
              dash={[6 * invScale, 3 * invScale]}
            />
          )}

          {/* Issue region preview (during drag) */}
          {issueRect && (
            <Rect
              x={issueRect.x}
              y={issueRect.y}
              width={issueRect.w}
              height={issueRect.h}
              stroke="#f59e0b"
              strokeWidth={2 * invScale}
              dash={[4 * invScale, 4 * invScale]}
              fill="#f59e0b22"
            />
          )}

          {/* Pending issue region (persists after mouse-up until submitted/cancelled) */}
          {pendingIssueRegion && !issueRect && (
            <Rect
              x={pendingIssueRegion.x}
              y={pendingIssueRegion.y}
              width={pendingIssueRegion.width}
              height={pendingIssueRegion.height}
              stroke="#f59e0b"
              strokeWidth={2 * invScale}
              dash={[4 * invScale, 4 * invScale]}
              fill="#f59e0b22"
              listening={false}
            />
          )}

          {/* Saved issue regions from reviews */}
          {frameIssueRegions.map((r) => {
            const fontSize = 12 * invScale;
            const pad = 3 * invScale;
            return (
              <React.Fragment key={`issue-${r.id}`}>
                <Rect
                  x={r.x}
                  y={r.y}
                  width={r.width}
                  height={r.height}
                  stroke="#f59e0b"
                  strokeWidth={2 * invScale}
                  dash={[6 * invScale, 3 * invScale]}
                  fill="#f59e0b40"
                  listening={true}
                  onClick={() => {
                    setSidebarCollapsed(false);
                    setSidebarTab('issues');
                    setSelectedIssueId(r.id);
                  }}
                  onTap={() => {
                    setSidebarCollapsed(false);
                    setSidebarTab('issues');
                    setSelectedIssueId(r.id);
                  }}
                  hitStrokeWidth={10 * invScale}
                />
                {r.text && (
                  // Comment rendered INSIDE the box, word-wrapped and clipped to it,
                  // with a white halo for legibility over any video background.
                  <Text
                    x={r.x + pad}
                    y={r.y + pad}
                    width={Math.max(0, r.width - pad * 2)}
                    height={Math.max(0, r.height - pad * 2)}
                    text={r.text}
                    fontSize={fontSize}
                    fontStyle="bold"
                    fill="#111827"
                    wrap="word"
                    ellipsis
                    lineHeight={1.2}
                    shadowColor="#ffffff"
                    shadowBlur={3 * invScale}
                    shadowOpacity={1}
                    listening={false}
                  />
                )}
              </React.Fragment>
            );
          })}

          {/* AI Segment tool overlay */}
          <AISegmentTool invScale={invScale} getNextGroupAndInstance={getNextGroupAndInstance} />
        </Layer>
      </Stage>

      {/* Right-click on a tracked shape */}
      {trackedMenu && (
        <FloatingMenu
          x={trackedMenu.x}
          y={trackedMenu.y}
          className="bg-white dark:bg-gray-800 border border-slate-200 dark:border-slate-700 rounded shadow-lg py-1 min-w-[10rem] text-sm"
          onMouseDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          <button
            className="w-full text-left px-3 py-1.5 hover:bg-slate-100 dark:hover:bg-gray-700 text-slate-700 dark:text-slate-200"
            onClick={() => {
              fixTrackedShape(trackedMenu.shape, trackedMenu.object, displayFrame, currentUserId);
              setTrackedMenu(null);
            }}
          >
            Fix this shape on this {frameNaming().word}
          </button>
          {displayFrame >= trackedMenu.object.start_frame && (
            <button
              className="w-full text-left px-3 py-1.5 hover:bg-slate-100 dark:hover:bg-gray-700 text-slate-700 dark:text-slate-200"
              onClick={() => {
                const { object } = trackedMenu;
                setTrackedMenu(null);
                void deleteObjectShapes(
                  { trackId: object.id, object },
                  displayFrame + 1,
                  'on',
                  sampleId,
                );
              }}
            >
              End this object here
            </button>
          )}
        </FloatingMenu>
      )}

      {/* Right-click context menu */}
      {ctxMenu &&
        (() => {
          const ctxAnn = frameAnnotations.find((a) => a.id === ctxMenu.annotationId);
          const ctxIsReadOnly = ctxAnn != null && isOthersAnnotation(ctxAnn, currentUserId);
          // For a shape of one of the user's objects that spans frames (made
          // by Track or Propagate, or a group of shapes on several frames, as
          // each structure TotalSegmentator finds), the menu also offers to
          // delete the whole object, with all its parts.
          const ctxObject = ctxAnn && !ctxIsReadOnly ? objectOfShape(ctxAnn, currentUserId) : null;
          const objectDelete = (how: ObjectDelete) => {
            setCtxMenu(null);
            if (!ctxObject || !ctxAnn) return;
            const { name } = ctxObject;
            const frame = ctxAnn.frameNumber;
            const n = frameNaming();
            const ask =
              how === 'all'
                ? `Delete ${name} from every ${n.word}?`
                : how === 'on'
                  ? `Delete ${name} from ${n.word} ${n.show(frame).toLocaleString()} to the end?`
                  : null;
            if (ask) setObjectDeleteAsk({ object: ctxObject, frame, how, question: ask });
            else void deleteObjectShapes(ctxObject, frame, how, sampleId);
          };
          return (
            <FloatingMenu
              x={ctxMenu.x}
              y={ctxMenu.y}
              className="bg-white dark:bg-gray-800 border border-slate-200 dark:border-slate-700 rounded shadow-lg py-1 min-w-[10rem] text-sm"
              onMouseDown={(e) => e.stopPropagation()}
              onContextMenu={(e) => e.preventDefault()}
            >
              {ctxMenu.vertexIndex !== undefined && !ctxIsReadOnly && (
                <button
                  className="w-full text-left px-3 py-1.5 hover:bg-slate-100 dark:hover:bg-gray-700 text-slate-700 dark:text-slate-200 flex justify-between items-center"
                  onClick={() => {
                    // Refuse while read-only and show a notice: the store
                    // refuses silently, and the menu closing would look like
                    // success.
                    if (refusedAsReadOnly()) {
                      setCtxMenu(null);
                      return;
                    }
                    const ann = frameAnnotations.find((a) => a.id === ctxMenu.annotationId);
                    if (ann && (ann.type === 'polygon' || ann.type === 'polyline')) {
                      const newPts = ann.geometry.filter((_, i) => i !== ctxMenu.vertexIndex);
                      if (newPts.length >= (ann.type === 'polygon' ? 3 : 2)) {
                        pushUndo();
                        updateAnnotationSilent(ann.id, { geometry: newPts });
                      }
                    }
                    setCtxMenu(null);
                  }}
                >
                  <span>Delete vertex</span>
                  <kbd className="ml-4 text-[0.6875rem] text-slate-400 bg-slate-100 dark:bg-gray-800 px-1 rounded">
                    Alt+Click
                  </kbd>
                </button>
              )}
              {!ctxIsReadOnly && (
                <button
                  className="w-full text-left px-3 py-1.5 hover:bg-slate-100 dark:hover:bg-gray-700 text-red-600 dark:text-red-400 flex justify-between items-center"
                  onClick={() => {
                    if (!refusedAsReadOnly()) removeAnnotation(ctxMenu.annotationId);
                    setCtxMenu(null);
                  }}
                >
                  <span>Delete shape</span>
                  <kbd className="ml-4 text-[0.6875rem] text-slate-400 bg-slate-100 dark:bg-gray-800 px-1 rounded">
                    R
                  </kbd>
                </button>
              )}
              {/* Opens the Text field in the object's details (free text such
                  as "left hand"), ready for typing. */}
              {ctxAnn && !ctxIsReadOnly && ctxAnn.type !== 'tag' && ctxAnn.type !== 'text' && (
                <button
                  className="w-full text-left px-3 py-1.5 hover:bg-slate-100 dark:hover:bg-gray-700 text-slate-700 dark:text-slate-200"
                  onClick={() => {
                    setCtxMenu(null);
                    useAnnotationStore.getState().setSelectedAnnotationId(ctxAnn.id);
                    setSidebarCollapsed(false);
                    setSidebarTab('objects');
                    useEditorUIStore.getState().setShapeTextFor(ctxAnn.id);
                  }}
                >
                  {textOfObject(useAnnotationStore.getState().annotations, ctxAnn, currentUserId)
                    ? 'Edit text'
                    : 'Add text'}
                </button>
              )}
              {ctxObject && (
                <div role="group" aria-label={ctxObject.name}>
                  <div className="border-t border-slate-100 dark:border-slate-700 mt-1 px-3 pt-1.5 pb-0.5 text-xs text-slate-500 dark:text-slate-400">
                    {ctxObject.name}, every part:
                  </div>
                  <button
                    className="w-full text-left px-3 py-1.5 hover:bg-slate-100 dark:hover:bg-gray-700 text-red-600 dark:text-red-400"
                    onClick={() => objectDelete('frame')}
                  >
                    Delete on this {frameNaming().word}
                  </button>
                  <button
                    className="w-full text-left px-3 py-1.5 hover:bg-slate-100 dark:hover:bg-gray-700 text-red-600 dark:text-red-400"
                    onClick={() => objectDelete('on')}
                  >
                    Delete from this {frameNaming().word} to the end
                  </button>
                  <button
                    className="w-full text-left px-3 py-1.5 hover:bg-slate-100 dark:hover:bg-gray-700 text-red-600 dark:text-red-400"
                    onClick={() => objectDelete('all')}
                  >
                    Delete on every {frameNaming().word}
                  </button>
                </div>
              )}
              {/* Propagate is offered only for the user's own polygons and
                  boxes (boxes are stored as polygons), as for the Propagate
                  button on the canvas. Propagating another user's shape or a
                  final-set shape would add masks on other frames that are no
                  one's own work. */}
              {(() => {
                const ann = frameAnnotations.find((a) => a.id === ctxMenu.annotationId);
                if (ann && isPropagatable(ann) && !ctxIsReadOnly) {
                  return (
                    <button
                      className="w-full text-left px-3 py-1.5 hover:bg-slate-100 dark:hover:bg-gray-700 text-blue-600 dark:text-blue-300 flex justify-between items-center"
                      onClick={() => {
                        useEditorUIStore.getState().setActiveTool('ai_tools');
                        useEditorUIStore.getState().setPropagateAnnotationId(ctxMenu.annotationId);
                        setCtxMenu(null);
                      }}
                    >
                      <span>Propagate</span>
                    </button>
                  );
                }
                return null;
              })()}
              {ctxIsReadOnly && (
                <div className="px-3 py-1.5 text-xs text-gray-400 dark:text-gray-500 italic">
                  Read-only (another user)
                </div>
              )}
            </FloatingMenu>
          );
        })()}
      <ConfirmDialog
        open={objectDeleteAsk !== null}
        onClose={() => setObjectDeleteAsk(null)}
        onConfirm={() => {
          if (objectDeleteAsk) {
            const { object, frame, how } = objectDeleteAsk;
            void deleteObjectShapes(object, frame, how, sampleId);
          }
          setObjectDeleteAsk(null);
        }}
        title="Delete this object?"
        message={objectDeleteAsk?.question ?? ''}
        confirmLabel="Delete"
        danger
      />
    </div>
  );
}
