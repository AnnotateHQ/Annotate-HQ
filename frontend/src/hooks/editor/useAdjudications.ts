import { useCallback, useMemo } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { listAdjudications, withdrawAdjudication, type Adjudication } from '@/api/adjudications';
import { useAnnotationStore } from '@/stores/editor';
import { useToastStore } from '@/stores/toastStore';
import { extractErrorMessage } from '@/lib/apiErrors';

/**
 * A reviewer's verdict on each of this sample's annotations: either a
 * rejection recorded on the server, or a correction, which is an annotation
 * the reviewer drew as their own version of it (found from the annotations
 * themselves). This hook records no new verdicts; it can only withdraw a
 * recorded rejection.
 *
 * Only reviewers and managers can list verdicts; the server answers 403 for
 * annotators. That response is the access check: an annotator gets no verdicts
 * and no controls appear.
 */
export function useAdjudications(sampleId: string | undefined, enabled: boolean) {
  const queryClient = useQueryClient();
  const toast = useToastStore((s) => s.add);
  const annotations = useAnnotationStore((s) => s.annotations);

  const { data: adjudications = [] } = useQuery({
    queryKey: ['adjudications', sampleId],
    queryFn: () => listAdjudications(sampleId!),
    enabled: !!sampleId && enabled,
    // A 403 here means the user is an annotator. That is an expected answer, not
    // an error, so there is no point retrying.
    retry: false,
    staleTime: 30_000,
  });

  const byAnnotation = useMemo(() => {
    const m = new Map<string, Adjudication>();
    for (const a of adjudications) m.set(a.annotation_id, a);
    return m;
  }, [adjudications]);

  /** Annotations that someone has drawn their own corrected version of. */
  const correctedIds = useMemo(() => {
    const ids = new Set<string>();
    for (const a of annotations) if (a.adjudicatesId) ids.add(a.adjudicatesId);
    return ids;
  }, [annotations]);

  const invalidate = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['adjudications', sampleId] });
  }, [queryClient, sampleId]);

  const withdraw = useMutation({
    mutationFn: (adj: Adjudication) => withdrawAdjudication(adj.id),
    onSuccess: invalidate,
    onError: (err) =>
      toast('error', extractErrorMessage(err, 'Could not withdraw the rejection'), { cause: err }),
  });

  return {
    verdictFor: (annotationId: string) => byAnnotation.get(annotationId),
    isCorrected: (annotationId: string) => correctedIds.has(annotationId),
    withdraw: (adj: Adjudication) => withdraw.mutate(adj),
    busy: withdraw.isPending,
  };
}
