import { describe, expect, it } from 'vitest';
import { agreementHiddenCount } from './agreementHidden';
import type { Sample } from '@/types';

const sample = (
  assignments: { user_id: string; role: 'annotator' | 'reviewer' }[],
  extra: Partial<Sample> = {},
) => ({ assigned_to_id: null, reviewer_id: null, assignments, ...extra }) as unknown as Sample;

describe('agreementHiddenCount', () => {
  it('counts the samples the person annotates with someone else, and does not review', () => {
    const samples = [
      // Annotates with B: hidden.
      sample([
        { user_id: 'me', role: 'annotator' },
        { user_id: 'b', role: 'annotator' },
      ]),
      // Annotates alone: no agreement to hide.
      sample([{ user_id: 'me', role: 'annotator' }]),
      // Reviews too: shown.
      sample([
        { user_id: 'me', role: 'annotator' },
        { user_id: 'b', role: 'annotator' },
        { user_id: 'me', role: 'reviewer' },
      ]),
      // Not assigned (a manager looking on): shown.
      sample([
        { user_id: 'a', role: 'annotator' },
        { user_id: 'b', role: 'annotator' },
      ]),
      // The older single-assignee field counts as an annotator.
      sample([{ user_id: 'b', role: 'annotator' }], { assigned_to_id: 'me' }),
    ];
    expect(agreementHiddenCount(samples, 'me')).toBe(2);
    expect(agreementHiddenCount(samples, undefined)).toBe(0);
  });
});
