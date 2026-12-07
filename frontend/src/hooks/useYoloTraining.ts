import { useState, useCallback, useRef, useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  startDetectorTraining,
  getDetectorStatus,
  cancelDetectorTraining,
  finishTraining,
  detectorRunningHere,
  type DetectorFrame,
  type DetectorJob,
  type DetectorSize,
} from '../api/ai';
import { TRAINING_CANCELLED, TRAINING_POLL_MS, useTrainingRun } from './useTrainingRun';
import type { CaptureContext } from '../lib/yoloCapture';
import { yoloModelsKey } from '../lib/yoloTraining';
import { frameNaming } from '../lib/frameNaming';
import { extractErrorMessage } from '@/lib/apiErrors';

/** Polling interval after a Stop or Finish, until the job reports that it has ended. */
const STOPPING_POLL_MS = 1000;

/** Message shown when the user stops a run before any frames were sent. */
export const STOPPED_BEFORE_SENDING = 'Stopped. Nothing was sent to train.';
/** Message shown when the user stops a run while its frames are being sent or after the
 *  training has started. */
export const STOPPED_TRAINING = 'Stopped. No detector was saved.';

/**
 * Trains a YOLO detector. It captures the frames (the caller passes the capture function, which
 * uses either the editor's player or each video off-screen), sends them to the AI service, then
 * follows the job until it ends. Training takes minutes, so the run can be stopped at any point.
 */
