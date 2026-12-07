import { useEffect, useMemo, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Check, Loader2, Play, Square, Trash2 } from 'lucide-react';
import {
  acceptTrackedShapes,
  isRunActive,
  resumeTrackingRun,
  startTrackingRun,
  stopTrackingRun,
  type TrackedObject,
  type TrackingRun,
} from '../../api/tracking';
import { aiBaseModelNow } from '../../api/ai';
import { baseModelPhrase } from '../../lib/finetuneSize';
import { refreshTracking } from '../../hooks/useTracking';
import {
  framesDone,
  framesLeft,
  heldFrames,
  pausedHover,
  runLine,
  runModelLine,
  runPercent,
  stopLoses,
  whereShapesGo,
} from '../../lib/trackingRun';
import { annotationInLayer, drawnInLayer, objectInLayer, runInLayer } from '../../lib/trackLayer';
import { useFrameNaming } from '../../lib/frameNaming';
import { eventWords } from '../../lib/eventWords';
import { useAuthStore } from '../../stores/authStore';
import { useAnnotationStore, useEditorUIStore, usePlaybackStore } from '../../stores/editor';
import { useTrackingStore } from '../../stores/editor/trackingStore';
import { scanWindow } from '../../stores/editor/scanStore';
import { useToastStore } from '../../stores/toastStore';
import { extractErrorMessage } from '@/lib/apiErrors';
import ConfirmDialog from '../ui/ConfirmDialog';
import { useStartServerRun } from '../../hooks/useStartServerRun';
import { useMutateOnce } from '../../hooks/useMutateOnce';
import FramesChoice from './FramesChoice';
import FrameRangeFields from './FrameRangeFields';
import { deleteObjectShapes } from '../../hooks/editor/trackedObjectDelete';
import { useKeysBackAfterPick } from '../../hooks/editor/keysBackAfterPick';
import type { Sample } from '@/types';
import { namesList, TRACKED_LOCKED } from '../../hooks/editor/readOnlyNotice';

interface Props {
  sample: Sample;
  /** Saves the user's unsaved changes, because a run reads the annotations
   *  stored on the server. Resolves to true if the save succeeded. */
  save: () => Promise<boolean>;
  /** Runs an action that adds to the user's annotations: it saves first, keeps
   *  the editor read-only while the action runs, and reloads the annotations
   *  afterwards. Resolves to true if the action succeeded. */
  accepting: (run: () => Promise<unknown>) => Promise<boolean>;
}

const SEED_TYPES = new Set(['polygon', 'bounding_box', 'point']);

/** Starts tracking objects through the video on the server, shows the run's
 *  progress, and manages the objects it found. The run continues when the
 *  page is closed. A run goes forward from the frame on screen to To (or the
 *  last frame): each object is tracked from the first frame it is drawn on.
 *  For the person who has the final set, it works in the final set: a run
 *  starts from its shapes and adds to it, and only its objects are listed. */
