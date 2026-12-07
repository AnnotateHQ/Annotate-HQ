import api from './client';

export interface Label {
  id: string;
  workspace_id: string;
  name: string;
  color: string;
  label_type: 'shape' | 'event' | 'text';
  description: string | null;
  sort_order: number;
  /** The workspace's Free text label: always present; it cannot be deleted or
   *  change type. */
  free_text: boolean;
  /** The label's number in COCO files (their category_id): the same in every
   *  export, and kept through a rename. */
  category_id: number;
  created_at: string;
  updated_at: string;
}

export interface LabelCreate {
  workspace_id: string;
  name: string;
  color: string;
  label_type?: string;
  description?: string;
  sort_order?: number;
}

/** The workspace's Free text label, for writing any text; the server creates
 *  it if it does not exist yet. */
export async function fetchFreeTextLabel(workspaceId: string): Promise<Label> {
  const { data } = await api.post<Label>('/labels/free-text', null, {
    params: { workspace_id: workspaceId },
  });
  return data;
}

export async function fetchLabels(workspaceId: string): Promise<Label[]> {
  const { data } = await api.get<Label[]>('/labels', { params: { workspace_id: workspaceId } });
  return data;
}

export async function createLabel(payload: LabelCreate): Promise<Label> {
  const { data } = await api.post<Label>('/labels', payload);
  return data;
}

export async function updateLabel(id: string, payload: Partial<LabelCreate>): Promise<Label> {
  const { data } = await api.patch<Label>(`/labels/${id}`, payload);
  return data;
}

export async function deleteLabel(id: string): Promise<void> {
  await api.delete(`/labels/${id}`);
}

export async function reorderLabels(workspaceId: string, labelIds: string[]): Promise<Label[]> {
  const { data } = await api.put<Label[]>('/labels/reorder', labelIds, {
    params: { workspace_id: workspaceId },
  });
  return data;
}

export interface LabelUsage {
  annotation_count: number;
  sample_count: number;
  /** The few samples with the most annotations of this label. */
  samples: {
    sample_id: string;
    sample_name: string;
    dataset_name: string;
    annotation_count: number;
  }[];
}

export async function fetchLabelUsage(id: string): Promise<LabelUsage> {
  const { data } = await api.get<LabelUsage>(`/labels/${id}/usage`);
  return data;
}
