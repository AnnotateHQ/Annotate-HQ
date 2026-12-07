import { create } from 'zustand';
import type { ToolId, WorkspaceMode, SidebarTab } from './types';
import type { BaseSize } from '@/types/ai';
import { belongsToMode } from '@/lib/editorMode';
import { LABELLED_TOOLS, SHAPE_CHANGING_TOOLS } from '@/lib/tools';
import { useAnnotationStore } from './annotationStore';
import { refusedAsShapesLocked } from '@/hooks/editor/readOnlyNotice';

/** The user's own propagation: queued, or running with its progress and,
 *  once its speed is known, the seconds left (null until then). */
interface MyPropagation {
  status: 'queued' | 'running';
  progress: number;
  ahead: number;
  left?: number | null;
}

interface EditorUIState {
  activeTool: ToolId;
  setActiveTool: (tool: ToolId) => void;

  workspaceMode: WorkspaceMode;
  setWorkspaceMode: (mode: WorkspaceMode) => void;
  /** Switches to an annotation mode (Shapes, Events or Text) as the mode buttons do: leaves
   *  any fine-tune view, resets the tool, label and started stretch, and opens the panel and
   *  timeline filter of that mode. */
  openMode: (mode: WorkspaceMode) => void;

  /** The workspace the current editor state belongs to. Entering a different
   *  workspace resets the active label, tool and mode (see enterWorkspace). */
  editorWorkspaceId: string | null;
  enterWorkspace: (workspaceId: string) => void;

  /** Which view occupies the editor's center area: normal annotating, or the
   *  manager-only fine-tune panel (reached from the Mode switch). */

  sidebarTab: SidebarTab;
  setSidebarTab: (tab: SidebarTab) => void;
  sidebarCollapsed: boolean;
  setSidebarCollapsed: (v: boolean) => void;
  /** The Track panel, beside the left toolbar in Shapes mode. */
  trackingOpen: boolean;
  setTrackingOpen: (v: boolean) => void;
  /** The Object detection panel, in the same place: opening one closes the other. */
  detectionOpen: boolean;
  setDetectionOpen: (v: boolean) => void;
  /** TotalSegmentator's panel (CT scans only). */
  segmentOpen: boolean;
  setSegmentOpen: (v: boolean) => void;

  activeLabelId: string | null;
  activeLabelName: string;
  activeLabelColor: string;
  setActiveLabel: (id: string | null, name: string, color: string) => void;

  sessionSeconds: number;
  setSessionSeconds: (s: number | ((prev: number) => number)) => void;
  timerPaused: boolean;
  setTimerPaused: (v: boolean) => void;

  eventRangeStart: number | null;
  setEventRangeStart: (f: number | null) => void;
  /** Counts presses of Mark end in Text mode; the text bar reacts to each new
   *  count. */
  textRangeEndAsked: number;
  askTextRangeEnd: () => void;
  /** A text label clicked in the Labels tab, which the text bar notes as its
   *  number would (n counts the clicks, so the same label clicked twice is two
   *  requests). */
  textNoteAsked: { labelId: string; n: number };
  askTextNote: (labelId: string) => void;
  /** Counts the times the frame number field gave the keyboard back (Enter or
   *  Escape) in Text mode; the text bar focuses its box on each new count. */
  textBoxAsked: number;
  askTextBox: () => void;

  isSelectingIssueRegion: boolean;
  setIsSelectingIssueRegion: (v: boolean) => void;
  issueRegionStart: { x: number; y: number } | null;
  setIssueRegionStart: (v: { x: number; y: number } | null) => void;
  pendingIssueRegion: { x: number; y: number; width: number; height: number } | null;
  setPendingIssueRegion: (
    v: { x: number; y: number; width: number; height: number } | null,
  ) => void;
  showIssueDialog: boolean;
  setShowIssueDialog: (v: boolean) => void;

  /** Which labels the frame timeline shows; shared by the player bar + header mode selector. */
  timelineFilterMode: 'all' | 'shapes' | 'events' | 'text' | 'custom';
  setTimelineFilterMode: (m: 'all' | 'shapes' | 'events' | 'text' | 'custom') => void;
  timelineCustomLabels: Set<string>;
  setTimelineCustomLabels: (v: Set<string> | ((prev: Set<string>) => Set<string>)) => void;

  /** The previous drawing tool and label, for the W key, which switches
   *  between Select and the last drawing tool. */
  previousTool: ToolId | null;
  previousLabelId: string | null;
  previousLabelName: string;
  previousLabelColor: string;

