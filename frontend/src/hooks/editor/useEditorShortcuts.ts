import { useEffect } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import {
  ownTagOnFrame,
  ownRangeOnFrame,
  insideRangeNotice,
  usePlaybackStore,
  useAnnotationStore,
  useEditorUIStore,
  useViewportStore,
} from '../../stores/editor';
import { useToastStore } from '../../stores/toastStore';
import { isScanOpen, useScanStore } from '../../stores/editor/scanStore';
import { editorTakesKey, typedWithAltGr } from './keyGuard';
import type { Label } from '../../api/labels';
import type { ToolId } from '../../stores/editor/types';
import { visibleAnnotationFrames, nearestAnnotatedFrame } from '../../lib/timelineNav';
import { isOthersAnnotation } from '@/lib/annotationOwnership';
import { belongsToMode, toolBelongsToMode } from '@/lib/editorMode';
import { refusedAsOthers, refusedAsReadOnly, refusedAsShapesLocked } from './readOnlyNotice';
import { undoWithNotice } from './undoWithNotice';
import { eventRangeRefusal } from '@/lib/saveLimits';
import { frameName, taggedText } from '../../lib/frameNaming';
import { brushLabelPicked } from './scanCorrectAction';
import { newId } from '@/lib/newId';

interface EditorShortcutParams {
  labels: Label[];
  showLabelPopover: ToolId | null;
  setShowLabelPopover: (v: ToolId | null) => void;
  setShowKeybinds: Dispatch<SetStateAction<boolean>>;
  handleSave: () => Promise<unknown>;
  currentUserId: string | undefined;
}

// Number keys → the tool whose label popover opens (two-step: tool then label).
const TOOL_BY_NUMBER: Record<number, ToolId> = {
  1: 'polygon',
  2: 'rectangle',
  3: 'ai_tools',
  4: 'point',
  5: 'tag',
};

// On a CT scan, Paint and Erase take Rectangle's and Point's keys.
const SCAN_TOOL_BY_NUMBER: Record<number, ToolId> = {
  ...TOOL_BY_NUMBER,
  2: 'paint',
  4: 'erase',
};

/** What a key's action reads: the event, the stores as they are now, and the hook's inputs. */
interface KeyContext extends EditorShortcutParams {
  e: KeyboardEvent;
  /** The key, lower case. */
  key: string;
  pb: ReturnType<typeof usePlaybackStore.getState>;
  ann: ReturnType<typeof useAnnotationStore.getState>;
  ui: ReturnType<typeof useEditorUIStore.getState>;
  vp: ReturnType<typeof useViewportStore.getState>;
  /** The current frame. */
  cf: number;
}

type KeyAction = (ctx: KeyContext) => void;

interface TagLabel {
  id: string;
  name: string;
  color: string;
}

/** Whether the annotation belongs to someone else, so a key must not change it. */
function isOthers({ ann, currentUserId }: KeyContext, annId: string | null): boolean {
  if (!annId) return false;
  const a = ann.annotations.find((x) => x.id === annId);
  return a != null && isOthersAnnotation(a, currentUserId);
}

/** Shows why a key does not change someone else's shape, as a drag on it does. */
function refuseOthers({ ann }: KeyContext, annId: string): void {
  const a = ann.annotations.find((x) => x.id === annId);
  if (a) refusedAsOthers(a);
}

/** Completes the range started with [ as one tag of `label` spanning it, and shows what it
 *  tagged. */
function completeEventRange({ ann, ui, pb, cf }: KeyContext, label: TagLabel): void {
  if (ui.eventRangeStart === null) return;
  const frameStart = Math.min(ui.eventRangeStart, cf);
  const frameEnd = Math.max(ui.eventRangeStart, cf);
  const n = ann.addEventRange(
    { id: label.id, name: label.name, color: label.color },
    frameStart,
    frameEnd,
    pb.keyframes,
    pb.clips,
  );
  ui.setEventRangeStart(null);
  if (n < 0) {
    useToastStore.getState().add('error', eventRangeRefusal());
  } else {
    useToastStore.getState().add('success', taggedText(n, frameStart, frameEnd));
  }
}

/** Tags the current frame with `label`, then moves on when auto-advance is on: to the
 *  next sampled frame on a sampled sample, otherwise the next frame. */
