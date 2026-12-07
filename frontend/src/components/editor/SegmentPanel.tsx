import { useMemo, useState } from 'react';
import { formatRemaining } from '@/lib/time';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import {
  fetchSegmentStructures,
  isSegmentActive,
  segmentPercent,
  startSegmentRun,
  stopSegmentRun,
  type SegmentRun,
} from '../../api/segment';
import type { Label } from '../../api/labels';
import { refreshSegment } from '../../hooks/useSegment';
import { useStartServerRun } from '../../hooks/useStartServerRun';
import { matchStructures, structureName } from '../../lib/segmentMatch';
import { useToastStore } from '../../stores/toastStore';
import { useAnnotationStore } from '../../stores/editor';
import { extractErrorMessage } from '@/lib/apiErrors';
import type { Sample } from '@/types';
import { checkboxKeysBack, useKeysBackAfterPick } from '../../hooks/editor/keysBackAfterPick';
import { useMutateOnce } from '../../hooks/useMutateOnce';

interface Props {
  sample: Sample;
  /** The workspace's labels. Only the shape labels are listed. */
  labels: Label[];
  /** The user's latest run on this sample (from useSegment): null if there is
   *  none, undefined while it is loading. */
  run: SegmentRun | null | undefined;
  /** Saves the user's unsaved changes. Resolves to true if the save succeeded. */
  save: () => Promise<boolean>;
  /** Number of outlines the last run added that the page does not show yet,
   *  because the user had unsaved changes when the run ended. Null when there
   *  are none. */
  unseenShapes: number | null;
  onShowShapes: () => Promise<unknown>;
}

/** What a label is set to find: 'auto' (the structures matched from its
 *  name), 'none', or the name of one structure. */
type Choice = string;

function runLine(run: SegmentRun): string {
  if (run.status === 'queued') return run.waiting_for ?? 'Waiting to start…';
  if (run.status === 'running') {
    const what = run.waiting_for ?? run.stage ?? 'Starting…';
    return run.seconds > 0 ? `${what} (${Math.round(run.seconds)} s)` : what;
  }
  if (run.status === 'done') {
    const n = run.shapes;
    return `Added ${n.toLocaleString()} outline${n === 1 ? '' : 's'} in ${Math.round(run.seconds)} s.`;
  }
  return run.error ?? (run.status === 'stopped' ? 'Stopped.' : 'Stopped by an error.');
}

/**
 * Runs TotalSegmentator on the whole scan. Each shape label is set to the
 * anatomical structures it stands for (matched from its name, or chosen by
 * the user), and the outlines found are added to the user's own shapes, as
 * AI Segment's are. Shown only for a CT scan in a CT scans workspace.
 */
