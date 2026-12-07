import { useCallback, useEffect, useRef, useState } from 'react';
import { finetuneRunningHere, finetuneStatusGivesUp, type FinetuneJob } from '../api/ai';
import type { TrainingStatus } from '../api/aiTraining';
import { useToastStore } from '../stores/toastStore';
import { useAuthStore } from '../stores/authStore';
import { verdictMessage } from '../lib/finetuneVerdict';

/** Polling interval for a training job's progress. Each request counts against the user's
 *  per-minute request limit, which their saves also use, and a training can run for minutes or
 *  hours. */
export const TRAINING_POLL_MS = 5000;
/** Delay before retrying a progress request that failed temporarily. */
const RETRY_POLL_MS = 3000;

/** Message shown when a followed run is cancelled from somewhere else. */
export const TRAINING_CANCELLED =
  'This training was cancelled before it finished, so no model was saved.';

export type TrainingPhase =
  'idle' | 'capturing' | 'uploading' | 'training' | 'done' | 'stopped' | 'error';

const ENDED = new Set<TrainingStatus>(['done', 'error', 'cancelled']);

/** The fields every followed job reports, whatever its kind. */
interface TrainingJobLike {
  status: TrainingStatus;
  progress?: number;
  message?: string;
}

/** How to read a followed job and how to report its end. */
export interface Following<J> {
  /** Reads the job's progress. */
  read: () => Promise<J>;
  /** Reports how the job ended (done, error or cancelled). */
  onEnd: (job: J) => void;
  /** The delay before the next poll while the job is still running. */
  delayMs?: (job: J) => number;
  /** The message shown while the job is still running. */
  messageOf?: (job: J) => string;
}

/**
 * State and lifecycle of one training run in a panel, shared by the editor's and the
 * workspace's SAM2 fine-tunes and by the detector training. It keeps the phase, progress and
 * message, checks whether a training started from this browser is still running, and polls the
 * job on the AI service until it ends.
 *
 * Each run gets a number. Leaving the panel or resetting it retires the current number, so a
 * capture, upload or poll that is still in flight neither updates the panel nor schedules more
 * work when it completes.
 */
export function useTrainingRun<J extends TrainingJobLike>() {
  const [phase, setPhase] = useState<TrainingPhase>('idle');
  const [progress, setProgress] = useState(0);
  const [message, setMessage] = useState('');
  const [job, setJob] = useState<J | null>(null);
  const toast = useToastStore((s) => s.add);
  const pollRef = useRef<number | null>(null);
  // The poll function of the followed run, so it can be called early (after a Stop).
  const pollNowRef = useRef<(() => Promise<void>) | null>(null);
  const runRef = useRef(0);

  const retire = useCallback(() => {
    runRef.current += 1;
    if (pollRef.current) clearTimeout(pollRef.current);
  }, []);
  useEffect(() => retire, [retire]);

  /** Starts a run and returns its number, which `alive` checks. */
  const begin = useCallback(() => ++runRef.current, []);
  const alive = useCallback((run: number) => runRef.current === run, []);
  /** The number of the current run (or of the last retired one). */
  const current = useCallback(() => runRef.current, []);

  /** Returns the panel to the form by clearing the run's state. It does not retire the run. */
  const clear = useCallback(() => {
    setPhase('idle');
    setProgress(0);
    setMessage('');
    setJob(null);
  }, []);

  /** Ends the run with an error and shows the error message in the panel. */
  const fail = useCallback((reason: unknown) => {
    setPhase('error');
    setMessage(reason instanceof Error ? reason.message : String(reason));
  }, []);

  /**
   * Checks, before the capture starts, whether a training started from this browser is still
   * running. The AI service trains one model at a time, but it only refuses a second one after
   * every frame has been captured and uploaded, so checking first saves that wait. Returns false
   * when such a training exists (the run then ends and shows the reason) or when run `run` was
   * retired during the check.
   */
  const noneRunningHere = useCallback(async (run: number): Promise<boolean> => {
    setPhase('capturing');
    setMessage('Checking whether a model is training already…');
    const running = await finetuneRunningHere();
    if (runRef.current !== run) return false;
    if (running) {
      setPhase('error');
      setMessage(running);
      return false;
    }
    return true;
  }, []);

  /** Polls a training job on the AI service until it ends, on behalf of run `run`. */
  const follow = useCallback(
    (run: number, how: Following<J>) => {
      setPhase('training');
      setMessage('Training…');
      const poll = async () => {
        pollNowRef.current = null;
        // Behind the "sign in again" panel every request would be refused:
        // ask again later, once the person has signed in.
        if (useAuthStore.getState().lostUser) {
          pollRef.current = window.setTimeout(() => void poll(), RETRY_POLL_MS);
          pollNowRef.current = poll;
          return;
        }
        try {
          const j = await how.read();
          if (runRef.current !== run) return;
          setJob(j);
          setProgress(j.progress ?? 0);
          setMessage(how.messageOf?.(j) ?? j.message ?? j.status);
          if (ENDED.has(j.status)) {
            how.onEnd(j);
            return;
          }
          pollRef.current = window.setTimeout(
            () => void poll(),
            how.delayMs?.(j) ?? TRAINING_POLL_MS,
          );
          pollNowRef.current = poll;
        } catch (err) {
          if (runRef.current !== run) return;
          const gaveUp = finetuneStatusGivesUp(err);
          if (gaveUp) {
            setPhase('error');
            setMessage(gaveUp);
            toast('error', gaveUp);
            return;
          }
          // A temporary failure (network error, service still starting): retry shortly.
          pollRef.current = window.setTimeout(() => void poll(), RETRY_POLL_MS);
          pollNowRef.current = poll;
        }
      };
      void poll();
    },
    [toast],
  );

  /** Polls the followed job in `ms` milliseconds instead of at the next regular poll. */
  const pollSoon = useCallback((ms: number) => {
    const pollNow = pollNowRef.current;
    if (pollNow && pollRef.current) {
      clearTimeout(pollRef.current);
      pollRef.current = window.setTimeout(() => void pollNow(), ms);
    }
  }, []);

  return {
    phase,
    setPhase,
    progress,
    setProgress,
    message,
    setMessage,
    job,
    setJob,
    toast,
    begin,
    alive,
    current,
    retire,
    clear,
    fail,
    noneRunningHere,
    follow,
    pollSoon,
  };
}

/**
 * Returns the handler that reports the end of a SAM2 fine-tune, used in the editor and on the
 * Models page. A model that did not beat base SAM2 is reported as a warning, not as a
 * success.
 */
export function finetuneEnding(
  run: Pick<ReturnType<typeof useTrainingRun<FinetuneJob>>, 'setPhase' | 'setMessage' | 'toast'>,
): (job: FinetuneJob) => void {
  return (j) => {
    if (j.status === 'done') {
      run.setPhase('done');
      const said = verdictMessage(j.evaluation?.verdict ? j.evaluation : j.model?.evaluation);
      if (said) {
        run.toast(said.tone, said.text);
      } else {
        run.toast('success', `Model trained. Best IoU ${(j.best_iou ?? 0).toFixed(3)}`);
      }
    } else if (j.status === 'error') {
      run.setPhase('error');
      run.toast('error', `Training failed: ${j.message ?? 'unknown error'}`);
    } else {
      // These panels have no cancel action, so the run was cancelled from somewhere else (for
      // example, its workspace was deleted). Tell the user.
      run.setPhase('error');
      run.setMessage(TRAINING_CANCELLED);
      run.toast('warning', TRAINING_CANCELLED);
    }
  };
}
