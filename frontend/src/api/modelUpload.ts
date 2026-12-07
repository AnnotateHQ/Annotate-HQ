import api from './client';
import type { DetectorModel, FinetuneModel, Sam2Size } from './ai';

/** A model file sent as raw bytes (the server reads it as weights only). */
const RAW = { 'Content-Type': 'application/octet-stream' };

function progress(onProgress?: (pct: number) => void) {
  return (e: { loaded: number; total?: number }) => {
    if (onProgress && e.total) onProgress(Math.round((e.loaded * 100) / e.total));
  };
}

/** Uploads the user's own SAM2 model, for a label or none. The AI service keeps it if its
 *  weights match the SAM2 variant named ('auto': found from the weights). `use`: AI Segment uses
 *  it at once for its label ('label') or for every label ('all'). */
export async function uploadSam2Model(
  workspaceId: string,
  file: File,
  opts: {
    size: Sam2Size | 'auto';
    labelId: string | null;
    name: string;
    description: string;
    use: 'all' | 'label' | 'none';
  },
  onProgress?: (pct: number) => void,
  signal?: AbortSignal,
): Promise<FinetuneModel> {
  const { data } = await api.post<{ model: FinetuneModel }>('/ai/finetune/models/upload', file, {
    params: {
      workspace_id: workspaceId,
      ...(opts.labelId ? { label_id: opts.labelId } : {}),
      model_size: opts.size,
      name: opts.name,
      ...(opts.description ? { description: opts.description } : {}),
      filename: file.name.slice(0, 200),
      use: opts.use,
    },
    headers: RAW,
    timeout: 0,
    signal,
    onUploadProgress: progress(onProgress),
  });
  return data.model;
}

/** What the AI service read from an uploaded YOLOX file, before its classes
 *  are matched to labels. */
export interface DetectorUpload {
  pending_id: string;
  model_size: DetectorModel['model_size'];
  num_classes: number;
  /** The file's own class names (from an Annotate HQ download); COCO's names
   *  for an 80-class file without names (`names_from` is then "coco", only a
   *  suggestion); else null. */
  class_names: (string | null)[] | null;
  names_from: 'file' | 'coco' | null;
  name: string | null;
  /** The description in an Annotate HQ download, else null. */
  description?: string | null;
}

/** First step of uploading the user's own YOLOX detector: sends the file,
 *  which the AI service reads and keeps as pending. */
export async function uploadDetectorFile(
  workspaceId: string,
  file: File,
  onProgress?: (pct: number) => void,
  signal?: AbortSignal,
): Promise<DetectorUpload> {
  const { data } = await api.post<DetectorUpload>('/ai/detector/models/upload', file, {
    params: { workspace_id: workspaceId, filename: file.name.slice(0, 200) },
    headers: RAW,
    timeout: 0,
    signal,
    onUploadProgress: progress(onProgress),
  });
  return data;
}

/** Second step: keeps the pending detector, with each class given its label
 *  (an id) or null to leave the class out. */
export async function finishDetectorUpload(
  workspaceId: string,
  pendingId: string,
  name: string,
  classes: (string | null)[],
  description = '',
): Promise<DetectorModel> {
  const { data } = await api.post<{ model: DetectorModel }>(
    `/ai/detector/models/upload/${pendingId}/finish`,
    { workspace_id: workspaceId, name, description, classes },
  );
  return data.model;
}

/** Discards a pending detector file that was read but not kept. */
export async function cancelDetectorUpload(workspaceId: string, pendingId: string): Promise<void> {
  await api.post(`/ai/detector/models/upload/${pendingId}/cancel`, { workspace_id: workspaceId });
}
