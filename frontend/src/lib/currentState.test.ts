import { describe, it, expect } from 'vitest';
import type { Sample } from '@/types';
import { needsAttention, nobodyAssigned, partsDone, partsOf, sinceOf } from './currentState';

const NOW = new Date('2026-03-20T12:00:00Z').getTime();
const daysAgo = (n: number) => new Date(NOW - n * 86400000).toISOString();

function sample(over: Partial<Sample>): Sample {
  return {
    id: 's0',
    dataset_id: 'd1',
    name: 'Sample',
    status: 'pending',
    assigned_to_id: null,
    reviewer_id: null,
    created_at: daysAgo(30),
    assignments: [],
    sent_back: null,
    ...over,
  } as Sample;
}

describe('partsOf', () => {
  it('adds up time and annotations per person and sample, and keeps the later date', () => {
    const parts = partsOf(
      [
        { sample_id: 's1', user_id: 'u1', seconds: 60, last_frame: 40, last_at: daysAgo(3) },
        // Never counted: its date is not work.
        { sample_id: 's1', user_id: 'u2', seconds: 0, last_frame: 0, last_at: daysAgo(0) },
      ],
      [
        { sample_id: 's1', user_id: 'u1', annotations: 5, last_at: daysAgo(1) },
        { sample_id: 's2', user_id: 'u1', annotations: 2, last_at: daysAgo(9) },
      ],
    );
    expect(parts.get('s1:u1')).toEqual({
      seconds: 60,
      lastFrame: 40,
      lastAt: daysAgo(1),
      annotations: 5,
    });
    expect(parts.get('s1:u2')?.lastAt).toBeNull();
    expect(parts.get('s2:u1')).toMatchObject({ seconds: 0, annotations: 2, lastAt: daysAgo(9) });
  });
});

describe('sinceOf', () => {
  it('takes the last status change, else the creation', () => {
    const s = sample({ id: 's1', created_at: daysAgo(30) });
    expect(sinceOf(s, { s1: daysAgo(2) })).toBe(daysAgo(2));
    expect(sinceOf(s, {})).toBe(daysAgo(30));
  });
});

describe('partsDone', () => {
  it('counts the annotators who marked their part complete', () => {
    const s = sample({
      assignments: [
        { user_id: 'u1', role: 'annotator', completed_at: daysAgo(1) },
        { user_id: 'u2', role: 'annotator', completed_at: null },
        { user_id: 'u3', role: 'reviewer', completed_at: null },
      ] as Sample['assignments'],
    });
    expect(partsDone(s)).toEqual({ done: 1, of: 2 });
  });
});

describe('nobodyAssigned', () => {
  it('names the step nobody is assigned to, and nothing once someone is', () => {
    expect(nobodyAssigned(sample({ status: 'pending' }))).toBe('annotator');
    expect(nobodyAssigned(sample({ status: 'completed', assigned_to_id: 'u1' }))).toBe('reviewer');
    expect(nobodyAssigned(sample({ status: 'completed', reviewer_id: 'r1' }))).toBeNull();
    expect(nobodyAssigned(sample({ status: 'in_progress', assigned_to_id: 'u1' }))).toBeNull();
    expect(nobodyAssigned(sample({ status: 'approved' }))).toBeNull();
  });
});

describe('needsAttention', () => {
  const annotators = (...ids: string[]) =>
    ids.map((user_id) => ({
      user_id,
      role: 'annotator',
      completed_at: null,
    })) as Sample['assignments'];

  it('lists what is stuck, the longest first, with whom it is stuck on', () => {
    const samples = [
      // Nobody to annotate it.
      sample({ id: 'nobody', created_at: daysAgo(4) }),
      // Assigned 10 days ago, never worked on.
      sample({ id: 'untouched', status: 'in_progress', assignments: annotators('u1') }),
      // Last work 8 days ago.
      sample({ id: 'idle', status: 'in_progress', assignments: annotators('u2') }),
      // Worked on yesterday: fine.
      sample({ id: 'busy', status: 'in_progress', assignments: annotators('u3') }),
      // Waits 5 days for its review.
      sample({
        id: 'review',
        status: 'completed',
        assignments: [
          { user_id: 'u1', role: 'annotator', completed_at: daysAgo(5) },
          { user_id: 'r1', role: 'reviewer', completed_at: null },
        ] as Sample['assignments'],
      }),
      // Waits 1 day for its review: fine.
      sample({
        id: 'fresh-review',
        status: 'completed',
        reviewer_id: 'r1',
        assignments: annotators('u1'),
      }),
      // Sent back 2 days ago.
      sample({
        id: 'back',
        status: 'in_progress',
        assignments: annotators('u3'),
        sent_back: { at: daysAgo(2), by_name: 'Rita' },
      }),
      // Approved: never listed.
      sample({ id: 'done', status: 'approved' }),
    ];
    const parts = partsOf(
      [{ sample_id: 'busy', user_id: 'u3', seconds: 30, last_at: daysAgo(1) }],
      [
        { sample_id: 'idle', user_id: 'u2', annotations: 3, last_at: daysAgo(8) },
        { sample_id: 'back', user_id: 'u3', annotations: 1, last_at: daysAgo(1) },
      ],
    );
    const since = {
      nobody: daysAgo(4),
      untouched: daysAgo(10),
      idle: daysAgo(12),
      busy: daysAgo(12),
      review: daysAgo(5),
      'fresh-review': daysAgo(1),
      back: daysAgo(2),
    };
    const out = needsAttention(samples, parts, since, NOW);
    expect(out.map((a) => [a.kind, a.sample.id, a.userIds, a.days])).toEqual([
      ['no_work', 'untouched', ['u1'], 10],
      ['idle', 'idle', ['u2'], 8],
      ['review_waits', 'review', ['r1'], 5],
      ['nobody', 'nobody', [], 4],
      ['sent_back', 'back', ['u3'], 2],
    ]);
  });

  it('does not list a sample assigned this week that nobody has started yet', () => {
    const s = sample({ id: 's1', status: 'pending', assignments: annotators('u1') });
    expect(needsAttention([s], new Map(), { s1: daysAgo(3) }, NOW)).toEqual([]);
  });

  it('does not list an annotator who marked their part complete', () => {
    const s = sample({
      id: 's1',
      status: 'in_progress',
      assignments: [
        { user_id: 'u1', role: 'annotator', completed_at: daysAgo(20) },
      ] as Sample['assignments'],
    });
    expect(needsAttention([s], new Map(), { s1: daysAgo(20) }, NOW)).toEqual([]);
  });
});