export default function TrackingPanel({ sample, save, accepting }: Props) {
  const toast = useToastStore((s) => s.add);
  const userId = useAuthStore((s) => s.user?.id);
  const runs = useTrackingStore((s) => s.runs);
  const objects = useTrackingStore((s) => s.objects);
  const labels = useTrackingStore((s) => s.labels);
  const shown = useTrackingStore((s) => s.shown);
  const setShown = useTrackingStore((s) => s.setShown);
  const currentFrame = usePlaybackStore((s) => s.currentFrame);
  const rangeStart = usePlaybackStore((s) => s.rangeStart);
  const rangeEnd = usePlaybackStore((s) => s.rangeEnd);
  const totalFrames = usePlaybackStore((s) => s.totalFrames);
  const readOnly = useAnnotationStore((s) => s.readOnly);
  const readOnlyMessage = useAnnotationStore((s) => s.readOnlyMessage);
  const annotations = useAnnotationStore((s) => s.annotations);
  const finalLayer = useAnnotationStore((s) => s.finalLayer);

  const first = rangeStart;
  const last = rangeEnd != null ? rangeEnd : Math.max(0, totalFrames - 1);
  // On a CT scan, frames are called slices and counted from 1 (lib/frameNaming).
  const naming = useFrameNaming();
  // A run starts from the frame on screen.
  const from = currentFrame;
  const [to, setTo] = useState<number | ''>('');
  const reduced = sample.sample_type === 'reduced_fps';
  const everyFrame = useEditorUIStore((s) => s.everyFrame);
  const [labelId, setLabelId] = useState('');
  // Gives keyboard focus back to the editor after a pick, so that a focused
  // list does not take editor keys such as Q, E and the arrows (an arrow would
  // pick another label).
  const keysBack = useKeysBackAfterPick();

  // The layer the panel works in: the final set while the user has it, else
  // their own annotations.
  const layer = useMemo(() => ({ final: finalLayer, userId }), [finalLayer, userId]);
  const mine = useMemo(() => runs.filter((r) => runInLayer(r, layer)), [runs, layer]);
  const active = mine.find(isRunActive) ?? null;
  const latest = active ?? mine[0] ?? null;
  const others = runs.filter((r) => r.created_by_id !== userId && isRunActive(r)).length;
  const myObjects = useMemo(() => objects.filter((o) => objectInLayer(o, layer)), [objects, layer]);

  // The shapes drawn in the layer, from which a run starts.
  const drawnShapes = useMemo(
    () =>
      annotations.filter(
        (a) =>
          SEED_TYPES.has(a.type) &&
          !a.adjudicatesId &&
          annotationInLayer(a, layer) &&
          drawnInLayer(a, layer.final),
      ),
    [annotations, layer],
  );

  // The shapes Propagate made in the editor, in the layer, other than those of
  // a tracked object (a run continues a tracked object anyway). A run also
  // starts from those on the From frame: they become the user's own shapes
  // when it starts (startRun).
  const propagated = useMemo(() => {
    const tracked = new Set(objects.map((o) => o.id));
    return annotations.filter(
      (a) =>
        SEED_TYPES.has(a.type) &&
        !a.adjudicatesId &&
        annotationInLayer(a, layer) &&
        !drawnInLayer(a, layer.final) &&
        !(a.trackId && tracked.has(a.trackId)),
    );
  }, [annotations, layer, objects]);

  // The labels that have something to track: shapes the user drew or
  // propagated, or objects tracked before.
  const labelChoices = useMemo(() => {
    const found = new Map<string, string>();
    for (const a of [...drawnShapes, ...propagated]) found.set(a.labelId, a.labelName);
    for (const o of myObjects) {
      if (!found.has(o.label_id)) found.set(o.label_id, labels[o.label_id]?.name ?? 'Label');
    }
    return [...found]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [drawnShapes, propagated, myObjects, labels]);
  const chosen = labelChoices.find((l) => l.id === labelId) ?? null;

  // Each label is tracked with the fine-tuned model paired with it (the same
  // model AI Segment and Propagate use), or with the base SAM2 model if none
  // is paired.
  const tuned = useEditorUIStore((s) => s.finetuneModelByLabel);
  // A label on plain SAM2 may have a size of its own.
  const sizes = useEditorUIStore((s) => s.baseSizeByLabel);
  // The base model is named with its size (a workspace setting), because
  // Large is several times slower than Small on a machine without a GPU.
  const workspaceSize = aiBaseModelNow();
  const base = baseModelPhrase(workspaceSize);
  const modelLine = useMemo(() => {
    const tracked = chosen ? [chosen] : labelChoices;
    if (tracked.length === 0) return null;
    const named = tracked.flatMap((l) => {
      const model = tuned[l.id];
      if (model) return [`${l.name} with the fine-tuned “${model.name}”`];
      const size = sizes[l.id];
      return size && size !== workspaceSize ? [`${l.name} with ${baseModelPhrase(size)}`] : [];
    });
    if (named.length === 0) return `Model: ${base}.`;
    const rest = named.length < tracked.length ? ` Other labels with ${base}.` : '';
    return `Model: ${named.join(', ')}.${rest}`;
  }, [chosen, labelChoices, tuned, sizes, workspaceSize, base]);
  // The models used by a running or stopped (resumable) run: those it started
  // with, kept until it ends whatever is paired in the meantime.
  const runModels =
    latest && latest.status !== 'done'
      ? runModelLine(
          latest,
          latest.label_ids ?? labelChoices.map((l) => l.id),
          (id) => labels[id]?.name ?? labelChoices.find((l) => l.id === id)?.name ?? 'Label',
          base,
        )
      : null;

  // The frame the run would start from: the From frame when it has a shape to
  // start from (drawn or propagated) or an object tracked before continues
  // from there, else the first frame with a drawn shape up to To.
  const lo = from;
  const hi = to === '' ? last : to;
  const ofLabel = (id: string) => !chosen || id === chosen.id;
  const firstDrawn = drawnShapes.reduce<number | null>(
    (min, a) =>
      ofLabel(a.labelId) && a.frameNumber >= lo && a.frameNumber <= hi
        ? Math.min(min ?? a.frameNumber, a.frameNumber)
        : min,
    null,
  );
  const propagatedHere = propagated.filter((a) => ofLabel(a.labelId) && a.frameNumber === lo);
  const goesOn = myObjects.some(
    (o) =>
      ofLabel(o.label_id) &&
      (o.first_frame ?? o.start_frame) < from &&
      (o.end_frame == null || o.end_frame >= from),
  );
  const begins = goesOn || (propagatedHere.length > 0 && lo <= hi) ? lo : firstDrawn;
  const problem =
    lo > hi
      ? `To is before this ${naming.word}.`
      : lo < first || hi > last
        ? `This sample has ${naming.span(first, last)}.`
        : begins == null
          ? chosen
            ? `Draw a ${chosen.name} first, between these ${naming.words}.`
            : naming.thing === 'scan'
              ? 'Draw an object first, between these slices (a polygon or paint).'
              : 'Draw an object first, between these frames (a polygon, a box or points).'
          : null;

  const failed = (err: unknown, what: string) =>
    toast('error', extractErrorMessage(err, `Could not ${what}.`), { cause: err });

  const start = useStartServerRun<void, TrackingRun>({
    knownRuns: mine.map((r) => r.id),
    save,
    notSaved: 'Your changes could not be saved, so tracking did not start.',
    start: () =>
      startTrackingRun({
        sample_id: sample.id,
        start_frame: from,
        ...(to !== '' ? { end_frame: to } : {}),
        ...(chosen ? { label_ids: [chosen.id] } : {}),
        ...(reduced && everyFrame ? { every_frame: true } : {}),
        // For a CT, SAM2 sees the slices with the window currently on screen.
        ...scanWindow(),
        ...(finalLayer ? { is_final: true } : {}),
      }),
    started: 'Tracking started.',
    failed: 'Could not start tracking.',
    refresh: () => refreshTracking(sample.id),
  });
  const startOnce = useMutateOnce(start);
  // The server starts a run only from drawn shapes, so the shapes Propagate
  // made on the From frame become the user's own (manual) first, no longer
  // part of that propagation. The save before the run sends them.
  const startRun = () => {
    const store = useAnnotationStore.getState();
    for (const a of propagatedHere) {
      store.updateAnnotationSilent(a.id, { source: 'manual', trackId: null });
    }
    startOnce();
  };

  // The band on the timeline, from this frame to To (or the last frame),
  // while no run of the user's is going. A click on the timeline sets To.
  const setTrackRangePreview = useEditorUIStore((s) => s.setTrackRangePreview);
  useEffect(() => {
    setTrackRangePreview(active ? null : [lo, hi]);
  }, [active, lo, hi, setTrackRangePreview]);
  useEffect(() => () => setTrackRangePreview(null), [setTrackRangePreview]);
  // Each click or drag is taken from the store as it happens, and cleared
  // there. To stays between this frame and the last.
  useEffect(
    () =>
      useEditorUIStore.subscribe((s) => {
        if (s.trackRangeDragEnd == null) return;
        const end = s.trackRangeDragEnd;
        s.setTrackRangeDragEnd(null);
        const pb = usePlaybackStore.getState();
        const lastFrame = pb.rangeEnd != null ? pb.rangeEnd : Math.max(0, pb.totalFrames - 1);
        setTo(Math.max(pb.currentFrame, Math.min(lastFrame, end)));
      }),
    [],
  );
  const stop = useMutation({
    mutationFn: (run: TrackingRun) => stopTrackingRun(run.id),
    onSuccess: () => refreshTracking(sample.id),
    onError: (err) => {
      failed(err, 'stop tracking');
      void refreshTracking(sample.id);
    },
  });
  // A Stop that would discard the part of the run in progress asks for
  // confirmation first, describing what would be lost as of the moment Stop
  // was pressed.
  const [asking, setAsking] = useState<{ run: TrackingRun; loses: string } | null>(null);
  const askStop = (r: TrackingRun) => {
    const loses = stopLoses(r, naming);
    if (loses) setAsking({ run: r, loses });
    else stop.mutate(r);
  };
  const resume = useMutation({
    mutationFn: (run: TrackingRun) => resumeTrackingRun(run.id),
    onSuccess: () => refreshTracking(sample.id),
    onError: (err) => {
      failed(err, 'resume tracking');
      void refreshTracking(sample.id);
    },
  });
  const resumeOnce = useMutateOnce(resume);
  // Ends the object on this frame: its shapes after this frame are deleted,
  // tracked and accepted ones alike.
  const endHere = useMutation({
    mutationFn: (o: TrackedObject) =>
      deleteObjectShapes({ trackId: o.id, object: o }, currentFrame + 1, 'on', sample.id),
  });
  // Deletes the object from every frame: its tracked shapes and the shapes of
  // it the user has accepted. Without the accepted ones, the object would
  // remain on every frame the user has already viewed.
  const remove = useMutation({
    mutationFn: (o: TrackedObject) =>
      deleteObjectShapes({ trackId: o.id, object: o }, o.start_frame, 'all', sample.id),
  });
  // The tracked object whose deletion is being asked about, with its name.
  const [deleting, setDeleting] = useState<{ object: TrackedObject; name: string } | null>(null);

  const accept = useMutation({
    mutationFn: async (o: TrackedObject) => {
      let count = 0;
      const went = await accepting(async () => {
        count = await acceptTrackedShapes(
          [o.id],
          sample.id,
          to !== '' ? { end_frame: to } : {},
          !!o.is_final,
        );
      });
      return went ? { count, into: whereShapesGo(o) } : null;
    },
    onSuccess: async (done) => {
      if (done != null) {
        const { count, into } = done;
        toast(
          'success',
          `Added ${count.toLocaleString()} ${count === 1 ? 'shape' : 'shapes'} to ${into}.`,
        );
      }
      await refreshTracking(sample.id);
    },
  });

  const percent = latest ? runPercent(latest) : 0;

  // How many frames of each of the user's objects are still unseen. Once the
  // user has seen every frame of an object, all of its shapes are in their
  // annotations and the object leaves the list.
  const frames = useTrackingStore((s) => s.frames);
  const declined = useTrackingStore((s) => s.declined);
  const left = useMemo(() => {
    const held = heldFrames(annotations, userId, layer.final, objects);
    const out = new Map<string, { left: number; first: number | null }>();
    // Once the frames are loaded, an object missing from them has no shapes
    // left.
    if (frames) {
      for (const o of myObjects) {
        out.set(o.id, framesLeft(o, frames[o.id] ?? [], held, declined));
      }
    }
    return out;
  }, [objects, myObjects, frames, declined, annotations, userId, layer]);
  const nameOf = (o: TrackedObject) => `${labels[o.label_id]?.name ?? 'Object'} ${o.number}`;
  // The final set lists only its own objects, and outside it only objects
  // that are not the final set's (other people's too, for a reviewer).
  const inPanel = objects.filter((o) => !!o.is_final === layer.final);
  const accepted = inPanel.filter((o) => left.get(o.id)?.left === 0);
  // An object with no tracked shapes left was added in full with the check
  // mark; another person's such object is not listed either.
  const listed = inPanel.filter((o) => o.tracked_frames !== 0 && left.get(o.id)?.left !== 0);
  const field =
    'w-full border border-slate-200 dark:border-slate-700 rounded px-2 py-1 text-sm dark:bg-gray-950 dark:[color-scheme:dark]';

  return (
    <div className="h-full overflow-y-auto p-3 space-y-3 text-sm text-slate-700 dark:text-slate-200">
      <p className="text-xs text-slate-500 dark:text-slate-400">
        Draw each object where tracking should start, then press Track. Drawing each object on
        several {naming.words} is recommended: SAM2 restarts from each drawing, which avoids drift.
        Objects found by Detect can also start tracking.
      </p>

      {latest && (
        <div
          className="border border-slate-200 dark:border-slate-700 rounded bg-white dark:bg-gray-900 p-2 space-y-2"
          role="status"
        >
          <div className="flex items-center gap-2">
            {isRunActive(latest) && (
              <Loader2 size={14} className="animate-spin text-slate-500 dark:text-slate-400" />
            )}
            <span className="flex-1" title={pausedHover(runLine(latest))}>
              {runLine(latest)}
            </span>
          </div>
          {runModels && <p className="text-xs text-slate-500 dark:text-slate-400">{runModels}</p>}
          {/* A failed run's status line already shows its error. For any
              other run, the error field has a note (for example a model
              deleted during the run, or why it was stopped), shown here. */}
          {latest.status !== 'failed' && latest.error && (
            <p className="text-xs text-amber-700 dark:text-amber-300">{latest.error}</p>
          )}
          {latest.status !== 'done' && (
            <>
              <div
                className="h-1.5 bg-slate-100 dark:bg-gray-900 rounded overflow-hidden"
                role="progressbar"
                aria-valuenow={percent}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  className="h-full bg-slate-600 dark:bg-slate-400"
                  style={{ width: `${percent}%` }}
                />
              </div>
              <div className="text-xs text-slate-500 dark:text-slate-400">
                {framesDone(latest).toLocaleString()} of {latest.frames_total.toLocaleString()}{' '}
                {naming.words}
              </div>
            </>
          )}
          {/* Tells the user what they can still do while their run is going. */}
          {isRunActive(latest) && latest.created_by_id === userId && (
            <p
              className="text-xs text-slate-500 dark:text-slate-400"
              title={
                latest.label_ids
                  ? `Locked: ${namesList(latest.label_ids.map((id) => labels[id]?.name ?? labelChoices.find((l) => l.id === id)?.name ?? 'Unknown label'))}. The run reads and writes their shapes as it goes.`
                  : 'The run reads and writes these shapes as it goes.'
              }
            >
              {latest.label_ids
                ? `${TRACKED_LOCKED}. Other labels can be used.`
                : `Shapes cannot be used until it ends. ${eventWords(naming.thing === 'scan').mode} and Text can be used.`}
            </p>
          )}
          {isRunActive(latest) ? (
            <button
              className="inline-flex items-center gap-1 text-xs px-2 py-1 border border-slate-300 dark:border-slate-600 rounded hover:bg-slate-50 dark:hover:bg-gray-700 disabled:opacity-50"
              disabled={latest.stop_requested || stop.isPending}
              onClick={() => askStop(latest)}
            >
              <Square size={12} /> Stop
            </button>
          ) : (
            (latest.status === 'stopped' || latest.status === 'failed') && (
              <button
                className="inline-flex items-center gap-1 text-xs px-2 py-1 border border-slate-300 dark:border-slate-600 rounded hover:bg-slate-50 dark:hover:bg-gray-700 disabled:opacity-50"
                disabled={resume.isPending || readOnly}
                onClick={() => resumeOnce(latest)}
              >
                <Play size={12} /> Resume
              </button>
            )
          )}
        </div>
      )}
      <ConfirmDialog
        open={asking !== null}
        onClose={() => setAsking(null)}
        onConfirm={() => {
          if (asking) stop.mutate(asking.run);
          setAsking(null);
        }}
        title="Stop now?"
        message={asking?.loses ?? ''}
        confirmLabel="Stop"
        cancelLabel="Keep going"
        danger
      />
      <ConfirmDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        onConfirm={() => {
          if (deleting) remove.mutate(deleting.object);
          setDeleting(null);
        }}
        title="Delete this tracked object?"
        message={deleting ? `Delete ${deleting.name} from every ${naming.word}?` : ''}
        confirmLabel="Delete"
        danger
      />

      {others > 0 && (
        <p className="text-xs text-slate-500 dark:text-slate-400">
          {others === 1 ? 'Someone else is tracking' : `${others} people are tracking`} this sample.
        </p>
      )}

      {!active && (
        <div className="space-y-2">
          <label className="block text-xs text-slate-500 dark:text-slate-400">
            Label
            <select
              className={field}
              data-own-keys
              value={chosen?.id ?? ''}
              {...keysBack.props}
              onChange={(e) => {
                setLabelId(e.target.value);
                keysBack.picked(e.currentTarget);
              }}
            >
              <option value="">All labels</option>
              {labelChoices.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </select>
          </label>
          {modelLine && <p className="text-xs text-slate-500 dark:text-slate-400">{modelLine}</p>}
          <FrameRangeFields
            wordInLabels
            min={naming.show(first)}
            max={naming.show(last)}
            from={{
              value: String(naming.show(from)),
              title: `The current ${naming.word}`,
            }}
            to={{
              value: to === '' ? '' : String(naming.show(to)),
              placeholder: String(naming.show(last)),
              onChange: (typed) => setTo(typed === '' ? '' : naming.read(Number(typed))),
              onPin: () => setTo(currentFrame),
            }}
          />
          {/* A sample at a reduced frame rate is tracked on its own frames, or
              on every frame of the video between them (FramesChoice). */}
          {reduced && <FramesChoice className={field} />}
          <button
            className="w-full inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded bg-slate-700 dark:bg-slate-500 text-white hover:bg-slate-800 dark:hover:bg-slate-600 disabled:opacity-50"
            disabled={start.isPending || readOnly || problem != null}
            title={readOnly ? readOnlyMessage : undefined}
            onClick={startRun}
          >
            <Play size={14} />
            {begins != null && problem == null
              ? `Track from ${naming.word} ${naming.show(begins).toLocaleString()} to ${naming.show(hi).toLocaleString()}`
              : 'Track'}
          </button>
          {problem && <p className="text-xs text-amber-700 dark:text-amber-300">{problem}</p>}
        </div>
      )}

      {/* Shown only while some object still has frames to see. */}
      {listed.length > 0 && (
        <div className="space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-600 dark:text-slate-300">
              Tracked objects
            </span>
            <span className="inline-flex items-center gap-2">
              {/* preventDefault on mousedown keeps the checkbox from taking the
                  focus. A focused checkbox would make the editor ignore its
                  keys (Q, E, the numbers), and Space would toggle it. */}
              <label
                className="text-xs text-slate-500 dark:text-slate-400 inline-flex items-center gap-1"
                onMouseDown={(e) => e.preventDefault()}
              >
                <input
                  type="checkbox"
                  checked={shown}
                  onChange={(e) => setShown(e.target.checked)}
                />
                Show
              </label>
            </span>
          </div>
          <ul className="space-y-1">
            {listed.map((o) => {
              const label = labels[o.label_id];
              const name = nameOf(o);
              const toSee = left.get(o.id);
              const own = objectInLayer(o, layer);
              const lastFrame = o.end_frame ?? o.last_frame ?? o.start_frame;
              return (
                <li
                  key={o.id}
                  className="flex items-center gap-2 bg-white dark:bg-gray-900 border border-slate-100 dark:border-slate-700 rounded px-2 py-1"
                >
                  <span
                    className="w-2.5 h-2.5 rounded-full shrink-0"
                    style={{ backgroundColor: label?.color ?? '#888888' }}
                  />
                  <span className="flex-1 min-w-0">
                    <span className="block truncate">{name}</span>
                    <button
                      className="block text-left text-xs text-slate-500 dark:text-slate-400 hover:underline"
                      title={
                        toSee?.first != null
                          ? `Go to the first ${naming.word} left to see`
                          : `Go to its last ${naming.word}`
                      }
                      onClick={() =>
                        usePlaybackStore.getState().goToFrame(toSee?.first ?? lastFrame)
                      }
                    >
                      {naming.Word}s {naming.show(o.first_frame ?? o.start_frame).toLocaleString()}{' '}
                      to {naming.show(lastFrame).toLocaleString()}
                      {o.end_frame != null ? ' (ended)' : ''}
                      {toSee ? `, ${toSee.left.toLocaleString()} left to see` : ''}
                    </button>
                  </span>
                  {own && !readOnly && (
                    <>
                      <button
                        className="text-xs px-1.5 py-0.5 border border-slate-200 dark:border-slate-700 rounded hover:bg-slate-50 dark:hover:bg-gray-700 disabled:opacity-40"
                        disabled={currentFrame < o.start_frame}
                        title={
                          currentFrame < o.start_frame
                            ? `It starts on ${naming.word} ${naming.show(o.start_frame).toLocaleString()}.`
                            : `End it on ${naming.word} ${naming.show(currentFrame).toLocaleString()}. Its shapes after that ${naming.word} are deleted.`
                        }
                        onClick={() => endHere.mutate(o)}
                      >
                        End here
                      </button>
                      <button
                        className="p-1 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 disabled:opacity-40"
                        title={`Add all its shapes to ${whereShapesGo(o)} now (up to To, if set)`}
                        aria-label={`Add ${name} to ${o.is_final ? 'the final set' : 'my annotations'}`}
                        disabled={accept.isPending || !!active}
                        onClick={() => accept.mutate(o)}
                      >
                        <Check size={13} />
                      </button>
                      <button
                        className="p-1 text-slate-400 hover:text-red-600"
                        title="Delete this tracked object"
                        aria-label={`Delete ${name}`}
                        onClick={() => setDeleting({ object: o, name })}
                      >
                        <Trash2 size={13} />
                      </button>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
          {accepted.length > 0 && (
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Accepted: {accepted.map(nameOf).join(', ')}.
            </p>
          )}
          <p className="text-xs text-slate-500 dark:text-slate-400">
            To fix a shape, change it, then track again from that {naming.word}.
          </p>
        </div>
      )}
    </div>
  );
}
