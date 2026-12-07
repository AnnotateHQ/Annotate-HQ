import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Trash2, X } from 'lucide-react';
import { fetchLabels } from '../../api/labels';
import { usePlaybackStore, useAnnotationStore, useEditorUIStore } from '../../stores/editor';
import { annotationMatchesRange, tagSpan } from '../../stores/editor/annotationStore';
import { useToastStore } from '../../stores/toastStore';
import { refusedAsReadOnly } from '../../hooks/editor/readOnlyNotice';
import { useAuthStore } from '../../stores/authStore';
import { isOwnAnnotation } from '../../lib/annotationOwnership';
import { annotationById } from '@/lib/annotationIndex';
import { eventWords } from '@/lib/eventWords';
import { useIsScan } from '@/stores/editor/scanStore';
import { useFrameNaming } from '@/lib/frameNaming';
import { useKeysBackAfterPick } from '../../hooks/editor/keysBackAfterPick';
import FrameRangeFields from './FrameRangeFields';

/** The first and last frame the range can reach: the sample's window within the video. */
function frameWindow(s: {
  rangeStart: number;
  rangeEnd: number | null;
  totalFrames: number;
}): [number, number] {
  return [
    s.rangeStart,
    s.rangeEnd != null ? Math.min(s.rangeEnd, s.totalFrames - 1) : s.totalFrames - 1,
  ];
}

/**
 * "Delete across frames": removes annotations between two frames, either every
 * annotation of a chosen label or one selected group (object). The range is
 * chosen as for a propagation or a Track run: From is the frame on screen, and
 * a click on the timeline sets To.
 */
