import { useEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { queryClient } from '@/queryClient';

/** Polling intervals for the user's run on a sample: often while the run is active, so the
 *  progress updates, and slowly otherwise, because a run can be started from another tab. */
const WHILE_RUNNING_MS = 2000;
const OTHERWISE_MS = 30_000;

/** A kind of run the server performs on a sample for the user (Detect, TotalSegmentator). */
export interface ServerRunKind<T extends { id: string }> {
  /** First part of the query key. */
  name: string;
  /** Fetches the current user's latest run on the sample, or null when there is none. */
  fetch: (sampleId: string) => Promise<T | null>;
  isActive: (run: T | null | undefined) => boolean;
  /** Whether a finished run wrote results that the page does not show yet. */
  wroteSomething: (run: T) => boolean;
}

export function serverRunKey<T extends { id: string }>(kind: ServerRunKind<T>, sampleId: string) {
  return [kind.name, sampleId];
}

/** Refetches the sample's run now, after a change made on this page. A run that was just
 *  started is written to the cache first, so the page sees it as active even if it ends before
 *  the next fetch. Mutation callbacks also call this function, so it uses the app's shared query
 *  client instead of a hook. */
export function refreshServerRun<T extends { id: string }>(
  kind: ServerRunKind<T>,
  sampleId: string,
  run?: T,
) {
  if (run) queryClient.setQueryData(serverRunKey(kind, sampleId), run);
  return queryClient.invalidateQueries({ queryKey: serverRunKey(kind, sampleId) });
}

interface Watch {
  sampleId: string;
  /** When the cached result from an earlier visit was fetched. That result is ignored, because
   *  the page's own load already includes the shapes of a run that ended since then. */
  cachedAt: number;
  last: { id: string | null; active: boolean } | null;
}

/**
 * Returns the current user's latest run of `kind` on the sample, or null when there is none.
 * `onEnded` is called once when a run that wrote shapes ends while the page is open, because
 * those shapes are saved on the server but not yet shown on the page. A run that ended before
 * the page opened does not trigger it, since the page's own load already includes its shapes.
 */
export function useServerRun<T extends { id: string }>(
  kind: ServerRunKind<T>,
  sampleId: string | undefined,
  onEnded: (run: T) => void,
): T | null | undefined {
  const { data, dataUpdatedAt } = useQuery({
    queryKey: serverRunKey(kind, sampleId ?? ''),
    queryFn: () => kind.fetch(sampleId!),
    enabled: !!sampleId,
    refetchInterval: (query) => (kind.isActive(query.state.data) ? WHILE_RUNNING_MS : OTHERWISE_MS),
    refetchOnWindowFocus: true,
  });

  // Kept in a ref so a new callback each render does not count as a change.
  const onEndedRef = useRef(onEnded);
  useEffect(() => {
    onEndedRef.current = onEnded;
  });

  const client = useQueryClient();
  const watch = useRef<Watch | null>(null);
  useEffect(() => {
    watch.current = sampleId
      ? {
          sampleId,
          cachedAt: client.getQueryState(serverRunKey(kind, sampleId))?.dataUpdatedAt ?? 0,
          last: null,
        }
      : null;
  }, [kind, sampleId, client]);
  useEffect(() => {
    const w = watch.current;
    if (!w || w.sampleId !== sampleId || data === undefined || dataUpdatedAt <= w.cachedAt) return;
    const before = w.last;
    const active = kind.isActive(data);
    w.last = { id: data?.id ?? null, active };
    if (!before || !data || active || !kind.wroteSomething(data)) return;
    // The run was active at the previous fetch, or it is a new run that started and ended
    // between two fetches.
    if (before.active || before.id !== data.id) onEndedRef.current(data);
  }, [kind, sampleId, data, dataUpdatedAt]);

  return data;
}
