import { describe, it, expect } from 'vitest';
import { computeMemberStats, shareText, stateDurationRows } from './stats';
import type { Sample, Dataset, OrganizationMember } from '@/types';

const ds: Dataset = { id: 'd1', name: 'D', workspace_id: 'w1' } as Dataset;
const datasetMap = new Map<string, Dataset>([['d1', ds]]);
const members: OrganizationMember[] = [
  { user_id: 'u1', full_name: 'Ann', email: 'a@x.com' } as OrganizationMember,
  { user_id: 'u2', full_name: 'Rev', email: 'r@x.com' } as OrganizationMember,
];

function dataset(over: Partial<Dataset>): Dataset {
  return { id: 'd', name: 'D', workspace_id: 'w1', ...over } as Dataset;
}

function sample(over: Partial<Sample>): Sample {
  return {
    id: 's',
    dataset_id: 'd1',
    status: 'pending',
    assigned_to_id: null,
    reviewer_id: null,
    assignments: [],
    time_spent_seconds: 0,
    created_at: '2026-01-01T00:00:00Z',
    ...over,
  } as Sample;
}

describe('computeMemberStats', () => {
  it('attributes each user their OWN logged time, not the sample total', () => {
    const s = sample({
      id: 's1',
      status: 'in_progress',
      assigned_to_id: 'u1',
      time_spent_seconds: 999, // sample aggregate across users, must NOT be used
      assignments: [{ user_id: 'u1', role: 'annotator' }],
    });
    const timeByUserSample = new Map([['u1:s1', 120]]);
    const stat = computeMemberStats([s], members, datasetMap, timeByUserSample)[0]!;
    expect(stat.userId).toBe('u1');
    expect(stat.annotated).toBe(1);
    expect(stat.in_progress).toBe(1);
    expect(stat.time).toBe(120); // own logged time, not the 999 sample total
  });

  it('shows zero time for an assignee who logged none', () => {
    const s = sample({
      id: 's1',
      status: 'completed',
      time_spent_seconds: 1800, // someone else logged 30m on this sample
      assignments: [{ user_id: 'u1', role: 'annotator' }],
    });
    const stat = computeMemberStats([s], members, datasetMap, new Map())[0]!;
    expect(stat.userId).toBe('u1');
    expect(stat.time).toBe(0); // u1 did nothing → zero, not 1800
  });

  it('counts the status of a sample where the user is only the reviewer', () => {
    const s = sample({
      id: 's2',
      status: 'completed',
      assignments: [{ user_id: 'u2', role: 'reviewer' }],
    });
    const stat = computeMemberStats([s], members, datasetMap)[0]!;
    expect(stat.userId).toBe('u2');
    expect(stat.reviewed).toBe(1);
    expect(stat.completed).toBe(1); // status shown even though role is reviewer
    expect(stat.time).toBe(0); // no annotation time for a reviewer
  });

  it('attributes a sample to every annotator and sorts by total desc', () => {
    const s = sample({
      id: 's3',
      status: 'approved',
      assignments: [
        { user_id: 'u1', role: 'annotator' },
        { user_id: 'u2', role: 'annotator' },
      ],
    });
    const extra = sample({
      id: 's4',
      status: 'pending',
      assignments: [{ user_id: 'u1', role: 'annotator' }],
    });
    const stats = computeMemberStats([s, extra], members, datasetMap);
    const u1 = stats.find((x) => x.userId === 'u1')!;
    const u2 = stats.find((x) => x.userId === 'u2')!;
    expect(u1.total).toBe(2);
    expect(u2.total).toBe(1);
    expect(stats[0]!.userId).toBe('u1'); // sorted by total desc
  });

  // Time a manager logs on a sample by opening it to look counts in the member
  // table and members.csv, so that the totals add up.
  it('counts time logged on a sample where the person has no role', () => {
    const assigned = sample({
      id: 's5',
      assignments: [{ user_id: 'u1', role: 'annotator' }],
    });
    const looked = sample({ id: 's6' });
    const time = new Map([
      ['u1:s5', 89],
      ['u1:s6', 7],
      ['u2:s6', 16],
    ]);
    const stats = computeMemberStats([assigned, looked], members, datasetMap, time);
    const u1 = stats.find((x) => x.userId === 'u1')!;
    const u2 = stats.find((x) => x.userId === 'u2')!;
    expect(u1.time).toBe(96);
    expect(u1.total).toBe(1);
    expect(u2.time).toBe(16);
    expect(u2.total).toBe(0);
    expect(u2.samples.map((s) => [s.id, s.role, s.userTimeSeconds])).toEqual([
      ['s6', 'Not assigned', 16],
    ]);
  });

  // "Avg / Sample" divides only the time spent on annotated samples by the
  // number of samples annotated, leaving out time on samples with no role.
  it('keeps the time on samples annotated apart, for the average per sample', () => {
    const annotated = sample({ id: 's7', assignments: [{ user_id: 'u1', role: 'annotator' }] });
    const reviewed = sample({ id: 's8', assignments: [{ user_id: 'u1', role: 'reviewer' }] });
    const looked = sample({ id: 's9' });
    const time = new Map([
      ['u1:s7', 93],
      ['u1:s8', 20],
      ['u1:s9', 59],
    ]);
    const u1 = computeMemberStats([annotated, reviewed, looked], members, datasetMap, time)[0]!;
    expect(u1.time).toBe(172);
    expect(u1.annotatedTime).toBe(93);
  });
});

