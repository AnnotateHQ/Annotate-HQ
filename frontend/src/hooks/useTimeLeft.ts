import { useEffect, useState } from 'react';
import { paceLeft, watchPace, type Pace } from '@/lib/pace';
import { useTrainingStopStore } from '@/stores/trainingStopStore';

/**
 * Estimates the seconds left of a piece of work from its observed progress.
 *
 * `share` is the fraction done (0 to 1), or null when no work is running. The
 * result is null until enough progress has been observed (see lib/pace). A
 * new `key` means different work, so the pace is measured from scratch.
 */
export function useTimeLeft(share: number | null | undefined, key?: unknown): number | null {
  // The pace measured up to the last render, and the work it belongs to.
  const [seen, setSeen] = useState<{ key: unknown; pace: Pace | null }>({ key, pace: null });
  const [, setTick] = useState(0);
  // eslint-disable-next-line react-hooks/purity -- each share is dated as it is drawn; a clock in state would lag up to 10 s
  const now = Date.now();
  const before = seen.key === key ? seen.pace : null;
  const pace = share == null ? null : watchPace(before, share, now);
  if (seen.key !== key || seen.pace !== pace) setSeen({ key, pace });
  const active = share != null;
  useEffect(() => {
    if (!active) return;
    // Re-render every 10 seconds, so the estimate disappears for work that
    // stops progressing even when nothing else re-renders the component.
    const id = setInterval(() => setTick((n) => n + 1), 10_000);
    return () => clearInterval(id);
  }, [active]);
  return share == null ? null : paceLeft(pace, share, now);
}

/**
 * The seconds left of a training, from `share`, its fraction done while it trains. None once
 * the training is asked to stop, keeps its best epoch so far (`finishing`) or is compared
 * against the base model: its progress no longer measures the time to its end then. None
 * either while it waits for the people using AI (`waiting`), and the pace is measured afresh
 * after each pause.
 */
export function useTrainingLeft(
  share: number | null | undefined,
  job:
    | {
        job_id: string;
        status: string;
        finishing?: boolean | null;
        waiting?: string | null;
        pauses?: number | null;
      }
    | null
    | undefined,
): number | null {
  const asked = useTrainingStopStore((s) => (job ? s.asked.has(job.job_id) : false));
  const timed = !!job && job.status === 'training' && !job.finishing && !job.waiting && !asked;
  return useTimeLeft(timed ? share : null, job ? `${job.job_id}:${job.pauses ?? 0}` : undefined);
}
