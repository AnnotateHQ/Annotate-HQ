import { describe, it, expect } from 'vitest';
import { annotatorIdsOf, reviewerIdsOf } from './assignments';
import type { Sample } from '@/types';

function sample(over: Partial<Sample>): Sample {
  return { assigned_to_id: null, reviewer_id: null, assignments: [], ...over } as Sample;
}

describe('assignment id helpers (merge legacy + multi-rater, deduped)', () => {
  it('merges legacy assigned_to_id with multi-rater annotators', () => {
    const s = sample({
      assigned_to_id: 'a1',
      assignments: [
        { user_id: 'a1', role: 'annotator' },
        { user_id: 'a2', role: 'annotator' },
        { user_id: 'r1', role: 'reviewer' },
      ],
    });
    expect(annotatorIdsOf(s).sort()).toEqual(['a1', 'a2']);
    expect(reviewerIdsOf(s)).toEqual(['r1']);
  });

  it('merges legacy reviewer_id and dedupes', () => {
    const s = sample({
      reviewer_id: 'r1',
      assignments: [{ user_id: 'r1', role: 'reviewer' }],
    });
    expect(reviewerIdsOf(s)).toEqual(['r1']);
    expect(annotatorIdsOf(s)).toEqual([]);
  });

  it('handles samples with no assignments', () => {
    expect(annotatorIdsOf(sample({}))).toEqual([]);
    expect(reviewerIdsOf(sample({}))).toEqual([]);
  });
});

describe('reviewerIdsOf and the Reviewer-mode badge rule', () => {
  const sample = (over: object) => ({
    assigned_to_id: null,
    reviewer_id: null,
    assignments: [],
    ...over,
  });

  it('finds a reviewer assigned through the multi-rater rows', () => {
    const s = sample({ assignments: [{ user_id: 'u1', role: 'reviewer' }] });
    expect(reviewerIdsOf(s as never)).toContain('u1');
  });

  it('finds a reviewer assigned only through the legacy field', () => {
    // Older samples have only reviewer_id set, with no assignment row. Their
    // reviewer gets the same badge and the same layers.
    const s = sample({ reviewer_id: 'u1' });
    expect(reviewerIdsOf(s as never)).toContain('u1');
  });

  it('does not call an annotator a reviewer', () => {
    const s = sample({
      assigned_to_id: 'u1',
      assignments: [{ user_id: 'u1', role: 'annotator' }],
    });
    expect(reviewerIdsOf(s as never)).not.toContain('u1');
  });
});
