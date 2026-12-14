import client from './client';
import type { OverlapRule } from './finalSet';
import type { ClipSource } from './aiTraining';

/** What a training export takes its shapes from (as a fine-tune; see lib/trainingSource). */
export type ExportSource = 'auto' | 'final' | 'all' | 'mine';

export interface TrainingExport {
  id: string;
  status: 'queued' | 'running' | 'ready' | 'failed' | 'stopped';
  created_at: string;
  created_by_name: string | null;
  label_ids: string[];
  /** Null: every video of the workspace. */
  dataset_ids: string[] | null;
  /** Null: every sample of those videos. */
  sample_ids: string[] | null;
  source: ExportSource;
  /** What the text label files give for each object. */
  text_shapes: 'boxes' | 'outlines';
  val_share: number;
  /** One frame in this many, counted among each video's frames with shapes. */
  frame_step: number;
  /** This many frames at random among all the frames with shapes (null: not chosen). */
  random_frames: number | null;
  frames_total: number;
  frames_done: number;
  videos: number;
  objects: number;
  /** Samples left out, or worth knowing about, with the reason. */
  notes: { sample: string; note: string }[];
  file_size: number | null;
  error: string | null;
  finished_at: string | null;
}

export interface NewTrainingExport {
  workspace_id: string;
  label_ids: string[];
  sample_ids: string[] | null;
  source: ExportSource;
  text_shapes: 'boxes' | 'outlines';
  val_share: number;
  frame_step: number;
  random_frames: number | null;
}

export async function listTrainingExports(workspaceId: string): Promise<TrainingExport[]> {
  const { data } = await client.get<TrainingExport[]>('/training-exports', {
    params: { workspace_id: workspaceId },
  });
  return data;
}

export async function createTrainingExport(body: NewTrainingExport): Promise<TrainingExport> {
  const { data } = await client.post<TrainingExport>('/training-exports', body);
  return data;
}

export async function stopTrainingExport(id: string): Promise<TrainingExport> {
  const { data } = await client.post<TrainingExport>(`/training-exports/${id}/stop`);
  return data;
}

export async function deleteTrainingExport(id: string): Promise<void> {
  await client.delete(`/training-exports/${id}`);
}

/** A link the browser downloads the ZIP from by itself, for two minutes: a
 *  large ZIP is then saved straight to disk, with the browser's own progress,
 *  instead of being kept in memory first. */
export async function trainingExportLink(id: string): Promise<string> {
  const { data } = await client.post<{ url: string }>(`/training-exports/${id}/link`);
  return data.url;
}

/** Evenly spaced frames: the first, the last (inclusive) and the step. */
export type FrameRun = [number, number, number];

/** A sample with events or texts of the chosen labels, as an export takes them. */
export interface MarkedSample {
  sample_id: string;
  sample_name: string;
  dataset_id: string;
  dataset_name: string;
  /** The layer used; for 'rule' (the final set the sample's rule would
   *  build), which rule and how many annotators it combined. */
  source: 'final' | 'rule' | 'all' | 'mine';
  layers: number | null;
  rule: OverlapRule | null;
  events: number;
  texts: number;
  /** The frames it gives: all of the sample's own frames when it has events,
   *  else those its texts are written on. As runs of evenly spaced frames,
   *  ascending and apart, since a long video has millions of frames. */
  runs: FrameRun[];
  note: string | null;
  /** For a video joined from clips, the videos its clips come from. */
  clips_from?: ClipSource[];
}

export async function listMarkedSamples(
  workspaceId: string,
  labelIds: string[],
  source: ExportSource,
): Promise<MarkedSample[]> {
  // label_ids is repeated (label_ids=a&label_ids=b), as the server reads a list.
  const params = new URLSearchParams([
    ['workspace_id', workspaceId],
    ['source', source],
    ...labelIds.map((id): [string, string] => ['label_ids', id]),
  ]);
  const { data } = await client.get<MarkedSample[]>('/training-exports/marks', { params });
  return data;
}