function tagCurrentFrame({ ann, ui, pb, cf }: KeyContext, label: TagLabel): void {
  const { groupId, instanceId } = ann.getNextGroupAndInstance(label.id);
  ann.addAnnotation({
    id: newId(),
    labelId: label.id,
    labelName: label.name,
    labelColor: label.color,
    frameNumber: cf,
    type: 'tag',
    geometry: [],
    groupId,
    instanceId,
    source: 'manual',
    visible: true,
  });
  if (ui.autoAdvanceOnTag) pb.stepSampled(1);
}

/** Finishes the polygon being drawn, if there is one (for W and Enter). Returns false
 *  when the edit is refused. The check comes before anything else, because finishing
 *  consumes the polygon being extended. */
function finishDrawnPolygon({ ann, ui, cf }: KeyContext): boolean {
  if (ann.drawingPoints.length < 3 || ui.activeTool !== 'polygon') return true;
  if (refusedAsReadOnly()) return false;
  // Finishing an extension keeps the same annotation (same id), and the
  // extension is one undo step together with its start.
  if (!ann.finishExtension(ann.drawingPoints)) {
    const gi = ann.getNextGroupAndInstance(ui.activeLabelId || '');
    ann.addAnnotation({
      id: newId(),
      labelId: ui.activeLabelId || '',
      labelName: ui.activeLabelName,
      labelColor: ui.activeLabelColor,
      frameNumber: cf,
      type: 'polygon',
      geometry: ann.drawingPoints,
      groupId: gi.groupId,
      instanceId: gi.instanceId,
      source: 'manual',
      visible: true,
    });
  }
  ann.clearDrawingPoints();
  ann.setIsShiftDrawing(false);
  return true;
}

/** Moves `steps` frames. A playing video is paused on the requested frame. */
const stepBy =
  (steps: number): KeyAction =>
  ({ e, pb }) => {
    e.preventDefault();
    pb.pauseForJump();
    pb.stepFrame(steps);
  };

const goTo =
  (frame: (pb: KeyContext['pb']) => number): KeyAction =>
  ({ e, pb }) => {
    e.preventDefault();
    pb.pauseForJump();
    pb.goToFrame(frame(pb));
  };

const pickTool =
  (tool: ToolId): KeyAction =>
  ({ e, ui }) => {
    e.preventDefault();
    ui.setActiveTool(tool);
  };

const zoomBy =
  (factor: number): KeyAction =>
  ({ e, vp }) => {
    e.preventDefault();
    vp.setZoom(vp.zoom * factor);
  };

// T, Delete and Backspace delete the selected annotation.
const deleteSelected: KeyAction = (ctx) => {
  const { e, ann } = ctx;
  if (!ann.selectedAnnotationId) return;
  e.preventDefault();
  if (refusedAsReadOnly()) return;
  if (isOthers(ctx, ann.selectedAnnotationId)) {
    refuseOthers(ctx, ann.selectedAnnotationId);
    return;
  }
  ann.removeAnnotation(ann.selectedAnnotationId);
  ann.setSelectedAnnotationId(null);
};

// On a CT scan the keys work as in a PACS viewer. They move through the view
// last clicked or scrolled (the one with the coloured outline): Up goes to the
// previous slice (on the axial view, towards the head), Down to the next, and
// Page Up / Page Down move ten at a time.
const scanStep: KeyAction = (ctx) => {
  const scan = useScanStore.getState();
  if (scan.datasetId === null) return;
  const { key } = ctx;
  const step = (key === 'arrowup' || key === 'pageup' ? -1 : 1) * (key.startsWith('page') ? 10 : 1);
  if (scan.activeView === 'axial') {
    stepBy(step)(ctx);
    return;
  }
  ctx.e.preventDefault();
  scan.stepPlane(scan.activeView, step);
};

// A/D = the "next thing worth looking at" jump, and what that is depends on
// the sample:
//
//  - Sampled (keyframes) sample, except one at a reduced frame rate: the
//    previous/next SAMPLED frame, and nothing else. Those frames are the ones
//    to annotate, so moving through them must not depend on which of them are
//    annotated already. Jumping by annotation would skip the empty ones, which
//    are exactly the frames still needing work, and the jumps would change as
//    the annotator worked.
//  - Any other sample: the previous/next annotation VISIBLE on the timeline.
//    With the timeline filtered to shapes it moves through shapes, filtered to
//    events through events, and with "all" through everything.
const nextWorthLooking: KeyAction = ({ e, key, pb, ann, ui, cf, labels }) => {
  e.preventDefault();
  const dir = key === 'a' ? -1 : 1;
  // A sample at a reduced frame rate (keptOnly) contains only its kept frames,
  // which Q and E already step through, so A and D jump from annotation to
  // annotation as on any other sample.
  if (pb.keyframes && pb.keyframes.length && !pb.keptOnly) {
    pb.pauseForJump();
    pb.stepSampled(dir);
    return;
  }
  const frames = visibleAnnotationFrames(ann.annotations, {
    mode: ui.timelineFilterMode,
    labels,
    customLabelIds: ui.timelineCustomLabels,
    hiddenAnnotatorIds: ui.hiddenAnnotatorIds,
  });
  const target = nearestAnnotatedFrame(frames, cf, dir);
  if (target !== null) {
    pb.pauseForJump();
    pb.goToFrame(target);
  }
};

