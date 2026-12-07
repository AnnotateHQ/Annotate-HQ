import { MutationCache, QueryCache, QueryClient, type QueryKey } from '@tanstack/react-query';
import { errorCode, httpStatus, isGoneCode } from '@/lib/apiErrors';
import { ErrorCode } from '@/lib/errorCodes';

/**
 * Whether the error is the server's 403 refusal because the current user is not
 * a member of the organization the request was about (for example, after being
 * removed from it).
 */
function isNotAMember(error: unknown): boolean {
  return httpStatus(error) === 403 && errorCode(error) === ErrorCode.NOT_MEMBER;
}

/**
 * Whether the error is a 404 because the organization, or one of its workspaces
 * or datasets, does not exist. This happens when it is deleted elsewhere while
 * its pages are open: without a refetch they would keep showing cached data
 * while every action fails with "Workspace not found".
 */
function namesSomethingGone(error: unknown): boolean {
  return httpStatus(error) === 404 && isGoneCode(errorCode(error));
}

/** When the organizations were last refetched after a "not a member" or a
 *  "not found" error. */
let lastMembershipCheck = 0;

/**
 * Refetches the organizations after a "not a member" or "not found" error.
 *
 * Without this, a user removed from an organization keeps its pages for as long
 * as they are cached (with create buttons that fail), and a page not visited
 * yet shows the refusal as an empty result ("No labels yet"). Refetching the
 * organization list and the current organization makes every page that shows
 * one receive the refusal too, and those pages then show "you are not a member"
 * instead of their content.
 *
 * It runs at most once every ten seconds. When the failed query is the
 * organization itself, only the list is refetched. Both rules stop the errors
 * that the refetch brings back from starting another refetch.
 */
function onNotAMember(failedKey: QueryKey | undefined): void {
  const now = Date.now();
  if (now - lastMembershipCheck < 10_000) return;
  lastMembershipCheck = now;
  void queryClient.invalidateQueries({ queryKey: ['organizations'] });
  // The organization, and the workspaces and datasets shown from it: a
  // workspace deleted elsewhere then leaves the sidebar, and its open page
  // shows that it is gone instead of its cached content.
  for (const kind of SHOWN_FROM_AN_ORGANIZATION) {
    if (failedKey?.[0] !== kind) void queryClient.invalidateQueries({ queryKey: [kind] });
  }
}

const SHOWN_FROM_AN_ORGANIZATION = [
  'organization',
  'workspaces',
  'workspace',
  'datasets',
  'dataset',
] as const;

export const queryClient = new QueryClient({
  queryCache: new QueryCache({
    onError: (error, query) => {
      if (isNotAMember(error) || namesSomethingGone(error)) onNotAMember(query.queryKey);
    },
  }),
  mutationCache: new MutationCache({
    onError: (error) => {
      if (isNotAMember(error) || namesSomethingGone(error)) onNotAMember(undefined);
    },
  }),
  defaultOptions: {
    queries: {
      // Always send the request, even when the browser believes it is offline.
      // By default react-query pauses such a query, leaving it with neither data
      // nor an error, and pages would show that as an empty or missing result
      // ("This organization does not exist", zero assignments). Sent anyway, the
      // request fails with a network error, which pages report as "the server
      // could not be reached".
      networkMode: 'always',
      retry: (failureCount, error) => {
        // Never retry client errors (4xx): repeating the request cannot succeed.
        const status = httpStatus(error);
        if (status !== undefined && status < 500) {
          return false;
        }
        // When the browser is offline, a retry a moment later cannot succeed, so
        // the error is shown at once.
        if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
        return failureCount < 2;
      },
      staleTime: 30_000,
    },
    mutations: {
      // Mutations are always sent too. By default react-query pauses a mutation
      // made while the browser believes it is offline, without telling the user,
      // and sends it when the connection returns: a sample deleted offline (its
      // dialog closed, the action abandoned) would be deleted once the network
      // came back. Sent at once, the mutation fails with "The server could not
      // be reached" and is never replayed.
      networkMode: 'always',
    },
  },
});
