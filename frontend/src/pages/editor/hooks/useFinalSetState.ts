import { useEffect, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { Sample } from '@/types';
import { fetchFinalSet, staleReason } from '@/api/finalSet';
import { useAnnotationStore, useEditorUIStore } from '@/stores/editor';
import { useToastStore } from '@/stores/toastStore';

/** The owner given to the final set's rows while nobody can change them
 *  (nobody has the set, or the sample is approved). No user has this id, so
 *  the rows are read-only for everyone. */
const FINAL_UNOWNED = 'final-set-unowned';

interface FinalSetOptions {
  sampleId: string | undefined;
  sample: Sample | undefined;
  currentUserId: string | undefined;
  canReviewFinal: boolean;
  /** The sample whose saved annotations are in the store. */
  hydratedSample: string | null;
}

/**
 * The sample's final set, for whoever reviews it: who has it, whether what the
 * current user draws goes into it, and who owns its rows on the page.
 */
export function useFinalSetState({
  sampleId,
  sample,
  currentUserId,
  canReviewFinal,
  hydratedSample,
}: FinalSetOptions) {
  const { data: finalSet } = useQuery({
    queryKey: ['final-set', sampleId],
    queryFn: () => fetchFinalSet(sampleId!),
    enabled: !!sampleId && canReviewFinal,
  });
  // The final set of an approved sample cannot be changed.
  const finalFrozen = sample?.status === 'approved';
  // When the current user has the final set, what they draw goes into it, and
  // the annotators' shapes are read-only (see useCanvasInteractions and
  // ObjectSidebar).
  const hasFinalSet =
    canReviewFinal &&
    !!finalSet?.built &&
    finalSet.holder_id === currentUserId &&
    !!currentUserId &&
    !finalFrozen;
  useEffect(() => {
    useAnnotationStore.getState().setFinalLayer(hasFinalSet);
    return () => useAnnotationStore.getState().setFinalLayer(false);
  }, [hasFinalSet]);
  useEffect(() => {
    useAnnotationStore.getState().setFinalFrozen(finalFrozen);
    return () => useAnnotationStore.getState().setFinalFrozen(false);
  }, [finalFrozen]);

  // Why the final set's shapes are read-only here, shown when the user tries to
  // change one.
  const finalLockedReason = finalFrozen
    ? 'This sample is approved, so its final set is fixed. Re-open its review to change it.'
    : finalSet?.holder_id && finalSet.holder_id !== currentUserId
      ? `${finalSet.holder_name ?? 'Another reviewer'} has the final set. Take it over in ` +
        'the Final tab to change it.'
      : 'Nobody has the final set. Take it over in the Final tab to change it.';
  useEffect(() => {
    useAnnotationStore.getState().setFinalLockedReason(finalLockedReason);
  }, [finalLockedReason]);

  // When someone else takes over the final set from the current user on this
  // sample, a warning is shown once, as it happens.
  const hadOnRef = useRef<string | null>(null);
  const takenBy =
    finalSet?.built && finalSet.holder_id && finalSet.holder_id !== currentUserId
      ? (finalSet.holder_name ?? 'Another reviewer')
      : null;
  useEffect(() => {
    if (hadOnRef.current === sampleId && takenBy && !finalFrozen) {
      useToastStore
        .getState()
        .add(
          'warning',
          `${takenBy} took over the final set. It is read-only for you now, and your unsaved ` +
            'changes to it are discarded. Your own annotations still save.',
        );
    }
    hadOnRef.current = hasFinalSet ? (sampleId ?? null) : null;
  }, [hasFinalSet, takenBy, finalFrozen, sampleId]);

  const finalStale = finalSet ? staleReason(finalSet) : null;
  const approveBlocked = finalStale
    ? `The final set is out of date. ${finalStale} Rebuild it in the Final tab before approving.`
    : null;

  // The final set's rows belong to the person who has the set: they can edit
  // them, and everyone else sees them read-only (that person too, once the
  // sample is approved). This is applied again after every load, because a load
  // brings the rows with the owner the server has for them.
  const finalOwner = hasFinalSet
    ? currentUserId
    : finalSet?.holder_id && !finalFrozen
      ? finalSet.holder_id
      : FINAL_UNOWNED;
  useEffect(() => {
    if (!canReviewFinal || !finalOwner || hydratedSample !== sampleId) return;
    useAnnotationStore.getState().assignFinal(finalOwner);
  }, [canReviewFinal, finalOwner, hydratedSample, sampleId]);

  // Once the final set is built, a reviewer sees the final set, and the
  // annotators' own work is hidden unless the toggle in the Final tab shows it.
  // This is applied again after every load, because a load brings the
  // annotators' rows back.
  const finalShowsRaters = useEditorUIStore((s) => s.finalShowsRaters);
  const finalBuilt = canReviewFinal && !!finalSet?.built;
  useEffect(() => {
    if (!finalBuilt || hydratedSample !== sampleId) return;
    const ui = useEditorUIStore.getState();
    if (finalShowsRaters) {
      ui.clearHiddenAnnotators();
      return;
    }
    ui.setHiddenAnnotators(
      useAnnotationStore
        .getState()
        .annotations.filter((a) => !a.isFinal && a.createdById && a.createdById !== currentUserId)
        .map((a) => a.createdById as string),
    );
  }, [finalBuilt, finalShowsRaters, hydratedSample, sampleId, currentUserId]);

  return { hasFinalSet, approveBlocked };
}
