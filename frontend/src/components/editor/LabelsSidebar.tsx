import { useState, useRef, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Check, SlidersHorizontal } from 'lucide-react';
import { fetchLabels } from '../../api/labels';
import { aiBaseModelNow } from '../../api/ai';
import { tunedModelName } from '@/lib/finetuneSize';
import { useReorderLabels, moveLabel } from '../../hooks/useReorderLabels';
import { useAnnotationStore, usePlaybackStore, useEditorUIStore } from '../../stores/editor';
import { useAuthStore } from '../../stores/authStore';
import { useToastStore } from '../../stores/toastStore';
import { isOwnAnnotation, isOthersAnnotation } from '@/lib/annotationOwnership';
import { eventRangeRefusal } from '@/lib/saveLimits';
import { insideRangeNotice, ownRangeOnFrame } from '../../stores/editor/annotationStore';
import { textLabelsInKeyOrder } from '@/lib/textLabels';
import { annotationsCovering } from '@/lib/annotationIndex';
import { eventWords } from '@/lib/eventWords';
import { useIsScan } from '@/stores/editor/scanStore';
import { taggedText } from '@/lib/frameNaming';
import { newId } from '@/lib/newId';
import LabelLock from './LabelLock';
import { useLabelLocked } from '../../hooks/editor/useLabelLocked';

interface LabelsSidebarProps {
  workspaceId: string;
}

