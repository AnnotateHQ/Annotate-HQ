import api from './client';
import type { TrackingStatus } from './tracking';

/** A TotalSegmentator run on a CT sample's scan on the server (backend
 *  routes/segment.py). The outlines it finds go into the user's own shapes. */
export interface SegmentRun {
  id: string;
  sample_id: string;
  created_by_id: string | null;
  status: TrackingStatus;
  /** Each structure requested, and the label its outlines are saved under. */
  structures: { structure: string; label_id: string }[];
  fast: boolean;
  start_frame: number;
  end_frame: number;
  /** What TotalSegmentator is doing ("Finding the organs"). */
  stage: string | null;
  /** Progress from 0 to 1 (counted in nnU-Net's own steps); null before it starts. */
  progress: number | null;
  /** While running: the estimated seconds until it ends, at its pace so far
   *  (null when not known). */
  seconds_left?: number | null;
  shapes: number;
  seconds: number;
  stop_requested: boolean;
  error: string | null;
  waiting_for: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

/** The structures TotalSegmentator can find; `available` is false when the
 *  service is not running. */
export async function fetchSegmentStructures(): Promise<{
  available: boolean;
  structures: string[];
}> {
  const res = await api.get<{ available: boolean; structures: string[] }>('/segment/structures');
  return res.data;
}

/** Starts a run on the whole sample. Running again for the same labels
 *  replaces the outlines the last run added for them; drawn outlines stay. */
export async function startSegmentRun(
  sampleId: string,
  body: { structures: { structure: string; label_id: string }[]; fast: boolean },
): Promise<SegmentRun> {
  const res = await api.post<SegmentRun>(`/segment/samples/${sampleId}`, body);
  return res.data;
}

export async function fetchSampleSegment(sampleId: string): Promise<SegmentRun | null> {
  const res = await api.get<SegmentRun | null>(`/segment/samples/${sampleId}`);
  return res.data;
}

export async function stopSegmentRun(runId: string): Promise<SegmentRun> {
  const res = await api.post<SegmentRun>(`/segment/runs/${runId}/stop`, {});
  return res.data;
}

/** The run's percent done, for the progress bar over the editor and the panel. */
export function segmentPercent(run: SegmentRun): number {
  return Math.round(100 * Math.min(1, Math.max(0, run.progress ?? 0)));
}

export function isSegmentActive(run: SegmentRun | null | undefined): boolean {
  return !!run && (run.status === 'queued' || run.status === 'running');
}
