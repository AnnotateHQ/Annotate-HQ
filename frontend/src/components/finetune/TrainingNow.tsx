import { useEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { fetchCurrentTraining, type CurrentTraining } from '../../api/ai';
import { yoloModelsKey } from '../../lib/yoloTraining';
import { trainingLeft } from '../../lib/trainingCurves';
import { useTrainingLeft } from '../../hooks/useTimeLeft';
import StopTrainingButtons from './StopTrainingButtons';

/** Polling intervals: often while a training runs, so the progress bar moves, else less. */
const WHILE_TRAINING_MS = 5000;
const OTHERWISE_MS = 15_000;

const trainingNowKey = ['training-now'];

function ago(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  if (minutes < 1) return 'less than a minute ago';
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours} hour${hours === 1 ? '' : 's'} ago`;
}

function what(job: NonNullable<CurrentTraining['job']>): string {
  const kind = job.kind === 'detector' ? 'a YOLOX detector' : 'a SAM2 model';
  return job.name ? `${job.name} (${kind})` : kind;
}

interface Props {
  workspaceId: string;
  /** True when the surrounding view already shows its own training. Only one training runs at
   *  a time, so this card would repeat it. */
  hidden?: boolean;
  className?: string;
}

/**
 * The training the AI service is running now, wherever it was started.
 *
 * The AI service trains one model at a time. This card shows the running training to a person
 * who left the page of their training, or who comes to train while a colleague's training
 * runs, so they can see it and stop it. Managers of its workspace see what it is and can stop
 * it; anyone else is told only that a training is running.
 */
export default function TrainingNow({ workspaceId, hidden = false, className = '' }: Props) {
  const queryClient = useQueryClient();
  const { data } = useQuery({
    queryKey: trainingNowKey,
    queryFn: fetchCurrentTraining,
    enabled: !hidden,
    refetchInterval: (query) =>
      query.state.data?.job || query.state.data?.busy ? WHILE_TRAINING_MS : OTHERWISE_MS,
    retry: false,
  });
  const job = hidden ? null : (data?.job ?? null);
  const busy = hidden ? null : (data?.busy ?? null);
  const left = useTrainingLeft(job?.progress, job);

  // When a training ends (the job id changes), refresh the model lists so its model, if one
  // was saved, appears.
  const seen = useRef<string | null>(null);
  useEffect(() => {
    const now = data?.job?.job_id ?? null;
    if (seen.current && seen.current !== now) {
      void queryClient.invalidateQueries({ queryKey: ['finetune-models'] });
      void queryClient.invalidateQueries({ queryKey: yoloModelsKey(workspaceId) });
    }
    seen.current = now;
  }, [data?.job?.job_id, queryClient, workspaceId]);

  if (busy) {
    return (
      <p
        role="status"
        className={`rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-gray-800 px-3 py-2 text-xs text-slate-600 dark:text-slate-300 ${className}`}
      >
        The AI service is training a model for someone else (started {ago(busy.running_for_seconds)}
        ). It trains one at a time: start yours when it ends.
      </p>
    );
  }
  if (!job) return null;

  const percent = Math.round((job.progress ?? 0) * 100);
  const elsewhere = job.workspace_id !== workspaceId;
  return (
    <div
      role="status"
      className={`space-y-2 rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/60 px-3 py-2.5 text-sm ${className}`}
    >
      <div className="flex items-start gap-2 text-slate-700 dark:text-slate-200">
        <Loader2
          size={14}
          className="mt-0.5 shrink-0 animate-spin text-amber-600 dark:text-amber-400"
        />
        <span className="min-w-0">
          <span className="font-medium">Training now:</span> {what(job)}
          {job.created_by && <>, started by {job.created_by}</>} {ago(job.running_for_seconds)}
          {elsewhere && job.workspace_name && <>, in the workspace {job.workspace_name}</>}.
        </span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded bg-amber-100 dark:bg-amber-950">
        <div className="h-full bg-amber-500 transition-all" style={{ width: `${percent}%` }} />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
        {/* Waiting for the people using AI from the editor: the service's message says so. */}
        {job.waiting && job.message && (
          <span className="text-amber-800 dark:text-amber-200">{job.message}</span>
        )}
        <span>
          {/* "less if it stops early" only for a training that keeps frames aside, the only
              way it stops before its last epoch. */}
          {percent}%{left != null && `, ${trainingLeft(left, job.patience != null)}`}
          {job.epoch != null &&
            ` · epoch ${job.epoch}${job.epochs ? ` of up to ${job.epochs}` : ''}`}
          {job.best_epoch != null && ` · best so far: epoch ${job.best_epoch}`}
          {' · '}The AI service trains one model at a time.
        </span>
      </div>
      {/* Keyed by job id, so each new training gets fresh buttons with their own state. */}
      <StopTrainingButtons
        key={job.job_id}
        kind={job.kind}
        jobId={job.job_id}
        workspaceId={job.workspace_id}
        finishing={!!job.finishing}
      />
    </div>
  );
}