// W = toggle: drawing tool → select (finish shape if any); select → restore last tool+label
const toggleTool: KeyAction = (ctx) => {
  const { e, ui } = ctx;
  e.preventDefault();
  if (ui.activeTool !== 'select') {
    if (!finishDrawnPolygon(ctx)) return;
    ui.setActiveTool('select');
    return;
  }
  // Currently in select: restore previous drawing tool + label, but only when
  // its output belongs to this mode, as the polygon tool restored inside Events
  // mode would draw shapes that vanish on completion.
  if (ui.previousTool && toolBelongsToMode(ui.previousTool, ui.workspaceMode)) {
    ui.setActiveLabel(ui.previousLabelId || '', ui.previousLabelName, ui.previousLabelColor);
    // Direct set to avoid overwriting the previous tool memory
    useEditorUIStore.setState({ activeTool: ui.previousTool });
  }
};

// Enter = finish the polygon (without switching tools, unlike W), or tag with the active
// label in Events mode.
const confirm: KeyAction = (ctx) => {
  const { e, ui, ann, pb, cf, currentUserId } = ctx;
  e.preventDefault();
  // In Text mode, Enter belongs to the text bar, which has its own listener.
  if (ui.workspaceMode === 'text') return;
  if (ui.workspaceMode !== 'events') {
    finishDrawnPolygon(ctx);
    return;
  }
  if (!ui.activeLabelId) return;
  if (refusedAsReadOnly()) return;
  const label = { id: ui.activeLabelId, name: ui.activeLabelName, color: ui.activeLabelColor };
  if (ui.eventRangeStart !== null) {
    completeEventRange(ctx, label);
    return;
  }
  // A frame the user has already tagged with this label gets no second,
  // identical tag (Enter only adds tags, it never removes one). Auto-advance
  // still moves on, because the frame is done.
  const { single, inRange } = ownTagOnFrame(ann.annotations, label.id, cf, currentUserId);
  if (single || inRange) {
    if (ui.autoAdvanceOnTag) pb.stepSampled(1);
    return;
  }
  tagCurrentFrame(ctx, label);
};

// R = delete hovered vertex or hovered shape
const deleteHovered: KeyAction = (ctx) => {
  const { e, ann, ui, cf } = ctx;
  e.preventDefault();
  if ((ann.hoveredVertex || ann.hoveredAnnotationId) && refusedAsReadOnly()) return;
  // Act only on a hover that could have been acquired on THIS frame in THIS
  // mode. Anything else is a stale pointer to something invisible, and
  // deleting it would look like nothing happened until the work is missed.
  const hoverIsCurrent = (annId: string) => {
    const target = ann.annotations.find((x) => x.id === annId);
    return (
      target != null && target.frameNumber === cf && belongsToMode(target.type, ui.workspaceMode)
    );
  };
  // Validated locals, not re-reads: `ann` is a snapshot, so a store clear
  // would not null the fields this block goes on to use. The vertex hover must
  // also still point INSIDE the current geometry: deleting a vertex re-indexes
  // it without a mouse event, so on key repeat a stale index would delete
  // neighbours the pointer never touched (or, out of range, record a no-op
  // undo step).
  const hv =
    ann.hoveredVertex &&
    hoverIsCurrent(ann.hoveredVertex.annotationId) &&
    ann.hoveredVertex.index <
      (ann.annotations.find((x) => x.id === ann.hoveredVertex!.annotationId)?.geometry.length ?? 0)
      ? ann.hoveredVertex
      : null;
  const hoveredId =
    ann.hoveredAnnotationId && hoverIsCurrent(ann.hoveredAnnotationId)
      ? ann.hoveredAnnotationId
      : null;
  if (ann.hoveredVertex && !hv) ann.setHoveredVertex(null);
  if (ann.hoveredAnnotationId && !hoveredId) ann.setHoveredAnnotationId(null);
  if (hv && !isOthers(ctx, hv.annotationId)) {
    // Delete the hovered vertex
    const target = ann.annotations.find((a) => a.id === hv.annotationId);
    if (target && (target.type === 'polygon' || target.type === 'polyline')) {
      const newPts = target.geometry.filter((_, i) => i !== hv.index);
      if (newPts.length >= (target.type === 'polygon' ? 3 : 2)) {
        ann.pushUndo();
        ann.updateAnnotationSilent(target.id, { geometry: newPts });
      } else {
        // Too few vertices left: remove the entire annotation.
        ann.removeAnnotation(target.id);
        ann.setHoveredAnnotationId(null);
      }
      // Act once per hover: the hover is stale until the mouse moves again.
      ann.setHoveredVertex(null);
    }
  } else if (hoveredId && !isOthers(ctx, hoveredId)) {
    // Delete the hovered annotation
    ann.removeAnnotation(hoveredId);
    ann.setHoveredAnnotationId(null);
    ann.setHoveredVertex(null);
    if (ann.selectedAnnotationId === hoveredId) {
      ann.setSelectedAnnotationId(null);
    }
  } else if (hv || hoveredId) {
    refuseOthers(ctx, hv ? hv.annotationId : hoveredId!);
  }
};

