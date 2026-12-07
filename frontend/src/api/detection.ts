import api from './client';
import type { ScanWindow } from '../types';
import type { TrackingStatus } from './tracking';

/** A detector run over a sample's frames on the server (backend
 *  routes/detection.py). The boxes it finds go into the user's own layer. */
export interface DetectionRun {
  id: string;
  sample_id: string;
  created_by_id: string | null;
  status: TrackingStatus;
  /** The detector, or the first one when the run uses several. */
  model_id: string;
  /** The detectors' names. */
  model_name: string;
  /** The detectors' classes that are kept, each with the label its boxes are
   *  saved under (model_id is missing in runs from versions that allowed only
   *  one detector). */
  classes: { model_id?: string; class: number; label_id: string }[];
  start_frame: number;
  end_frame: number;
  step: number;
  confidence: number;
  frontier: number;
  frames_total: number;
  frames_done: number;
  boxes: number;
  seconds_detecting: number;
  /** While running: the estimated seconds until it ends, at its pace so far
   *  (null when not known). */
  seconds_left?: number | null;
  stop_requested: boolean;
  error: string | null;
  waiting_for: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

/** Starts a run. Running again over the same frames replaces the boxes the
 *  last run found there for those labels; drawn boxes stay. */
export async function startDetectionRun(body: {
  sample_id: string;
  workspace_id: string;
  /** The detectors to run, each over the same frames. */
  model_ids?: string[];
  /** Which of their labels to look for (all of them when omitted). */
  label_ids?: string[];
  /** In place of the two above: each label with the detector that looks for it. */
  pairs?: { model_id: string; label_id: string }[];
  start_frame?: number;
  end_frame?: number;
  step?: number;
  confidence?: number;
  /** For a CT, the display window the detector sees the slices with. */
  scan_window?: ScanWindow;
}): Promise<DetectionRun> {
  const res = await api.post<DetectionRun>('/detection/runs', body);
  return res.data;
}

/** The caller's latest run on a sample, or null. */
export async function fetchSampleDetection(sampleId: string): Promise<DetectionRun | null> {
  const res = await api.get<DetectionRun | null>(`/detection/samples/${sampleId}`);
  return res.data;
}

export async function stopDetectionRun(runId: string): Promise<DetectionRun> {
  const res = await api.post<DetectionRun>(`/detection/runs/${runId}/stop`, {});
  return res.data;
}

export function isDetectionActive(run: DetectionRun | null | undefined): boolean {
  return !!run && (run.status === 'queued' || run.status === 'running');
}
