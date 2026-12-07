import { useCallback, useEffect, useRef } from 'react';
import {
  startFinetune,
  getFinetuneStatus,
  type FinetuneJob,
  type FinetuneSize,
  type TrainingSource,
} from '../api/ai';
import { finetuneEnding, useTrainingRun } from './useTrainingRun';
import {
  captureDatasetFrames,
  planTraining,
  subsampleFrames,
  withOutlines,
  type DroppedSample,
  type VideoFrames,
  type SampleFrames,
} from '../lib/finetuneCapture';
import { frameNaming } from '../lib/frameNaming';
import { samplesWithFramesIn, type FramePick } from '../lib/framePick';

/** The warning for chosen samples that turned out to have nothing to train on. */
export function droppedMessage(dropped: DroppedSample[]): string {
  const n = dropped.length;
  const each = dropped.map((d) => (d.note ? `${d.sampleName} (${d.note})` : d.sampleName));
  return `${n} sample${n === 1 ? '' : 's'} left out, with nothing to train on: ${each.join('; ')}`;
}

/**
 * Trains one SAM2 model on a label's annotations across the chosen samples of
 * a workspace.
 *
 * Each sample's annotations come from the layer the dialog listed it with. The
 * hook first computes the outlines the list deferred (withOutlines), then
 * loads each video off-screen to capture frame and mask pairs, and finally
 * runs a single fine-tune on all of them.
 */

