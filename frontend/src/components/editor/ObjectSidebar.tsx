import { useFrameNaming } from '../../lib/frameNaming';
import { useMemo, useEffect, useId, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Trash2, Eye, EyeOff } from 'lucide-react';
import {
  useAnnotationStore,
  usePlaybackStore,
  useViewportStore,
  useEditorUIStore,
} from '../../stores/editor';
import { useAuthStore } from '../../stores/authStore';
import { getAnnotators } from '../../api/agreement';
import { fetchLabels } from '../../api/labels';
import { useAdjudications } from '../../hooks/editor/useAdjudications';
import AdjudicationControls from './AdjudicationControls';
import ShapeTextField from './ShapeTextField';
import { isOthersAnnotation } from '@/lib/annotationOwnership';
import { belongsToMode } from '@/lib/editorMode';
import { annotatorColor, authorOrder, FINAL_COLOR } from '@/lib/annotatorColor';
import { withAlpha } from '../../lib/labelColor';
import { parseWholeNumber } from '../../lib/wholeNumber';
import { keptToClipOf } from '@/lib/sampleClips';
import { tagSpan } from '../../stores/editor/annotationStore';
import type { EditorAnnotation } from '../../stores/editor/types';
import { annotationById, annotationsCovering } from '@/lib/annotationIndex';
import { inLabelOrder, objectCount } from '@/lib/annotationObjects';
import { eventWords } from '@/lib/eventWords';
import { useIsScan } from '@/stores/editor/scanStore';
import { initials } from '@/lib/initials';

interface ObjectSidebarProps {
  workspaceId?: string;
  sampleId?: string;
}

/**
 * A group, instance or frame field. It stores only a whole number, `min` (0
 * unless given) or more, or no value when emptied. Anything else typed stays in the field, marked invalid
 * with a line saying what the field accepts, and the field goes back to the
 * stored value when it loses focus. It is a text field rather than
 * type="number", because a number input reports a half-typed "-" as empty, which
 * would clear the value while the user types.
 */
function WholeNumberField({
  id,
  value,
  placeholder,
  readOnly,
  onCommit,
  widthClass,
  min = 0,
}: {
  id: string;
  value: number | null | undefined;
  placeholder: string;
  readOnly: boolean;
  onCommit: (value: number | null) => void;
  widthClass: string;
  min?: number;
}) {
  const stored = value == null ? '' : String(value);
  const [text, setText] = useState(stored);
  const [invalid, setInvalid] = useState(false);
  // A change from elsewhere (undo, the Current button) shows here.
  const [storedSeen, setStoredSeen] = useState(stored);
  if (storedSeen !== stored) {
    setStoredSeen(stored);
    setText(stored);
    setInvalid(false);
  }
  const errorId = `${id}-error`;
  return (
    <>
      <input
        id={id}
        type="text"
        inputMode="numeric"
        value={text}
        placeholder={placeholder}
        readOnly={readOnly}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? errorId : undefined}
        onChange={(e) => {
          if (readOnly) return;
          setText(e.target.value);
          const whole = parseWholeNumber(e.target.value);
          const parsed = whole != null && whole < min ? undefined : whole;
          setInvalid(parsed === undefined);
          if (parsed !== undefined && parsed !== (value ?? null)) onCommit(parsed);
        }}
        onBlur={() => {
          setText(stored);
          setInvalid(false);
        }}
        className={`${widthClass} px-2 py-0.5 rounded border text-xs text-gray-800 dark:text-gray-100 ${
          invalid ? 'border-red-500' : 'border-gray-300 dark:border-slate-600'
        } ${
          readOnly ? 'bg-gray-100 cursor-not-allowed dark:bg-gray-900' : 'bg-white dark:bg-gray-950'
        }`}
      />
      {invalid && (
        <span id={errorId} role="alert" className="text-[0.625rem] text-red-600 dark:text-red-400">
          Whole number, {min} or more
        </span>
      )}
    </>
  );
}

/** Whether a text or an event covers the frame. */
function inSpan(a: EditorAnnotation, frame: number): boolean {
  const [first, last] = tagSpan(a);
  return first <= frame && frame <= last;
}

