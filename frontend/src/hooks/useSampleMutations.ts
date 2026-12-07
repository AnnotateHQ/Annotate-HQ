import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { emptyAgainstWork, fetchFinalSet } from '@/api/finalSet';
import {
  deleteSample,
  setSampleAssignments,
  updateSample,
  updateSampleStatus,
  type AssignmentRoster,
} from '@/api/samples';
import { errorCode, extractErrorMessage, httpStatus, isUnreachableError } from '@/lib/apiErrors';
import { ErrorCode } from '@/lib/errorCodes';
import { annotatorIdsOf, reviewerIdsOf } from '@/lib/assignments';
import { useToastStore } from '@/stores/toastStore';
import type { Sample } from '@/types';

/**
 * The changes a dataset's page makes to its samples: rosters, statuses, names
 * and deletion.
 *
 * Each change is applied to the cached sample list at once, then corrected by
 * the server's reply.
 */
export function useSampleMutations({
  datasetId,
  samples,
  onDeleteEnded,
  onRenamed,
}: {
  datasetId: string | undefined;
  samples: Sample[];
  /** Called when the delete succeeds or the sample was already deleted, so the
   *  delete dialog can close. */
  onDeleteEnded: () => void;
  onRenamed: () => void;
}) {
  const queryClient = useQueryClient();
  const toast = useToastStore((s) => s.add);

  /** Refetches the sample list, the dataset, and the lists that count its
   *  samples. */
  const refreshSamples = () => {
    void queryClient.invalidateQueries({ queryKey: ['samples', datasetId] });
    void queryClient.invalidateQueries({ queryKey: ['dataset', datasetId] });
    void queryClient.invalidateQueries({ queryKey: ['all-samples'] });
    void queryClient.invalidateQueries({ queryKey: ['my-samples-enriched'] });
  };

  // Optimistically patch one sample in the cached list so role/status edits
  // feel instant; the server response reconciles via onSettled invalidate.
  const patchSampleInCache = (sampleId: string, patch: Partial<Sample>) => {
    queryClient.setQueryData<Sample[]>(['samples', datasetId], (old) =>
      (old ?? []).map((s) => (s.id === sampleId ? { ...s, ...patch } : s)),
    );
  };

  // Only the role being edited is sent, together with the roster this page
  // showed (based_on). The server refuses the change with a 409 if the roster
  // has changed since then, so a colleague's change made in the meantime is
  // not overwritten.
  const assignMut = useMutation({
    mutationFn: (args: {
      sampleId: string;
      role: 'annotator' | 'reviewer';
      ids: string[];
      basedOn: AssignmentRoster;
    }) =>
      setSampleAssignments(args.sampleId, {
        ...(args.role === 'annotator' ? { annotator_ids: args.ids } : { reviewer_ids: args.ids }),
        based_on: args.basedOn,
      }),
    onMutate: async (args) => {
      await queryClient.cancelQueries({ queryKey: ['samples', datasetId] });
      const prev = queryClient.getQueryData<Sample[]>(['samples', datasetId]);
      const was = prev?.find((s) => s.id === args.sampleId);
      const annotators = args.role === 'annotator' ? args.ids : was ? annotatorIdsOf(was) : [];
      const reviewers = args.role === 'reviewer' ? args.ids : was ? reviewerIdsOf(was) : [];
      // People who have already marked their part complete keep that state.
      const entry = (user_id: string, role: 'annotator' | 'reviewer') =>
        was?.assignments.find((a) => a.user_id === user_id && a.role === role) ?? {
          user_id,
          role,
        };
      patchSampleInCache(args.sampleId, {
        assigned_to_id: annotators[0] ?? null,
        reviewer_id: reviewers[0] ?? null,
        assignments: [
          ...annotators.map((id) => entry(id, 'annotator')),
          ...reviewers.map((id) => entry(id, 'reviewer')),
        ],
      });
      return { prev };
    },
    onError: async (err, _args, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(['samples', datasetId], ctx.prev);
      // Someone changed the roster after this page loaded it. The table is
      // fetched again before the message appears, so the message can say that
      // the table shows the current roster (instead of the server's "Reload to
      // see them").
      if (httpStatus(err) === 409) {
        await queryClient.invalidateQueries({ queryKey: ['samples', datasetId] });
        // When the refusal is because the review has started or the sample is
        // approved, the server's message is shown as is: trying again cannot
        // help.
        const code = errorCode(err);
        if (code === ErrorCode.SAMPLE_IN_REVIEW || code === ErrorCode.SAMPLE_APPROVED) {
          toast('error', extractErrorMessage(err), { cause: err });
          return;
        }
        toast(
          'error',
          "Someone changed this sample's assignments meanwhile. The table now shows them: make " +
            'your change again.',
        );
        return;
      }
      toast('error', extractErrorMessage(err, 'Failed to update assignment'), { cause: err });
    },
    onSuccess: (updated, args) => {
      // Show the roster the server returned until the list is fetched again.
      if (updated?.id) patchSampleInCache(args.sampleId, updated);
      // The editor reads these per-sample queries to decide the user's role;
      // invalidate them so a role change applies on next editor entry without a
      // manual page refresh.
      void queryClient.invalidateQueries({ queryKey: ['sample', args.sampleId] });
      void queryClient.invalidateQueries({ queryKey: ['sample-assignments', args.sampleId] });
      // Annotations are role-filtered (a reviewer sees everyone's, an annotator
      // only their own) and the editor loads them once per mount. EVICT the cache
      // (not just invalidate) so re-entry fetches the new role's set instead of
      // showing, and locking in, the previous role's annotations for a moment.
      queryClient.removeQueries({ queryKey: ['annotations', args.sampleId] });
    },
    onSettled: refreshSamples,
  });

  // Roster changes to one sample are sent one at a time, each based on the
  // result of the previous one. A second quick change based on the roster the
  // row showed would be refused as if someone else had changed the roster. So
  // each change is stored as the people it adds and removes, and applied to
  // the roster as it is when its turn comes.
  const rosterQueue = useRef(new Map<string, Promise<void>>());
  const changeRoster = (
    sampleId: string,
    role: 'annotator' | 'reviewer',
    ids: string[],
    shown: string[],
  ) => {
    const added = ids.filter((id) => !shown.includes(id));
    const removed = new Set(shown.filter((id) => !ids.includes(id)));
    const run = async () => {
      const current = queryClient
        .getQueryData<Sample[]>(['samples', datasetId])
        ?.find((s) => s.id === sampleId);
      if (!current) return;
      const base = role === 'annotator' ? annotatorIdsOf(current) : reviewerIdsOf(current);
      const next = [
        ...base.filter((id) => !removed.has(id)),
        ...added.filter((id) => !base.includes(id)),
      ];
      if (next.length === base.length && next.every((id, i) => id === base[i])) return;
      // The mutation's onError reports a refusal. The next queued change still
      // runs, on the roster as it is at that point.
      await assignMut
        .mutateAsync({
          sampleId,
          role,
          ids: next,
          basedOn: { annotator_ids: annotatorIdsOf(current), reviewer_ids: reviewerIdsOf(current) },
        })
        .then(
          () => undefined,
          () => undefined,
        );
    };
    const job = (rosterQueue.current.get(sampleId) ?? Promise.resolve()).then(run);
    rosterQueue.current.set(sampleId, job);
    void job.then(() => {
      if (rosterQueue.current.get(sampleId) === job) rosterQueue.current.delete(sampleId);
    });
  };

  // Approving asks for confirmation while tracked shapes of the final set are
  // not in it yet (the editor asks the same), and when the final set is built
  // but empty even though the annotators drew something (nothing reached the
  // rule's threshold). The final set is fetched at the click; if that request
  // fails, the approval goes ahead.
  const [trackedApprove, setTrackedApprove] = useState<{ id: string; count: number } | null>(null);
  const [emptyApprove, setEmptyApprove] = useState<string | null>(null);
  const changeStatus = async (sampleId: string, status: Sample['status'], trackedAsked = false) => {
    if (status === 'approved') {
      const fs = await queryClient
        .fetchQuery({
          queryKey: ['final-set', sampleId],
          queryFn: () => fetchFinalSet(sampleId),
          staleTime: 0,
        })
        .catch(() => null);
      if (fs && !trackedAsked && fs.tracked_left > 0) {
        setTrackedApprove({ id: sampleId, count: fs.tracked_left });
        return;
      }
      if (fs && emptyAgainstWork(fs)) {
        setEmptyApprove(sampleId);
        return;
      }
    }
    statusMut.mutate({ sampleId, status });
  };

  const statusMut = useMutation({
    mutationFn: (args: { sampleId: string; status: Sample['status'] }) =>
      updateSampleStatus(args.sampleId, args.status),
    onMutate: async (args) => {
      await queryClient.cancelQueries({ queryKey: ['samples', datasetId] });
      const prev = queryClient.getQueryData<Sample[]>(['samples', datasetId]);
      patchSampleInCache(args.sampleId, { status: args.status });
      return { prev };
    },
    onError: (err, _args, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(['samples', datasetId], ctx.prev);
      toast('error', extractErrorMessage(err, 'Failed to update status'), { cause: err });
    },
    onSettled: refreshSamples,
  });

  // A delete whose reply was lost may still have succeeded. Its "could not be
  // reached" toast is removed once a refetched list no longer has the sample.
  const lostDelete = useRef<{ toast: number; id: string } | null>(null);
  useEffect(() => {
    const lost = lostDelete.current;
    if (lost && !samples.some((s) => s.id === lost.id)) {
      useToastStore.getState().remove(lost.toast);
      lostDelete.current = null;
    }
  }, [samples]);

  const deleteMut = useMutation({
    mutationFn: ({ id, password }: { id: string; password: string }) => deleteSample(id, password),
    onSuccess: () => {
      refreshSamples();
      onDeleteEnded();
      toast('success', 'Sample deleted');
    },
    // The list is refetched on errors too: a delete whose reply was lost may
    // have succeeded, and its row must not stay in the table.
    onError: (err, { id }) => {
      refreshSamples();
      if (httpStatus(err) === 404) {
        onDeleteEnded();
        toast('info', 'This sample was already deleted.');
        return;
      }
      const shown = toast('error', extractErrorMessage(err, 'Failed to delete sample'), {
        cause: err,
      });
      lostDelete.current = isUnreachableError(err) ? { toast: shown, id } : null;
    },
  });

  const renameMut = useMutation({
    mutationFn: (args: { sampleId: string; name: string }) =>
      updateSample(args.sampleId, { name: args.name }),
    onSuccess: () => {
      refreshSamples();
      onRenamed();
      toast('success', 'Sample renamed');
    },
    onError: (err) =>
      toast('error', extractErrorMessage(err, 'Failed to rename sample'), { cause: err }),
  });

  return {
    refreshSamples,
    changeRoster,
    changeStatus,
    statusMut,
    trackedApprove,
    setTrackedApprove,
    emptyApprove,
    setEmptyApprove,
    deleteMut,
    renameMut,
  };
}
