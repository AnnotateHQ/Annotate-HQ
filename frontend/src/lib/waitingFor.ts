import type { Sample } from '@/types';
import { annotatorIdsOf, reviewerIdsOf } from '@/lib/assignments';

type Roster = Pick<Sample, 'status' | 'assigned_to_id' | 'reviewer_id' | 'assignments'>;

/** Who a sample waits for, in the order of the work. */
export interface Waiting {
  role: 'annotator' | 'reviewer';
  /** Empty when nobody is assigned to that step yet. */
  ids: string[];
}

/** The annotators of a sample who marked their part complete. */
export function doneAnnotatorIds(s: Pick<Sample, 'assignments'>): Set<string> {
  return new Set(
    (s.assignments ?? [])
      .filter((a) => a.role === 'annotator' && a.completed_at)
      .map((a) => a.user_id),
  );
}

/**
 * Who a sample waits for: before its annotation is complete, the annotators
 * who have not marked their part complete; once it is complete or in review,
 * its reviewers. Null for an approved sample, which waits for nobody.
 */
export function waitingFor(s: Roster): Waiting | null {
  if (s.status === 'approved') return null;
  if (s.status === 'completed' || s.status === 'review') {
    return { role: 'reviewer', ids: reviewerIdsOf(s) };
  }
  const done = doneAnnotatorIds(s);
  return { role: 'annotator', ids: annotatorIdsOf(s).filter((id) => !done.has(id)) };
}

/** One person the samples wait for, with those samples. */
export interface PersonWaitedFor {
  userId: string;
  toAnnotate: Sample[];
  toReview: Sample[];
}

/** The people the samples wait for, those with the most samples first. */
export function peopleWaitedFor(samples: Sample[]): PersonWaitedFor[] {
  const byId = new Map<string, PersonWaitedFor>();
  for (const s of samples) {
    const w = waitingFor(s);
    if (!w) continue;
    for (const id of w.ids) {
      let p = byId.get(id);
      if (!p) {
        p = { userId: id, toAnnotate: [], toReview: [] };
        byId.set(id, p);
      }
      (w.role === 'annotator' ? p.toAnnotate : p.toReview).push(s);
    }
  }
  const count = (p: PersonWaitedFor) => p.toAnnotate.length + p.toReview.length;
  return [...byId.values()].sort((a, b) => count(b) - count(a));
}
