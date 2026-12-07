import type { Sample } from '@/types';
import type { TimeLog, WorkRow } from '@/api/samples';
import { annotatorIdsOf, reviewerIdsOf } from '@/lib/assignments';
import { doneAnnotatorIds, waitingFor } from '@/lib/waitingFor';
import { daysSince } from '@/lib/time';

/** One person's part in one sample. */
export interface Part {
  seconds: number;
  lastFrame: number | null;
  /** The last time they worked on it: their time counted, or an annotation changed. */
  lastAt: string | null;
  annotations: number;
}

/** Each person's part in each sample, by `${sampleId}:${userId}`. */
export function partsOf(logs: TimeLog[], work: WorkRow[]): Map<string, Part> {
  const parts = new Map<string, Part>();
  const at = (key: string) => {
    let p = parts.get(key);
    if (!p) {
      p = { seconds: 0, lastFrame: null, lastAt: null, annotations: 0 };
      parts.set(key, p);
    }
    return p;
  };
  const later = (a: string | null, b: string | null | undefined) =>
    !b ? a : !a || new Date(b) > new Date(a) ? b : a;
  for (const t of logs) {
    const p = at(`${t.sample_id}:${t.user_id}`);
    p.seconds += t.seconds;
    if (t.last_frame !== undefined) p.lastFrame = t.last_frame;
    // A time log with no seconds was never counted: its date says nothing.
    if (t.seconds > 0) p.lastAt = later(p.lastAt, t.last_at);
  }
  for (const w of work) {
    const p = at(`${w.sample_id}:${w.user_id}`);
    p.annotations += w.annotations;
    p.lastAt = later(p.lastAt, w.last_at);
  }
  return parts;
}

/** When a sample got its status: its last change, or its creation. */
export function sinceOf(
  s: Pick<Sample, 'id' | 'created_at'>,
  since: Record<string, string>,
): string {
  return since[s.id] ?? s.created_at;
}

/**
 * The step a sample is at when nobody is assigned to it: 'annotator' or
 * 'reviewer', or null when someone is.
 */
export function nobodyAssigned(s: Sample): 'annotator' | 'reviewer' | null {
  const w = waitingFor(s);
  if (!w) return null;
  if (w.role === 'reviewer') return reviewerIdsOf(s).length === 0 ? 'reviewer' : null;
  return annotatorIdsOf(s).length === 0 ? 'annotator' : null;
}

/** Days without work on an assigned sample before it is listed as stalled. */
export const IDLE_DAYS = 7;
/** Days a sample may wait for its review before it is listed. */
export const REVIEW_DAYS = 3;

export type AttentionKind = 'nobody' | 'idle' | 'no_work' | 'review_waits' | 'sent_back';

/** Something a manager would act on: a sample stuck, and who it is stuck on. */
export interface Attention {
  kind: AttentionKind;
  sample: Sample;
  /** The people concerned (empty when nobody is assigned). */
  userIds: string[];
  /** Days it has been so, to sort the longest first. */
  days: number;
}

/** Who is looking at the page, and whether they are shown the team's time
 *  and work (owners, admins and managers) or only their own. */
export interface Viewer {
  id: string;
  seesTeam: boolean;
}

/**
 * Whether the viewer is shown this person's time and work on the sample: their
 * own always; anyone's for a viewer who sees the team's, except on a sample the
 * viewer annotates without reviewing it (blind), where the server leaves the
 * other people's figures out. With no viewer given, everything is shown.
 */
export function seesWorkOf(s: Sample, uid: string, viewer?: Viewer): boolean {
  if (!viewer || uid === viewer.id) return true;
  if (!viewer.seesTeam) return false;
  const blind = annotatorIdsOf(s).includes(viewer.id) && !reviewerIdsOf(s).includes(viewer.id);
  return !blind;
}

/**
 * What needs a manager's attention, the longest first: a step with nobody
 * assigned, an annotator with no work on their sample for IDLE_DAYS (none at
 * all since the sample got its status, or none since they last worked on it),
 * a sample waiting REVIEW_DAYS for its review, and a sample sent back for
 * changes. A queue of samples assigned this week is not listed. An annotator
 * whose work the viewer is not shown is not judged idle.
 */
export function needsAttention(
  samples: Sample[],
  parts: Map<string, Part>,
  since: Record<string, string>,
  now: number = Date.now(),
  viewer?: Viewer,
): Attention[] {
  const out: Attention[] = [];
  for (const s of samples) {
    if (s.status === 'approved') continue;
    const sinceDays = daysSince(sinceOf(s, since), now);
    const w = waitingFor(s);
    if (nobodyAssigned(s)) {
      out.push({ kind: 'nobody', sample: s, userIds: [], days: sinceDays });
      continue;
    }
    if (s.status === 'completed' || s.status === 'review') {
      if (sinceDays >= REVIEW_DAYS)
        out.push({ kind: 'review_waits', sample: s, userIds: reviewerIdsOf(s), days: sinceDays });
      continue;
    }
    if (s.status === 'in_progress' && s.sent_back) {
      out.push({
        kind: 'sent_back',
        sample: s,
        userIds: w?.ids ?? [],
        days: daysSince(s.sent_back.at, now),
      });
    }
    const done = doneAnnotatorIds(s);
    const noWork: string[] = [];
    const idle: { id: string; days: number }[] = [];
    for (const id of annotatorIdsOf(s)) {
      if (done.has(id) || !seesWorkOf(s, id, viewer)) continue;
      const p = parts.get(`${s.id}:${id}`);
      if (!p?.lastAt) {
        if (sinceDays >= IDLE_DAYS) noWork.push(id);
      } else {
        const d = daysSince(p.lastAt, now);
        if (d >= IDLE_DAYS) idle.push({ id, days: d });
      }
    }
    if (noWork.length > 0)
      out.push({ kind: 'no_work', sample: s, userIds: noWork, days: sinceDays });
    if (idle.length > 0)
      out.push({
        kind: 'idle',
        sample: s,
        userIds: idle.map((i) => i.id),
        days: Math.min(...idle.map((i) => i.days)),
      });
  }
  return out.sort((a, b) => b.days - a.days);
}

/** The annotator parts of a sample marked complete, and how many there are. */
export function partsDone(s: Sample): { done: number; of: number } {
  const ids = annotatorIdsOf(s);
  const done = doneAnnotatorIds(s);
  return { done: ids.filter((id) => done.has(id)).length, of: ids.length };
}

/** Whether a person has a part in a sample, as annotator or reviewer. */
export function involves(s: Sample, userId: string): boolean {
  return annotatorIdsOf(s).includes(userId) || reviewerIdsOf(s).includes(userId);
}