export default function SegmentPanel({
  sample,
  labels,
  run,
  save,
  unseenShapes,
  onShowShapes,
}: Props) {
  const toast = useToastStore((s) => s.add);
  // On a sample the page shows read-only (approved, or under review for its
  // annotator), the server refuses a run: say so before any request.
  const readOnly = useAnnotationStore((s) => s.readOnly);
  const readOnlyMessage = useAnnotationStore((s) => s.readOnlyMessage);
  const { data: offered } = useQuery({
    queryKey: ['segment-structures'],
    queryFn: fetchSegmentStructures,
    staleTime: 5 * 60_000,
  });
  const structures = useMemo(() => offered?.structures ?? [], [offered]);
  const shapeLabels = labels.filter((l) => l.label_type === 'shape' && !l.free_text);
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [fine, setFine] = useState(false);
  // Gives keyboard focus back to the editor after a pick, so that a focused
  // list does not take editor keys such as Q and E (E would select Esophagus).
  const keysBack = useKeysBackAfterPick();

  const found = (label: Label): string[] => {
    const choice = choices[label.id] ?? 'auto';
    if (choice === 'none') return [];
    if (choice === 'auto') return matchStructures(label.name, structures);
    return [choice];
  };
  const pairs = shapeLabels.flatMap((l) =>
    found(l).map((structure) => ({ structure, label_id: l.id })),
  );
  const twice = pairs.map((p) => p.structure).filter((s, i, all) => all.indexOf(s) !== i);
  const active = isSegmentActive(run);
  // A Track run of the user locks the shapes of the labels it tracks, and the
  // outlines found would be mixed into them, so TotalSegmentator waits when it
  // would write one of those labels.
  const shapesLocked = useAnnotationStore((s) => s.shapesLocked);
  const lockedLabelIds = useAnnotationStore((s) => s.lockedLabelIds);
  const lockedWhy =
    shapesLocked &&
    (lockedLabelIds === null || pairs.some((p) => lockedLabelIds.includes(p.label_id)))
      ? lockedLabelIds === null
        ? 'Your Track run is going: TotalSegmentator can be used once it ends.'
        : shapesLocked
      : null;

  const start = useStartServerRun<void, SegmentRun>({
    knownRuns: run ? [run.id] : [],
    save,
    notSaved: 'Your changes could not be saved, so TotalSegmentator was not started.',
    start: () => startSegmentRun(sample.id, { structures: pairs, fast: !fine }),
    started: 'TotalSegmentator started. You can close this page.',
    failed: 'TotalSegmentator could not start',
    refresh: (started) => refreshSegment(sample.id, started),
  });
  const startOnce = useMutateOnce(start);
  const stop = useMutation({
    mutationFn: () => stopSegmentRun(run!.id),
    onSuccess: (stopped) => void refreshSegment(sample.id, stopped),
    onError: (err) => toast('error', extractErrorMessage(err, 'Could not stop it'), { cause: err }),
  });

  if (offered && !offered.available) {
    return (
      <div className="p-3 text-sm text-slate-600 dark:text-slate-300">
        TotalSegmentator is not running on this server. Ask whoever runs it to start the
        &ldquo;totalseg&rdquo; service.
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-3 text-sm text-slate-700 dark:text-slate-200">
      <p className="text-xs text-slate-500 dark:text-slate-400">
        Finds organs, bones and vessels on every slice of this sample. If you run it again, the
        shapes it added previously for the same labels and that were not modified will be replaced.
      </p>

      {shapeLabels.length === 0 ? (
        <p className="text-xs text-slate-500 dark:text-slate-400">
          This workspace has no shape labels yet. Add labels such as Liver or Kidney in Labels &amp;
          Models.
        </p>
      ) : (
        <ul className="space-y-1.5" aria-label="What each label finds">
          {shapeLabels.map((label) => {
            const auto = matchStructures(label.name, structures);
            const choice = choices[label.id] ?? 'auto';
            return (
              <li key={label.id} className="flex items-center gap-2">
                <span
                  className="h-3 w-3 flex-shrink-0 rounded-sm"
                  style={{ background: label.color }}
                />
                <span className="w-20 flex-shrink-0 truncate" title={label.name}>
                  {label.name}
                </span>
                <select
                  data-own-keys
                  aria-label={`What ${label.name} finds`}
                  value={choice === 'auto' && auto.length === 0 ? 'none' : choice}
                  {...keysBack.props}
                  onChange={(e) => {
                    setChoices({ ...choices, [label.id]: e.target.value });
                    keysBack.picked(e.currentTarget);
                  }}
                  disabled={active}
                  className="min-w-0 flex-1 rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-gray-950 px-1 py-0.5 text-xs dark:[color-scheme:dark]"
                >
                  <option value="none">Nothing</option>
                  {auto.length > 0 && (
                    <option value="auto">{auto.map(structureName).join(' + ')}</option>
                  )}
                  {structures.map((s) => (
                    <option key={s} value={s}>
                      {structureName(s)}
                    </option>
                  ))}
                </select>
              </li>
            );
          })}
        </ul>
      )}

      <label className="flex items-start gap-2 text-xs" {...checkboxKeysBack}>
        <input
          type="checkbox"
          checked={fine}
          onChange={(e) => setFine(e.target.checked)}
          disabled={active}
          className="mt-0.5"
        />
        <span>
          Finer outlines (1.5 mm). Much slower without a graphics card: minutes to an hour, against
          about a minute.
        </span>
      </label>

      {twice.length > 0 && (
        <p className="text-xs text-red-600 dark:text-red-400">
          {structureName(twice[0]!)} is chosen for two labels: choose it for one only.
        </p>
      )}

      {active ? (
        <div className="space-y-2">
          <p
            className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300"
            aria-live="polite"
          >
            <Loader2 size={12} className="animate-spin" />
            {runLine(run!)}
          </p>
          {run!.status === 'running' && !run!.waiting_for && (
            <div className="flex items-center gap-2">
              <div
                className="h-1.5 flex-1 bg-slate-100 dark:bg-gray-900 rounded overflow-hidden"
                role="progressbar"
                aria-valuenow={segmentPercent(run!)}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  className="h-full bg-slate-600 dark:bg-slate-400"
                  style={{ width: `${segmentPercent(run!)}%` }}
                />
              </div>
              <span className="text-xs tabular-nums text-slate-500 dark:text-slate-400">
                {segmentPercent(run!)}%
                {run!.seconds_left != null && `, ${formatRemaining(run!.seconds_left)} left`}
              </span>
            </div>
          )}
          <button
            type="button"
            onClick={() => stop.mutate()}
            disabled={stop.isPending || run!.stop_requested}
            className="btn-secondary w-full"
          >
            {run!.stop_requested ? 'Stopping…' : 'Stop'}
          </button>
        </div>
      ) : (
        <>
          <button
            type="button"
            onClick={() => startOnce()}
            disabled={
              pairs.length === 0 ||
              twice.length > 0 ||
              start.isPending ||
              !offered ||
              readOnly ||
              lockedWhy != null
            }
            title={readOnly ? readOnlyMessage : undefined}
            className="btn-primary w-full"
          >
            {start.isPending
              ? 'Starting…'
              : pairs.length === 0
                ? 'Choose what to find'
                : `Find ${pairs.length} structure${pairs.length === 1 ? '' : 's'}`}
          </button>
          {lockedWhy && <p className="text-xs text-amber-700 dark:text-amber-300">{lockedWhy}</p>}
          {run && (
            <p
              className={`text-xs ${run.status === 'done' ? 'text-slate-600 dark:text-slate-300' : 'text-red-600 dark:text-red-400'}`}
              aria-live="polite"
            >
              {runLine(run)}
            </p>
          )}
        </>
      )}

      {unseenShapes != null && (
        <div className="rounded border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950 p-2 text-xs text-amber-800 dark:text-amber-200">
          {unseenShapes.toLocaleString()} outlines were added while you had unsaved changes.{' '}
          <button
            type="button"
            className="font-medium underline"
            onClick={() => void onShowShapes()}
          >
            Save and show them
          </button>
        </div>
      )}

      <p className="mt-auto text-[0.6875rem] text-slate-400">
        TotalSegmentator (Wasserthal et al.), its open &ldquo;total&rdquo; task. Runs on this
        server; nothing is sent elsewhere.
      </p>
    </div>
  );
}
