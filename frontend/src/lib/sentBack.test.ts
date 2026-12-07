import { describe, it, expect } from 'vitest';
import { sentBackNotice, sentBackText } from './sentBack';
import type { Sample } from '@/types';

const sent = { at: '2026-10-10T14:05:00Z', by_name: 'Rita' };

function sample(over: Partial<Sample> = {}) {
  return {
    status: 'in_progress',
    sent_back: sent,
    assignments: [{ user_id: 'me', role: 'annotator', completed_at: null }],
    ...over,
  } as Pick<Sample, 'status' | 'assignments' | 'sent_back'>;
}

describe('sentBackNotice', () => {
  it('tells an annotator of an in-progress sample a reviewer sent back', () => {
    expect(sentBackNotice(sample(), 'me', true)).toEqual({ at: sent.at, byName: 'Rita' });
  });

  it('gives no notice once they mark their part complete again', () => {
    const done = sample({
      assignments: [{ user_id: 'me', role: 'annotator', completed_at: '2026-10-10T15:00:00Z' }],
    });
    expect(sentBackNotice(done, 'me', true)).toBeNull();
  });

  it('gives no notice to someone not annotating it, or on another status', () => {
    expect(sentBackNotice(sample(), 'me', false)).toBeNull();
    expect(sentBackNotice(sample({ status: 'review' }), 'me', true)).toBeNull();
    expect(sentBackNotice(sample(), undefined, true)).toBeNull();
  });

  it('gives no notice when the server does not send the field', () => {
    expect(sentBackNotice(sample({ sent_back: undefined }), 'me', true)).toBeNull();
    expect(sentBackNotice(sample({ sent_back: null }), 'me', true)).toBeNull();
  });
});

describe('sentBackText', () => {
  it('names who sent it back and when, or only when once their account is gone', () => {
    expect(sentBackText({ at: sent.at, byName: 'Rita' })).toMatch(
      /^Sent back for changes by Rita on .+/,
    );
    expect(sentBackText({ at: sent.at, byName: null })).toMatch(/^Sent back for changes on .+/);
  });
});
