import { useRef, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import {
  MousePointer2,
  Pentagon,
  Square,
  Circle,
  MessageSquare,
  Wand2,
  Group,
  Scissors,
  ZoomIn,
  ZoomOut,
  Maximize2,
  Flag,
  FlagOff,
  SlidersHorizontal,
  Trash2,
  Clapperboard,
  Waypoints,
  ScanSearch,
  Brush,
  Eraser,
  Sparkles,
} from 'lucide-react';
import {
  useEditorUIStore,
  useViewportStore,
  usePlaybackStore,
  useAnnotationStore,
  type ToolId,
} from '../../stores/editor';
import { useToastStore } from '../../stores/toastStore';
import { useAuthStore } from '../../stores/authStore';
import { fetchLabels } from '../../api/labels';
import { aiBaseModelNow } from '../../api/ai';
import { tunedModelName } from '@/lib/finetuneSize';
import { refusedAsReadOnly } from '../../hooks/editor/readOnlyNotice';
import LabelLock from './LabelLock';
import { useLabelLocked } from '../../hooks/editor/useLabelLocked';
import { toolBelongsToMode } from '@/lib/editorMode';
import { SHAPE_CHANGING_TOOLS, SHAPE_DRAWING_TOOLS } from '@/lib/tools';
import { eventRangeRefusal } from '@/lib/saveLimits';
import { isRunActive } from '../../api/tracking';
import { useTrackingStore } from '../../stores/editor/trackingStore';
import { useIsScan } from '../../stores/editor/scanStore';
import { taggedText, useFrameNaming } from '../../lib/frameNaming';
import { brushLabelPicked } from '../../hooks/editor/scanCorrectAction';

/** Toolbar buttons that do something other than pick a tool. */
type ActionButtonId = 'create_clips' | 'track' | 'detect' | 'segment';
const ACTION_BUTTON_IDS: ReadonlySet<string> = new Set<ActionButtonId>([
  'create_clips',
  'track',
  'detect',
  'segment',
]);

function isToolId(id: ToolId | ActionButtonId): id is ToolId {
  return !ACTION_BUTTON_IDS.has(id);
}

interface ToolDef {
  id: ToolId | ActionButtonId | 'sep';
  icon?: typeof MousePointer2;
  label?: string;
  shortcut?: string;
}

const STANDARD_TOOLS: ToolDef[] = [
  { id: 'select', icon: MousePointer2, label: 'Select', shortcut: 'Esc' },
  { id: 'sep' },
  { id: 'polygon', icon: Pentagon, label: 'Polygon', shortcut: '1' },
  { id: 'rectangle', icon: Square, label: 'Rectangle', shortcut: '2' },
  { id: 'ai_tools', icon: Wand2, label: 'AI Segment (SAM2)', shortcut: '3' },
  { id: 'point', icon: Circle, label: 'Point', shortcut: '4' },
  { id: 'sep' },
  { id: 'track', icon: Waypoints, label: 'Track' },
  { id: 'detect', icon: ScanSearch, label: 'Detect' },
  { id: 'sep' },
  { id: 'issue', icon: MessageSquare, label: 'Issue', shortcut: 'N' },
  { id: 'group', icon: Group, label: 'Group', shortcut: 'G' },
  { id: 'slice', icon: Scissors, label: 'Slice', shortcut: 'Alt+J' },
];

const EVENTS_TOOLS: ToolDef[] = [
  { id: 'select', icon: MousePointer2, label: 'Select', shortcut: 'Esc' },
  { id: 'sep' },
  { id: 'mark_start', icon: Flag, label: 'Mark Range Start', shortcut: '[' },
  { id: 'mark_end', icon: FlagOff, label: 'Mark Range End', shortcut: ']' },
  { id: 'create_clips', icon: Clapperboard, label: 'Create clips' },
  { id: 'sep' },
  { id: 'issue', icon: MessageSquare, label: 'Issue', shortcut: 'N' },
];

const TEXT_TOOLS: ToolDef[] = [
  { id: 'select', icon: MousePointer2, label: 'Select', shortcut: 'Esc' },
  { id: 'sep' },
  { id: 'mark_start', icon: Flag, label: 'Mark Range Start', shortcut: '[' },
  { id: 'mark_end', icon: FlagOff, label: 'Mark Range End', shortcut: ']' },
  { id: 'sep' },
  { id: 'issue', icon: MessageSquare, label: 'Issue', shortcut: 'N' },
];

interface EditorToolbarProps {
  workspaceId?: string;
  showLabelPopover: ToolId | null;
  setShowLabelPopover: (v: ToolId | null) => void;
  /** Passed only for users who may add a sample, on a sample that has tagged
   *  stretches to make a new sample from. */
  onCreateClips?: () => void;
  /** True while the user's detection run is in progress on this sample. */
  detecting?: boolean;
}

export default function EditorToolbar({
  workspaceId,
  showLabelPopover,
  setShowLabelPopover,
  onCreateClips,
  detecting = false,
}: EditorToolbarProps) {
  // Portals render outside the page that the "Your session has ended" panel
  // hides and makes inert, and this popover is drawn above everything, so it
  // is shown only while the user is signed in.
  const signedIn = useAuthStore((s) => s.status === 'authenticated');
  const activeTool = useEditorUIStore((s) => s.activeTool);
  const shapesLocked = useAnnotationStore((s) => s.shapesLocked);
  // A Track run of every label locks every shape; a run of some labels locks
  // only theirs, and the tools stay usable for the other labels.
  const allShapesLocked = useAnnotationStore((s) => !!s.shapesLocked && s.lockedLabelIds === null);
  const labelLocked = useLabelLocked();
  const setActiveTool = useEditorUIStore((s) => s.setActiveTool);
  const workspaceMode = useEditorUIStore((s) => s.workspaceMode);
  const finetuneModelByLabel = useEditorUIStore((s) => s.finetuneModelByLabel);
  const baseSizeByLabel = useEditorUIStore((s) => s.baseSizeByLabel);
  const tunedName = (labelId: string) =>
    tunedModelName(labelId, finetuneModelByLabel, baseSizeByLabel, aiBaseModelNow());
  const trackingOpen = useEditorUIStore((s) => s.trackingOpen);
  const setTrackingOpen = useEditorUIStore((s) => s.setTrackingOpen);
  const trackingRunning = useTrackingStore((s) => s.runs.some(isRunActive));
  const detectionOpen = useEditorUIStore((s) => s.detectionOpen);
  const setDetectionOpen = useEditorUIStore((s) => s.setDetectionOpen);
  const segmentOpen = useEditorUIStore((s) => s.segmentOpen);
  const setSegmentOpen = useEditorUIStore((s) => s.setSegmentOpen);
  // On a CT scan, TotalSegmentator is offered next to Track and Detect.
  const isScan = useIsScan();
  const naming = useFrameNaming();
  const deleteRangeActive = useEditorUIStore((s) => s.deleteRangeActive);
  const setDeleteRangeActive = useEditorUIStore((s) => s.setDeleteRangeActive);
  const setSidebarCollapsed = useEditorUIStore((s) => s.setSidebarCollapsed);
  const zoom = useViewportStore((s) => s.zoom);
  const setZoom = useViewportStore((s) => s.setZoom);
  const setStagePosition = useViewportStore((s) => s.setStagePosition);
  const eventRangeStart = useEditorUIStore((s) => s.eventRangeStart);
  const setActiveLabel = useEditorUIStore((s) => s.setActiveLabel);
  const setEventRangeStart = useEditorUIStore((s) => s.setEventRangeStart);
  const currentFrame = usePlaybackStore((s) => s.currentFrame);

  // Fetch labels for the popover
  const { data: labels = [] } = useQuery({
    queryKey: ['labels', workspaceId],
    queryFn: () => fetchLabels(workspaceId!),
    enabled: !!workspaceId,
  });

  const modeTools =
    workspaceMode === 'events'
      ? EVENTS_TOOLS
      : workspaceMode === 'text'
        ? TEXT_TOOLS
        : STANDARD_TOOLS;
  const tools = modeTools
    .filter((tool) => tool.id !== 'create_clips' || onCreateClips)
    // On a CT scan, TotalSegmentator comes right after Detect.
    .flatMap((tool): ToolDef[] =>
      !isScan
        ? [tool]
        : // On a CT scan, Paint and Erase (on any of the three views) take the
          // places of Rectangle and Point, with their keys.
          tool.id === 'rectangle'
          ? [{ id: 'paint', icon: Brush, label: 'Paint (any view)', shortcut: '2' }]
          : tool.id === 'point'
            ? [{ id: 'erase', icon: Eraser, label: 'Erase (any view)', shortcut: '4' }]
            : tool.id === 'detect'
              ? [tool, { id: 'segment', icon: Sparkles, label: 'TotalSegmentator' }]
              : tool.id === 'create_clips'
                ? [{ ...tool, label: 'Sample from slice marks' }]
                : // On a scan, "slice" means the picture itself, so the tool
                  // that cuts a shape is named "Cut shape".
                  tool.id === 'slice'
                  ? [{ ...tool, label: 'Cut shape' }]
                  : [tool],
    );

  // Filter labels by type: the tag tool and mark_end take event labels; all other
  // drawing tools take shape labels.
  const isEventTool = showLabelPopover === 'tag' || showLabelPopover === 'mark_end';
  const popoverLabels = labels.filter((l) =>
    isEventTool ? l.label_type === 'event' : l.label_type === 'shape',
  );

  const completeRange = (labelId: string, labelName: string, labelColor: string) => {
    if (eventRangeStart === null) return;
    // Refused while read-only, with the range kept armed (see readOnlyNotice).
    if (refusedAsReadOnly()) return;
    const frameStart = Math.min(eventRangeStart, currentFrame);
    const frameEnd = Math.max(eventRangeStart, currentFrame);
    const n = useAnnotationStore
      .getState()
      .addEventRange(
        { id: labelId, name: labelName, color: labelColor },
        frameStart,
        frameEnd,
        usePlaybackStore.getState().keyframes,
        usePlaybackStore.getState().clips,
      );
    setEventRangeStart(null);
    if (n < 0) {
      useToastStore.getState().add('error', eventRangeRefusal());
    } else {
      useToastStore.getState().add('success', taggedText(n, frameStart, frameEnd));
    }
  };

  const handleActionClick = (buttonId: ActionButtonId) => {
    setShowLabelPopover(null);
    if (buttonId === 'create_clips') onCreateClips?.();
    else if (buttonId === 'track') setTrackingOpen(!trackingOpen);
    else if (buttonId === 'detect') setDetectionOpen(!detectionOpen);
    else setSegmentOpen(!segmentOpen);
  };

  const handleToolClick = (toolId: ToolId | ActionButtonId) => {
    if (!isToolId(toolId)) {
      handleActionClick(toolId);
      return;
    }
    // A tool whose output is hidden in this mode is refused, as its number key is.
    if (!toolBelongsToMode(toolId, workspaceMode)) return;
    // Handle event range tools
    if (toolId === 'mark_start') {
      setEventRangeStart(currentFrame);
      return;
    }
    if (toolId === 'mark_end' && workspaceMode === 'text') {
      useEditorUIStore.getState().askTextRangeEnd();
      return;
    }
    if (toolId === 'mark_end') {
      if (eventRangeStart === null) return;
      // Always ask which label the range is for: the flow is start, end, then
      // pick the label. Reusing the active label would skip the picker and
      // could tag the range with the wrong label.
      setShowLabelPopover(showLabelPopover === 'mark_end' ? null : 'mark_end');
      return;
    }

    // For drawing tools in standard mode, show label popover
    if (SHAPE_DRAWING_TOOLS.has(toolId) && workspaceMode === 'standard') {
      setShowLabelPopover(showLabelPopover === toolId ? null : toolId);
    } else {
      setActiveTool(toolId);
      setShowLabelPopover(null);
    }
  };

  // Track the button element that triggers the popover for positioning
  const popoverAnchorRef = useRef<HTMLButtonElement | null>(null);
  const [popoverPos, setPopoverPos] = useState<{ left: number; top: number } | null>(null);

  // Update popover position when anchor changes
  useEffect(() => {
    if (!showLabelPopover || !popoverAnchorRef.current) {
      setPopoverPos(null);
      return;
    }
    // The toolbar scrolls on a short window: its button is brought back into
    // view first, so the list opens beside it, not over the timeline.
    popoverAnchorRef.current.scrollIntoView?.({ block: 'nearest' });
    const rect = popoverAnchorRef.current.getBoundingClientRect();
    setPopoverPos({ left: rect.right + 4, top: rect.top });
  }, [showLabelPopover]);

  return (
    // Scrolls when the window is too short for every button (for example at
    // 1280x720 or 1366x768), so the zoom buttons and the zoom % stay
    // reachable: the editor's main row clips what overflows.
    <div
      data-testid="editor-toolbar"
      className="w-12 bg-slate-200 dark:bg-slate-800 border-r border-slate-300 dark:border-slate-600 flex flex-col items-center py-2 gap-0.5 flex-shrink-0 relative overflow-y-auto overflow-x-hidden"
    >
      {tools.map((tool, idx) => {
        const id = tool.id;
        if (id === 'sep') {
          return (
            <hr
              key={`sep-${idx}`}
              className="w-8 border-t border-slate-400 dark:border-slate-500 my-1"
            />
          );
        }

        const Icon = tool.icon!;
        // Track and Detect open a panel rather than becoming the active tool.
        const panelOpen =
          tool.id === 'track'
            ? trackingOpen
            : tool.id === 'detect'
              ? detectionOpen
              : tool.id === 'segment'
                ? segmentOpen
                : undefined;
        const isActive = panelOpen ?? activeTool === tool.id;
        // A button that picks a tool or opens a panel says whether it is on;
        // the range flags and Create clips act once and are not toggles.
        const pickable = isToolId(id) && id !== 'mark_start' && id !== 'mark_end';
        // Tools that change shapes are disabled while the user's Track run of
        // every label is in progress. Detect writes shapes too.
        const lockedHere =
          allShapesLocked && (id === 'detect' || (isToolId(id) && SHAPE_CHANGING_TOOLS.has(id)));
        const toolTitle = lockedHere
          ? `${tool.label}: ${shapesLocked}`
          : `${tool.label}${tool.shortcut ? ` (${tool.shortcut})` : ''}`;

        return (
          <div key={tool.id}>
            <button
              ref={showLabelPopover === tool.id ? popoverAnchorRef : undefined}
              onClick={() => handleToolClick(id)}
              disabled={lockedHere}
              title={toolTitle}
              aria-label={toolTitle}
              aria-pressed={panelOpen ?? (pickable ? isActive : undefined)}
              className={`w-9 h-9 flex items-center justify-center rounded transition-all relative ${
                isActive
                  ? 'bg-[#f1f5f9] text-gray-900 dark:bg-slate-500 dark:text-white'
                  : tool.id === 'mark_start' && eventRangeStart !== null
                    ? 'bg-slate-300 dark:bg-slate-600 text-slate-700 dark:text-slate-200'
                    : 'text-gray-700 dark:text-gray-200 hover:bg-[#b8c3b9] dark:hover:bg-slate-700'
              } disabled:opacity-30 disabled:hover:bg-transparent disabled:cursor-not-allowed`}
            >
              <Icon size={20} />
              {tool.id === 'track' && trackingRunning && (
                <span
                  className="absolute top-1 right-1 w-2 h-2 rounded-full bg-emerald-500"
                  title="A tracking run is going"
                />
              )}
              {tool.id === 'detect' && detecting && (
                <span
                  className="absolute top-1 right-1 w-2 h-2 rounded-full bg-emerald-500"
                  title="A detection run is going"
                />
              )}
              {!showLabelPopover &&
                tool.shortcut &&
                tool.shortcut.length === 1 &&
                /^[0-9[\]]$/.test(tool.shortcut) && (
                  <span className="absolute -top-0.5 -right-0.5 text-[0.5625rem] font-medium text-gray-400 dark:text-inherit dark:opacity-60 leading-none">
                    {tool.shortcut}
                  </span>
                )}
            </button>
          </div>
        );
      })}

      {/* Delete-across-frames tool: opens the bulk delete panel in the sidebar */}
      <hr className="w-8 border-t border-slate-400 dark:border-slate-500 my-1" />
      <button
        onClick={() => {
          const next = !deleteRangeActive;
          setDeleteRangeActive(next);
          if (next) setSidebarCollapsed(false); // ensure the panel is visible
        }}
        title={`Delete a label across a ${isScan ? 'slice' : 'frame'} range`}
        aria-label={`Delete a label across a ${isScan ? 'slice' : 'frame'} range`}
        className={`w-9 h-9 flex items-center justify-center rounded transition-all ${
          deleteRangeActive
            ? 'bg-red-100 dark:bg-red-950 text-red-700 dark:text-red-300'
            : 'text-gray-700 dark:text-gray-200 hover:bg-[#b8c3b9] dark:hover:bg-slate-700'
        }`}
      >
        <Trash2 size={20} />
      </button>

      {/* Label popover: rendered through a portal to avoid overflow clipping */}
      {showLabelPopover &&
        popoverPos &&
        signedIn &&
        createPortal(
          <div
            className={`fixed w-44 bg-slate-200 dark:bg-slate-800 border border-slate-300 dark:border-slate-600 rounded shadow-lg py-0.5 max-h-64 overflow-y-auto`}
            style={{ left: popoverPos.left, top: popoverPos.top, zIndex: 9999 }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-2.5 py-1 text-[0.625rem] font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wide border-b border-slate-300 dark:border-slate-600">
              {tools.find((t) => t.id === showLabelPopover)?.label}
            </div>
            {popoverLabels.length === 0 ? (
              <div className="px-2.5 py-2.5 text-xs text-gray-400 dark:text-gray-500 text-center">
                No labels defined
              </div>
            ) : (
              popoverLabels.map((label, idx) => (
                <button
                  key={label.id}
                  onClick={() => {
                    setActiveLabel(label.id, label.name, label.color);
                    if (showLabelPopover === 'mark_end') {
                      completeRange(label.id, label.name, label.color);
                    } else {
                      // When a label is picked for the brush, a selected
                      // object of another label is deselected.
                      if (showLabelPopover === 'paint' || showLabelPopover === 'erase') {
                        brushLabelPicked(label.id);
                      }
                      setActiveTool(showLabelPopover);
                    }
                    setShowLabelPopover(null);
                  }}
                  className="w-full px-2.5 py-1 text-left text-xs hover:bg-slate-300/60 dark:hover:bg-slate-700 flex items-center gap-2 text-gray-700 dark:text-gray-200"
                >
                  <span className="w-3.5 text-[0.625rem] text-gray-500 dark:text-gray-400 font-mono shrink-0">
                    {idx < 9 ? idx + 1 : idx === 9 ? 0 : ''}
                  </span>
                  <span
                    className="w-2.5 h-2.5 rounded-sm shrink-0"
                    style={{ backgroundColor: label.color }}
                  />
                  <span className="truncate flex-1">{label.name}</span>
                  {/* Fine-tuned model badge: AI Segment uses another model than base
                      SAM2 for this label (one trained or uploaded, or SurgiSAM2). */}
                  {showLabelPopover === 'ai_tools' && tunedName(label.id) && (
                    <span
                      className="shrink-0 inline-flex items-center gap-0.5 rounded bg-brand-100 dark:bg-brand-800 text-brand-700 dark:text-brand-200 px-1 py-0.5 text-[0.5625rem] font-semibold"
                      title={`Uses the fine-tuned model “${tunedName(label.id)}” (not base SAM2)`}
                    >
                      <SlidersHorizontal size={9} /> tuned
                    </span>
                  )}
                  {SHAPE_CHANGING_TOOLS.has(showLabelPopover) && labelLocked(label.id) && (
                    <LabelLock />
                  )}
                </button>
              ))
            )}
          </div>,
          document.body,
        )}

      {/* Event range indicator */}
      {workspaceMode !== 'standard' && eventRangeStart !== null && (
        <div className="w-10 mx-1 my-2 p-1 bg-slate-200 dark:bg-slate-800 border border-slate-400 dark:border-slate-500 rounded text-center">
          <div className="text-[0.5rem] text-slate-600 dark:text-slate-300 font-medium">START</div>
          <div className="text-[0.625rem] text-slate-700 dark:text-slate-200 font-bold">
            {naming.show(eventRangeStart)}
          </div>
          <button
            onClick={() => setEventRangeStart(null)}
            className="text-[0.5rem] text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 underline mt-0.5"
          >
            Clear
          </button>
        </div>
      )}

      <div className="flex-1" />

      {/* Zoom controls */}
      <div className="flex flex-col items-center gap-0.5 mb-1">
        <button
          onClick={() => setZoom(Math.min(4, zoom * 1.2))}
          className="w-9 h-9 flex items-center justify-center text-gray-700 dark:text-gray-200 hover:bg-[#b8c3b9] dark:hover:bg-slate-700 rounded"
          title="Zoom In"
          aria-label="Zoom In"
          style={{ transform: 'scale(0.65)' }}
        >
          <ZoomIn size={28} />
        </button>
        <button
          onClick={() => setZoom(Math.max(0.25, zoom / 1.2))}
          className="w-9 h-9 flex items-center justify-center text-gray-700 dark:text-gray-200 hover:bg-[#b8c3b9] dark:hover:bg-slate-700 rounded"
          title="Zoom Out"
          aria-label="Zoom Out"
          style={{ transform: 'scale(0.65)' }}
        >
          <ZoomOut size={28} />
        </button>
        <button
          onClick={() => {
            setZoom(1);
            setStagePosition({ x: 0, y: 0 });
          }}
          className="w-9 h-9 flex items-center justify-center text-gray-700 dark:text-gray-200 hover:bg-[#b8c3b9] dark:hover:bg-slate-700 rounded"
          // Names the gesture that does the same thing, the way the drawing
          // tools name their key ("Polygon (1)").
          title={`Reset Zoom (double-click the ${isScan ? 'image' : 'video'})`}
          aria-label={`Reset Zoom (double-click the ${isScan ? 'image' : 'video'})`}
          style={{ transform: 'scale(0.65)' }}
        >
          <Maximize2 size={24} />
        </button>
        <span
          data-testid="zoom-level"
          className="text-[0.625rem] text-gray-600 dark:text-gray-300 mt-1"
        >
          {Math.round(zoom * 100)}%
        </span>
      </div>
    </div>
  );
}