// [ ] = start and end of an event range, in Events mode only (like tagging with
// the number keys), because tags made from Shapes mode would not be visible. In
// Text mode, [ starts a stretch of frames for the text written next.
const rangeStart: KeyAction = ({ e, ui, cf }) => {
  if (ui.workspaceMode === 'standard') return;
  e.preventDefault();
  ui.setEventRangeStart(cf);
  useToastStore.getState().add('info', `Range start: ${frameName(cf)}`);
};

const rangeEnd: KeyAction = ({ e, ui, setShowLabelPopover }) => {
  if (ui.workspaceMode !== 'events') return;
  e.preventDefault();
  if (ui.eventRangeStart === null) return;
  // Always pick the event label for this range (start -> end -> label), so
  // each event can use a different label instead of silently reusing the
  // previous one. The picker completes the range and resets to neutral.
  setShowLabelPopover('mark_end');
  useToastStore
    .getState()
    .add(
      'info',
      isScanOpen()
        ? 'Pick a slice mark label (1-9) to mark the range'
        : 'Pick an event label (1-9) to tag the range',
    );
};

// Escape also closes the label popover. It then leaves a range being set up
// (Delete across frames, a propagation's setup, the Track panel while no run
// of the user's goes), unless it cancelled a shape being drawn or the label
// prompt: a second Escape does.
const escape: KeyAction = ({ ann, ui, showLabelPopover, setShowLabelPopover }) => {
  const cancelled = ann.drawingPoints.length > 0 || showLabelPopover != null;
  ann.clearDrawingPoints();
  ann.setSelectedAnnotationId(null);
  ui.setActiveTool('select');
  setShowLabelPopover(null);
  if (cancelled) return;
  ui.setDeleteRangeActive(false);
  ui.setDeleteRangePreview(null);
  if (ui.propagationPreviewRange) ui.setPropagationSetupCancel(true);
  if (ui.trackRangePreview) ui.setTrackingOpen(false);
};