export default function LabelsSidebar({ workspaceId }: LabelsSidebarProps) {
  // Events on a video, slice marks on a CT scan.
  const isScan = useIsScan();
  const words = eventWords(isScan);
  const activeLabelId = useEditorUIStore((s) => s.activeLabelId);
  const setActiveLabel = useEditorUIStore((s) => s.setActiveLabel);
  const labelLocked = useLabelLocked();
  const workspaceMode = useEditorUIStore((s) => s.workspaceMode);
  const activeTool = useEditorUIStore((s) => s.activeTool);
  const finetuneModelByLabel = useEditorUIStore((s) => s.finetuneModelByLabel);
  const baseSizeByLabel = useEditorUIStore((s) => s.baseSizeByLabel);
  const tunedName = (labelId: string) =>
    tunedModelName(labelId, finetuneModelByLabel, baseSizeByLabel, aiBaseModelNow());
  const autoAdvanceOnTag = useEditorUIStore((s) => s.autoAdvanceOnTag);
  const autoAdvanceWords = `Go to the next ${isScan ? 'slice' : 'frame'} after ${
    isScan ? 'marking' : 'tagging'
  }`;
  const autoAdvanceTitle = `${autoAdvanceWords}: ${autoAdvanceOnTag ? 'on' : 'off'}`;
  const setAutoAdvanceOnTag = useEditorUIStore((s) => s.setAutoAdvanceOnTag);
  const eventRangeStart = useEditorUIStore((s) => s.eventRangeStart);
  const setEventRangeStart = useEditorUIStore((s) => s.setEventRangeStart);
  const currentFrame = usePlaybackStore((s) => s.currentFrame);
  const annotations = useAnnotationStore((s) => s.annotations);
  const addAnnotation = useAnnotationStore((s) => s.addAnnotation);
  const currentUserId = useAuthStore((s) => s.user?.id);
  const toast = useToastStore((s) => s.add);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const dragOverId = useRef<string | null>(null);

  const { data: labels = [] } = useQuery({
    queryKey: ['labels', workspaceId],
    queryFn: () => fetchLabels(workspaceId),
    enabled: !!workspaceId,
  });

  const reorderMut = useReorderLabels(workspaceId);

  // Each mode lists only its own labels: shape labels in Shapes mode, event
  // labels in Events mode. An event label listed in Shapes mode could become the
  // active label there, yet nothing it produced would be visible in that mode.
  // In Text mode the labels follow the order of the text bar's keys, with Free
  // text as 1.
  const filteredLabels =
    workspaceMode === 'text'
      ? textLabelsInKeyOrder(labels)
      : labels.filter((l) =>
          workspaceMode === 'events' ? l.label_type === 'event' : l.label_type === 'shape',
        );

  // The labels the user has on this frame: tags in Events mode, texts in Text mode.
  const kind = workspaceMode === 'text' ? 'text' : 'tag';
  const taggedLabelIds = useMemo(() => {
    const ids = new Set<string>();
    for (const ann of annotationsCovering(annotations, currentFrame, (a) => a.type === kind)) {
      // Only show own (or unowned) tags as "tagged" for toggle purposes
      if (isOthersAnnotation(ann, currentUserId)) continue;
      if (ann.frameStart != null && ann.frameEnd != null) {
        if (currentFrame >= ann.frameStart && currentFrame <= ann.frameEnd) ids.add(ann.labelId);
      } else if (ann.frameNumber === currentFrame) {
        ids.add(ann.labelId);
      }
    }
    return ids;
  }, [annotations, currentFrame, currentUserId, kind]);

  const isTaggedOnFrame = (labelId: string) => taggedLabelIds.has(labelId);

  const addTag = (label: (typeof labels)[0]) => {
    // Toggle tag: if already tagged on this frame, remove; otherwise add
    // First check for single-frame tags (exact frameNumber match)
    const singleFrameTag = annotations.find(
      (ann) =>
        ann.type === 'tag' &&
        ann.labelId === label.id &&
        ann.frameNumber === currentFrame &&
        (ann.frameStart == null || ann.frameEnd == null) &&
        isOwnAnnotation(ann, currentUserId),
    );
    if (singleFrameTag) {
      useAnnotationStore.getState().removeAnnotation(singleFrameTag.id);
      return;
    }
    // If the current frame is inside one of the user's ranges for this label, do
    // not add a tag.
    const insideRange = annotations.some(
      (ann) =>
        ann.type === 'tag' &&
        ann.labelId === label.id &&
        ann.frameStart != null &&
        ann.frameEnd != null &&
        currentFrame >= ann.frameStart &&
        currentFrame <= ann.frameEnd &&
        isOwnAnnotation(ann, currentUserId),
    );
    if (insideRange) {
      // The frame is already tagged by a range, and one key press must not cut
      // the range in two. Tell the user why nothing happened.
      const range = ownRangeOnFrame(annotations, label.id, currentFrame, currentUserId);
      if (range) toast('warning', insideRangeNotice(label.name, range));
      return;
    }
    addAnnotation({
      id: newId(),
      labelId: label.id,
      labelName: label.name,
      labelColor: label.color,
      frameNumber: currentFrame,
      type: 'tag',
      geometry: [],
      source: 'manual',
      visible: true,
    });
  };

  return (
    <div className="h-full flex flex-col">
      {/* Events and Text mode instruction */}
      {workspaceMode !== 'standard' && (
        <div className="px-3 py-2 bg-slate-200 dark:bg-gray-900 border-b border-slate-300 dark:border-slate-600">
          <div className="text-xs font-semibold text-slate-800 dark:text-slate-100">
            {workspaceMode === 'text' ? 'Text keys' : isScan ? 'Marking keys' : 'Tagging keys'}
          </div>
          <div className="text-[0.625rem] text-slate-700 dark:text-slate-300 mb-1.5">
            Press{' '}
            <kbd className="px-1 py-0.5 bg-slate-300 dark:bg-slate-600 rounded font-mono text-slate-900 dark:text-white">
              1-9
            </kbd>{' '}
            to{' '}
            {workspaceMode === 'text'
              ? `note labels on ${isScan ? 'slices' : 'frames'}`
              : isScan
                ? 'mark slices'
                : 'tag frames'}
          </div>
          {/* Auto-advance toggle. Not in Text mode, where a label is noted
              with the box ready for its text, and Tab goes on. */}
          {workspaceMode !== 'text' && (
            <div className="flex items-center justify-between">
              <span className="text-[0.625rem] text-slate-700 dark:text-slate-300">
                {autoAdvanceWords}
              </span>
              <button
                onClick={() => setAutoAdvanceOnTag(!autoAdvanceOnTag)}
                className={`relative w-9 h-5 rounded-full transition-colors flex-shrink-0 ${
                  autoAdvanceOnTag ? 'bg-slate-600' : 'bg-gray-300 dark:bg-gray-600'
                }`}
                title={autoAdvanceTitle}
                aria-label={autoAdvanceTitle}
              >
                <span
                  className={`absolute top-0.5 w-4 h-4 bg-white rounded-full shadow transition-transform duration-200 ${
                    autoAdvanceOnTag ? 'left-[1.125rem]' : 'left-0.5'
                  }`}
                />
              </button>
            </div>
          )}
        </div>
      )}

      {/* Header: the list's title and a hint about reordering */}
      <div className="px-3 py-2 bg-gray-50 dark:bg-gray-900 border-b border-[#f0f0f0] dark:border-slate-700">
        <div className="flex items-center justify-between">
          <div className="text-xs font-medium text-gray-700 dark:text-gray-200">
            {workspaceMode === 'events'
              ? words.labels
              : workspaceMode === 'text'
                ? 'Text Labels'
                : 'Shape Labels'}
          </div>
        </div>
        <div className="text-[0.625rem] text-gray-500 dark:text-gray-400 mt-0.5">
          {workspaceMode === 'events'
            ? `Drag to reorder. Sets which 1–9 key ${isScan ? 'marks' : 'tags'} each label`
            : workspaceMode === 'text'
              ? 'Drag to reorder. Sets which 2–9 key notes each label: 1 is Free text'
              : 'Drag to reorder. Sets the order labels appear in the picker (after choosing a tool)'}
        </div>
      </div>

      {/* Labels list */}
      <div className="flex-1 overflow-y-auto">
        {filteredLabels.length === 0 ? (
          <div className="p-4 text-center text-sm text-gray-500 dark:text-gray-400">
            No labels defined.
            <br />
            <span className="text-xs">Create labels in workspace settings.</span>
          </div>
        ) : (
          filteredLabels.map((label, idx) => {
            const tagged = isTaggedOnFrame(label.id);
            // Text mode's keys go from 1 to 9: there is no 0 there.
            const shortcutKey =
              workspaceMode === 'text'
                ? idx < 9
                  ? idx + 1
                  : null
                : idx < 10
                  ? (idx + 1) % 10
                  : null;
            const isSelected = activeLabelId === label.id && workspaceMode === 'standard';
            const isDragging = draggingId === label.id;

            return (
              <div
                key={label.id}
                draggable={!label.free_text}
                onDragStart={(e) => {
                  setDraggingId(label.id);
                  // Firefox won't start a drag unless dataTransfer is set.
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('text/plain', label.id);
                }}
                onDragEnd={() => {
                  if (draggingId && dragOverId.current) {
                    const reordered = moveLabel(
                      labels.map((l) => l.id),
                      draggingId,
                      dragOverId.current,
                    );
                    if (reordered) reorderMut.mutate(reordered);
                  }
                  setDraggingId(null);
                  dragOverId.current = null;
                }}
                onDragOver={(e) => {
                  // Free text always stays first, so it is not a drop target (a
                  // drop on it would change its place in the workspace's order,
                  // on the Labels page and in exports). The row passed over last
                  // is also forgotten, otherwise the drop would go there.
                  if (label.free_text) {
                    dragOverId.current = null;
                    return;
                  }
                  e.preventDefault();
                  dragOverId.current = label.id;
                }}
                onClick={() => {
                  if (workspaceMode === 'events') {
                    setActiveLabel(label.id, label.name, label.color);
                    // If a range start is set, finish the range: one tag per
                    // stretch of frames not yet tagged (one per frame on a
                    // sample of separate keyframes).
                    if (workspaceMode === 'events' && eventRangeStart !== null) {
                      const frameStart = Math.min(eventRangeStart, currentFrame);
                      const frameEnd = Math.max(eventRangeStart, currentFrame);
                      const n = useAnnotationStore
                        .getState()
                        .addEventRange(
                          { id: label.id, name: label.name, color: label.color },
                          frameStart,
                          frameEnd,
                          usePlaybackStore.getState().keyframes,
                          usePlaybackStore.getState().clips,
                        );
                      setEventRangeStart(null);
                      if (n < 0) {
                        toast('error', eventRangeRefusal());
                      } else {
                        toast('success', taggedText(n, frameStart, frameEnd));
                      }
                    } else {
                      addTag(label);
                    }
                  } else if (workspaceMode === 'text') {
                    // As its number: the text bar notes it, or ends a stretch with it.
                    useEditorUIStore.getState().askTextNote(label.id);
                  } else {
                    setActiveLabel(label.id, label.name, label.color);
                  }
                }}
                className={`px-3 py-2 cursor-pointer flex items-center gap-2 transition-all border-l-[3px] border-b border-b-[#f0f0f0] dark:border-b-slate-800 ${
                  isDragging
                    ? 'opacity-50 bg-slate-100 dark:bg-slate-700 border-l-slate-400'
                    : isSelected
                      ? 'bg-[#e2e8f0] dark:bg-slate-600 border-l-slate-500 shadow-sm'
                      : tagged
                        ? 'bg-slate-100 dark:bg-slate-700 border-l-slate-500'
                        : 'border-l-transparent hover:bg-gray-50 dark:hover:bg-gray-700'
                }`}
              >
                {/* Drag handle */}
                <span className="text-gray-300 dark:text-gray-500 cursor-grab active:cursor-grabbing shrink-0">
                  ⋮⋮
                </span>

                {/* Number: in Events and Text mode, the key that tags or notes this
                    label (shown as a keycap); in Standard mode, only the label's
                    position in the picker (muted, no keycap). */}
                {shortcutKey !== null &&
                  (workspaceMode !== 'standard' ? (
                    <span className="flex items-center justify-center rounded font-mono font-bold shrink-0 w-6 h-6 bg-slate-300 dark:bg-slate-600 border-2 border-slate-400 dark:border-slate-500 text-slate-800 dark:text-slate-100 text-sm">
                      {shortcutKey}
                    </span>
                  ) : (
                    <span
                      className="shrink-0 w-4 text-right font-mono text-[0.625rem] text-gray-400 dark:text-gray-500"
                      title="Order this label appears in the picker"
                    >
                      {shortcutKey}.
                    </span>
                  ))}

                {/* Color indicator */}
                <div
                  className="w-3 h-5 rounded-sm shrink-0"
                  style={{ backgroundColor: label.color }}
                />

                {/* Name */}
                <span className="text-sm text-gray-800 dark:text-gray-100 flex-1 truncate">
                  {label.name}
                </span>

                {/* Fine-tuned model indicator, shown while AI Segment is the active
                    tool, so it is clear which labels segment with another model than
                    base SAM2 (one trained or uploaded, or SurgiSAM2). */}
                {activeTool === 'ai_tools' && tunedName(label.id) && (
                  <span
                    className="shrink-0 inline-flex items-center gap-0.5 rounded bg-brand-50 dark:bg-brand-900 text-brand-700 dark:text-brand-200 px-1 py-0.5 text-[0.5625rem] font-semibold"
                    title={`AI Segment uses the fine-tuned model “${tunedName(label.id)}” for this label (instead of base SAM2)`}
                  >
                    <SlidersHorizontal size={9} /> tuned
                  </span>
                )}

                {/* A label whose shapes the user's Track run locks. */}
                {workspaceMode === 'standard' && labelLocked(label.id) && <LabelLock />}

                {/* Status */}
                {tagged && (
                  <Check size={14} className="text-slate-600 dark:text-slate-300 shrink-0" />
                )}
                {isSelected && (
                  <span className="text-[0.625rem] text-slate-600 dark:text-slate-300 font-medium shrink-0">
                    Active
                  </span>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