describe('stateDurationRows', () => {
  const agg = (avg: Record<string, number>, count = 1) => ({
    sample_count: count,
    avg_hours: avg,
  });

  it('maps server aggregates onto chart rows with rounding', () => {
    const rows = stateDurationRows(
      [dataset({ id: 'd1', name: 'Suture A' })],
      new Map([['d1', agg({ pending: 1.234, in_progress: 2.06 })]]),
    );
    expect(rows).toEqual([
      { name: 'Suture A', pending: 1.2, in_progress: 2.1, completed: 0, review: 0, approved: 0 },
    ]);
  });

  it('truncates long dataset names for the axis', () => {
    const rows = stateDurationRows(
      [dataset({ id: 'd1', name: 'A very long dataset name indeed' })],
      new Map([['d1', agg({ pending: 1 })]]),
    );
    expect(rows[0]!.name.length).toBeLessThanOrEqual(19);
    expect(rows[0]!.name.endsWith('…')).toBe(true);
  });

  it('skips datasets with no samples and sorts by total descending, top 15', () => {
    const datasets = [
      dataset({ id: 'empty', name: 'Empty' }),
      ...Array.from({ length: 20 }, (_, i) => dataset({ id: `d${i}`, name: `DS ${i}` })),
    ];
    const durations = new Map<string, ReturnType<typeof agg>>([
      ['empty', agg({}, 0)],
      ...datasets
        .slice(1)
        .map((d, i): [string, ReturnType<typeof agg>] => [d.id, agg({ pending: i + 1 })]),
    ]);
    const rows = stateDurationRows(datasets, durations);
    expect(rows).toHaveLength(15);
    expect(rows[0]!.pending).toBe(20); // largest total first
    expect(rows.some((r) => r.name === 'Empty')).toBe(false);
  });
});

describe('shareText', () => {
  // "Approved 1 of 249" must not show 0%.
  it('never shows a share above zero as 0%, nor one short of all as 100%', () => {
    expect(shareText(1, 249)).toBe('<1%');
    expect(shareText(248, 249)).toBe('>99%');
    expect(shareText(0, 249)).toBe('0%');
    expect(shareText(249, 249)).toBe('100%');
    expect(shareText(50, 200)).toBe('25%');
    expect(shareText(0, 0)).toBe('0%');
  });

  it('works to a tenth as well', () => {
    expect(shareText(1, 5000, 1)).toBe('<0.1%');
    expect(shareText(1, 8, 1)).toBe('12.5%');
  });
});
