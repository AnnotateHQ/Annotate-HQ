import api from './client';
import type { ScanWindow } from '../types';
import type { BaseSize } from '../types/ai';

export type TrackingStatus = 'queued' | 'running' | 'stopped' | 'done' | 'failed';
/** Forward from each object's first keyframe, then the final checks
 *  ('tidying'). */
type TrackingPhase = 'forward' | 'tidying';

/** The model a run tracks a label with (TrackingRun.label_models). */
interface RunModel {
  id?: string;
  name?: string;
  base?: BaseSize;
}

/** A tracking run: every object of a sample followed through its video on the
 *  server, without a browser having to stay open. */
export interface TrackingRun {
  id: string;
  sample_id: string;
  created_by_id: string | null;
  /** A run in the sample's final set, started by the person who has it. */
  is_final?: boolean;
  status: TrackingStatus;
  start_frame: number;
  end_frame: number;
  step: number;
  /** The labels it tracks (null for all). */
  label_ids?: string[] | null;
  phase: TrackingPhase;
  frontier: number;
  frames_total: number;
  frames_done: number;
  /** The frames already tracked in the chunk under way. */
  chunk_done?: number;
  /** Propagations ahead of it in the AI service's queue, while it waits there. */
  ai_ahead?: number;
  /** Other runs that take turns with it, chunk by chunk, while it runs. */
  turns_with?: number;
  /** While running: the estimated seconds until it ends, including its turns
   *  with the other runs. Null when not known yet. */
  seconds_left?: number | null;
  /** While waiting to start or continue: the estimated seconds until its turn. */
  starts_in?: number | null;
  seconds_tracking: number;
  chunk_frames: number;
  stop_requested: boolean;
  error: string | null;
  waiting_for: string | null;
  /** The model each label is tracked with, fixed when the run starts and kept until it ends,
   *  including after Resume: a fine-tuned model (`id`, `name`), or the base model at a size of
   *  the label's own (`base`). A label not listed is tracked with the base model at the
   *  workspace's size. Null for a run from a version that did not record this. */
  label_models?: Record<string, RunModel> | null;
  /** Labels with two models (fine-tuned and base) go over each part of the
   *  video once per model. This counts the models still to go over the part
   *  under way after the current one: 0 with a single model, or on the last
   *  model. If the run is stopped before the last model, nothing of that part
   *  is kept. */
  chunk_models_left?: number;
  /** The last frame of the part under way (null when none is). */
  chunk_last_frame?: number | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface TrackedObject {
  id: string;
  label_id: string;
  owner_id: string | null;
  /** An object of the sample's final set: its owner is the person who has
   *  the final set, and its shapes are added to the final set. */
  is_final?: boolean;
  number: number;
  start_frame: number;
  end_frame: number | null;
  /** The spacing between its shapes, in frames, where they are sparsest. */
  step: number;
  tracked_frames: number;
  first_frame: number | null;
  last_frame: number | null;
}

export interface TrackedShape {
  object_id: string;
  frame: number;
  rings: number[][][];
  /** On a frame where the run started the object from a box: that box's
   *  annotation, which is replaced by this outline when the shapes are
   *  accepted (useAcceptTracked). */
  box_id?: string | null;
  /** Text on the object ("left hand"), copied from the shapes it was tracked from. */
  text?: string | null;
}

export interface SampleTracking {
  runs: TrackingRun[];
  objects: TrackedObject[];
}

export async function fetchSampleTracking(sampleId: string): Promise<SampleTracking> {
  const res = await api.get<SampleTracking>(`/tracking/samples/${sampleId}`);
  return res.data;
}

export async function fetchTrackedShapes(
  sampleId: string,
  start: number,
  end: number,
): Promise<TrackedShape[]> {
  const res = await api.get<{ shapes: TrackedShape[] }>(`/tracking/samples/${sampleId}/shapes`, {
    params: { start, end },
  });
  return res.data.shapes;
}

export async function startTrackingRun(body: {
  sample_id: string;
  start_frame?: number;
  end_frame?: number;
  step?: number;
  /** The labels to track (all when omitted). */
  label_ids?: string[];
  /** Track one object only, starting from these shapes of the user on one
   *  frame (a Propagate longer than 600 frames); the run starts on that frame. */
  seed_ids?: string[];
  /** On a sample at a reduced frame rate: SAM2 looks at every frame of the
   *  video, and shapes are kept on the sample's frames. */
  every_frame?: boolean;
  /** For a CT, the display window SAM2 sees the slices with. */
  scan_window?: ScanWindow;
  /** Track in the sample's final set, which the user has: the run starts
   *  from the final set's shapes and adds to the final set. */
  is_final?: boolean;
}): Promise<TrackingRun> {
  const res = await api.post<TrackingRun>('/tracking/runs', body);
  return res.data;
}

export async function stopTrackingRun(runId: string): Promise<TrackingRun> {
  const res = await api.post<TrackingRun>(`/tracking/runs/${runId}/stop`);
  return res.data;
}

export async function resumeTrackingRun(runId: string): Promise<TrackingRun> {
  const res = await api.post<TrackingRun>(`/tracking/runs/${runId}/resume`);
  return res.data;
}

export async function endTrackedObject(objectId: string, frame: number | null): Promise<void> {
  await api.post(`/tracking/objects/${objectId}/end`, { frame });
}

export async function deleteTrackedObject(objectId: string): Promise<void> {
  await api.delete(`/tracking/objects/${objectId}`);
}

/** Deletes an object's tracked shapes on these frames, after the user deleted
 *  the shapes they had accepted there; otherwise they would be accepted again. */
export async function deleteTrackedShapes(objectId: string, frames: number[]): Promise<void> {
  await api.post(`/tracking/objects/${objectId}/shapes/delete`, { frames });
}

/** Turns tracked shapes into the user's annotations, or into the final set
 *  for objects of the final set (`final`). Returns how many were created. */
export async function acceptTrackedShapes(
  objectIds: string[],
  sampleId: string,
  stretch: { start_frame?: number; end_frame?: number } = {},
  final = false,
): Promise<number> {
  const res = await api.post<{ accepted: number }>(`/tracking/samples/${sampleId}/accept`, {
    object_ids: objectIds,
    ...stretch,
    ...(final ? { is_final: true } : {}),
  });
  return res.data.accepted;
}

/** Each tracked object's frames with a shape, as [first, last, step] runs. */
export async function fetchTrackedFrames(sampleId: string): Promise<Record<string, number[][]>> {
  const res = await api.get<{ frames: Record<string, number[][]> }>(
    `/tracking/samples/${sampleId}/frames`,
  );
  return res.data.frames;
}

/** Whether a run is running, or waiting to run. */
export function isRunActive(run: Pick<TrackingRun, 'status'>): boolean {
  return run.status === 'queued' || run.status === 'running';
}
