import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Sample } from '@/types';
import { updateSampleStatus } from '@/api/samples';
import { emptyAgainstWork, fetchFinalSet } from '@/api/finalSet';
import type { SampleAssignment } from '@/api/agreement';
import { useAnnotationStore } from '@/stores/editor';
import { useTrackingStore } from '@/stores/editor/trackingStore';
import { shapesLeftToSee } from '@/lib/trackingRun';
import { useToastStore } from '@/stores/toastStore';
import { extractErrorMessage } from '@/lib/apiErrors';
import { STATUS } from '@/lib/status';
import { annotatorProgress } from '@/lib/annotatorProgress';

/** After a Mark Complete that waits for other annotators, when the sample is
 *  read again (see onSuccess below). */
const READ_AGAIN_MS = 3000;

type SampleStatus = Sample['status'];

interface StatusPromptOptions {
  sampleId: string | undefined;
  sample: Sample | undefined;
  currentUserId: string | undefined;
  isAnnotator: boolean;
  isReviewer: boolean;
  /** Sees every layer: the sample's reviewer, or a manager not annotating it. */
  seesAllLayers: boolean;
  assignmentsFetched: boolean;
  refetchSample: () => Promise<{ data?: Sample; isError: boolean; error: unknown }>;
  refetchAssignments: () => Promise<{ data?: SampleAssignment[] }>;
  handleSave: () => Promise<boolean>;
  /** Resolves once no save is in progress. */
  saveDone: () => Promise<void>;
  visitRef: RefObject<number>;
  /** Called when a change first asks a question (an empty final set to
   *  approve, tracked shapes not seen yet), so the panel it came from can
   *  close. */
  onAsk: () => void;
}

/**
 * Handles changes of the sample's status from the editor: the prompt shown when
 * the sample opens ("Start Working", "Start Review"), the workflow buttons of
 * the Sample panel, and the confirmation asked before approving an empty final
 * set.
 */