/** The keys pressed without Ctrl, other than the number keys, each with its action. */
const KEY_TABLE: { keys: string[]; run: KeyAction }[] = [
  {
    keys: [' '],
    run: ({ e, pb }) => {
      e.preventDefault();
      pb.togglePlayback();
    },
  },
  // Q/E = ±1 consecutive frame, on every kind of sample. On a sampled
  // (keyframes) sample these deliberately step OFF the sampled set: the set
  // says which frames must be annotated, not which frames may be looked at,
  // and judging a boundary ("does the fall start here or one frame earlier?")
  // means nudging through the frames in between. A/D is what moves between
  // the sampled frames themselves. stepFrame clamps to the navigable window.
  { keys: ['q', 'arrowleft'], run: stepBy(-1) },
  { keys: ['e', 'arrowright'], run: stepBy(1) },
  { keys: ['arrowup', 'arrowdown', 'pageup', 'pagedown'], run: scanStep },
  // C/V = ±10 steps
  { keys: ['c'], run: stepBy(-10) },
  { keys: ['v'], run: stepBy(10) },
  { keys: ['a', 'd'], run: nextWorthLooking },
  { keys: ['w'], run: toggleTool },
  { keys: ['enter'], run: confirm },
  { keys: ['n'], run: pickTool('issue') },
  { keys: ['g'], run: pickTool('group') },
  // Alt+J = slice tool
  {
    keys: ['j'],
    run: (ctx) => {
      if (ctx.e.altKey) pickTool('slice')(ctx);
    },
  },
  { keys: ['t', 'delete', 'backspace'], run: deleteSelected },
  { keys: ['r'], run: deleteHovered },
  { keys: ['['], run: rangeStart },
  { keys: [']'], run: rangeEnd },
  { keys: ['escape'], run: escape },
  { keys: ['+', '='], run: zoomBy(1.15) },
  { keys: ['-'], run: zoomBy(1 / 1.15) },
  // F1 / ? = help
  {
    keys: ['f1', '?'],
    run: ({ e, setShowKeybinds }) => {
      e.preventDefault();
      setShowKeybinds((p) => !p);
    },
  },
  { keys: ['home'], run: goTo(() => 0) },
  { keys: ['end'], run: goTo((pb) => Math.max(0, pb.totalFrames - 1)) },
];

const ACTION_BY_KEY = new Map<string, KeyAction>(
  KEY_TABLE.flatMap(({ keys, run }) => keys.map((k): [string, KeyAction] => [k, run])),
);

// Ctrl (or Cmd) with a key: undo, redo (Ctrl+Y too, as on Windows and Linux), save.
function ctrlKey({ e, key, handleSave }: KeyContext): void {
  if (key === 'z' || key === 'y') {
    e.preventDefault();
    undoWithNotice(key === 'y' || e.shiftKey);
    return;
  }
  if (key === 's') {
    e.preventDefault();
    // Nothing can be saved while the editor is read-only (for example, for the
    // annotator of a sample in review), and the reason is shown as for any other
    // refused edit. A frame that is still loading (readOnlyTransient) blocks
    // drawing but not saving, because under load a frame can take 20 s to load.
    if (!useAnnotationStore.getState().readOnlyTransient && refusedAsReadOnly()) return;
    void handleSave();
  }
}

// Step 2 of a number key: the label popover is open, and the key picks a label.
function pickFromLabelPopover(ctx: KeyContext, keyNum: number): void {
  const { e, ui, labels, showLabelPopover, setShowLabelPopover } = ctx;
  if (!showLabelPopover) return;
  // Both the event tool ('tag') and the mark-end range picker choose from
  // event labels; everything else from non-event labels.
  const isEventPicker = showLabelPopover === 'tag' || showLabelPopover === 'mark_end';
  const label = labels.filter((l) =>
    isEventPicker ? l.label_type === 'event' : l.label_type === 'shape',
  )[keyNum];
  if (!label) return;
  e.preventDefault();
  // 'mark_end': the user pressed [ then ]; pick the event label and complete
  // the range here, then reset to neutral so the next range is start -> end ->
  // label fresh (a different label each time).
  if (showLabelPopover === 'mark_end' && ui.eventRangeStart !== null) {
    // Checked before the range is used, so a refused edit keeps the range
    // armed and shows no "Tagged 0 frames" success message.
    if (refusedAsReadOnly()) return;
    setShowLabelPopover(null);
    completeEventRange(ctx, label);
    return;
  }
  // A 'mark_end' picker whose range was cleared while it was open has nothing
  // to complete. 'mark_end' is a picker id, not a tool, so falling through
  // would set it as the active tool and the canvas would stop responding until
  // Escape.
  if (showLabelPopover === 'mark_end') {
    setShowLabelPopover(null);
    return;
  }
  ui.setActiveLabel(label.id, label.name, label.color);
  // When a label is picked for the brush, a selected object of another label
  // is deselected.
  if (showLabelPopover === 'paint' || showLabelPopover === 'erase') {
    brushLabelPicked(label.id);
  }
  ui.setActiveTool(showLabelPopover);
  setShowLabelPopover(null);
}