  /** Annotation ID queued for video propagation (set from context menu). */
  propagateAnnotationId: string | null;
  setPropagateAnnotationId: (id: string | null) => void;

  /** On a sample at a reduced frame rate: whether Track and Propagate let SAM2
   *  look at every frame of the video rather than only the sample's frames
   *  (FramesChoice). */
  everyFrame: boolean;
  setEveryFrame: (on: boolean) => void;

  /** The shape whose Text field (Details, in the Objects tab) should receive
   *  focus, set by "Add text" in the canvas menu. Cleared once the field has
   *  focus. */
  shapeTextFor: string | null;
  setShapeTextFor: (id: string | null) => void;

  /** Preview polygons from propagation (shown as ghost overlays before accept). */
  propagationPreview: { frameIndex: number; polygon: number[][]; color: string }[];
  setPropagationPreview: (v: { frameIndex: number; polygon: number[][]; color: string }[]) => void;

  /** Frame range [start, end] the user is about to propagate, drawn as a preview
   *  band on the timeline while configuring. Null when not configuring. */
  propagationPreviewRange: [number, number] | null;
  setPropagationPreviewRange: (v: [number, number] | null) => void;

  /** Review state for the latest propagation: frames (frontier, end] are propagated
   *  but not yet reviewed (shown hatched on the timeline). `frontier` advances as the
   *  user steps forward, so the hatch shrinks behind them. Null when none active. */
  propagationReview: { start: number; end: number; frontier: number } | null;
  setPropagationReview: (v: { start: number; end: number; frontier: number } | null) => void;

  /** Frame the user dragged the propagation END to on the timeline while configuring.
   *  The panel reads this to update the forward count. Null when not dragging the end. */
  propagationDragEnd: number | null;
  setPropagationDragEnd: (v: number | null) => void;
  /** Escape was pressed while a propagation was being set up: the panel
   *  closes the setup and clears this. */
  propagationSetupCancel: boolean;
  setPropagationSetupCancel: (v: boolean) => void;

  // ── Redraw part of an outline (Shift+click on a dot, or Redraw part on the shape bar) ──
  /** Redraw part was pressed on the shape bar: the next click on a dot of an
   *  outline starts the redraw, as Shift+click does. */
  redrawArmed: boolean;
  setRedrawArmed: (v: boolean) => void;
  /** A part of an outline is being redrawn (set by the canvas). */
  redrawing: boolean;
  setRedrawing: (v: boolean) => void;

  // ── "Delete across frames" tool ──
  /** Whether the bulk delete-by-label-and-range panel is open. */
  deleteRangeActive: boolean;
  setDeleteRangeActive: (v: boolean) => void;
  /** The [from, to] band shown on the timeline while the delete tool is open.
   *  To may be before From; the timeline's draggable line is at To. */
  deleteRangePreview: [number, number] | null;
  setDeleteRangePreview: (v: [number, number] | null) => void;
  /** Frame the user dragged the delete range END to on the timeline. */
  deleteRangeDragEnd: number | null;
  setDeleteRangeDragEnd: (v: number | null) => void;

  // ── Track panel ──
  /** The [from, to] band of a Track run being set up, shown on the timeline
   *  while the Track panel is open and no run of the user's is going. */
  trackRangePreview: [number, number] | null;
  setTrackRangePreview: (v: [number, number] | null) => void;
  /** Frame the user dragged the Track band's end to on the timeline. */
  trackRangeDragEnd: number | null;
  setTrackRangeDragEnd: (v: number | null) => void;

  /** Fine-tuned model used per label (labelId → {id, name}), seeded from the
   *  workspace's saved pairings by useFinetuneSync. The AI segment tool uses the
   *  model paired with the active label; labels without an entry use the base
   *  SAM2 model, so a model fine-tuned for one label is never applied to another. */
  finetuneModelByLabel: Record<string, { id: string; name: string }>;
  /** The size of plain SAM2 for a label on it with a size of its own (set by useFinetuneSync).
   *  Other labels on plain SAM2 use the workspace's size. */
  baseSizeByLabel: Record<string, BaseSize>;

  /** The current user's propagation, if one is in progress. This differs from
   *  the machine-wide figures from /stats, which describe whatever job the
   *  server is running, whoever started it. It is kept here so the status bar
   *  can show the user their own queue position. */
  myPropagation: MyPropagation | null;
  setMyPropagation: (v: MyPropagation | null) => void;
  /** Whether the user's Propagate is in progress (capturing, starting or
   *  running). Leaving the editor stops it, so the page asks for confirmation
   *  first. */
  propagationRunning: boolean;
  setPropagationRunning: (v: boolean) => void;

