import { frameNaming, useFrameNaming } from '../../lib/frameNaming';
import { formatRemaining } from '@/lib/time';
import { useEffect, useId, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, ScanSearch, Square } from 'lucide-react';
import { getDetectorChoice, listDetectors, type DetectorModel } from '../../api/ai';
import {
  isDetectionActive,
  startDetectionRun,
  stopDetectionRun,
  type DetectionRun,
} from '../../api/detection';
import type { Label } from '../../api/labels';
import { refreshDetection } from '../../hooks/useDetection';
import { useStartServerRun } from '../../hooks/useStartServerRun';
import { framesInRun } from '../../lib/runFrames';
import { detectorChoiceKey } from '../../lib/yoloTraining';
import { useAnnotationStore, usePlaybackStore } from '../../stores/editor';
import { effectiveEnd } from '../../stores/editor/playbackStore';
import { scanWindow } from '../../stores/editor/scanStore';
import { useToastStore } from '../../stores/toastStore';
import { errorCode, extractErrorMessage, httpStatus } from '@/lib/apiErrors';
import { ErrorCode } from '@/lib/errorCodes';
import { pausedHover } from '../../lib/trackingRun';
import { parseWholeNumber } from '../../lib/wholeNumber';
import FrameRangeFields, { FrameStepField } from './FrameRangeFields';
import {
  checkboxKeysBack,
  numberBoxKeys,
  useKeysBackAfterPick,
} from '../../hooks/editor/keysBackAfterPick';
import type { Sample } from '@/types';
import { useMutateOnce } from '../../hooks/useMutateOnce';

/** The lowest confidence threshold the server accepts. Below it, a frame fills
 *  up with low-confidence guesses. */
const MIN_CONFIDENCE = 0.05;

interface Props {
  sample: Sample;
  workspaceId: string;
  /** The workspace's labels. A detector label that has been deleted from the
   *  workspace is not offered. */
  labels: Label[];
  /** The user's latest run on this sample (from useDetection): null if there
   *  is none, undefined while it is loading. */
  run: DetectionRun | null | undefined;
  /** Saves the user's unsaved work, because a run replaces boxes on the server
   *  and the page then reloads them from there. Resolves to whether the save
   *  worked. */
  save: () => Promise<boolean>;
  /** Boxes a run found that the page does not show yet, because there was
   *  unsaved work when it ended. Null when there are none. */
  unseenBoxes: number | null;
  /** Saves, then the page loads the unseen boxes. */
  onShowBoxes: () => Promise<unknown>;
}

function boxesFound(n: number): string {
  return `${n.toLocaleString()} ${n === 1 ? 'box' : 'boxes'} found`;
}

function runLine(run: DetectionRun): string {
  const active = isDetectionActive(run);
  if (active && run.stop_requested) return 'Stopping…';
  if (active && run.waiting_for) return run.waiting_for;
  if (!active && run.error) return run.error;
  switch (run.status) {
    case 'queued':
      return 'Waiting to start…';
    case 'running':
      return run.seconds_left != null
        ? `Detecting, ${formatRemaining(run.seconds_left)} left`
        : 'Detecting…';
    case 'stopped':
      return 'Stopped. Boxes found so far are kept.';
    case 'failed':
      return 'Stopped.';
    default:
      return 'Done.';
  }
}

