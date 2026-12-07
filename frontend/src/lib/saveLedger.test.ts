import { describe, it, expect } from 'vitest';
import type { EditorAnnotation } from '@/stores/editor/types';
import { emptyLedger, forgetId, ledgerFromLoad, recordStored, versionsOf } from './saveLedger';

function row(id: string, over: Partial<EditorAnnotation> = {}): EditorAnnotation {
  return {
    id,
    labelId: 'l1',
    labelName: 'Car',
    labelColor: '#0f0',
    frameNumber: 1,
    type: 'point',
    geometry: [[1, 1]],
    source: 'manual',
    createdById: 'me',
    serverUpdatedAt: `v-${id}`,
    visible: true,
    ...over,
  };
}

describe('ledgerFromLoad', () => {
  it("knows only the person's own rows, with their versions and which are final", () => {
    const mine = row('a');
    const final = row('f', { isFinal: true });
    const theirs = row('t', { createdById: 'someone' });
    const ledger = ledgerFromLoad([mine, final, theirs], 'me');
    expect([...ledger.known]).toEqual(['a', 'f']);
    expect(Object.fromEntries(ledger.versions)).toEqual({ a: 'v-a', f: 'v-f' });
    expect([...ledger.finalIds]).toEqual(['f']);
    expect(ledger.saved.get('a')).toBe(mine);
    expect(ledger.saved.has('t')).toBe(false);
    expect(ledger.maybeSaved.size).toBe(0);
  });

  it('knows every row while the signed-in user is not known', () => {
    const ledger = ledgerFromLoad([row('a'), row('t', { createdById: 'someone' })], undefined);
    expect([...ledger.known]).toEqual(['a', 't']);
  });
});

describe('a save brought into the ledger', () => {
  it('forgets a renamed row and knows it under the id the server gave', () => {
    const ledger = ledgerFromLoad([row('a', { isFinal: true })], 'me');
    ledger.maybeSaved.add('a');
    forgetId(ledger, 'a');
    recordStored(ledger, { id: 'srv-a', updated_at: 'v2', is_final: true });
    expect([...ledger.known]).toEqual(['srv-a']);
    expect(Object.fromEntries(ledger.versions)).toEqual({ 'srv-a': 'v2' });
    expect([...ledger.finalIds]).toEqual(['srv-a']);
    expect(ledger.saved.has('a')).toBe(false);
    expect(ledger.maybeSaved.size).toBe(0);
  });

  it('gives the versions of the rows to delete that it knows', () => {
    const ledger = emptyLedger();
    recordStored(ledger, { id: 'a', updated_at: 'v1' });
    expect(versionsOf(ledger, ['a', 'unknown'])).toEqual({ a: 'v1' });
  });
});
