import { createElement, lazy, useCallback, useEffect, useState, type ComponentType } from 'react';
import ServerUnreachable from '@/components/ui/ServerUnreachable';
import { sessionStore } from '@/lib/safeStorage';

const RELOAD_FLAG = 'chunkReloadAttempted';

/** A page's code could not be fetched because the server did not answer. */
export class ServerUnreachableError extends Error {
  /** The error the loader threw. */
  readonly reason: unknown;
  constructor(reason: unknown) {
    super('The server could not be reached.');
    this.name = 'ServerUnreachableError';
    this.reason = reason;
  }
}

/**
 * Whether the server answers at all. Any answer counts, an error page
 * included, because the only question is whether a reload would bring the app
 * back or show the browser's own "no connection" page.
 */
async function serverAnswers(): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  try {
    await fetch('/', { method: 'HEAD', cache: 'no-store', signal: AbortSignal.timeout(5_000) });
    return true;
  } catch {
    return false;
  }
}

/**
 * Loads a lazy chunk, reloading the page once when the chunk is gone after a
 * deploy (the part of lazyWithRetry without React). A rebuild replaces every
 * content-hashed chunk, so a tab still running the previous bundle gets a 404
 * when it lazy-loads a page it has not visited yet ("Failed to fetch
 * dynamically imported module"). One full reload fetches the new index.html
 * (served no-cache) and with it the new chunk names. A sessionStorage flag
 * prevents a reload loop when the failure has another cause: the second
 * failure is thrown to the error boundary.
 *
 * When the browser is offline or the server does not answer, the page is not
 * reloaded, because a reload would replace the whole app, unsaved work
 * included, with the browser's offline page. A ServerUnreachableError is
 * thrown instead, which lazyWithRetry shows as "cannot reach the server"
 * inside the app.
 */
export async function loadChunkWithReload<T>(
  factory: () => Promise<T>,
  reload: () => void = () => window.location.reload(),
  reachable: () => Promise<boolean> = serverAnswers,
): Promise<T> {
  try {
    const mod = await factory();
    sessionStore.remove(RELOAD_FLAG);
    return mod;
  } catch (err) {
    if (!(await reachable())) throw new ServerUnreachableError(err);
    if (!sessionStore.get(RELOAD_FLAG)) {
      sessionStore.set(RELOAD_FLAG, '1');
      reload();
      // The page is reloading; never resolve so nothing renders meanwhile.
      return new Promise<T>(() => {});
    }
    throw err;
  }
}

/**
 * React.lazy wired through loadChunkWithReload. When a page cannot be fetched
 * because the server does not answer, a "cannot reach the server" panel with a
 * Try again button renders in its place. The panel also retries by itself when
 * the browser comes back online, and renders the page once it loads.
 * React.lazy caches whatever its loader resolved to, so this page keeps
 * rendering the panel component; once any attempt has loaded the real page,
 * the panel renders that page directly.
 */
export function lazyWithRetry<P extends object>(
  factory: () => Promise<{ default: ComponentType<P> }>,
) {
  let loaded: ComponentType<P> | null = null;
  const load = () =>
    loadChunkWithReload(factory).then((mod) => {
      loaded = mod.default;
      return mod;
    });
  return lazy(async () => {
    try {
      return await load();
    } catch (err) {
      if (!(err instanceof ServerUnreachableError)) throw err;
      return { default: retryingPage(load, () => loaded) };
    }
  });
}

function retryingPage<P extends object>(
  load: () => Promise<{ default: ComponentType<P> }>,
  current: () => ComponentType<P> | null,
): ComponentType<P> {
  return function RetryingPage(props: P) {
    const [Page, setPage] = useState<ComponentType<P> | null>(() => current());
    const [busy, setBusy] = useState(false);
    const retry = useCallback(() => {
      setBusy(true);
      load()
        .then((mod) => setPage(() => mod.default))
        .catch(() => {})
        .finally(() => setBusy(false));
    }, []);
    useEffect(() => {
      if (Page) return;
      window.addEventListener('online', retry);
      return () => window.removeEventListener('online', retry);
    }, [Page, retry]);
    if (Page) return createElement(Page, props);
    return createElement(ServerUnreachable, { onRetry: retry, busy });
  };
}
