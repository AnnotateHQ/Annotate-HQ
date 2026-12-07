import type { Sample } from '@/types';

/**
 * Derive the annotator/reviewer id sets for a sample, merging the multi-rater
 * `assignments` with the legacy single-assignee fields. Used wherever the UI
 * needs the current roster (e.g. the per-sample assignment cells).
 */
export function annotatorIdsOf(s: Pick<Sample, 'assigned_to_id' | 'assignments'>): string[] {
  const ids = new Set<string>();
  if (s.assigned_to_id) ids.add(s.assigned_to_id);
  for (const a of s.assignments ?? []) if (a.role === 'annotator') ids.add(a.user_id);
  return [...ids];
}

export function reviewerIdsOf(s: Pick<Sample, 'reviewer_id' | 'assignments'>): string[] {
  const ids = new Set<string>();
  if (s.reviewer_id) ids.add(s.reviewer_id);
  for (const a of s.assignments ?? []) if (a.role === 'reviewer') ids.add(a.user_id);
  return [...ids];
}