  /** The current user's click-to-segment (AI Segment): whether it is
   *  computing, and how the last one went. It sits beside myPropagation so that
   *  both of the user's AI operations are reported in the same place, the top
   *  bar. */
  myAiSegment: {
    state: 'warming' | 'computing' | 'done';
    device?: string;
    ms?: number;
    cached?: boolean;
    score?: number;
    points?: number;
  } | null;
  setMyAiSegment: (
    v: {
      state: 'warming' | 'computing' | 'done';
      device?: string;
      ms?: number;
      cached?: boolean;
      score?: number;
      points?: number;
    } | null,
  ) => void;

  /** Frames with an unresolved issue, for the timeline's markers. Kept separate
   *  from `issueRegions` because an issue only needs a frame; drawing a box
   *  around the problem is optional. */
  openIssueFrames: number[];
  setOpenIssueFrames: (v: number[]) => void;

  /** Saved issue regions from reviews, synced from query data. */
  issueRegions: {
    id: string;
    frameNumber: number;
    x: number;
    y: number;
    width: number;
    height: number;
    resolved: boolean;
    text: string;
  }[];
  setIssueRegions: (
    v: {
      id: string;
      frameNumber: number;
      x: number;
      y: number;
      width: number;
      height: number;
      resolved: boolean;
      text: string;
    }[],
  ) => void;

  /** ID of the issue selected by a click on the canvas; ReviewPanel expands it. */
  selectedIssueId: string | null;
  setSelectedIssueId: (id: string | null) => void;

  /** When true, pressing a label's key to tag a frame in Events mode moves on
   *  to the next frame. */
  autoAdvanceOnTag: boolean;
  setAutoAdvanceOnTag: (v: boolean) => void;

  /** Annotator user-ids whose layers are hidden (reviewer multi-rater view). */
  hiddenAnnotatorIds: Set<string>;
  toggleAnnotatorVisibility: (userId: string) => void;
  clearHiddenAnnotators: () => void;
  setHiddenAnnotators: (userIds: Iterable<string>) => void;
  /** When reviewing a sample whose final set is built: whether the annotators'
   *  own work is shown beside it. Off by default, so only the final set is
   *  seen; the editor page applies this to hiddenAnnotatorIds. */
  finalShowsRaters: boolean;
  setFinalShowsRaters: (on: boolean) => void;
  /** Reset the state that belongs to one sample: the Select tool, the main
   *  view, an event range in progress, a propagation's preview and review, and
   *  which annotators' shapes are hidden. What stays with the user from sample
   *  to sample (the label, the mode, the panels) is kept. */
  resetForSample: () => void;
}