// Events mode: a number key tags the current frame (or completes the armed range).
function eventLabelKey(ctx: KeyContext, keyNum: number): void {
  const { e, ui, ann, cf, labels, currentUserId } = ctx;
  const label = labels.filter((l) => l.label_type === 'event')[keyNum];
  if (!label) return;
  e.preventDefault();
  // Set as active label so mark_start/mark_end know the target
  ui.setActiveLabel(label.id, label.name, label.color);
  // Checked before anything changes, so a refused edit neither advances the
  // frame nor uses the range.
  if (refusedAsReadOnly()) return;
  if (ui.eventRangeStart !== null) {
    completeEventRange(ctx, label);
    return;
  }
  // The key does the same as the label's row in the Labels tab: it tags the
  // frame, or removes the tag if the user has already tagged this frame with
  // the label. A repeating key (kept pressed) only adds tags, so it cannot
  // switch a tag on and off again and again. A tag spanning several frames is
  // never removed here; a notice explains why instead.
  const { single, inRange } = ownTagOnFrame(ann.annotations, label.id, cf, currentUserId);
  if (single || inRange) {
    if (single && !e.repeat) ann.removeAnnotation(single.id);
    const range =
      inRange && !e.repeat ? ownRangeOnFrame(ann.annotations, label.id, cf, currentUserId) : null;
    if (range) useToastStore.getState().add('warning', insideRangeNotice(label.name, range));
    return;
  }
  tagCurrentFrame(ctx, label);
}

// Shapes mode, step 1 of a number key: open the label popover for the matching
// tool, but only for a tool whose output this mode can show. The tag tool in
// Shapes mode would create events that are not visible there.
function toolKey({ e, ui, setShowLabelPopover }: KeyContext): void {
  const tool = (isScanOpen() ? SCAN_TOOL_BY_NUMBER : TOOL_BY_NUMBER)[parseInt(e.key, 10)];
  if (!tool || !toolBelongsToMode(tool, ui.workspaceMode)) return;
  e.preventDefault();
  // While every shape is locked (the user's Track run of every label is in
  // progress), the refusal is shown when the key is pressed, not after a label
  // is picked. A run of some labels refuses only their shapes.
  if (refusedAsShapesLocked()) return;
  setShowLabelPopover(tool);
}

/** All editor keyboard shortcuts (navigation, drawing, events, zoom, help). */
export function useEditorShortcuts({
  labels,
  showLabelPopover,
  setShowLabelPopover,
  setShowKeybinds,
  handleSave,
  currentUserId,
}: EditorShortcutParams) {
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!editorTakesKey(e)) return;
      // Any control that takes keys of its own. A list marked data-own-keys
      // (the delete panel's label list, the fine-tune view's) is one, so
      // typing a letter to jump in it does not run that letter's shortcut.
      // Other lists, especially the playback speed list, keep the focus after
      // a pick and must not take Space, Q/E and the other shortcuts. A list has no Ctrl
      // shortcuts of its own, so Ctrl+S and Ctrl+Z work everywhere.
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        (e.target instanceof HTMLSelectElement &&
          e.target.dataset.ownKeys !== undefined &&
          !(e.ctrlKey || e.metaKey)) ||
        (e.target instanceof HTMLElement && e.target.isContentEditable)
      )
        return;

      const pb = usePlaybackStore.getState();
      const ctx: KeyContext = {
        labels,
        showLabelPopover,
        setShowLabelPopover,
        setShowKeybinds,
        handleSave,
        currentUserId,
        e,
        // On a Mac, Option+J types "∆" instead of "j", so for Alt+J (Cut shape)
        // the key is identified by its position on the keyboard (e.code).
        key: e.altKey && e.code === 'KeyJ' && !/^[a-z]$/i.test(e.key) ? 'j' : e.key.toLowerCase(),
        pb,
        ann: useAnnotationStore.getState(),
        ui: useEditorUIStore.getState(),
        vp: useViewportStore.getState(),
        cf: pb.currentFrame,
      };

      if ((e.ctrlKey || e.metaKey) && !typedWithAltGr(e)) {
        ctrlKey(ctx);
        return;
      }

      // Number keys: two-step in Shapes mode (tool, then label), a direct tag in Events.
      if (/^[0-9]$/.test(e.key)) {
        const keyNum = e.key === '0' ? 9 : parseInt(e.key) - 1;
        if (showLabelPopover) pickFromLabelPopover(ctx, keyNum);
        else if (ctx.ui.workspaceMode === 'events') eventLabelKey(ctx, keyNum);
        else toolKey(ctx);
        return;
      }

      // Auto-dismiss label popover on non-number key press
      if (showLabelPopover) setShowLabelPopover(null);

      ACTION_BY_KEY.get(ctx.key)?.(ctx);
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [labels, showLabelPopover, handleSave, currentUserId, setShowKeybinds, setShowLabelPopover]);
}
