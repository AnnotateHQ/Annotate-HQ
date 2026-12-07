import type { Sample, Dataset, OrganizationMember } from '@/types';
import { annotatorIdsOf, reviewerIdsOf } from './assignments';

/**
 * A share as a percentage to `digits` places. A share above zero never shows
 * as 0%, and a share short of the whole never shows as 100%: "Approved 1 of
 * 249" shows "<1%", not "0%".
 */
export function shareText(part: number, whole: number, digits = 0): string {
  if (whole <= 0 || part <= 0) return `${(0).toFixed(digits)}%`;
  if (part >= whole) return `${(100).toFixed(digits)}%`;
  const step = 10 ** -digits;
  const pct = (part / whole) * 100;
  if (pct < step) return `<${step.toFixed(digits)}%`;
  if (pct > 100 - step) return `>${(100 - step).toFixed(digits)}%`;
  return `${pct.toFixed(digits)}%`;
}

export interface MemberStat {
  userId: string;
  name: string;
  email: string;
  total: number;
  annotated: number;
  reviewed: number;
  approved: number;
  in_progress: number;
  pending: number;
  completed: number;
  review: number;
  time: number;
  /** Their time on the samples they annotate: what "Avg / Sample" divides. */
  annotatedTime: number;
  samples: (Sample & {
    datasetName: string;
    datasetId: string;
    workspaceId: string;
    role: string;
    /** This user's OWN logged time on the sample (not the sample total). */
    userTimeSeconds: number;
  })[];
}

/**
 * Per-member breakdown built from multi-rater assignments + legacy fields.
 * Status counts reflect a member's involvement in ANY role (so a sample where
 * the user is the reviewer still shows its status). Time is each user's OWN
 * logged time (from `timeByUserSample`, keyed `userId:sampleId`), NOT the
 * sample's shared total, so a newly-assigned user who did nothing shows zero;
 * it includes their time on samples where they have no role.
 */
export function computeMemberStats(
  samples: Sample[],
  members: OrganizationMember[],
  datasetMap: Map<string, Dataset>,
  timeByUserSample: Map<string, number> = new Map(),
): MemberStat[] {
  const map = new Map<string, MemberStat>();

  const getEntry = (userId: string) => {
    let e = map.get(userId);
    if (!e) {
      const m = members.find((x) => x.user_id === userId);
      e = {
        userId,
        name: m?.full_name ?? m?.email ?? 'Unknown',
        email: m?.email ?? '',
        total: 0,
        annotated: 0,
        reviewed: 0,
        approved: 0,
        in_progress: 0,
        pending: 0,
        completed: 0,
        review: 0,
        time: 0,
        annotatedTime: 0,
        samples: [],
      };
      map.set(userId, e);
    }
    return e;
  };

  const credited = new Set<string>();
  const listSample = (e: MemberStat, s: Sample, role: string, userTime: number) => {
    const ds = datasetMap.get(s.dataset_id);
    e.samples.push({
      ...s,
      datasetName: ds?.name ?? 'Unknown',
      datasetId: s.dataset_id,
      workspaceId: ds?.workspace_id ?? '',
      role,
      userTimeSeconds: userTime,
    });
  };

  const addEntry = (userId: string, s: Sample, role: 'Annotator' | 'Reviewer') => {
    const e = getEntry(userId);
    e.total++;
    // This user's own time on the sample (logged per-user, persists across roles).
    const key = `${userId}:${s.id}`;
    const userTime = timeByUserSample.get(key) ?? 0;
    credited.add(key);
    e.time += userTime;
    if (role === 'Annotator') {
      e.annotated++;
      e.annotatedTime += userTime;
    } else e.reviewed++;
    if (s.status === 'approved') e.approved++;
    else if (s.status === 'in_progress') e.in_progress++;
    else if (s.status === 'pending') e.pending++;
    else if (s.status === 'completed') e.completed++;
    else if (s.status === 'review') e.review++;
    listSample(e, s, role, userTime);
  };

  for (const s of samples) {
    const annotatorIds = new Set(annotatorIdsOf(s));
    const reviewerIds = new Set(reviewerIdsOf(s));
    for (const uid of annotatorIds) addEntry(uid, s, 'Annotator');
    for (const uid of reviewerIds) {
      if (!annotatorIds.has(uid)) addEntry(uid, s, 'Reviewer');
    }
  }
  // Time logged on a sample where the person has no role (a manager who
  // opened it to look) is counted as theirs too, so that the members' totals
  // add up to the samples' totals.
  const sampleById = new Map(samples.map((s) => [s.id, s]));
  for (const [key, seconds] of timeByUserSample) {
    if (credited.has(key) || seconds <= 0) continue;
    const sep = key.indexOf(':');
    const userId = key.slice(0, sep);
    const sampleId = key.slice(sep + 1);
    const e = getEntry(userId);
    e.time += seconds;
    const s = sampleById.get(sampleId);
    if (s) listSample(e, s, 'Not assigned', seconds);
  }
  return [...map.values()].sort((a, b) => b.total - a.total);
}

export interface StateDuration {
  name: string;
  pending: number;
  in_progress: number;
  completed: number;
  review: number;
  approved: number;
}

/**
 * Average hours each dataset's samples spend in each status, derived from
 * status-transition logs (plus creation time for the initial state).
 */
export function stateDurationRows(
  datasets: Dataset[],
  durationsByDataset: Map<string, { sample_count: number; avg_hours: Record<string, number> }>,
): StateDuration[] {
  const rows: StateDuration[] = [];
  for (const ds of datasets) {
    const agg = durationsByDataset.get(ds.id);
    if (!agg || agg.sample_count === 0) continue;
    const h = agg.avg_hours;
    rows.push({
      name: ds.name.length > 20 ? ds.name.slice(0, 18) + '…' : ds.name,
      pending: Math.round((h.pending ?? 0) * 10) / 10,
      in_progress: Math.round((h.in_progress ?? 0) * 10) / 10,
      completed: Math.round((h.completed ?? 0) * 10) / 10,
      review: Math.round((h.review ?? 0) * 10) / 10,
      approved: Math.round((h.approved ?? 0) * 10) / 10,
    });
  }
  return rows
    .sort(
      (a, b) =>
        b.pending +
        b.in_progress +
        b.completed +
        b.review +
        b.approved -
        (a.pending + a.in_progress + a.completed + a.review + a.approved),
    )
    .slice(0, 15);
}
