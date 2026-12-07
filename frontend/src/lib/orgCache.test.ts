import { describe, it, expect, vi } from 'vitest';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { forgetOrganization, removeOnceUnused } from './orgCache';

describe('forgetOrganization', () => {
  // After an organization is deleted, Back must not show its settings page
  // from the cache as if it still existed.
  it('drops the organization, its workspaces, their datasets and what hangs off them', () => {
    const qc = new QueryClient();
    qc.setQueryData(['organization', 'lab'], { id: 'o1', slug: 'lab' });
    qc.setQueryData(['workspaces', 'o1'], [{ id: 'w1' }]);
    qc.setQueryData(['workspace', 'w1'], { id: 'w1' });
    qc.setQueryData(['labels', 'w1'], []);
    qc.setQueryData(['datasets', 'w1'], [{ id: 'd1' }]);
    qc.setQueryData(['samples', 'd1'], []);
    qc.setQueryData(['all-datasets', ['w1']], []);
    qc.setQueryData(
      ['organizations'],
      [
        { id: 'o1', slug: 'lab' },
        { id: 'o2', slug: 'other' },
      ],
    );
    // Another organization's pages stay.
    qc.setQueryData(['organization', 'other'], { id: 'o2', slug: 'other' });
    qc.setQueryData(['workspaces', 'o2'], [{ id: 'w2' }]);

    forgetOrganization(qc, { id: 'o1', slug: 'lab' });

    for (const key of [
      ['organization', 'lab'],
      ['workspaces', 'o1'],
      ['workspace', 'w1'],
      ['labels', 'w1'],
      ['datasets', 'w1'],
      ['samples', 'd1'],
      ['all-datasets', ['w1']],
    ]) {
      expect(qc.getQueryData(key)).toBeUndefined();
    }
    expect(qc.getQueryData(['organizations'])).toEqual([{ id: 'o2', slug: 'other' }]);
    expect(qc.getQueryData(['organization', 'other'])).toEqual({ id: 'o2', slug: 'other' });
    expect(qc.getQueryData(['workspaces', 'o2'])).toEqual([{ id: 'w2' }]);
  });
});

describe('removeOnceUnused', () => {
  // Removed while its page still showed it, the organization was fetched again before the
  // page left, and the server answered 404.
  it('removes a query a page still shows only once the page has gone, without fetching it', () => {
    const qc = new QueryClient();
    const queryFn = vi.fn(async () => ({ id: 'o1' }));
    qc.setQueryData(['organization', 'lab'], { id: 'o1' });
    qc.setQueryData(['workspaces', 'o1'], []);
    // Fresh data, so showing the page fetches nothing by itself.
    const options = { queryKey: ['organization', 'lab'], queryFn, staleTime: Infinity };
    const page = new QueryObserver(qc, options);
    const leave = page.subscribe(() => {});

    removeOnceUnused(qc, { queryKey: ['organization', 'lab'] });
    removeOnceUnused(qc, { queryKey: ['workspaces', 'o1'] });
    // The page renders again before it leaves.
    page.setOptions({ ...options });
    expect(queryFn).not.toHaveBeenCalled();
    expect(qc.getQueryData(['organization', 'lab'])).toEqual({ id: 'o1' });
    // A query no page shows goes at once.
    expect(qc.getQueryCache().find({ queryKey: ['workspaces', 'o1'] })).toBeUndefined();

    leave();
    expect(qc.getQueryCache().find({ queryKey: ['organization', 'lab'] })).toBeUndefined();
    expect(queryFn).not.toHaveBeenCalled();
  });
});
