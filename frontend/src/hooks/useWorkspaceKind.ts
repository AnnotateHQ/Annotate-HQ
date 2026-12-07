import { useQuery } from '@tanstack/react-query';
import { fetchWorkspace } from '@/api/workspaces';
import type { WorkspaceKind } from '@/types';

/** Returns what a workspace is for, video or CT scans (undefined
 *  while it loads). It uses the same cached query as the workspace's pages. */
export function useWorkspaceKind(workspaceId: string | undefined): WorkspaceKind | undefined {
  return useQuery({
    queryKey: ['workspace', workspaceId],
    queryFn: () => fetchWorkspace(workspaceId!),
    enabled: !!workspaceId,
  }).data?.kind;
}