/** Names as a list: "A", "A and B", "A, B and C". */
function listed(names: string[]): string {
  return names.length < 2
    ? (names[0] ?? '')
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** What a detector finds, and its score on its validation frames. */
function detectorLine(detector: DetectorModel, usable: Label[]): string {
  const finds = usable.length
    ? `Finds ${usable.map((l) => l.name).join(', ')}.`
    : 'Its labels were deleted from this workspace.';
  // Shown as in the model list.
  const score = detector.map50 != null ? ` mAP50: ${detector.map50.toFixed(2)}.` : '';
  return finds + score;
}

/** What a run uses: the detectors, and each label with its own detector when
 *  the run finds each label with the detector chosen for it. */
interface Plan {
  models: DetectorModel[];
  pairs: { model_id: string; label_id: string }[] | null;
}

/** Runs one or several trained detectors over the sample's frames on the
 *  server. The boxes they find become the user's own annotations, and the
 *  page loads them when the run ends. Labels with a detector chosen on the
 *  Models page are found with it, unless the user chooses the detectors. */
export default function DetectionPanel({
  sample,
  workspaceId,
  labels,
  run,
  save,
  unseenBoxes,
  onShowBoxes,
}: Props) {
  // On a CT scan, slices are counted from 1 (lib/frameNaming).
  const naming = useFrameNaming();
  const toast = useToastStore((s) => s.add);
  const currentFrame = usePlaybackStore((s) => s.currentFrame);
  const rangeStart = usePlaybackStore((s) => s.rangeStart);
  const rangeEnd = usePlaybackStore((s) => s.rangeEnd);
  const totalFrames = usePlaybackStore((s) => s.totalFrames);
  const keyframes = usePlaybackStore((s) => s.keyframes);
  const clips = usePlaybackStore((s) => s.clips);
  const readOnly = useAnnotationStore((s) => s.readOnly);
  const readOnlyMessage = useAnnotationStore((s) => s.readOnlyMessage);
  const isSaving = useAnnotationStore((s) => s.isSaving);
  // The labels a Track run of the user tracks are locked while it runs, and
  // detected boxes would be mixed into it, so Detect of those labels waits
  // until the run ends.
  const shapesLocked = useAnnotationStore((s) => s.shapesLocked);
  const lockedLabelIds = useAnnotationStore((s) => s.lockedLabelIds);

  const queryClient = useQueryClient();
  const detectors = useQuery({
    queryKey: ['detectors', workspaceId],
    queryFn: () => listDetectors(workspaceId),
  });
  const detectorChoice = useQuery({
    queryKey: detectorChoiceKey(workspaceId),
    queryFn: () => getDetectorChoice(workspaceId),
  });
  // 'label': each label with its own detector. 'pick': the detectors ticked
  // below. Null until the user switches: each label's own detector when any
  // label has one.
  const [mode, setMode] = useState<'label' | 'pick' | null>(null);

  // The ticked detectors. Null until the user changes the selection, which
  // means the first detector only. Several detectors can be ticked, so that
  // finding every object takes one run instead of one run per detector.
  const [picked, setPicked] = useState<string[] | null>(null);
  const [labelId, setLabelId] = useState('');
  const detectorsHeading = useId();
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [step, setStep] = useState(1);
  const [confidence, setConfidence] = useState('0.7');
  // As in the Track panel, these controls give the keyboard back to the
  // editor once used.
  const keysBack = useKeysBackAfterPick();

  const list = detectors.data ?? [];
  // A detector that has been deleted drops out.
  const ticked = list.filter((d) => (picked == null ? d === list[0] : picked.includes(d.model_id)));
  // Only current shape labels count: the server ignores a label that has been
  // deleted or is no longer a shape label.
  const shapeLabels = useMemo(
    () => new Map(labels.filter((l) => l.label_type === 'shape').map((l) => [l.id, l])),
    [labels],
  );
  const usableOf = (d: DetectorModel) =>
    d.classes.flatMap((c) => {
      // An uploaded detector's classes left without a label are never looked for.
      const label = c.label_id ? shapeLabels.get(c.label_id) : undefined;
      return label ? [label] : [];
    });
  // Each label's own detector, chosen on the Models page, when it is still in
  // the list and still finds the label.
  const defaults = [...shapeLabels.values()].flatMap((label) => {
    const id = detectorChoice.data?.labels[label.id];
    const detector = id ? list.find((d) => d.model_id === id) : undefined;
    return detector && usableOf(detector).some((l) => l.id === label.id)
      ? [{ label, detector }]
      : [];
  });
  // Back to ticking when no label has a detector any more, even after "Detector for each label".
  const byLabel = mode !== 'pick' && defaults.length > 0;
  // Every label the ticked detectors find, each once.
  const usable = byLabel
    ? defaults.map((p) => p.label)
    : [...new Map(ticked.flatMap(usableOf).map((l) => [l.id, l] as const)).values()];
  const chosen = usable.find((l) => l.id === labelId) ?? null;
  const pairs = byLabel ? defaults.filter((p) => chosen == null || p.label.id === chosen.id) : null;
  // The detectors that have something to look for. A detector that finds only
  // labels other than the chosen one is left out.
  const running = pairs
    ? [...new Set(pairs.map((p) => p.detector))]
    : ticked.filter((d) => usableOf(d).some((l) => chosen == null || l.id === chosen.id));
  // A label found by two of the detectors gets a box from each, because model
  // output is not filtered, so the user is warned.
  const shared = pairs
    ? []
    : usable.filter(
        (l) =>
          (chosen == null || l.id === chosen.id) &&
          running.filter((d) => usableOf(d).some((u) => u.id === l.id)).length > 1,
      );

  // A sample made of separate frames uses those frames, whatever its range is.
  const first = keyframes?.length ? keyframes[0]! : rangeStart;
  const end = effectiveEnd({ totalFrames, rangeEnd });
  const last = keyframes?.length
    ? keyframes[keyframes.length - 1]!
    : Number.isFinite(end)
      ? end
      : null;
  // The inputs contain numbers as shown to the user (on a CT scan, slices
  // count from 1), so convert them to stored frame numbers.
  const asFrame = (v: number | null | undefined) => (v == null ? v : naming.read(v));
  const fromFrame = asFrame(parseWholeNumber(from));
  const toFrame = asFrame(parseWholeNumber(to));
  const threshold = Number(confidence);
  const confidenceOk = confidence.trim() !== '' && threshold >= MIN_CONFIDENCE && threshold <= 1;
  const lo = fromFrame ?? first;
  const hi = toFrame ?? last;
  // Count only the sample's own frames, so a range that extends past the
  // sample is not counted in full.
  const count =
    fromFrame === undefined || toFrame === undefined
      ? null
      : framesInRun(
          Math.max(lo, first),
          hi == null || last == null ? hi : Math.min(hi, last),
          step,
          { keyframes, clips },
        );

  // Problems are shown here, before the save, rather than refused by the
  // server afterwards.
  const lockedHere =
    !!shapesLocked &&
    (lockedLabelIds === null ||
      (chosen ? [chosen] : usable).some((l) => lockedLabelIds.includes(l.id)));
  const problem = lockedHere
    ? lockedLabelIds === null
      ? 'Your Track run is going: Detect can be used once it ends.'
      : shapesLocked
    : // Until each label's detector is known, Detect would run the first detector instead.
      detectorChoice.isPending
      ? 'Loading the detectors…'
      : running.length === 0
        ? 'Choose a detector.'
        : fromFrame === undefined || toFrame === undefined
          ? `Type whole ${naming.word} numbers.`
          : fromFrame != null && toFrame != null && fromFrame > toFrame
            ? 'From is after To.'
            : last != null && (lo < first || (toFrame ?? last) > last)
              ? `This sample has ${naming.span(first, last)}.`
              : count === 0
                ? `No ${naming.word} of this sample is in that stretch.`
                : !confidenceOk
                  ? 'Choose a confidence from 0.05 to 1.'
                  : null;

  const active = isDetectionActive(run);

  // A run that ended on a refusal (its detector deleted, for one) may leave a
  // detector in the list that no longer exists: the list is read again.
  const endedOnError = !!run && !active && !!run.error;
  useEffect(() => {
    if (endedOnError) void queryClient.invalidateQueries({ queryKey: ['detectors', workspaceId] });
  }, [endedOnError, run?.id, queryClient, workspaceId]);

  const failed = (err: unknown, what: string) =>
    toast('error', extractErrorMessage(err, `Could not ${what}.`), { cause: err });

  const start = useStartServerRun<Plan, DetectionRun>({
    knownRuns: run ? [run.id] : [],
    save,
    notSaved: 'Your changes could not be saved, so detection was not started.',
    start: (plan) =>
      startDetectionRun({
        sample_id: sample.id,
        workspace_id: workspaceId,
        ...(plan.pairs
          ? { pairs: plan.pairs }
          : {
              model_ids: plan.models.map((m) => m.model_id),
              ...(chosen ? { label_ids: [chosen.id] } : {}),
            }),
        ...(fromFrame != null ? { start_frame: fromFrame } : {}),
        ...(toFrame != null ? { end_frame: toFrame } : {}),
        step,
        confidence: threshold,
        // For a CT, the detector sees the slices with the window currently on screen.
        ...scanWindow(),
      }),
    started: 'Detection started.',
    failed: 'Could not start detection.',
    refresh: (started) => refreshDetection(sample.id, started),
    // The detector was deleted in the meantime: reload the detector list and
    // tell the user to choose again.
    onRefused: (err, plan) => {
      if (httpStatus(err) !== 404 || errorCode(err) !== ErrorCode.MODEL_NOT_FOUND) return false;
      void queryClient.invalidateQueries({ queryKey: ['detectors', workspaceId] });
      toast(
        'error',
        plan.models.length === 1
          ? 'That detector was deleted.'
          : 'One of those detectors was deleted.',
      );
      return true;
    },
  });
  const startOnce = useMutateOnce(start);
  const stop = useMutation({
    mutationFn: (r: DetectionRun) => stopDetectionRun(r.id),
    onSuccess: (stopped) => refreshDetection(sample.id, stopped),
    onError: (err) => {
      failed(err, 'stop detection');
      void refreshDetection(sample.id);
    },
  });

  const percent = run ? Math.round((100 * run.frames_done) / Math.max(1, run.frames_total)) : 0;
  const field =
    'w-full border border-slate-200 dark:border-slate-700 rounded px-2 py-1 text-sm dark:bg-gray-950 dark:[color-scheme:dark]';

  return (
    <div className="h-full overflow-y-auto p-3 space-y-3 text-sm text-slate-700 dark:text-slate-200">
      <p className="text-xs text-slate-500 dark:text-slate-400">
        Find objects with trained detectors. Boxes are added to your annotations, and Track can
        start from them directly.
      </p>

      {unseenBoxes != null && (
        <div
          role="status"
          className="border border-amber-200 dark:border-amber-800 rounded bg-amber-50 dark:bg-amber-950 p-2 space-y-2 text-xs text-amber-900"
        >
          <p>{boxesFound(unseenBoxes)}. Save your work to see them.</p>
          <button
            className="inline-flex items-center gap-1 px-2 py-1 border border-amber-300 dark:border-amber-700 rounded bg-white dark:bg-gray-900 hover:bg-amber-100 dark:hover:bg-amber-900 disabled:opacity-50"
            disabled={isSaving}
            onClick={() => void onShowBoxes()}
          >
            Save and show them
          </button>
        </div>
      )}

      {run && (
        <div
          className="border border-slate-200 dark:border-slate-700 rounded bg-white dark:bg-gray-900 p-2 space-y-2"
          role="status"
        >
          <div className="flex items-center gap-2">
            {active && (
              <Loader2 size={14} className="animate-spin text-slate-500 dark:text-slate-400" />
            )}
            <span className="flex-1" title={pausedHover(runLine(run))}>
              {runLine(run)}
            </span>
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400">
            {run.model_name}, {frameNaming().words}{' '}
            {frameNaming().show(run.start_frame).toLocaleString()} to{' '}
            {frameNaming().show(run.end_frame).toLocaleString()}
          </div>
          {run.status !== 'done' && (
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
                {run.frames_done.toLocaleString()} of {run.frames_total.toLocaleString()}{' '}
                {frameNaming().words}
              </div>
            </>
          )}
          <div className="text-xs text-slate-600 dark:text-slate-300">{boxesFound(run.boxes)}</div>
          {active && (
            <button
              className="inline-flex items-center gap-1 text-xs px-2 py-1 border border-slate-300 dark:border-slate-600 rounded hover:bg-slate-50 dark:hover:bg-gray-700 disabled:opacity-50"
              disabled={run.stop_requested || stop.isPending}
              onClick={() => stop.mutate(run)}
            >
              <Square size={12} /> Stop
            </button>
          )}
        </div>
      )}

      {!active &&
        (detectors.isPending ? (
          <p className="text-xs text-slate-500 dark:text-slate-400">Loading detectors…</p>
        ) : detectors.isError ? (
          <div className="space-y-1">
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {extractErrorMessage(detectors.error, 'The detectors could not be loaded.')}
            </p>
            <button
              className="text-xs px-2 py-1 border border-slate-300 dark:border-slate-600 rounded hover:bg-slate-50 dark:hover:bg-gray-700"
              onClick={() => void detectors.refetch()}
            >
              Try again
            </button>
          </div>
        ) : list.length === 0 ? (
          <p className="text-xs text-slate-500 dark:text-slate-400">
            No detector yet. A manager can train one in Fine-tune.
          </p>
        ) : (
          <div className="space-y-2">
            {byLabel ? (
              <div className="space-y-1" role="group" aria-labelledby={detectorsHeading}>
                <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                  <span id={detectorsHeading}>Detector for each label</span>
                  <button
                    className="hover:text-slate-700 dark:hover:text-slate-200 hover:underline"
                    onClick={() => setMode('pick')}
                  >
                    Choose detectors
                  </button>
                </div>
                <ul
                  aria-labelledby={detectorsHeading}
                  className="border border-slate-200 dark:border-slate-700 rounded bg-white dark:bg-gray-900 divide-y divide-slate-100 dark:divide-slate-700"
                >
                  {defaults.map(({ label, detector }) => (
                    <li key={label.id} className="flex items-center gap-2 px-2 py-1.5">
                      <span
                        className="h-2.5 w-2.5 flex-shrink-0 rounded-full"
                        style={{ backgroundColor: label.color }}
                      />
                      <span className="shrink-0 text-slate-700 dark:text-slate-200">
                        {label.name}
                      </span>
                      <span
                        className="ml-auto min-w-0 truncate text-xs text-slate-500 dark:text-slate-400"
                        title={detector.name}
                      >
                        {detector.name}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <div className="space-y-1" role="group" aria-labelledby={detectorsHeading}>
                <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                  <span id={detectorsHeading}>{list.length === 1 ? 'Detector' : 'Detectors'}</span>
                  {defaults.length > 0 && (
                    <button
                      className="hover:text-slate-700 dark:hover:text-slate-200 hover:underline"
                      onClick={() => setMode('label')}
                    >
                      Detector for each label
                    </button>
                  )}
                  {list.length > 1 && (
                    <button
                      className="hover:text-slate-700 dark:hover:text-slate-200 hover:underline disabled:opacity-40 disabled:no-underline"
                      disabled={ticked.length === list.length}
                      onClick={() => setPicked(list.map((d) => d.model_id))}
                    >
                      All detectors
                    </button>
                  )}
                </div>
                {list.map((d) => (
                  <label
                    key={d.model_id}
                    className="flex items-start gap-2 border border-slate-200 dark:border-slate-700 rounded bg-white dark:bg-gray-900 px-2 py-1.5 cursor-pointer hover:bg-slate-50 dark:hover:bg-gray-700"
                    {...checkboxKeysBack}
                  >
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={ticked.includes(d)}
                      onChange={(e) => {
                        const ids = ticked.map((t) => t.model_id).filter((id) => id !== d.model_id);
                        setPicked(e.target.checked ? [...ids, d.model_id] : ids);
                      }}
                    />
                    <span className="min-w-0">
                      <span className="block break-words text-slate-700 dark:text-slate-200">
                        {d.name}
                      </span>
                      {d.description && (
                        <span className="block break-words text-xs text-slate-600 dark:text-slate-300">
                          {d.description}
                        </span>
                      )}
                      <span className="block text-xs text-slate-500 dark:text-slate-400">
                        {detectorLine(d, usableOf(d))}
                      </span>
                    </span>
                  </label>
                ))}
              </div>
            )}

            <label className="block text-xs text-slate-500 dark:text-slate-400">
              Label
              <select
                className={field}
                data-own-keys
                value={chosen?.id ?? ''}
                disabled={usable.length === 0}
                {...keysBack.props}
                onChange={(e) => {
                  setLabelId(e.target.value);
                  keysBack.picked(e.currentTarget);
                }}
              >
                <option value="">All labels</option>
                {usable.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                  </option>
                ))}
              </select>
            </label>
            {shared.length > 0 && (
              <p className="text-xs text-amber-700 dark:text-amber-300">
                {shared.length === 1
                  ? `${shared[0]!.name} is found by more than one detector you chose: each adds its own boxes.`
                  : `${listed(shared.map((l) => l.name))} are each found by more than one detector you chose: each adds its own boxes.`}
              </p>
            )}

            <div className="space-y-1">
              <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                <span>{naming.Words}</span>
                <button
                  className="hover:text-slate-700 dark:hover:text-slate-200 hover:underline disabled:opacity-40 disabled:no-underline"
                  disabled={from === '' && to === ''}
                  onClick={() => {
                    setFrom('');
                    setTo('');
                  }}
                >
                  All {naming.words}
                </button>
              </div>
              <FrameRangeFields
                min={naming.show(first)}
                max={last != null ? naming.show(last) : undefined}
                from={{
                  value: from,
                  placeholder: String(naming.show(first)),
                  onChange: setFrom,
                  onPin: () => setFrom(String(naming.show(currentFrame))),
                }}
                to={{
                  value: to,
                  placeholder: last != null ? String(naming.show(last)) : '',
                  onChange: setTo,
                  onPin: () => setTo(String(naming.show(currentFrame))),
                }}
              />
            </div>

            {/* A sample of separate frames is detected on every one of its frames,
                so no step is offered. */}
            {!keyframes?.length && (
              <FrameStepField
                step={step}
                onChange={setStep}
                keysBack={keysBack}
                className={field}
              />
            )}

            <label className="block text-xs text-slate-500 dark:text-slate-400">
              Confidence
              <input
                type="number"
                className={field}
                min={MIN_CONFIDENCE}
                max={1}
                step={0.05}
                value={confidence}
                onKeyDown={numberBoxKeys}
                onChange={(e) => setConfidence(e.target.value)}
              />
            </label>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              0.05 to 1. Higher means fewer, surer boxes.
            </p>

            <button
              className="w-full inline-flex items-center justify-center gap-1 px-3 py-1.5 rounded bg-slate-700 dark:bg-slate-500 text-white hover:bg-slate-800 dark:hover:bg-slate-600 disabled:opacity-50"
              disabled={start.isPending || readOnly || running.length === 0 || problem != null}
              title={readOnly ? readOnlyMessage : undefined}
              onClick={() =>
                startOnce({
                  models: running,
                  pairs:
                    pairs?.map((p) => ({
                      model_id: p.detector.model_id,
                      label_id: p.label.id,
                    })) ?? null,
                })
              }
            >
              <ScanSearch size={14} />
              {count != null
                ? `Detect on ${naming.count(count)}`
                : `Detect on these ${naming.words}`}
            </button>
            {problem && <p className="text-xs text-amber-700 dark:text-amber-300">{problem}</p>}
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Running it again on the same {naming.words} replaces the boxes it found. Boxes you
              drew stay.
            </p>
          </div>
        ))}
    </div>
  );
}