export default function DeleteRangePanel({ workspaceId }: { workspaceId: string }) {
  // Events on a video, slice marks on a CT scan.
  const words = eventWords(useIsScan());
  // On a CT scan, slices are counted from 1 in the inputs and the messages.
  const naming = useFrameNaming();
  const active = useEditorUIStore((s) => s.deleteRangeActive);
  const setActive = useEditorUIStore((s) => s.setDeleteRangeActive);
  const setPreview = useEditorUIStore((s) => s.setDeleteRangePreview);
  const activeLabelId = useEditorUIStore((s) => s.activeLabelId);
  const workspaceMode = useEditorUIStore((s) => s.workspaceMode);

  const currentFrame = usePlaybackStore((s) => s.currentFrame);
  const rangeStart = usePlaybackStore((s) => s.rangeStart);
  const rangeEnd = usePlaybackStore((s) => s.rangeEnd);
  const totalFrames = usePlaybackStore((s) => s.totalFrames);
  const [winStart, winEnd] = frameWindow({ rangeStart, rangeEnd, totalFrames });

  const annotations = useAnnotationStore((s) => s.annotations);
  const toast = useToastStore((s) => s.add);

  const { data: labels = [] } = useQuery({
    queryKey: ['labels', workspaceId],
    queryFn: () => fetchLabels(workspaceId),
    enabled: !!workspaceId,
  });

  const [mode, setMode] = useState<'label' | 'group'>('label');
  const [labelId, setLabelId] = useState('');
  // Whether the list's last pick was made with the pointer (see onChange).
  const keysBack = useKeysBackAfterPick();
  // From is the frame on screen.
  const fromFrame = currentFrame;
  const [toFrame, setToFrame] = useState(0);

  // Group mode targets the currently selected object (its group across frames).
  const selectedAnnotationId = useAnnotationStore((s) => s.selectedAnnotationId);
  const selectedAnn = annotationById(annotations, selectedAnnotationId) ?? null;
  const groupId = selectedAnn?.groupId ?? null;
  const groupLabel = labels.find((l) => l.id === selectedAnn?.labelId);

  const clampFrame = (f: number) => Math.max(winStart, Math.min(winEnd, f));

  // On open, To starts on the current frame, and the label is chosen.
  const [wasActive, setWasActive] = useState(false);
  if (wasActive !== active) {
    setWasActive(active);
    if (active) {
      setToFrame(currentFrame);
      // Default to the active label if it is of this mode's kind (event, text or
      // shape), otherwise to the first label of that kind, so the list does not
      // start on a label that has nothing to delete in this mode.
      const al = activeLabelId;
      const kind =
        workspaceMode === 'events' ? 'event' : workspaceMode === 'text' ? 'text' : 'shape';
      const ofMode = labels.filter((l) => l.label_type === kind);
      setLabelId(
        al && ofMode.some((l) => l.id === al)
          ? al
          : (ofMode[0]?.id ?? (al && labels.some((l) => l.id === al) ? al : (labels[0]?.id ?? ''))),
      );
      setMode('label');
    }
  }

  const lo = Math.min(fromFrame, toFrame);
  const hi = Math.max(fromFrame, toFrame);

  // Live timeline band; cleared when the panel closes. It is given as
  // [from, to], so that the timeline knows which line is To.
  useEffect(() => {
    if (active) setPreview([fromFrame, toFrame]);
    else setPreview(null);
    return () => setPreview(null);
  }, [active, fromFrame, toFrame, setPreview]);

  // A click on the timeline, or a drag there, sets the "to" end (as for a
  // propagation). Each one is taken from the store as it happens, and cleared
  // there.
  useEffect(
    () =>
      useEditorUIStore.subscribe((s) => {
        if (!s.deleteRangeActive || s.deleteRangeDragEnd == null) return;
        const [first, last] = frameWindow(usePlaybackStore.getState());
        setToFrame(Math.max(first, Math.min(last, s.deleteRangeDragEnd)));
        s.setDeleteRangeDragEnd(null);
      }),
    [],
  );

  const selectedLabel = labels.find((l) => l.id === labelId);
  const groupReady = mode === 'group' && groupId != null && selectedAnn != null;
  // Count the way the store deletes: only the current user's own annotations.
  const currentUserId = useAuthStore((s) => s.user?.id);
  const matchCount = useMemo(() => {
    const mine = annotations.filter((a) => isOwnAnnotation(a, currentUserId));
    if (mode === 'group') {
      return groupId != null && selectedAnn
        ? mine.filter((a) => annotationMatchesRange(a, selectedAnn.labelId, lo, hi, groupId)).length
        : 0;
    }
    return labelId ? mine.filter((a) => annotationMatchesRange(a, labelId, lo, hi)).length : 0;
  }, [mode, annotations, labelId, groupId, selectedAnn, lo, hi, currentUserId]);

  // Of those, tags that extend outside the range are cut, not removed: a tag
  // that extends past both ends is split in two, and one that extends past
  // one end is shortened.
  const { cutCount, splitCount } = useMemo(() => {
    const target = mode === 'group' ? selectedAnn?.labelId : labelId;
    if (!target || (mode === 'group' && groupId == null)) return { cutCount: 0, splitCount: 0 };
    const cut = annotations.filter(
      (a) =>
        (a.type === 'tag' || a.type === 'text') &&
        isOwnAnnotation(a, currentUserId) &&
        annotationMatchesRange(a, target, lo, hi, mode === 'group' ? groupId : undefined) &&
        (tagSpan(a)[0] < lo || tagSpan(a)[1] > hi),
    );
    return {
      cutCount: cut.length,
      splitCount: cut.filter((a) => tagSpan(a)[0] < lo && tagSpan(a)[1] > hi).length,
    };
  }, [mode, annotations, labelId, groupId, selectedAnn, lo, hi, currentUserId]);
  const shortenCount = cutCount - splitCount;
  // For a text label, the range is called a "text stretch", not a "tagged range".
  const targetLabel = mode === 'group' ? selectedAnn?.labelId : labelId;
  const rangeWord =
    labels.find((l) => l.id === targetLabel)?.label_type === 'text'
      ? 'text stretch'
      : 'tagged range';

  /** What is (or will be) done, as clauses: "Delete 2 annotations", "shorten
   *  1 tagged range", "split 1 tagged range". A cut in the middle of a range
   *  splits it in two. */
  const clauses = (gone: number, verbs: [string, string, string], what: string) => {
    const n = (count: number, one: string) => `${count} ${what}${one}${count === 1 ? '' : 's'}`;
    const parts = [
      gone > 0 ? `${verbs[0]} ${n(gone, 'annotation')}` : '',
      shortenCount > 0 ? `${verbs[1]} ${n(shortenCount, rangeWord)}` : '',
      splitCount > 0 ? `${verbs[2]} ${n(splitCount, rangeWord)}` : '',
    ].filter(Boolean);
    const text = parts.join(', ');
    return text.charAt(0).toUpperCase() + text.slice(1);
  };

  // The toast text for what was done: annotations removed, ranges shortened,
  // ranges split. If more were removed than the user's own annotations
  // (matchCount), the extra ones are tracked shapes the user had not accepted
  // yet. Those are deleted on the server at once (useAcceptTracked), so undo
  // does not bring them back.
  const done = (removed: number, what: string) =>
    `${clauses(removed - cutCount, ['deleted', 'shortened', 'split'], what)} ` +
    `(${naming.words} ${naming.show(lo)}–${naming.show(hi)}) · ` +
    (removed > matchCount
      ? 'Tracked shapes there are deleted for good. Ctrl+Z brings back the rest.'
      : 'Ctrl+Z to undo');

  // The button text uses the same terms as the toast: a tag that extends
  // outside the range is shortened or split, not deleted.
  const actionText = () =>
    `${clauses(matchCount - cutCount, ['delete', 'shorten', 'split'], '')} (${naming.words} ${naming.show(lo)}–${naming.show(hi)})`;

  if (!active) return null;

  const close = () => {
    setPreview(null);
    setActive(false);
  };

  const handleDelete = () => {
    if (refusedAsReadOnly()) return;
    if (matchCount === 0) return;
    const del = useAnnotationStore.getState().deleteAnnotationsInRange;
    if (mode === 'group' && groupReady && selectedAnn) {
      const removed = del(selectedAnn.labelId, lo, hi, groupId);
      toast('success', `${groupLabel?.name ?? selectedAnn.labelName} group: ${done(removed, '')}`);
    } else if (labelId) {
      const removed = del(labelId, lo, hi);
      toast('success', done(removed, `\u201c${selectedLabel?.name ?? ''}\u201d `));
    }
  };

  return (
    <div className="border-b border-[#f0f0f0] dark:border-slate-700 bg-white dark:bg-gray-800">
      <div className="px-3 py-2 border-b border-slate-100 dark:border-slate-700 flex items-center justify-between">
        <h3 className="text-xs font-semibold text-red-700 dark:text-red-300 uppercase tracking-wide flex items-center gap-1.5">
          <Trash2 size={12} /> Delete across {naming.words}
        </h3>
        <button
          onClick={close}
          className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
          title="Close"
          aria-label="Close"
        >
          <X size={14} />
        </button>
      </div>

      <div className="p-3 space-y-3">
        {/* What to delete: every annotation of a label, or just one selected group */}
        <div className="flex rounded-md border border-slate-300 dark:border-slate-600 overflow-hidden text-xs font-medium">
          {(['label', 'group'] as const).map((m) => (
            <button
              key={m}
              onClick={() => {
                setMode(m);
                // Group mode needs the Select tool so a click picks the group.
                if (m === 'group') useEditorUIStore.getState().setActiveTool('select');
              }}
              className={`flex-1 px-2 py-1.5 transition-colors ${
                mode === m
                  ? 'bg-red-600 text-white'
                  : 'bg-white dark:bg-gray-900 text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-gray-700'
              }`}
            >
              {m === 'label' ? 'All of a label' : 'One group'}
            </button>
          ))}
        </div>

        {mode === 'label' ? (
          <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">
            Label
            <div className="mt-1 flex items-center gap-2">
              <span
                className="inline-block w-3 h-3 rounded-sm shrink-0 border border-slate-200 dark:border-slate-700"
                style={{ backgroundColor: selectedLabel?.color || 'transparent' }}
              />
              <select
                data-own-keys
                value={labelId}
                {...keysBack.props}
                onChange={(e) => {
                  setLabelId(e.target.value);
                  // After a pick, the next step is to move to the range's end
                  // frame. If the list kept focus, it would take Q/E and the
                  // arrow keys, and an arrow would silently pick a
                  // neighbouring label (see keysBackAfterPick).
                  keysBack.picked(e.currentTarget);
                }}
                // min-w-0 keeps a long label name from widening the list past
                // the panel's edge.
                className="flex-1 min-w-0 border border-slate-300 dark:border-slate-600 rounded px-2 py-1 text-xs dark:bg-gray-950 dark:[color-scheme:dark]"
              >
                {labels.length === 0 && <option value="">No labels</option>}
                {labels.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                    {l.label_type === 'event'
                      ? ` · ${words.one}`
                      : l.label_type === 'text'
                        ? ' · text'
                        : ''}
                  </option>
                ))}
              </select>
            </div>
          </label>
        ) : groupReady && selectedAnn ? (
          <div className="flex items-center gap-2 rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-gray-900 px-2 py-1.5 text-xs">
            <span
              className="inline-block w-3 h-3 rounded-sm shrink-0 border border-slate-200 dark:border-slate-700"
              style={{ backgroundColor: groupLabel?.color || '#888' }}
            />
            <span className="text-slate-700 dark:text-slate-200">
              Selected <strong>{groupLabel?.name ?? selectedAnn.labelName}</strong> group. Only this
              group will be removed.
            </span>
          </div>
        ) : (
          <div className="rounded border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950 px-2 py-1.5 text-xs text-amber-700 dark:text-amber-300">
            Click an annotation on the canvas (with the Select tool) to pick its group.
          </div>
        )}

        {/* Frame range: From is the frame on screen; To is set with a click on
            the timeline or in its box. */}
        <FrameRangeFields
          compact
          min={naming.show(winStart)}
          max={naming.show(winEnd)}
          from={{
            value: String(naming.show(fromFrame)),
            title: `The current ${naming.word}`,
          }}
          to={{
            value: String(naming.show(toFrame)),
            onChange: (typed) => setToFrame(clampFrame(naming.read(Number(typed)))),
            onPin: () => setToFrame(currentFrame),
          }}
        />

        <button
          onClick={handleDelete}
          disabled={matchCount === 0}
          className="w-full flex items-center justify-center gap-1.5 bg-red-600 text-white rounded px-3 py-2 text-xs font-semibold hover:bg-red-700 disabled:opacity-40 transition-colors"
        >
          <Trash2 size={13} />
          {mode === 'group' && !groupReady
            ? 'Select a group first'
            : matchCount === 0
              ? 'No matching annotations in range'
              : actionText()}
        </button>
      </div>
    </div>
  );
}
