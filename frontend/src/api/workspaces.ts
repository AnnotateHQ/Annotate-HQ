import api from './client';
import type { Workspace, WorkspaceKind } from '@/types';
import type { BaseSize } from '@/types/ai';

export async function fetchWorkspaces(organizationId: string): Promise<Workspace[]> {
  const res = await api.get<Workspace[]>('/workspaces', {
    params: { organization_id: organizationId },
  });
  return res.data;
}

export async function fetchWorkspace(workspaceId: string): Promise<Workspace> {
  const res = await api.get<Workspace>(`/workspaces/${workspaceId}`);
  return res.data;
}

export async function createWorkspace(
  organizationId: string,
  data: {
    name: string;
    slug: string;
    description?: string;
    color?: string;
    kind?: WorkspaceKind;
  },
): Promise<Workspace> {
  const res = await api.post<Workspace>('/workspaces', data, {
    params: { organization_id: organizationId },
  });
  return res.data;
}

/** Deletes a workspace and everything in it (organization owner or admin only). */
export async function deleteWorkspace(workspaceId: string, password: string): Promise<void> {
  await api.delete(`/workspaces/${workspaceId}`, { data: { password } });
}

export async function updateWorkspace(
  workspaceId: string,
  data: {
    name?: string;
    description?: string;
    color?: string;
    default_base_model?: BaseSize;
    overlap_rule?: 'majority' | 'intersection' | 'union';
    kind?: WorkspaceKind;
  },
): Promise<Workspace> {
  const res = await api.patch<Workspace>(`/workspaces/${workspaceId}`, data);
  return res.data;
}