export default function ObjectSidebar({ workspaceId, sampleId }: ObjectSidebarProps) {
  // Events on a video, slice marks on a CT scan.
  const words = eventWords(useIsScan());
  const naming = useFrameNaming();
  const annotations = useAnnotationStore((s) => s.annotations);
  const currentUserId = useAuthStore((s) => s.user?.id);
  const currentFrame = usePlaybackStore((s) => s.currentFrame);
  const selectedAnnotationId = useAnnotationStore((s) => s.selectedAnnotationId);
  const setSelectedAnnotationId = useAnnotationStore((s) => s.setSelectedAnnotationId);
  const updateAnnotation = useAnnotationStore((s) => s.updateAnnotation);
  const setAnnotationVisibility = useAnnotationStore((s) => s.setAnnotationVisibility);
  const removeAnnotation = useAnnotationStore((s) => s.removeAnnotation);
  const colorBy = useViewportStore((s) => s.colorBy);
  const workspaceMode = useEditorUIStore((s) => s.workspaceMode);
  const hiddenAnnotatorIds = useEditorUIStore((s) => s.hiddenAnnotatorIds);
  const toggleAnnotatorVisibility = useEditorUIStore((s) => s.toggleAnnotatorVisibility);
  const id = useId();

  // Clear the selected object (and its detail panel) whenever the frame changes,
  // because a selection made on another frame does not apply to this one. When
  // the tab opens, a selection on the frame shown stays: an event picked from
  // its badge on the picture, or an object picked before switching tabs.
  const frameSeen = useRef<number | null>(null);
  useEffect(() => {
    if (frameSeen.current === currentFrame) return;
    const opening = frameSeen.current === null;
    frameSeen.current = currentFrame;
    if (opening) {
      const store = useAnnotationStore.getState();
      const chosen = annotationById(store.annotations, store.selectedAnnotationId);
      if (chosen && inSpan(chosen, currentFrame)) return;
    }
    setSelectedAnnotationId(null);
  }, [currentFrame, setSelectedAnnotationId]);

  // Whether the page shows other people's annotations. While nobody is signed
  // in (a session that ended), every shape would count as someone else's, so
  // the answer is no until the viewer is known again.
  const hasOtherUsers = useMemo(
    () => !!currentUserId && annotations.some((a) => isOthersAnnotation(a, currentUserId)),
    [annotations, currentUserId],
  );

  // Fetch annotator names only when we see other users' annotations
  const { data: annotators } = useQuery({
    queryKey: ['agreement-annotators', sampleId],
    queryFn: () => getAnnotators(sampleId!),
    enabled: !!sampleId && hasOtherUsers,
    staleTime: 60_000,
  });

  // The workspace's labels, used to mark a shape whose label was deleted while
  // the page was open (the save refuses such a shape until it is deleted).
  // Shapes are marked only once the labels have loaded, so nothing looks
  // deleted while they load.
  const { data: workspaceLabels } = useQuery({
    queryKey: ['labels', workspaceId],
    queryFn: () => fetchLabels(workspaceId!),
    enabled: !!workspaceId,
  });
  const labelGone = (labelId: string) =>
    !!workspaceLabels && !!labelId && !workspaceLabels.some((l) => l.id === labelId);

  const byAnnotator = colorBy === 'annotator';
  const hasFinal = useMemo(() => annotations.some((a) => a.isFinal), [annotations]);
  const authors = useMemo(
    () => authorOrder(annotations, currentUserId),
    [annotations, currentUserId],
  );

  const annotatorMap = useMemo(() => {
    const m = new Map<string, string>();
    if (annotators) {
      for (const a of annotators) m.set(a.id, a.full_name);
    }
    return m;
  }, [annotators]);

  // Verdicts (review decisions) on this sample. The server returns them only to
  // reviewers and managers, so an annotator gets nothing back and sees no controls.
  const adjudication = useAdjudications(sampleId, hasOtherUsers);

  // The labels' order, as on the timeline.
  const labelRank = useMemo(
    () => new Map((workspaceLabels ?? []).map((l, i) => [l.id, i])),
    [workspaceLabels],
  );

  // Only the annotations of the current mode: shapes in Shapes mode, events in
  // Events mode. The canvas applies the same rule, so the list and the canvas
  // always agree about what is on this frame. Listed in the labels' order,
  // then by object, the same on every frame.
  const frameAnnotations = useMemo(
    () =>
      inLabelOrder(
        annotationsCovering(
          annotations,
          currentFrame,
          (a) =>
            (a.type === 'text'
              ? inSpan(a, currentFrame)
              : a.type === 'tag'
                ? // An event covering a stretch is listed on each of its frames,
                  // as its badge on the picture is.
                  a.frameNumber === currentFrame || inSpan(a, currentFrame)
                : a.frameNumber === currentFrame) &&
            belongsToMode(a.type, workspaceMode) &&
            !(a.createdById && !a.isFinal && hiddenAnnotatorIds.has(a.createdById)),
        ),
        labelRank,
      ),
    [annotations, currentFrame, hiddenAnnotatorIds, workspaceMode, labelRank],
  );

  const typeLabel: Record<string, string> = {
    polygon: 'Polygon',
    bounding_box: 'Rectangle',
    point: 'Point',
    tag: words.label,
    polyline: 'Polyline',
    mask: 'Mask',
  };

  const selectedAnn = annotationById(annotations, selectedAnnotationId);
  // Sets a tag's first or last frame, kept inside the tag's clip on a sample of clips.
  const setSpanEnd = (end: 'frameStart' | 'frameEnd', frame: number | null) => {
    if (!selectedAnn) return;
    const clips = usePlaybackStore.getState().clips;
    const kept =
      clips && frame != null ? keptToClipOf(clips, selectedAnn.frameNumber, frame) : frame;
    // The tag stays on its first frame, as the server stores it: the exports
    // place it on the picture of that frame, and the event keys go there.
    const first = end === 'frameStart' ? kept : selectedAnn.frameStart;
    const last = end === 'frameEnd' ? kept : selectedAnn.frameEnd;
    const onFrame =
      first == null ? {} : { frameNumber: last == null ? first : Math.min(first, last) };
    updateAnnotation(selectedAnn.id, { [end]: kept, ...onFrame });
  };
  const selectedIsReadOnly = selectedAnn != null && isOthersAnnotation(selectedAnn, currentUserId);

  return (
    <div className="h-full flex flex-col">
      {/* Objects header */}
      <div className="px-3 py-2 bg-gray-50 border-b border-[#f0f0f0] dark:bg-gray-900 dark:border-slate-700">
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium text-gray-700 dark:text-gray-200">
            {workspaceMode === 'events'
              ? words.mode
              : workspaceMode === 'text'
                ? 'Text'
                : 'Objects'}{' '}
            on {naming.word} {naming.show(currentFrame)}
          </span>
          <span
            data-testid="frame-object-count"
            className="text-xs text-gray-500 bg-gray-200 px-1.5 py-0.5 rounded dark:text-gray-200 dark:bg-gray-700"
          >
            {workspaceMode === 'standard'
              ? objectCount(frameAnnotations, currentUserId)
              : frameAnnotations.length}
          </span>
        </div>
        <div className="text-[0.625rem] text-gray-500 mt-0.5 dark:text-gray-400">
          Color: <span className="capitalize font-medium">{colorBy}</span>
        </div>
      </div>

      {/* Annotator layers: shown when the sample has several people's work */}
      {hasOtherUsers && annotators && annotators.length > 0 && (
        <div className="px-3 py-2 border-b border-[#f0f0f0] bg-amber-50/40 dark:border-slate-700 dark:bg-amber-950/20">
          <div className="text-[0.625rem] font-medium text-gray-600 uppercase tracking-wide mb-1 dark:text-gray-400">
            Annotator layers
          </div>
          <div className="space-y-0.5">
            {annotators.map((a) => {
              const isMe = a.id === currentUserId;
              const hidden = hiddenAnnotatorIds.has(a.id);
              return (
                <button
                  key={a.id}
                  onClick={() => toggleAnnotatorVisibility(a.id)}
                  className={`w-full flex items-center gap-2 px-1.5 py-1 rounded text-xs transition-colors ${
                    hidden
                      ? 'text-gray-400 hover:bg-gray-100 dark:text-gray-500 dark:hover:bg-gray-700'
                      : 'text-gray-700 hover:bg-amber-100/60 dark:text-gray-200 dark:hover:bg-amber-900/30'
                  }`}
                  title={hidden ? 'Show this annotator’s layer' : 'Hide this annotator’s layer'}
                >
                  {hidden ? (
                    <EyeOff size={12} className="shrink-0" />
                  ) : (
                    <Eye size={12} className="shrink-0" />
                  )}
                  <span
                    className={`w-4 h-4 rounded-full text-[0.5rem] font-bold text-white flex items-center justify-center shrink-0 ${
                      byAnnotator ? '' : isMe ? 'bg-brand-600' : 'bg-amber-400'
                    }`}
                    // When shapes are coloured by annotator, these dots are the legend.
                    style={
                      byAnnotator
                        ? { backgroundColor: annotatorColor({ createdById: a.id }, authors) }
                        : undefined
                    }
                  >
                    {initials(a.full_name)}
                  </span>
                  <span className="truncate">
                    {a.full_name}
                    {isMe ? ' (you)' : ''}
                  </span>
                </button>
              );
            })}
            {byAnnotator && hasFinal && (
              <div className="flex items-center gap-2 px-1.5 py-1 text-xs text-gray-700 dark:text-gray-200">
                <span
                  className="w-4 h-4 rounded-full shrink-0 ml-[1.25rem]"
                  style={{ backgroundColor: FINAL_COLOR }}
                />
                <span className="truncate">Final set</span>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Objects list */}
      <div className="flex-1 overflow-y-auto">
        {frameAnnotations.length === 0 ? (
          <div className="p-4 text-center text-sm text-gray-500 dark:text-gray-400">
            No{' '}
            {workspaceMode === 'events'
              ? words.many
              : workspaceMode === 'text'
                ? 'text'
                : 'objects'}{' '}
            on this {naming.word}
          </div>
        ) : (
          <div>
            {frameAnnotations.map((ann, idx) => {
              const isSelected = selectedAnnotationId === ann.id;
              // Final-set annotations are shown as final, whoever owns the final set.
              const isFinal = !!ann.isFinal;
              const isOther = hasOtherUsers && !isFinal && isOthersAnnotation(ann, currentUserId);
              const isMine = hasOtherUsers && !isFinal && ann.createdById === currentUserId;
              const ownerName = isOther
                ? (annotatorMap.get(ann.createdById!) ?? 'Other')
                : undefined;
              return (
                <div
                  key={ann.id}
                  onClick={() => setSelectedAnnotationId(ann.id)}
                  // Hovering a row makes its shape the hovered shape, as hovering
                  // it on the video does, so R deletes it with one key press
                  // instead of the bin button.
                  onMouseEnter={() => {
                    const store = useAnnotationStore.getState();
                    store.setHoveredVertex(null);
                    store.setHoveredAnnotationId(ann.id);
                  }}
                  onMouseLeave={() => {
                    const store = useAnnotationStore.getState();
                    if (store.hoveredAnnotationId === ann.id) store.setHoveredAnnotationId(null);
                  }}
                  className={`px-2 py-1 cursor-pointer flex items-center gap-2 group transition-all border-l-[3px] border-b border-b-black/5 dark:border-b-white/5 ${
                    isSelected
                      ? 'border-l-slate-500 shadow-md'
                      : isOther
                        ? 'border-l-amber-400/60 hover:border-l-amber-400'
                        : 'border-l-transparent hover:border-l-gray-300 dark:hover:border-l-gray-500'
                  }`}
                  style={{
                    backgroundColor: withAlpha(ann.labelColor, isSelected ? '35' : '15'),
                  }}
                >
                  {/* Color bar */}
                  <div
                    className="w-2 h-5 rounded-sm shrink-0"
                    style={{ backgroundColor: ann.labelColor }}
                  />

                  {/* Info: two lines at most. The author goes on the title line and
                      the verdict on the meta line, because separate rows would
                      make four lines per object on a sample with several
                      annotators, and a few objects would fill the panel. */}
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-medium text-gray-700 dark:text-gray-300">
                        #{idx + 1}
                      </span>
                      <span className="text-sm text-gray-800 truncate dark:text-gray-100">
                        {ann.labelName || 'Unknown'}
                      </span>
                      {labelGone(ann.labelId) && (
                        <span
                          className="shrink-0 text-[0.625rem] px-1 rounded bg-red-50 text-red-700 border border-red-200 font-medium dark:bg-red-950 dark:text-red-300 dark:border-red-800"
                          title="This label was deleted from the workspace. Delete this shape before saving, or ask a manager to add the label again."
                        >
                          Label deleted
                        </span>
                      )}
                      {isOther && (
                        <span
                          className="ml-auto shrink-0 inline-flex items-center gap-1 text-[0.625rem] pl-0.5 pr-1 rounded bg-amber-50 text-amber-700 border border-amber-200 dark:bg-amber-950 dark:text-amber-300 dark:border-amber-800"
                          title={ownerName}
                        >
                          <span className="w-4 h-4 rounded-full bg-amber-400 text-[0.4375rem] font-bold text-white flex items-center justify-center shrink-0">
                            {initials(ownerName!)}
                          </span>
                          <span className="truncate max-w-[4.5rem]">{ownerName}</span>
                        </span>
                      )}
                      {isMine && (
                        <span className="ml-auto shrink-0 text-[0.625rem] text-brand-600 font-medium dark:text-brand-200">
                          {ann.adjudicatesId ? 'Correction' : 'You'}
                        </span>
                      )}
                      {isFinal && (
                        <span
                          className="ml-auto shrink-0 text-[0.625rem] px-1 rounded bg-purple-50 text-purple-700 border border-purple-200 font-medium dark:bg-purple-950 dark:text-purple-300 dark:border-purple-800"
                          title="Part of the final set"
                        >
                          Final
                        </span>
                      )}
                    </div>
                    {ann.text && (
                      <div
                        className="text-xs text-gray-600 truncate dark:text-gray-300"
                        title={ann.text}
                      >
                        {ann.text}
                      </div>
                    )}
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-[0.625rem] text-gray-500 truncate dark:text-gray-400">
                        {typeLabel[ann.type] || ann.type}
                        {ann.groupId != null && ` · G${ann.groupId}`}
                        {ann.instanceId != null && ` · I${ann.instanceId}`}
                      </span>
                      {isOther && (
                        <AdjudicationControls
                          verdict={adjudication.verdictFor(ann.id)}
                          corrected={adjudication.isCorrected(ann.id)}
                          disabled={adjudication.busy}
                          onWithdraw={adjudication.withdraw}
                        />
                      )}
                    </div>
                  </div>

                  {/* Actions */}
                  <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 shrink-0">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setAnnotationVisibility(ann.id, !ann.visible);
                      }}
                      className="p-1 rounded hover:bg-gray-100/50 text-gray-400 hover:text-gray-600 dark:hover:bg-white/10 dark:hover:text-gray-100"
                      title={ann.visible ? 'Hide' : 'Show'}
                      aria-label={ann.visible ? 'Hide' : 'Show'}
                    >
                      {ann.visible ? <Eye size={14} /> : <EyeOff size={14} />}
                    </button>
                    {/* Only the user's own annotations can be deleted. A final-set
                        annotation made by someone else has no delete button: its
                        badge says Final rather than whose it is, but it is still
                        not the user's to delete. */}
                    {!isOthersAnnotation(ann, currentUserId) && (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          removeAnnotation(ann.id);
                        }}
                        className="p-1 rounded hover:bg-red-100/50 text-gray-400 hover:text-red-500 dark:hover:bg-red-500/20 dark:hover:text-red-400"
                        title="Delete"
                        aria-label="Delete"
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Selected object details */}
      {selectedAnn && (
        <div className="border-t border-[#f0f0f0] p-3 bg-gray-50 dark:border-slate-700 dark:bg-gray-900">
          <h4 className="text-xs font-medium text-gray-700 mb-2 dark:text-gray-200">Details</h4>
          <div className="space-y-2 text-xs">
            {/* Label */}
            <div className="flex items-center gap-2">
              <span className="text-gray-500 w-14 dark:text-gray-400">Label:</span>
              <div
                className="flex items-center gap-1 px-2 py-0.5 rounded text-gray-800 bg-white border border-gray-300 dark:text-gray-100 dark:bg-gray-950 dark:border-slate-600"
                style={{
                  borderLeftColor: selectedAnn.labelColor || '#888',
                  borderLeftWidth: '3px',
                }}
              >
                <span>{selectedAnn.labelName || 'Unknown'}</span>
              </div>
              {labelGone(selectedAnn.labelId) && (
                <span className="text-[0.625rem] text-red-700 dark:text-red-400">
                  Deleted from the workspace
                </span>
              )}
            </div>

            {/* Group */}
            <div className="flex items-center gap-2">
              <label htmlFor={`${id}-group`} className="text-gray-500 w-14 dark:text-gray-400">
                Group:
              </label>
              <WholeNumberField
                key={selectedAnn.id}
                id={`${id}-group`}
                value={selectedAnn.groupId}
                placeholder="-"
                readOnly={selectedIsReadOnly}
                onCommit={(val) => updateAnnotation(selectedAnn.id, { groupId: val })}
                widthClass="w-16"
              />
            </div>

            {/* Instance */}
            <div className="flex items-center gap-2">
              <label htmlFor={`${id}-instance`} className="text-gray-500 w-14 dark:text-gray-400">
                Instance:
              </label>
              <WholeNumberField
                key={selectedAnn.id}
                id={`${id}-instance`}
                value={selectedAnn.instanceId}
                placeholder="-"
                readOnly={selectedIsReadOnly}
                onCommit={(val) => updateAnnotation(selectedAnn.id, { instanceId: val })}
                widthClass="w-16"
              />
            </div>

            {/* Words on the shape, such as "left hand", on every frame of it */}
            {selectedAnn.type !== 'tag' && selectedAnn.type !== 'text' && (
              <div>
                <div className="flex items-center gap-2">
                  <label htmlFor={`${id}-text`} className="text-gray-500 w-14 dark:text-gray-400">
                    Text:
                  </label>
                  <ShapeTextField
                    key={selectedAnn.id}
                    id={`${id}-text`}
                    shape={selectedAnn}
                    readOnly={selectedIsReadOnly}
                  />
                </div>
                {!selectedIsReadOnly && (
                  <p className="text-[0.625rem] text-gray-400 ml-16 mt-0.5 dark:text-gray-500">
                    On every {naming.word} of this object.
                  </p>
                )}
              </div>
            )}

            {/* Frame range for events, as numbered on screen (slices from 1) */}
            {(workspaceMode !== 'standard' || selectedAnn.type === 'tag') && (
              <>
                <div className="border-t border-gray-200 my-2 pt-2 dark:border-slate-700">
                  <span className="text-xs font-medium text-gray-600 dark:text-gray-300">
                    {naming.Word} Range
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <label htmlFor={`${id}-start`} className="text-gray-500 w-14 dark:text-gray-400">
                    Start:
                  </label>
                  <WholeNumberField
                    key={selectedAnn.id}
                    id={`${id}-start`}
                    value={
                      selectedAnn.frameStart == null ? null : naming.show(selectedAnn.frameStart)
                    }
                    placeholder={String(naming.show(0))}
                    min={naming.show(0)}
                    readOnly={selectedIsReadOnly}
                    onCommit={(val) =>
                      setSpanEnd('frameStart', val == null ? null : naming.read(val))
                    }
                    widthClass="w-20"
                  />
                  {!selectedIsReadOnly && (
                    <button
                      onClick={() => setSpanEnd('frameStart', currentFrame)}
                      className="px-1.5 py-0.5 text-[0.625rem] bg-gray-100 hover:bg-gray-200 rounded text-gray-600 dark:bg-gray-700 dark:hover:bg-gray-600 dark:text-gray-200"
                    >
                      Current
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <label htmlFor={`${id}-end`} className="text-gray-500 w-14 dark:text-gray-400">
                    End:
                  </label>
                  <WholeNumberField
                    key={selectedAnn.id}
                    id={`${id}-end`}
                    value={selectedAnn.frameEnd == null ? null : naming.show(selectedAnn.frameEnd)}
                    placeholder="-"
                    min={naming.show(0)}
                    readOnly={selectedIsReadOnly}
                    onCommit={(val) =>
                      setSpanEnd('frameEnd', val == null ? null : naming.read(val))
                    }
                    widthClass="w-20"
                  />
                  {!selectedIsReadOnly && (
                    <button
                      onClick={() => setSpanEnd('frameEnd', currentFrame)}
                      className="px-1.5 py-0.5 text-[0.625rem] bg-gray-100 hover:bg-gray-200 rounded text-gray-600 dark:bg-gray-700 dark:hover:bg-gray-600 dark:text-gray-200"
                    >
                      Current
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