export function useWorkspaceFinetune(
  workspaceId: string,
  /** Called when a run finishes training its model, so the model list can be
   *  refreshed. */
  onDone?: () => void,
) {
  const onDoneRef = useRef(onDone);
  useEffect(() => {
    onDoneRef.current = onDone;
  });
  const training = useTrainingRun<FinetuneJob>();
  const { phase, progress, message, job, setPhase, setProgress, setMessage, setJob, toast } =
    training;
  const { begin, alive, retire, clear, fail, noneRunningHere, follow } = training;

  const reset = useCallback(() => {
    retire();
    clear();
  }, [retire, clear]);

  const busy = phase === 'capturing' || phase === 'uploading' || phase === 'training';

  const run = useCallback(
    async (opts: {
      samples: SampleFrames[];
      labelId: string;
      labelName: string;
      name: string;
      size?: FinetuneSize;
      epochs?: number;
      /** The layer the samples were listed from (with `personId` for one
       *  person's layer). Deferred outlines are fetched from the same layer. */
      source: TrainingSource;
      personId?: string;
      /** Which of the frames with shapes to train on (lib/framePick). */
      frames?: FramePick;
    }) => {
      setProgress(0);
      setJob(null);
      // Claim the run now, so that a run retired in the meantime (the page was
      // left, or reset) cannot later take over the panel again.
      const myRun = begin();
      if (!(await noneRunningHere(myRun))) return;

      // The list returns objects combined by a rule without their outlines,
      // because computing them is costly. They are computed here, only for the
      // chosen samples.
      let samples = opts.samples;
      if (samples.some((s) => s.pending)) {
        setPhase('capturing');
        setMessage('Combining the annotators\u2019 shapes\u2026');
        let dropped: DroppedSample[];
        try {
          ({ samples, dropped } = await withOutlines(samples, {
            workspaceId,
            labelId: opts.labelId,
            source: opts.source,
            personId: opts.personId,
          }));
        } catch (err) {
          if (!alive(myRun)) return;
          fail(err);
          return;
        }
        if (!alive(myRun)) return;
        // A sample listed with examples can end up with none once its
        // shapes are combined. A warning names such samples, so they are
        // not dropped silently.
        if (dropped.length) toast('warning', droppedMessage(dropped));
      }

      // Set one object aside as an ordered clip for the test that compares
      // base and fine-tuned propagation. Its video is excluded from training
      // so the comparison is fair (the model never trains on those frames).
      // The dialog showed this plan based on the objects listed. When
      // combined samples were listed as pending, the plan is made again here with
      // their outlines, and may have fewer examples.
      const plan = planTraining(samples, undefined, opts.frames);
      if (plan.totalExamples < 2) {
        setPhase('error');
        setMessage(
          `Only ${plan.totalExamples} annotated example(s) of "${opts.labelName}" in the selected samples (need at least 2).`,
        );
        return;
      }
      if (plan.trainExamples < 2) {
        setPhase('error');
        setMessage(
          `Only ${plan.trainExamples} example(s) of "${opts.labelName}" to train on with this choice of ${frameNaming().words} (need at least 2).`,
        );
        return;
      }
      const holdOut = plan.heldOut;
      const capturedVideos: VideoFrames[] = plan.trainVideos;
      const keepRatio = plan.keepRatio;
      const targetTotal = plan.sentExamples;

      setPhase('capturing');
      const images: string[] = [];
      const masks: string[] = [];
      let captured = 0;
      const trainedVideos: VideoFrames[] = [];
      try {
        for (let i = 0; i < capturedVideos.length; i++) {
          const v = subsampleFrames(capturedVideos[i]!, keepRatio); // loop-bounded
          trainedVideos.push(v);
          const thing = frameNaming().thing;
          const count = capturedVideos.length;
          // The count is of the videos trained on. The video kept aside for the
          // test is named, so it does not look left out.
          setMessage(
            holdOut
              ? `Capturing "${v.datasetName}" (${thing} ${i + 1} of ${count} to train on; "${holdOut.clip.datasetName}" is kept aside for the test)…`
              : `Capturing "${v.datasetName}" (${thing} ${i + 1}/${count})…`,
          );
          const { images: im, masks: mk } = await captureDatasetFrames(
            v,
            () => {
              captured++;
              // The progress bar shows the current step: first the capture,
              // then the training with its own percentage, as the "Training now"
              // card shows it.
              setProgress(captured / targetTotal);
            },
            () => alive(myRun),
          );
          if (!alive(myRun)) return;
          images.push(...im);
          masks.push(...mk);
        }
      } catch (err) {
        if (!alive(myRun)) return;
        fail(err);
        toast('error', `${frameNaming().Word} capture failed`);
        return;
      }
      if (images.length < 2) {
        setPhase('error');
        setMessage(`Could not capture enough ${frameNaming().words} to train.`);
        return;
      }

      // Capture the test clip set aside above. This is best effort: a failure
      // here only means there is no propagation test, never a failed training.
      let evalClip: { frames: string[]; masks: string[] } | undefined;
      if (holdOut) {
        try {
          setMessage('Capturing a test clip to compare against base SAM2…');
          const { images: cf, masks: cm } = await captureDatasetFrames(
            holdOut.clip,
            undefined,
            () => alive(myRun),
          );
          if (cf.length >= 2) evalClip = { frames: cf, masks: cm };
        } catch {
          evalClip = undefined;
        }
        if (!alive(myRun)) return;
      }

      setPhase('uploading');
      setProgress(0);
      setMessage(
        `Uploading ${frameNaming().count(images.length)} from ${capturedVideos.length} ${frameNaming().thing}${capturedVideos.length === 1 ? '' : 's'}…`,
      );
      // The provenance lists only what the model trained on: not the samples
      // of the test clip's video (they only score the model), nor those whose
      // frames the choice of frames left out.
      const trainedSamples = samplesWithFramesIn(samples, trainedVideos);
      let started: { job_id: string };
      try {
        started = await startFinetune({
          images,
          masks,
          name: opts.name,
          label_id: opts.labelId,
          label_name: opts.labelName,
          workspace_id: workspaceId,
          // Each sample with the layer it came from, e.g. "Box A (final set)".
          samples: [...new Set(trainedSamples.map((s) => `${s.sampleName} (${s.provenance})`))],
          size: opts.size,
          epochs: opts.epochs,
          eval_clip: evalClip,
        });
      } catch (err) {
        if (!alive(myRun)) return;
        fail(err);
        toast('error', 'Fine-tune failed to start');
        return;
      }
      if (!alive(myRun)) return;

      follow(myRun, {
        read: () => getFinetuneStatus(started.job_id, workspaceId),
        onEnd: (j) => {
          finetuneEnding({ setPhase, setMessage, toast })(j);
          if (j.status === 'done') onDoneRef.current?.();
        },
      });
    },
    [
      workspaceId,
      toast,
      begin,
      alive,
      fail,
      noneRunningHere,
      follow,
      setPhase,
      setMessage,
      setProgress,
      setJob,
    ],
  );

  return { phase, progress, message, job, busy, run, reset };
}
