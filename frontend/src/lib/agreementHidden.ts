import type { Sample } from '@/types';

/**
 * How many of the samples have their inter-rater agreement hidden from this person: those
 * they are assigned to annotate and not to review, with at least one other annotator. Assigned
 * to annotate, they work blind there, whatever their role in the organization, so the server
 * leaves those samples out of the agreement figures (services/access.samples_seen_whole).
 */
export function agreementHiddenCount(samples: Sample[], userId: string | undefined): number {
  if (!userId) return 0;
  let n = 0;
  for (const s of samples) {
    const annotators = new Set(
      s.assignments.filter((a) => a.role === 'annotator').map((a) => a.user_id),
    );
    if (s.assigned_to_id) annotators.add(s.assigned_to_id);
    const reviews =
      s.reviewer_id === userId ||
      s.assignments.some((a) => a.role === 'reviewer' && a.user_id === userId);
    if (annotators.has(userId) && !reviews && annotators.size >= 2) n++;
  }
  return n;
}