export const useEditorUIStore = create<EditorUIState>((set, get) => ({
  activeTool: 'select',
  setActiveTool: (tool) => {
    // While every shape is locked (the user's Track run of every label is
    // running), tools that create or change shapes are refused with a notice.
    // A run of some labels refuses only the shapes of those labels.
    if (SHAPE_CHANGING_TOOLS.has(tool) && refusedAsShapesLocked()) return;
    // A drawing in progress belongs to the tool that made it, so switching
    // tools discards it. Otherwise the rectangle tool would start its box at
    // the abandoned polygon's first vertex, and the old vertices would
    // reappear back in the polygon tool. A polygon being extended goes back as
    // it was (clearDrawingPoints). Selecting the same tool again (when a label
    // is picked for it) keeps the drawing.
    if (tool !== get().activeTool) {
      const ann = useAnnotationStore.getState();
      if (ann.drawingPoints.length > 0 || ann.extendSource) ann.clearDrawingPoints();
      if (ann.isShiftDrawing) ann.setIsShiftDrawing(false);
      if (get().redrawArmed) set({ redrawArmed: false });
    }
    set((state) => {
      // Save previous drawing tool + label when switching away
      if (LABELLED_TOOLS.has(state.activeTool) && !LABELLED_TOOLS.has(tool)) {
        return {
          activeTool: tool,
          previousTool: state.activeTool,
          previousLabelId: state.activeLabelId,
          previousLabelName: state.activeLabelName,
          previousLabelColor: state.activeLabelColor,
        };
      }
      return { activeTool: tool };
    });
  },

  workspaceMode: 'standard',
  openMode: (mode) => {
    const s = get();
    s.setWorkspaceMode(mode);
    s.setActiveTool('select');
    s.setActiveLabel(null, 'Unlabeled', '#ef4444');
    s.setEventRangeStart(null);
    // Each mode opens the panel you work from: Events and Text are driven by picking a label
    // with its key, Shapes by the list of objects on the frame.
    s.setSidebarTab(mode === 'standard' ? 'objects' : 'labels');
    s.setTimelineFilterMode(mode === 'events' ? 'events' : mode === 'text' ? 'text' : 'shapes');
  },
  setWorkspaceMode: (mode) => {
    set({ workspaceMode: mode, eventRangeStart: null });
    // Switching mode changes what is on screen. A selection that does not
    // belong to the new mode would be invisible but still respond to Delete or
    // Backspace. The same goes for the hover: canvas hit-testing only sets it,
    // nothing clears it when a shape disappears from under the cursor, and R
    // deletes whatever is hovered. So the hover is always cleared, and the
    // selection is cleared when it does not belong to the new mode.
    const ann = useAnnotationStore.getState();
    const selected = ann.annotations.find((a) => a.id === ann.selectedAnnotationId);
    if (selected && !belongsToMode(selected.type, mode)) {
      ann.setSelectedAnnotationId(null);
    }
    ann.setHoveredAnnotationId(null);
    ann.setHoveredVertex(null);
  },

  // The workspace the editor state currently belongs to. The active label, the
  // tool and label remembered for W, the Shapes or Events mode and the
  // timeline filter only make sense inside one workspace: labels belong to a
  // workspace (a label id from another workspace makes the server reject the
  // whole save with a 400), and a mode kept in a workspace without labels for
  // that mode shows a fully annotated sample as blank. The stores outlive the
  // editor page, so this is where that state is reset.
  editorWorkspaceId: null,
  enterWorkspace: (workspaceId) => {
    if (get().editorWorkspaceId === workspaceId) return;
    set({
      editorWorkspaceId: workspaceId,
      // Set directly, not through setActiveTool('select'): that setter saves
      // the current drawing tool as previousTool, and the W key would then
      // bring it back with the previous workspace's label.
      activeTool: 'select',
      activeLabelId: null,
      activeLabelName: 'Unlabeled',
      activeLabelColor: '#ef4444',
      previousTool: null,
      previousLabelId: null,
      previousLabelName: 'Unlabeled',
      previousLabelColor: '#ef4444',
      eventRangeStart: null,
      timelineFilterMode: 'shapes',
    });
    get().setWorkspaceMode('standard');
  },

  sidebarTab: 'objects',
  setSidebarTab: (tab) => set({ sidebarTab: tab }),
  sidebarCollapsed: false,
  setSidebarCollapsed: (v) => set({ sidebarCollapsed: v }),
  // The Track, Object detection and TotalSegmentator panels take the same
  // space beside the video, so only one is open at a time.
  trackingOpen: false,
  setTrackingOpen: (v) =>
    set(
      v
        ? { trackingOpen: true, detectionOpen: false, segmentOpen: false }
        : { trackingOpen: false },
    ),
  detectionOpen: false,
  setDetectionOpen: (v) =>
    set(
      v
        ? { detectionOpen: true, trackingOpen: false, segmentOpen: false }
        : { detectionOpen: false },
    ),
  segmentOpen: false,
  setSegmentOpen: (v) =>
    set(
      v ? { segmentOpen: true, trackingOpen: false, detectionOpen: false } : { segmentOpen: false },
    ),

  activeLabelId: null,
  activeLabelName: 'Unlabeled',
  activeLabelColor: '#ef4444',
  setActiveLabel: (id, name, color) =>
    set({ activeLabelId: id, activeLabelName: name, activeLabelColor: color }),

  sessionSeconds: 0,
  setSessionSeconds: (s) =>
    set((state) => ({
      sessionSeconds: typeof s === 'function' ? s(state.sessionSeconds) : s,
    })),
  timerPaused: false,
  setTimerPaused: (v) => set({ timerPaused: v }),

  eventRangeStart: null,
  setEventRangeStart: (f) => set({ eventRangeStart: f }),
  textRangeEndAsked: 0,
  askTextRangeEnd: () => set((s) => ({ textRangeEndAsked: s.textRangeEndAsked + 1 })),
  textNoteAsked: { labelId: '', n: 0 },
  askTextNote: (labelId) => set((s) => ({ textNoteAsked: { labelId, n: s.textNoteAsked.n + 1 } })),
  textBoxAsked: 0,
  askTextBox: () => set((s) => ({ textBoxAsked: s.textBoxAsked + 1 })),

  isSelectingIssueRegion: false,
  setIsSelectingIssueRegion: (v) => set({ isSelectingIssueRegion: v }),
  issueRegionStart: null,
  setIssueRegionStart: (v) => set({ issueRegionStart: v }),
  pendingIssueRegion: null,
  setPendingIssueRegion: (v) => set({ pendingIssueRegion: v }),
  showIssueDialog: false,
  setShowIssueDialog: (v) => set({ showIssueDialog: v }),

  timelineFilterMode: 'shapes',
  setTimelineFilterMode: (m) => set({ timelineFilterMode: m }),
  timelineCustomLabels: new Set<string>(),
  setTimelineCustomLabels: (v) =>
    set((state) => ({
      timelineCustomLabels: typeof v === 'function' ? v(state.timelineCustomLabels) : v,
    })),

  propagateAnnotationId: null,
  setPropagateAnnotationId: (id) => set({ propagateAnnotationId: id }),
  everyFrame: false,
  setEveryFrame: (on) => set({ everyFrame: on }),
  shapeTextFor: null,
  setShapeTextFor: (id) => set({ shapeTextFor: id }),

  propagationPreview: [],
  setPropagationPreview: (v) => set({ propagationPreview: v }),

  propagationPreviewRange: null,
  setPropagationPreviewRange: (v) => set({ propagationPreviewRange: v }),

  propagationReview: null,
  setPropagationReview: (v) => set({ propagationReview: v }),

  propagationDragEnd: null,
  setPropagationDragEnd: (v) => set({ propagationDragEnd: v }),
  propagationSetupCancel: false,
  setPropagationSetupCancel: (v) => set({ propagationSetupCancel: v }),

  redrawArmed: false,
  setRedrawArmed: (v) => set({ redrawArmed: v }),
  redrawing: false,
  setRedrawing: (v) => set({ redrawing: v }),

  deleteRangeActive: false,
  setDeleteRangeActive: (v) => set({ deleteRangeActive: v }),
  deleteRangePreview: null,
  setDeleteRangePreview: (v) => set({ deleteRangePreview: v }),
  deleteRangeDragEnd: null,
  setDeleteRangeDragEnd: (v) => set({ deleteRangeDragEnd: v }),

  trackRangePreview: null,
  setTrackRangePreview: (v) => set({ trackRangePreview: v }),
  trackRangeDragEnd: null,
  setTrackRangeDragEnd: (v) => set({ trackRangeDragEnd: v }),

  finetuneModelByLabel: {},
  baseSizeByLabel: {},

  myPropagation: null,
  setMyPropagation: (v) => set({ myPropagation: v }),
  propagationRunning: false,
  setPropagationRunning: (v) => set({ propagationRunning: v }),
  myAiSegment: null,
  setMyAiSegment: (v) => set({ myAiSegment: v }),
  openIssueFrames: [],
  setOpenIssueFrames: (v) => set({ openIssueFrames: v }),
  issueRegions: [],
  setIssueRegions: (v) => set({ issueRegions: v }),

  selectedIssueId: null,
  setSelectedIssueId: (id) => set({ selectedIssueId: id }),

  autoAdvanceOnTag: true,
  setAutoAdvanceOnTag: (v) => set({ autoAdvanceOnTag: v }),

  previousTool: null,
  previousLabelId: null,
  previousLabelName: 'Unlabeled',
  previousLabelColor: '#ef4444',

  hiddenAnnotatorIds: new Set<string>(),
  toggleAnnotatorVisibility: (userId) =>
    set((state) => {
      const next = new Set(state.hiddenAnnotatorIds);
      if (next.has(userId)) next.delete(userId);
      else next.add(userId);
      return { hiddenAnnotatorIds: next };
    }),
  clearHiddenAnnotators: () => set({ hiddenAnnotatorIds: new Set<string>() }),
  setHiddenAnnotators: (userIds) => set({ hiddenAnnotatorIds: new Set(userIds) }),
  finalShowsRaters: false,
  setFinalShowsRaters: (on) => set({ finalShowsRaters: on }),
  resetForSample: () => {
    // Through setActiveTool, which saves the drawing tool and label so that W
    // can switch back to them.
    get().setActiveTool('select');
    set({
      eventRangeStart: null,
      propagateAnnotationId: null,
      propagationPreview: [],
      propagationPreviewRange: null,
      propagationReview: null,
      hiddenAnnotatorIds: new Set<string>(),
      finalShowsRaters: false,
      redrawArmed: false,
    });
  },
}));