export function useStatusPrompt({
  sampleId,
  sample,
  currentUserId,
  isAnnotator,
  isReviewer,
  seesAllLayers,
  assignmentsFetched,
  refetchSample,
  refetchAssignments,
  handleSave,
  saveDone,
  visitRef,
  onAsk,
}: StatusPromptOptions) {
  const queryClient = useQueryClient();
  const [promptOpen, setPromptOpen] = useState(false);
  // The prompt is shown once per visit to a sample. Switching to another sample
  // inside the editor closes it, and coming back to a sample that has not been
  // started shows it again.
  const [prompted, setPrompted] = useState(false);
  const [promptSample, setPromptSample] = useState(sampleId);
  if (promptSample !== sampleId) {
    setPromptSample(sampleId);
    setPrompted(false);
    setPromptOpen(false);
  }

  // The sample's id travels with each change: the editor stays mounted when
  // another sample opens, and the callbacks of a change still under way would
  // otherwise read the new sample's id.
  const statusMut = useMutation({
    mutationFn: async ({ id, status }: { id: string; status: SampleStatus }) => {
      // Unsaved work is saved first: once a reviewer takes the sample into
      // review, the annotator's saves are refused and those edits could never
      // be stored. A save already in progress (for example from Ctrl+S a moment
      // before) is awaited, since a second save would be refused while the
      // first one runs.
      const visit = visitRef.current;
      await saveDone();
      // If the user left the sample (or the editor) during that wait, the store
      // now has another sample's work or nothing, and saving it here would
      // replace this sample's annotations with it.
      if (visitRef.current !== visit) {
        throw new Error(
          'You left the sample before its save finished, so its status was not changed.',
        );
      }
      // Re-opening the review of an approved sample is the exception: nothing
      // is saved on an approved sample, so unsaved work stays on the page and
      // can be saved once the review is open again.
      const reopening =
        status === 'review' &&
        queryClient.getQueryData<Sample>(['sample', id])?.status === 'approved';
      if (!reopening && useAnnotationStore.getState().isDirty) {
        const saved = await handleSave();
        if (!saved || useAnnotationStore.getState().isDirty) {
          throw new Error('Your changes are not saved yet, so the status was not changed.');
        }
      }
      // The status is updated on the page at once, so the workflow buttons
      // update with it, but only after the save: an approval makes the final
      // set read-only on the page, which would leave the reviewer's last edits
      // to it out of a save still to come. This is skipped for an annotator's
      // Mark Complete, which completes only their part: the sample becomes
      // complete once every annotator has finished, and the server's response
      // gives the resulting status.
      if (!(isAnnotator && status === 'completed')) {
        queryClient.setQueryData(['sample', id], (old: Sample | undefined) =>
          old ? { ...old, status } : old,
        );
      }
      return updateSampleStatus(id, status);
    },
    onSuccess: (updated, { id, status }) => {
      queryClient.setQueryData(['sample', id], updated);
      if (status === 'completed' && updated.status !== 'completed') {
        const { done, total } = annotatorProgress(updated, currentUserId);
        const left = total - done;
        useToastStore
          .getState()
          .add(
            'success',
            `Your part is marked complete. The sample is complete once the other ${left === 1 ? 'annotator has' : `${left} annotators have`} finished.`,
          );
        // Another annotator pressing Mark Complete in the same second can
        // complete the sample just after this answer and the read that
        // follows it. The sample is read once more a moment later, or the
        // page would say it waits for them until the next minute's refresh.
        setTimeout(() => {
          void queryClient.invalidateQueries({ queryKey: ['sample', id] });
        }, READ_AGAIN_MS);
      }
    },
    onMutate: async ({ id }) => {
      await queryClient.cancelQueries({ queryKey: ['sample', id] });
      const prev = queryClient.getQueryData(['sample', id]);
      setPromptOpen(false);
      return { prev };
    },
    onError: (err, { id }, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(['sample', id], ctx.prev);
      setPromptOpen(false);
      useToastStore
        .getState()
        .add('error', extractErrorMessage(err, 'Failed to update status'), { cause: err });
    },
    onSettled: (_data, _err, { id }) => {
      void queryClient.invalidateQueries({ queryKey: ['sample', id] });
    },
  });

  // Approving asks for confirmation when the final set is built but empty
  // although the annotators drew something, which means no shape reached the
  // threshold of the final-set rule.
  const [emptyApprove, setEmptyApprove] = useState(false);
  // Marking one's part complete asks for confirmation while some of one's
  // tracked shapes are on frames not seen yet: those are not in one's
  // annotations, so the review, the agreement and the exports leave them out.
  const [unseenTracked, setUnseenTracked] = useState(0);
  // Approving asks the same while some tracked shapes of the final set are not
  // in it yet, for the reviewer who has the final set.
  const [unseenFinal, setUnseenFinal] = useState(0);
  const transition = async (status: SampleStatus, trackedAsked = false) => {
    if (
      status === 'approved' &&
      !trackedAsked &&
      sampleId &&
      seesAllLayers &&
      useAnnotationStore.getState().finalLayer
    ) {
      const tracking = useTrackingStore.getState();
      const left = shapesLeftToSee(
        tracking.objects,
        tracking.frames,
        useAnnotationStore.getState().annotations,
        currentUserId,
        tracking.declined,
        true,
      );
      if (left) {
        onAsk();
        setUnseenFinal(left);
        return;
      }
    }
    if (status === 'completed' && isAnnotator && sampleId) {
      const tracking = useTrackingStore.getState();
      const left = shapesLeftToSee(
        tracking.objects,
        tracking.frames,
        useAnnotationStore.getState().annotations,
        currentUserId,
        tracking.declined,
      );
      if (left) {
        onAsk();
        setUnseenTracked(left);
        return;
      }
    }
    if (status === 'approved' && sampleId && seesAllLayers) {
      // If there are final-set shapes on the page, saved or not, the save that
      // runs first stores them, so the set cannot be empty and the check is
      // skipped.
      const finalShapesOnPage = useAnnotationStore.getState().annotations.some((a) => a.isFinal);
      const finalSet = finalShapesOnPage
        ? null
        : await queryClient
            .fetchQuery({
              queryKey: ['final-set', sampleId],
              queryFn: () => fetchFinalSet(sampleId),
              staleTime: 0,
            })
            .catch(() => null);
      if (finalSet && emptyAgainstWork(finalSet)) {
        onAsk();
        setEmptyApprove(true);
        return;
      }
    }
    if (sampleId) statusMut.mutate({ id: sampleId, status });
  };

  // The prompt shown when the sample opens depends on the user's role: an
  // annotator is offered to start a pending sample, and a reviewer to start
  // reviewing a completed one. It waits until the assignments have loaded, so
  // the role is known.
  const prompt = useMemo(() => {
    if (!sample || !assignmentsFetched) return null;
    if (isAnnotator && sample.status === 'pending') {
      return { target: 'in_progress' as const, label: 'Start Working' };
    }
    if (isReviewer && sample.status === 'completed') {
      return { target: 'review' as const, label: 'Start Review' };
    }
    return null;
  }, [sample, assignmentsFetched, isAnnotator, isReviewer]);

  if (prompt && !prompted) {
    setPromptOpen(true);
    setPrompted(true);
  }

  // The prompt can become outdated while it is open: the review may start, or
  // the user may be unassigned. The sample and the user's assignments are
  // fetched again when the prompt opens and before anything is sent; if they
  // changed, the prompt closes and a message says why.
  useEffect(() => {
    if (!promptOpen) return;
    void refetchSample();
    void refetchAssignments();
  }, [promptOpen, refetchSample, refetchAssignments]);

  // When a refresh means the prompt no longer applies, it closes and the reason
  // is shown once.
  const promptShownRef = useRef(false);
  useEffect(() => {
    const wasShown = promptShownRef.current;
    promptShownRef.current = promptOpen && !!prompt;
    if (!wasShown || !promptOpen || prompt || !sample) return;
    setPromptOpen(false);
    useToastStore
      .getState()
      .add(
        'warning',
        isAnnotator || isReviewer
          ? `This sample is now ${STATUS[sample.status].label}, so there is nothing to start.`
          : 'You are no longer assigned to this sample.',
      );
  }, [promptOpen, prompt, sample, isAnnotator, isReviewer]);

  const startFromPrompt = async () => {
    if (!prompt) return;
    const target = prompt.target;
    const [freshSample, freshAssignments] = await Promise.all([
      refetchSample(),
      refetchAssignments(),
    ]);
    const fresh = freshSample.data;
    if (freshSample.isError || !fresh) {
      setPromptOpen(false);
      useToastStore
        .getState()
        .add('error', extractErrorMessage(freshSample.error, 'The sample could not be checked'), {
          cause: freshSample.error,
        });
      return;
    }
    const mine = (freshAssignments.data ?? []).filter((a) => a.user_id === currentUserId);
    const stillAssigned =
      target === 'in_progress'
        ? fresh.assigned_to_id === currentUserId || mine.some((a) => a.role === 'annotator')
        : fresh.reviewer_id === currentUserId || mine.some((a) => a.role === 'reviewer');
    const from = target === 'in_progress' ? 'pending' : 'completed';
    const why = !stillAssigned
      ? 'You are no longer assigned to this sample, so its status was not changed.'
      : fresh.status !== from
        ? `This sample is now ${STATUS[fresh.status].label}, so its status was not changed.`
        : null;
    if (why) {
      setPromptOpen(false);
      useToastStore.getState().add('warning', why);
      return;
    }
    if (sampleId) statusMut.mutate({ id: sampleId, status: target });
  };

  const closePrompt = useCallback(() => setPromptOpen(false), []);

  return {
    transition,
    statusPending: statusMut.isPending,
    /** The prompt shown when the sample opens, or null when it is not shown. */
    prompt:
      promptOpen && sample && prompt
        ? {
            question:
              `This sample is currently ${STATUS[sample.status].label}. ` +
              `Would you like to change it to ${STATUS[prompt.target].label}?`,
            label: prompt.label,
            start: () => void startFromPrompt(),
            close: closePrompt,
          }
        : null,
    unseenTracked: {
      count: unseenTracked,
      complete: () => {
        setUnseenTracked(0);
        if (sampleId) statusMut.mutate({ id: sampleId, status: 'completed' });
      },
      close: () => setUnseenTracked(0),
    },
    /** Tracked shapes of the final set not in it yet, asked about before
     *  approving; `approve` goes on with the approval (and its other
     *  question, about an empty final set). */
    unseenFinal: {
      count: unseenFinal,
      approve: () => {
        setUnseenFinal(0);
        void transition('approved', true);
      },
      close: () => setUnseenFinal(0),
    },
    emptyApprove: {
      open: emptyApprove,
      approve: () => {
        setEmptyApprove(false);
        if (sampleId) statusMut.mutate({ id: sampleId, status: 'approved' });
      },
      close: () => setEmptyApprove(false),
    },
  };
}
