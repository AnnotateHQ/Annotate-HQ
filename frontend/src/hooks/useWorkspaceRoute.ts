import { useQuery } from '@tanstack/react-query';
import { useLocation, type Location } from 'react-router';
import { fetchOrganization, fetchOrganizations } from '@/api/organizations';
import { fetchWorkspace } from '@/api/workspaces';
import { isNotFoundError } from '@/lib/apiErrors';

/** Why a page under /org/:orgSlug/ws/:workspaceId cannot show its content. */
interface RouteProblem {
  kind: 'organization' | 'workspace';
  /** The query's error, or null when the problem is a mismatch this hook found
   *  (see useWorkspaceRoute). */
  error: unknown;
  retry?: () => void;
}

/**
 * Returns the current address with one path segment replaced, keeping the
 * query string and the hash. Segment 2 is the organization slug and segment 4
 * the workspace id.
 */
export function pathWithSegment(location: Location, index: number, value: string): string {
  const parts = location.pathname.split('/');
  parts[index] = encodeURIComponent(value);
  return parts.join('/') + location.search + location.hash;
}

/**
 * Loads the organization and the workspace an address names, and checks that
 * they belong together before a page shows anything of them.
 *
 * The API answers a missing or inaccessible organization or workspace with a
 * 403, 404 or 422. Pages show that as a problem, not as an empty project with
 * create and upload buttons. The hook also checks that the workspace belongs
 * to the organization in the address, so /org/<another org>/ws/<my workspace>
 * never shows the workspace under the other organization's name. When the
 * person is a member of the workspace's own organization, such an address is
 * redirected to it.
 */
export function useWorkspaceRoute(orgSlug: string | undefined, workspaceId: string | undefined) {
  const location = useLocation();

  const orgQuery = useQuery({
    queryKey: ['organization', orgSlug],
    queryFn: () => fetchOrganization(orgSlug!),
    enabled: !!orgSlug,
  });
  const wsQuery = useQuery({
    queryKey: ['workspace', workspaceId],
    queryFn: () => fetchWorkspace(workspaceId!),
    enabled: !!workspaceId,
  });
  const org = orgQuery.data;
  const workspace = wsQuery.data;
  // A query counts as failed when its first load failed, or when a later
  // refresh reports that the item is gone. A background refresh that only
  // failed to reach the server leaves the page as it is.
  const orgFailed = orgQuery.isError && (!org || isNotFoundError(orgQuery.error));
  const wsFailed = wsQuery.isError && (!workspace || isNotFoundError(wsQuery.error));

  // The workspace loaded, but not under the organization in the address:
  // that organization is a different one, or could not be loaded at all.
  const misplaced =
    !wsFailed && !!workspace && (orgFailed || (!!org && org.id !== workspace.organization_id));
  const orgsQuery = useQuery({
    queryKey: ['organizations'],
    queryFn: fetchOrganizations,
    enabled: misplaced,
  });
  const rightOrg = misplaced
    ? orgsQuery.data?.find((o) => o.id === workspace?.organization_id)
    : undefined;

  let redirectTo: string | null = null;
  let problem: RouteProblem | null = null;
  if (wsFailed) {
    problem = { kind: 'workspace', error: wsQuery.error, retry: () => void wsQuery.refetch() };
  } else if (misplaced) {
    // The cached organization list can still contain the organization the
    // address names, from before access to it was refused. Redirecting to the
    // same address would loop, so that case is shown as a refusal like any
    // other.
    if (rightOrg && rightOrg.slug !== orgSlug)
      redirectTo = pathWithSegment(location, 2, rightOrg.slug);
    else if (rightOrg || !orgsQuery.isLoading)
      problem = orgFailed
        ? { kind: 'organization', error: orgQuery.error, retry: () => void orgQuery.refetch() }
        : { kind: 'workspace', error: null };
  } else if (orgFailed) {
    problem = { kind: 'organization', error: orgQuery.error, retry: () => void orgQuery.refetch() };
  }

  const loading = !problem && !redirectTo && (orgQuery.isLoading || wsQuery.isLoading || misplaced);

  return {
    org,
    workspace,
    problem,
    redirectTo,
    /** True when both are loaded and belong together, so the page can show
     *  its content. */
    ready: !problem && !redirectTo && !loading && !!org && !!workspace,
  };
}
