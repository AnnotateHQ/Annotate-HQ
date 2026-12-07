import { frameNaming } from '../../lib/frameNaming';
import { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { useParams } from 'react-router';
import type { Point } from '@/lib/geometry';
import type { EditorAnnotation } from '../../stores/editor/types';
import { Play, Check, Loader2, X, AlertTriangle, SlidersHorizontal } from 'lucide-react';
import { useVideoPropagation } from '../../hooks/useVideoPropagation';
import { useQuery } from '@tanstack/react-query';
import { aiBaseModelNow, fetchPropagationLimit } from '../../api/ai';
import { baseModelName, baseModelPhrase } from '../../lib/finetuneSize';
import { startTrackingRun } from '../../api/tracking';
import { refreshTracking } from '../../hooks/useTracking';
import { useAuthStore } from '../../stores/authStore';
import { useToastStore } from '../../stores/toastStore';
import { extractErrorMessage } from '@/lib/apiErrors';
import {
  isPropagatable,
  propagationSeedMembers,
  replaceable,
  type PropagationShape,
} from '../../hooks/propagationResults';
import { isOwnAnnotation } from '../../lib/annotationOwnership';
import {
  usePlaybackStore,
  useAnnotationStore,
  useEditorUIStore,
  useViewportStore,
} from '../../stores/editor';
import { stretchAt } from '../../stores/editor/playbackStore';
import { framesAround, propagationFrames } from '../../lib/propagationRange';
import FramesChoice from './FramesChoice';
import { eventWords } from '../../lib/eventWords';
import { isScanOpen } from '../../stores/editor/scanStore';
import { FINETUNE_MAX_DIM } from '../../lib/finetuneCapture';

/** The object waiting for the user to press Start: all its pieces on one frame. */
interface PendingSeed {
  ids: string[];
  polygons: Point[][];
  labelId: string;
  labelName: string;
  labelColor: string;
  trackId: string | null;
  instanceId: number | null;
  groupId: number | null;
  /** A box (rectangle tool) seeds SAM2 with a box prompt, a polygon with its mask. */
  shape: PropagationShape;
  /** Last frame the previous run wrote for this track (re-propagation only). */
  replaceThrough: number | null;
  /** The frame the seed's shape was drawn on. */
  frame: number;
}

/**
 * The object to propagate from one of its shapes: every piece of it on that
 * frame (as one person drew them, with corrected pieces replaced by their
 * corrections, propagationSeedMembers), its track, and the last frame an
 * earlier run of it reached after this frame (`trackEnd`, -1 if none).
 */
function seedOf(
  ann: EditorAnnotation,
  all: readonly EditorAnnotation[],
  userId: string | undefined,
): { seed: PendingSeed; trackEnd: number } {
  const members = propagationSeedMembers(all, ann, userId);
  // Prefer a track id that a member already has (re-propagation of a tracked
  // object), the user's own first.
  const trackId =
    members.find((m) => m.trackId && isOwnAnnotation(m, userId))?.trackId ??
    members.find((m) => m.trackId)?.trackId ??
    ann.trackId ??
    null;
  // How far the previous run reached for this track. Its end sets the default
  // forward count, so re-propagating a drifted track reaches the same frame
  // without retyping it. Only the user's own masks are ever replaced, so only
  // they are announced in the "replaces …" hint.
  const lastFrameOf = (mine: boolean) =>
    trackId
      ? all.reduce(
          (max, a) =>
            replaceable(a) &&
            a.trackId === trackId &&
            a.frameNumber > ann.frameNumber &&
            (!mine || isOwnAnnotation(a, userId))
              ? Math.max(max, a.frameNumber)
              : max,
          -1,
        )
      : -1;
  // On a sample of clips, a run stays within the clip.
  const reach = stretchAt(usePlaybackStore.getState(), ann.frameNumber)[1];
  const replaceThrough = Math.min(lastFrameOf(true), reach);
  return {
    seed: {
      ids: members.map((m) => m.id),
      polygons: members.map((m) => m.geometry),
      labelId: ann.labelId,
      labelName: ann.labelName,
      labelColor: ann.labelColor,
      trackId,
      instanceId: ann.instanceId ?? null,
      groupId: ann.groupId ?? null,
      shape: ann.type === 'bounding_box' ? 'box' : 'polygon',
      replaceThrough: replaceThrough >= 0 ? replaceThrough : null,
      frame: ann.frameNumber,
    },
    trackEnd: Math.min(lastFrameOf(false), reach),
  };
}

/** How many frames a run goes forward from `from` to reach `end`: on a sample
 *  at a reduced frame rate, the sample's own frames in between (`kept`). */
function framesTo(from: number, end: number, kept: readonly number[] | null): number {
  if (end <= from) return 0;
  return kept ? kept.filter((f) => f > from && f <= end).length : end - from;
}

/** Up to this many frames, a propagation runs from the editor, with all of its
 *  frames in the AI service's memory at once. Longer propagations run on the
 *  server in chunks, as a Track run of that one object, so memory never runs
 *  short and other people's work takes turns with it. The value is 601 (the
 *  shape's frame plus 600 forward) so that "600" can be typed. Matches
 *  `_MAX_CLIP_FRAMES` in the backend. */
export const EDITOR_PROPAGATE_MAX = 601;

/**
 * Video propagation panel, shown at the top of the editor sidebar's tab content.
 * Visible whenever a propagation is pending (from the context menu) or in progress.
 * Flow: right-click a polygon or box, choose Propagate, set the frames, press Start.
 * The result is accepted automatically when the run ends. A polygon seeds SAM2 with
 * its mask, a box with the box; either way the result is the outline SAM2 found on
 * each frame, as polygons.
 */
export default function VideoPropagationPanel({
  save,
}: {
  /** Saves the user's unsaved changes, because a run on the server reads their
   *  shapes from the database. Resolves to true if the save succeeded. */
  save?: () => Promise<boolean>;
}) {
  const [framesBefore, setFramesBefore] = useState(0);
  const [framesAfter, setFramesAfter] = useState(100);
  /** The object (all its components) waiting for the user to click "Start". */
  const [pendingAnnotation, setPendingAnnotation] = useState<PendingSeed | null>(null);

  // The run starts on the frame on screen (From), from the object's shape
  // there. When the frame on screen has none, the run cannot start.
  const currentFrame = usePlaybackStore((s) => s.currentFrame);
  const seedHere = !pendingAnnotation || pendingAnnotation.frame === currentFrame;
  // Propagation is bounded by the navigable window, so a frame-range sample
  // never captures or writes frames outside its range, and by the clip on a
  // sample of clips.
  const winStart = usePlaybackStore((s) => stretchAt(s, currentFrame)[0]);
  const winEnd = usePlaybackStore((s) => stretchAt(s, currentFrame)[1]);
  const kept = usePlaybackStore((s) => (s.keptOnly && s.keyframes?.length ? s.keyframes : null));
  const everyFrame = useEditorUIStore((s) => s.everyFrame) && kept != null;
  const finetuneModelByLabel = useEditorUIStore((s) => s.finetuneModelByLabel);
  const baseSizeByLabel = useEditorUIStore((s) => s.baseSizeByLabel);

  const {
    step,
    error,
    progress,
    usedFinetune,
    modelName,
    baseSize,
    startFromPolygon,
    acceptResults,
    reset: hookReset,
  } = useVideoPropagation();

  // Switching samples inside the editor keeps this panel mounted. A run for
  // the previous sample must end there, or its masks would land on this one.
  const { sampleId } = useParams<{ sampleId: string }>();
  // The latest reset and step, for the store subscriptions below.
  const resetRef = useRef(hookReset);
  const stepRef = useRef(step);
  const pendingRef = useRef(pendingAnnotation);
  // The last frame of the run being set up (To), kept while From moves.
  const endRef = useRef<number | null>(null);
  const keptRef = useRef<readonly number[] | null>(null);
  useLayoutEffect(() => {
    resetRef.current = hookReset;
    stepRef.current = step;
    pendingRef.current = pendingAnnotation;
  });
  const shownSampleRef = useRef(sampleId);
  useEffect(() => {
    if (shownSampleRef.current === sampleId) return;
    shownSampleRef.current = sampleId;
    resetRef.current();
    // Also drop the object waiting to be propagated: it belongs to the previous
    // sample, and running it here would seed the AI on this video with that
    // sample's shape.
    setPendingAnnotation(null);
  }, [sampleId]);

  // A save's reply can rename the seed's pieces to their server ids.
  useEffect(
    () =>
      useAnnotationStore.subscribe((s, prev) => {
        if (s.renamedIds === prev.renamedIds) return;
        setPendingAnnotation((p) =>
          p ? { ...p, ids: p.ids.map((id) => s.renamedIds[id] ?? id) } : p,
        );
      }),
    [],
  );

  // Escape closes the setup (useEditorShortcuts), as the Cancel button does.
  // Each press is taken from the store as it is made, and cleared there.
  useEffect(
    () =>
      useEditorUIStore.subscribe((s) => {
        if (!s.propagationSetupCancel) return;
        s.setPropagationSetupCancel(false);
        if (stepRef.current === 'idle') setPendingAnnotation(null);
      }),
    [],
  );

  // Fine-tuned model paired with the label being configured / propagated.
  const pendingTuned = pendingAnnotation ? finetuneModelByLabel[pendingAnnotation.labelId] : null;
  // The built-in model: the label's own, else the workspace's.
  const sizeOf = (labelId: string | null | undefined) =>
    baseModelName((labelId ? baseSizeByLabel[labelId] : undefined) ?? aiBaseModelNow());

  // When propagateAnnotationId is set from the context menu, gather the whole
  // object (every component sharing the clicked annotation's group at that
  // frame), so propagation seeds and re-propagates the entire object, not one
  // piece. Each request is taken from the store as it is made, and cleared
  // there; the panel is mounted with the editor, before anything can ask.
  useEffect(() => {
    const seedFrom = (propagateAnnotationId: string | null) => {
      if (!propagateAnnotationId) return;
      const all = useAnnotationStore.getState().annotations;
      const ann = all.find((a) => a.id === propagateAnnotationId);
      useEditorUIStore.getState().setPropagateAnnotationId(null); // clear the trigger
      if (!ann || !isPropagatable(ann)) return;
      // If already running, cancel current propagation first
      if (stepRef.current !== 'idle') resetRef.current();

      const { seed, trackEnd } = seedOf(ann, all, useAuthStore.getState().user?.id);
      if (trackEnd >= 0) setFramesAfter(Math.max(0, trackEnd - ann.frameNumber));
      // A new configuration is starting: drop any earlier "to review" hatching
      // (the preview band shows instead).
      useEditorUIStore.getState().setPropagationReview(null);
      setPendingAnnotation(seed);
    };
    return useEditorUIStore.subscribe((s) => seedFrom(s.propagateAnnotationId));
  }, []);

  // From is the frame on screen. When it moves while the propagation is set
  // up, To stays where it was, and the run starts from the object's shape on
  // the new frame if it has one there (the same track or group).
  useEffect(
    () =>
      usePlaybackStore.subscribe((s, prev) => {
        const frame = s.currentFrame;
        const p = pendingRef.current;
        if (frame === prev.currentFrame || !p || stepRef.current !== 'idle') return;
        if (endRef.current != null) {
          setFramesAfter(framesTo(frame, endRef.current, keptRef.current));
        }
        if (p.frame === frame) return;
        const all = useAnnotationStore.getState().annotations;
        const userId = useAuthStore.getState().user?.id;
        const here = all.find(
          (a) =>
            a.frameNumber === frame &&
            a.labelId === p.labelId &&
            isOwnAnnotation(a, userId) &&
            isPropagatable(a) &&
            ((p.trackId != null && a.trackId === p.trackId) ||
              (p.groupId != null && a.groupId === p.groupId)),
        );
        if (here) setPendingAnnotation(seedOf(here, all, userId).seed);
      }),
    [],
  );

  // A click on the timeline, or a drag there, sets To: how far forward to
  // track. Each one is taken from the store as it happens, and cleared there.
  useEffect(
    () =>
      useEditorUIStore.subscribe((s) => {
        if (s.propagationDragEnd == null) return;
        const end = s.propagationDragEnd;
        s.setPropagationDragEnd(null);
        if (!pendingRef.current || stepRef.current !== 'idle') return;
        const from = usePlaybackStore.getState().currentFrame;
        setFramesAfter(framesTo(from, end, keptRef.current));
      }),
    [],
  );

  const setPropagationPreviewRange = useEditorUIStore((s) => s.setPropagationPreviewRange);
  const setPropagationDragEnd = useEditorUIStore((s) => s.setPropagationDragEnd);
  const configuring = !!pendingAnnotation && step === 'idle';

  // How many frames the AI service can fit in memory right now. Fetched while
  // the user is choosing a range, and kept fresh because the answer changes
  // with server memory (a colleague's propagation finishing raises it). A
  // warning here is better than an upload that fails after capturing hundreds
  // of frames.
  const videoSize = useViewportStore((s) => s.videoSize);
  // Captures are downscaled to this size before upload (see useVideoPropagation);
  // ask about the size the server will actually receive.
  const captureScale = Math.min(1, FINETUNE_MAX_DIM / Math.max(videoSize.width, videoSize.height));
  const captureW = Math.round(videoSize.width * captureScale);
  const captureH = Math.round(videoSize.height * captureScale);
  const limitQuery = useQuery({
    queryKey: ['propagation-limit', captureW, captureH],
    queryFn: () => fetchPropagationLimit(captureW, captureH),
    enabled: configuring,
    refetchInterval: 15_000,
  });
  const frameLimit = configuring ? (limitQuery.data ?? null) : null;

  // Above this many frames (fewer when memory is short), the propagation runs
  // on the server instead of from the editor.
  const editorMax = Math.min(EDITOR_PROPAGATE_MAX, frameLimit?.max_frames ?? EDITOR_PROPAGATE_MAX);
  // On a sample at a reduced frame rate, frame counts are in the sample's own
  // frames: a run goes through only the frames it keeps (propagationRange).
  const around = framesAround({ from: currentFrame, lo: winStart, hi: winEnd, kept });
  // The shape's frame and the frames after it, within the window. The server
  // goes forward only, so only these frames decide where the run happens: if
  // the frames back were counted, a run could be sent to the server, which
  // would then leave them out.
  const forward = propagationFrames({
    from: currentFrame,
    before: 0,
    after: framesAfter,
    lo: currentFrame,
    hi: winEnd,
    kept,
  });
  const serverEnd = forward[forward.length - 1]!;
  const forwardFrames = forward.length;
  // The number of frames SAM2 is given decides where the run happens. When
  // SAM2 looks at every frame (FramesChoice), that is every video frame
  // between the sample's frames.
  const forwardLooked = everyFrame ? serverEnd - currentFrame + 1 : forwardFrames;
  const onServer = forwardLooked > editorMax;
  // The frames before the shape that a run from the editor takes: within the
  // window, and no more than fit together with the forward ones. A server run
  // takes none.
  const back = propagationFrames({
    from: currentFrame,
    before: Math.min(around.back, editorMax),
    after: 0,
    lo: winStart,
    hi: currentFrame,
    kept,
  });
  const backLooked = (n: number) => (everyFrame ? currentFrame - back[back.length - 1 - n]! : n);
  let backMax = 0;
  while (backMax < back.length - 1 && backLooked(backMax + 1) + forwardLooked <= editorMax) {
    backMax++;
  }
  const backFrames = Math.min(framesBefore, backMax);
  const runStart = back[back.length - 1 - backFrames]!;
  // Frames this configuration would capture.
  const plannedFrames = forwardFrames + backFrames;

  // Show a preview band on the timeline for the range that will be propagated,
  // updating live as the user changes the frame counts.
  useEffect(() => {
    if (configuring) {
      setPropagationPreviewRange([runStart, serverEnd]);
    } else {
      setPropagationPreviewRange(null);
      setPropagationDragEnd(null);
    }
  }, [configuring, runStart, serverEnd, setPropagationPreviewRange, setPropagationDragEnd]);
  useLayoutEffect(() => {
    endRef.current = configuring ? serverEnd : null;
    keptRef.current = kept;
  });

  const [serverStarting, setServerStarting] = useState(false);

  /** Tracks this object on the server from its frame to the chosen end:
   *  forward only, seeded from this shape only, as a Track run of one object. */
  const handleServerRun = async () => {
    if (!pendingAnnotation || !seedHere || !sampleId) return;
    const seed = pendingAnnotation;
    const toast = useToastStore.getState().add;
    setServerStarting(true);
    try {
      if (useAnnotationStore.getState().isDirty && !(save && (await save()))) {
        toast('error', 'Your changes could not be saved, so tracking did not start.');
        return;
      }
      // After the save, a new shape has the server's id.
      const { renamedIds: renamed, annotations, finalLayer } = useAnnotationStore.getState();
      const seedIds = seed.ids.map((id) => renamed[id] ?? id);
      // A shape of the final set is tracked in the final set, while the user
      // has it.
      const intoFinal = finalLayer && annotations.some((a) => seedIds.includes(a.id) && a.isFinal);
      await startTrackingRun({
        sample_id: sampleId,
        end_frame: serverEnd,
        seed_ids: seedIds,
        ...(everyFrame ? { every_frame: true } : {}),
        ...(intoFinal ? { is_final: true } : {}),
      });
      // Remove the masks an earlier run made for this object in that range,
      // as a propagation from the editor would replace them; the new ones come
      // from the server. This happens only once the run has started, so that a
      // refused run does not leave the object without masks. Shapes the user
      // drew by hand are never removed, because the server's run keeps them.
      if (
        seed.trackId &&
        seed.replaceThrough != null &&
        useAnnotationStore
          .getState()
          .removeTrack(
            seed.trackId,
            seed.frame + 1,
            Math.min(serverEnd, seed.replaceThrough),
            false,
            replaceable,
          ) > 0 &&
        save
      ) {
        // Save the removal now. If the save fails, the change stays unsaved and
        // is saved with the rest later.
        void save();
      }
      toast('success', 'Tracking started. Progress shows at the top.');
      void refreshTracking(sampleId);
      setPendingAnnotation(null);
      hookReset();
    } catch (err) {
      toast('error', extractErrorMessage(err, 'Could not start tracking.'), { cause: err });
    } finally {
      setServerStarting(false);
    }
  };

  const handleStart = () => {
    // The seed is on the frame on screen (seedHere): run from another frame,
    // the model would be prompted there with the seed's shape, and the seed's
    // own mask would be cleared with the track.
    if (!pendingAnnotation || !seedHere) return;
    const ui = useEditorUIStore.getState();
    ui.setActiveLabel(
      pendingAnnotation.labelId,
      pendingAnnotation.labelName,
      pendingAnnotation.labelColor,
    );
    void startFromPolygon(
      {
        ids: pendingAnnotation.ids,
        polygons: pendingAnnotation.polygons,
        labelId: pendingAnnotation.labelId,
        labelName: pendingAnnotation.labelName,
        labelColor: pendingAnnotation.labelColor,
        trackId: pendingAnnotation.trackId,
        instanceId: pendingAnnotation.instanceId,
        groupId: pendingAnnotation.groupId,
        shape: pendingAnnotation.shape,
      },
      backFrames,
      framesAfter,
    );
    setPendingAnnotation(null);
  };

  const handleCancel = () => {
    setPendingAnnotation(null);
    hookReset();
  };

  // Auto-accept: as soon as propagation finishes, commit the result (replacing any
  // earlier propagation in the same range). There is no manual accept or discard
  // step: the user reviews by stepping through frames and re-propagates from where
  // it breaks.
  useEffect(() => {
    if (step === 'reviewing') acceptResults();
  }, [step, acceptResults]);

  const isWorking = step === 'capturing' || step === 'initializing' || step === 'propagating';
  const isVisible = !!pendingAnnotation || step !== 'idle';
  if (!isVisible) return null;
  // "Propagate 21 frames (45–65)", or on a scan its slices, counted from 1.
  const runWords = (count: number, from: number) => {
    const naming = frameNaming();
    return `Propagate ${naming.count(count)} (${naming.show(from)}–${naming.show(serverEnd)})`;
  };

  return (
    <div className="border-b border-[#f0f0f0] dark:border-slate-700 bg-white dark:bg-gray-800">
      <div className="px-3 py-2 border-b border-slate-100 dark:border-slate-700 flex items-center justify-between">
        <h3 className="text-xs font-semibold text-slate-700 dark:text-slate-200 uppercase tracking-wide">
          Propagation
        </h3>
        <button
          onClick={handleCancel}
          className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
          title="Close"
          aria-label="Close"
        >
          <X size={14} />
        </button>
      </div>

      <div className="p-3 space-y-3">
        {error && (
          <div className="text-xs text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950 border border-red-200 dark:border-red-800 rounded px-2 py-1">
            {error}
          </div>
        )}

        {isWorking && (
          <div className="space-y-1.5">
            <div
              className={`flex items-center gap-1 text-[0.6875rem] font-medium ${
                usedFinetune
                  ? 'text-brand-700 dark:text-brand-200'
                  : 'text-slate-500 dark:text-slate-400'
              }`}
            >
              <SlidersHorizontal
                size={11}
                className={usedFinetune ? 'text-brand-600 dark:text-brand-200' : 'text-slate-400'}
              />
              {/* The run's own model, whatever label is active meanwhile. */}
              {usedFinetune
                ? `Using fine-tuned model${modelName ? ` “${modelName}”` : ''}`
                : `Using ${baseModelPhrase(baseSize)}`}
            </div>
            {progress && (
              <div className="text-xs text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                <Loader2 size={12} className="animate-spin" />
                {progress}
              </div>
            )}
            {/* Tells the user what they can do while it runs. The frames are
                captured from the video on screen, so the video cannot move
                until the capture ends. */}
            <p className="text-[0.6875rem] text-slate-500 dark:text-slate-400 leading-snug">
              {step === 'capturing'
                ? `The ${frameNaming().thing} stays still while its ${frameNaming().words} are taken. You can annotate this ${frameNaming().word} meanwhile.`
                : `You can keep working meanwhile: other ${frameNaming().words}, ${eventWords(isScanOpen()).mode}, Text. The shapes are added when it ends.`}
            </p>
          </div>
        )}

        {/* PENDING: User configures frames before/after, then clicks Start */}
        {pendingAnnotation && step === 'idle' && (
          <div className="space-y-2">
            {/* Propagate, never Track: the left toolbar's Track is another tool. */}
            <div className="text-xs text-slate-700 dark:text-slate-200 flex items-center gap-1.5 flex-wrap">
              Propagate
              <span
                className="inline-block w-2.5 h-2.5 rounded-sm"
                style={{ backgroundColor: pendingAnnotation.labelColor }}
              />
              <strong>{pendingAnnotation.labelName}</strong>
              {pendingAnnotation.polygons.length > 1 && (
                <span className="text-slate-400">
                  (whole object · {pendingAnnotation.polygons.length} parts)
                </span>
              )}
              from {frameNaming().word} {frameNaming().show(currentFrame)}
            </div>
            <div className="text-[0.6875rem] text-slate-500 dark:text-slate-400 leading-snug">
              SAM2 follows this object across the chosen {frameNaming().words}.
            </div>
            {/* Shows which model this propagation will use, so it is never
                ambiguous. */}
            <div
              className={`flex items-center gap-1.5 rounded border px-2 py-1 text-xs font-medium ${
                pendingTuned
                  ? 'border-brand-200 dark:border-brand-700 bg-brand-50 dark:bg-brand-900 text-brand-700 dark:text-brand-200'
                  : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-gray-900 text-slate-600 dark:text-slate-300'
              }`}
            >
              <SlidersHorizontal
                size={13}
                className={pendingTuned ? 'text-brand-600 dark:text-brand-200' : 'text-slate-400'}
              />
              {pendingTuned ? (
                <span>
                  Fine-tuned model: <strong>{pendingTuned.name}</strong>
                </span>
              ) : (
                <span>
                  {sizeOf(pendingAnnotation.labelId)} (no fine-tuned model paired with this label)
                </span>
              )}
            </div>
            {seedHere && pendingAnnotation.replaceThrough != null && (
              <div className="flex items-start gap-1.5 text-xs font-medium text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-950 border border-amber-300 dark:border-amber-700 rounded px-2.5 py-2">
                <AlertTriangle
                  size={15}
                  className="text-amber-600 dark:text-amber-400 shrink-0 mt-px"
                />
                <span>
                  This replaces the object's existing masks from {frameNaming().word}{' '}
                  <strong>{frameNaming().show(currentFrame + 1)}</strong> through{' '}
                  <strong>{frameNaming().show(pendingAnnotation.replaceThrough)}</strong>.
                </span>
              </div>
            )}
            {/* Primary control: how far forward to propagate. */}
            <label className="block text-xs font-medium text-slate-600 dark:text-slate-300">
              Propagate forward
              <div className="flex items-center gap-2 mt-1">
                <input
                  type="number"
                  value={framesAfter}
                  onChange={(e) => setFramesAfter(Math.max(0, Number(e.target.value)))}
                  min={0}
                  max={around.forward}
                  className="w-20 border border-slate-300 dark:border-slate-600 rounded px-2 py-1.5 text-sm font-semibold text-slate-800 dark:text-slate-100 dark:bg-gray-950 dark:[color-scheme:dark]"
                />
                <span className="text-xs text-slate-500 dark:text-slate-400">
                  {frameNaming().words} →
                </span>
              </div>
            </label>
            {kept && (
              <FramesChoice className="w-full mt-1 border border-slate-300 dark:border-slate-600 rounded px-2 py-1 text-xs text-slate-800 dark:text-slate-100" />
            )}
            {/* Above the editor's limit the propagation runs on the server. The
                user does not need to know that, so only a short warning shows. */}
            {onServer && (
              <div className="flex items-start gap-1.5 text-xs font-medium text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-950 border border-amber-300 dark:border-amber-700 rounded px-2.5 py-2">
                <AlertTriangle
                  size={15}
                  className="text-amber-600 dark:text-amber-400 shrink-0 mt-px"
                />
                <span>
                  Risk of drift. Better: annotate a few {frameNaming().words}, then use the Track
                  button on the left.
                </span>
              </div>
            )}
            {/* Secondary, optional: also extend backward. Not on the server,
                which goes forward only, as Track does. */}
            <label
              className={`flex items-center gap-1.5 text-[0.6875rem] text-slate-400 ${onServer ? 'opacity-50' : ''}`}
            >
              also back
              <input
                type="number"
                value={framesBefore}
                onChange={(e) => setFramesBefore(Math.max(0, Number(e.target.value)))}
                min={0}
                max={backMax}
                disabled={onServer}
                className="w-14 border border-slate-200 dark:border-slate-700 rounded px-1.5 py-0.5 text-xs dark:bg-gray-950 dark:[color-scheme:dark]"
              />
              {frameNaming().words} (optional)
            </label>
            {onServer ? (
              <button
                onClick={() => void handleServerRun()}
                disabled={serverStarting || !seedHere}
                className="w-full flex items-center justify-center gap-1.5 bg-blue-600 text-white rounded px-3 py-2 text-xs font-semibold hover:bg-blue-700 transition-colors disabled:bg-slate-300 dark:disabled:bg-slate-700 disabled:cursor-not-allowed"
              >
                <Play size={13} />
                {runWords(forwardFrames, currentFrame)}
              </button>
            ) : (
              <button
                onClick={handleStart}
                disabled={!seedHere}
                className="w-full flex items-center justify-center gap-1.5 bg-blue-600 text-white rounded px-3 py-2 text-xs font-semibold hover:bg-blue-700 transition-colors disabled:bg-slate-300 dark:disabled:bg-slate-700 disabled:cursor-not-allowed"
              >
                <Play size={13} />
                {runWords(plannedFrames, runStart)}
              </button>
            )}
            {!seedHere && (
              <p className="text-xs text-amber-700 dark:text-amber-300">
                This object has no shape on this {frameNaming().word}.
              </p>
            )}
          </div>
        )}

        {/* Accepted automatically on completion, with no manual review step. */}
        {step === 'reviewing' && (
          <div className="text-xs text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
            <Check size={12} className="text-emerald-600 dark:text-emerald-400" />
            Applying propagated masks…
          </div>
        )}
      </div>
    </div>
  );
}