export function useYoloTraining(workspaceId: string) {
  const training = useTrainingRun<DetectorJob>();
  const { phase, progress, message, job, setPhase, setProgress, setMessage, setJob, toast } =
    training;
  const { begin, alive, current, retire, clear, fail, noneRunningHere, pollSoon } = training;
  const followJob = training.follow;
  const [stopping, setStoppingState] = useState(false);
  // The poll reads this ref, because a state value would only reach it one render later.
  const stoppingRef = useRef(false);
  const setStopping = useCallback((v: boolean) => {
    stoppingRef.current = v;
    setStoppingState(v);
  }, []);
  const jobIdRef = useRef<string | null>(null);
  const queryClient = useQueryClient();
  // Leaving the page does not stop the training itself; its detector appears in the list once
  // it is done. This ref has the number of a run the user stopped while its frames were being
  // sent. The training that the upload starts is cancelled as soon as its job id is known.
  const stoppedRunRef = useRef(0);

  const reset = useCallback(() => {
    retire();
    jobIdRef.current = null;
    clear();
    setStopping(false);
  }, [retire, clear, setStopping]);

  /** Polls a training job on the AI service until it ends, on behalf of run `myRun`. */
  const follow = useCallback(
    (jobId: string, myRun: number) => {
      jobIdRef.current = jobId;
      followJob(myRun, {
        read: () => getDetectorStatus(jobId, workspaceId),
        messageOf: (j) => (stoppingRef.current ? 'Stopping…' : (j.message ?? j.status)),
        // Poll often after a Stop or Finish, so the end is shown quickly.
        delayMs: (j) => (stoppingRef.current || j.finishing ? STOPPING_POLL_MS : TRAINING_POLL_MS),
        onEnd: (j) => {
          if (j.status === 'done') {
            setPhase('done');
            void queryClient.invalidateQueries({ queryKey: yoloModelsKey(workspaceId) });
            toast('success', 'Detector trained');
          } else if (j.status === 'error') {
            setPhase('error');
            toast('error', j.message ?? 'Training failed');
          } else {
            // Cancelled from this page, or from somewhere else (for example, its workspace was
            // deleted).
            setPhase('stopped');
            setMessage(stoppingRef.current ? STOPPED_TRAINING : TRAINING_CANCELLED);
          }
          setStopping(false);
        },
      });
    },
    [workspaceId, toast, queryClient, setStopping, followJob, setPhase, setMessage],
  );

  // If a training started from this browser is still running after the page was closed or
  // left, follow it again so that its progress and Stop button come back.
  useEffect(() => {
    const before = current();
    let gone = false;
    void detectorRunningHere(workspaceId).then((jobId) => {
      if (gone || !jobId || current() !== before) return;
      setProgress(0);
      follow(jobId, begin());
    });
    return () => {
      gone = true;
    };
  }, [workspaceId, follow, current, begin, setProgress]);

  const busy = phase === 'capturing' || phase === 'uploading' || phase === 'training';

  const stop = useCallback(async () => {
    if (phase === 'capturing' || phase === 'uploading') {
      // Retire the run, so the capture stops at its next frame. Frames that are already being
      // uploaded still start a training, which is cancelled once its job id comes back.
      if (phase === 'uploading') stoppedRunRef.current = current();
      retire();
      setPhase('stopped');
      setMessage(phase === 'capturing' ? STOPPED_BEFORE_SENDING : STOPPED_TRAINING);
      return;
    }
    const jobId = jobIdRef.current;
    if (phase !== 'training' || !jobId) return;
    setStopping(true);
    setMessage('Stopping…');
    try {
      // The poll detects the end of the job and updates the panel.
      await cancelDetectorTraining(jobId, workspaceId);
      // Poll again soon instead of waiting for the next regular poll.
      pollSoon(STOPPING_POLL_MS);
    } catch (err) {
      setStopping(false);
      toast('error', extractErrorMessage(err, 'Stopping the training failed'), { cause: err });
    }
  }, [phase, workspaceId, toast, setStopping, current, retire, pollSoon, setPhase, setMessage]);

  /** Stops training and keeps the best epoch so far. The AI service evaluates and saves it as it
   *  would at the normal end, and the poll then sees the job as done. */
  const finish = useCallback(async () => {
    const jobId = jobIdRef.current;
    if (phase !== 'training' || !jobId) return;
    await finishTraining('detector', jobId, workspaceId);
    setMessage('Stopping, and keeping the best epoch so far…');
    // Poll again soon instead of waiting for the next regular poll.
    pollSoon(STOPPING_POLL_MS);
  }, [phase, workspaceId, setMessage, pollSoon]);

  const run = useCallback(
    async (opts: {
      /** The labels the detector learns to find, in class order. */
      labelIds: string[];
      name: string;
      size: DetectorSize;
      /** Captures the frames and returns them with the names of the samples they came from,
       *  which are stored with the model (for example "Box A (final set)"). */
      capture: (ctx: CaptureContext) => Promise<{ frames: DetectorFrame[]; samples: string[] }>;
    }) => {
      const myRun = begin();
      const isAlive = () => alive(myRun);
      jobIdRef.current = null;
      setStopping(false);
      setJob(null);
      setProgress(0);
      // The AI service trains one model at a time, SAM2 or YOLO. This checks only for trainings
      // started from this browser; the service reports anyone else's training once the frames
      // are sent.
      if (!(await noneRunningHere(myRun))) return;

      let captured: { frames: DetectorFrame[]; samples: string[] };
      try {
        captured = await opts.capture({
          alive: isAlive,
          progress: (share, text) => {
            if (!isAlive()) return;
            setProgress(share);
            setMessage(text);
          },
        });
      } catch (err) {
        if (!isAlive()) return;
        fail(err);
        return;
      }
      if (!isAlive()) return;
      const withObjects = captured.frames.filter((f) => f.objects.length > 0).length;
      if (withObjects < 2) {
        setPhase('error');
        setMessage(`Could not capture 2 ${frameNaming().words} with objects to train on.`);
        return;
      }

      setPhase('uploading');
      setProgress(0);
      setMessage(
        `Sending ${frameNaming().count(captured.frames.length)} and starting the training…`,
      );
      let started: { job_id: string };
      try {
        started = await startDetectorTraining({
          frames: captured.frames,
          label_ids: opts.labelIds,
          name: opts.name,
          workspace_id: workspaceId,
          samples: captured.samples,
          size: opts.size,
          // No epoch count is sent: the trainer stops once its validation scores stop improving.
        });
      } catch (err) {
        if (!isAlive()) return;
        // A 409 (another model is training) or a 400 (this computer cannot train that size)
        // comes with the service's own message, which is shown unchanged.
        fail(err);
        return;
      }
      if (!isAlive()) {
        if (stoppedRunRef.current === myRun) {
          cancelDetectorTraining(started.job_id, workspaceId).catch(() => {
            // The training has already ended or the service is unreachable: nothing to stop.
          });
        }
        return;
      }
      follow(started.job_id, myRun);
    },
    [
      workspaceId,
      setStopping,
      follow,
      begin,
      alive,
      fail,
      noneRunningHere,
      setJob,
      setProgress,
      setPhase,
      setMessage,
    ],
  );

  return { phase, progress, message, job, busy, stopping, run, stop, finish, reset };
}

export type YoloTraining = ReturnType<typeof useYoloTraining>;
