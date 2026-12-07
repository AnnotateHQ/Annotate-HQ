import { describe, it, expect } from 'vitest';
import { annotatorProgress } from './annotatorProgress';

describe('annotatorProgress', () => {
  it('counts the annotators who marked their part complete, reviewers aside', () => {
    const sample = {
      assignments: [
        { user_id: 'a', role: 'annotator' as const, completed_at: '2026-10-10T10:00:00Z' },
        { user_id: 'b', role: 'annotator' as const, completed_at: null },
        { user_id: 'r', role: 'reviewer' as const, completed_at: null },
      ],
    };
    expect(annotatorProgress(sample, 'a')).toEqual({ done: 1, total: 2, mineDone: true });
    expect(annotatorProgress(sample, 'b').mineDone).toBe(false);
    expect(annotatorProgress({ assignments: [] })).toEqual({ done: 0, total: 0, mineDone: false });
  });
});
