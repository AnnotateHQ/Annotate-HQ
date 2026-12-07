import { Check, CircleStop, Loader2, X } from 'lucide-react';
import type { YoloTraining } from '../../hooks/useYoloTraining';
import StopTrainingButtons from './StopTrainingButtons';
import TrainingCurves from './TrainingCurves';
import { trainingLeft, yoloCurves } from '../../lib/trainingCurves';
import { useTrainingLeft } from '../../hooks/useTimeLeft';
import { yoloJobLine, yoloScoreWords } from '../../lib/yoloTraining';

/** A YOLO training in progress, or how it ended, shown the same way in the editor and on the
 *  Models page. */
export default function YoloProgress({
  training,
  stacked = false,
}: {
  training: YoloTraining;
  /** The curves one under the other, in a narrow place (a dialog). */
  stacked?: boolean;
}) {
  const { phase, progress, message, job, busy, stopping, stop, finish, reset } = training;
  const left = useTrainingLeft(phase === 'training' && !stopping ? progress : null, job);
  if (phase === 'idle') return null;
  // Per-epoch training curves, with the kept epoch marked.
  const curves = yoloCurves(job);

  if (phase === 'done') {
    // The saved model record has every score. The job alone has only the last epoch's mAP,
    // with no precision or recall.
    const scores = job?.model ?? {
      map50: job?.map50 ?? null,
      map50_95: job?.map50_95 ?? null,
      precision: null,
      recall: null,
      val_frames: job?.val_frames ?? 0,
    };
    return (
      <div className="space-y-1.5 rounded-lg border border-emerald-200 dark:border-emerald-800 bg-emerald-50/60 dark:bg-emerald-950/40 px-3 py-2.5">
        <div className="flex items-center gap-2 text-sm font-medium text-emerald-800 dark:text-emerald-200">
          <Check size={14} /> Detector trained
        </div>
        <p className="text-xs text-slate-600 dark:text-slate-300">{yoloScoreWords(scores)}</p>
        {curves && <TrainingCurves {...curves} stacked={stacked} />}
        <button onClick={reset} className="text-xs text-slate-500 dark:text-slate-400 underline">
          Dismiss
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <div className="flex items-start gap-2 text-sm text-slate-600 dark:text-slate-300">
        {phase === 'error' ? (
          <X size={14} className="mt-0.5 shrink-0 text-red-600 dark:text-red-400" />
        ) : phase === 'stopped' ? (
          <CircleStop size={14} className="mt-0.5 shrink-0 text-slate-400" />
        ) : (
          <Loader2
            size={14}
            className="mt-0.5 shrink-0 animate-spin text-brand-600 dark:text-brand-200"
          />
        )}
        <span className="min-w-0 break-words">{message}</span>
      </div>
      {busy && (
        <div className="h-2 w-full overflow-hidden rounded bg-slate-100 dark:bg-gray-800">
          <div
            className="h-full bg-brand-500 transition-all"
            style={{ width: `${Math.round(progress * 100)}%` }}
          />
        </div>
      )}
      {job && phase === 'training' && (left != null || yoloJobLine(job)) && (
        <div className="text-xs text-slate-400">
          {[left != null && trainingLeft(left, job.patience != null), yoloJobLine(job)]
            .filter(Boolean)
            .join(' · ')}
        </div>
      )}
      {phase === 'training' && curves && <TrainingCurves {...curves} stacked={stacked} />}
      {phase === 'training' && job && !stopping ? (
        // During training it can be stopped keeping the best epoch so far, or saving nothing.
        <StopTrainingButtons
          kind="detector"
          jobId={job.job_id}
          workspaceId=""
          finishing={!!job.finishing}
          keep={finish}
          stop={stop}
        />
      ) : busy ? (
        <button
          onClick={() => void stop()}
          disabled={stopping}
          className="flex items-center gap-1.5 rounded-md border border-slate-300 dark:border-slate-600 px-3 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-gray-700 disabled:opacity-50"
        >
          <CircleStop size={13} /> {stopping ? 'Stopping…' : 'Stop'}
        </button>
      ) : (
        <button onClick={reset} className="text-xs text-slate-500 dark:text-slate-400 underline">
          Dismiss
        </button>
      )}
    </div>
  );
}
