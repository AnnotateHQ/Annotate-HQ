import type { QueryClient, QueryFilters } from '@tanstack/react-query';
import type { Dataset, Organization, Workspace } from '@/types';

/**
 * Removes the cached queries that match: at once those no page shows, and the others once their
 * page has gone. A query removed while its page still shows it is fetched again at the page's
 * next render, before the navigation away has happened, and asks the server for what was just
 * deleted (a 404 in the console).
 */
export function removeOnceUnused(qc: QueryClient, filters: QueryFilters): void {
  const cache = qc.getQueryCache();
  for (const query of cache.findAll(filters)) {
    if (query.getObserversCount() === 0) {
      cache.remove(query);
      continue;
    }
    const stop = cache.subscribe((event) => {
      if (event.query !== query || event.type !== 'observerRemoved') return;
      if (query.getObserversCount() > 0) return;
      stop();
      cache.remove(query);
    });
  }
}

/**
 * Removes everything cached about an organization that no longer exists: its
 * own record, its workspaces, their datasets and every query keyed by any of
 * them. Left in the cache, these would outlive the organization: Back after
 * deleting it would show its settings page with the members listed, and "Add
 * member" would fail with "Organization not found". The queries are removed
 * rather than invalidated, so a later visit asks the server and shows the
 * not-found page.
 */
export function forgetOrganization(qc: QueryClient, org: { id: string; slug: string }): void {
  const ids = new Set<string>([org.id]);
  for (const ws of qc.getQueryData<Workspace[]>(['workspaces', org.id]) ?? []) {
    ids.add(ws.id);
    for (const ds of qc.getQueryData<Dataset[]>(['datasets', ws.id]) ?? []) ids.add(ds.id);
  }
  const mentions = (part: unknown): boolean =>
    typeof part === 'string' ? ids.has(part) : Array.isArray(part) && part.some(mentions);
  removeOnceUnused(qc, { predicate: (q) => q.queryKey.slice(1).some(mentions) });
  removeOnceUnused(qc, { queryKey: ['organization', org.slug] });
  qc.setQueryData<Organization[]>(['organizations'], (list) =>
    list?.filter((o) => o.id !== org.id),
  );
  void qc.invalidateQueries({ queryKey: ['organizations'] });
  void qc.invalidateQueries({ queryKey: ['my-samples-enriched'] });
}
