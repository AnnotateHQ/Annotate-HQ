import api from './client';
import type { Dataset } from '@/types';

/** Datasets requested per page; the server allows up to 1,000. */
const DATASETS_PAGE = 1000;

/** Every dataset of the workspace, newest first, fetched page by page. The
 *  server returns one page per request (200 datasets unless told otherwise),
 *  so a single request would miss a large workspace's oldest datasets. */
export async function fetchDatasets(workspaceId: string): Promise<Dataset[]> {
  const byId = new Map<string, Dataset>();
  for (let skip = 0; ; skip += DATASETS_PAGE) {
    const res = await api.get<Dataset[]>('/datasets', {
      params: { workspace_id: workspaceId, skip, limit: DATASETS_PAGE },
    });
    // A dataset created between two requests shifts the next page by one, so
    // a dataset can appear on two pages; it is kept once.
    for (const dataset of res.data) if (!byId.has(dataset.id)) byId.set(dataset.id, dataset);
    if (res.data.length < DATASETS_PAGE) break;
  }
  return [...byId.values()];
}

export async function fetchDataset(datasetId: string): Promise<Dataset> {
  const res = await api.get<Dataset>(`/datasets/${datasetId}`);
  return res.data;
}

export async function createDataset(
  workspaceId: string,
  data: { name: string; description?: string },
): Promise<Dataset> {
  const res = await api.post<Dataset>('/datasets', data, {
    params: { workspace_id: workspaceId },
  });
  return res.data;
}

/** Renames a dataset: a manager or higher of the organization, whoever made it. */
export async function renameDataset(datasetId: string, name: string): Promise<Dataset> {
  const res = await api.patch<Dataset>(`/datasets/${datasetId}`, { name });
  return res.data;
}

/** Deletes the dataset's video and every annotation on it; the user confirms
 *  with their password. */
export async function deleteDataset(datasetId: string, password: string): Promise<void> {
  await api.delete(`/datasets/${datasetId}`, { data: { password } });
}
