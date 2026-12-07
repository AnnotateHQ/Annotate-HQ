/** Object detectors (YOLOX fine-tuned on boxes and outlines): their models,
 *  their training jobs, and the requests that manage them. */
import { AI_BASE, aiError, aiFetch, JSON_HEADERS, sendWaitingOutBusy } from './aiClient';
import {
  cancelTraining,
  deleteTrainedModel,
  downloadTrainedModel,
  listTrainedModels,
  rememberTrainingJob,
  trainingStatus,
  type StartedTraining,
  type TrainingStatus,
} from './aiTraining';
import { readReply } from '@/lib/json';

/** The YOLOX sizes a detector can be trained from, smallest first. The larger
 *  three need a GPU (without one, the AI service refuses them with an explanation). */
export type DetectorSize = 'tiny' | 's' | 'm' | 'l' | 'x';

export interface DetectorModel {
  model_id: string;
  kind: 'detector';
  name: string;
  /** What a manager wrote the detector is for. */
  description?: string | null;
  /** The labels it finds, in class order. Classes of an uploaded detector
   *  that are not matched to a label have a null label and are never detected. */
  classes: { label_id: string | null; label_name: string | null; class_name?: string | null }[];
  workspace_id: string;
  model_size: DetectorSize;
  /** Scores on the validation frames set aside from training (null when there
   *  were too few frames to set any aside). */
  map50: number | null;
  map50_95?: number | null;
  precision: number | null;
  recall: number | null;
  /** Null on an uploaded detector, which was not trained here. */
  num_frames: number | null;
  /** The frames it trained on and those kept aside to score it. */
  train_frames?: number | null;
  val_frames: number | null;
  /** An uploaded model file rather than a detector trained here. */
  uploaded?: boolean;
  source_file?: string | null;
  created_at: number;
  /** Sent to managers only: who trained it, and on which samples. */
  created_by?: string | null;
  samples?: string[];
  epochs_run?: number;
  best_epoch?: number;
  per_class?: Record<string, number | null> | null;
  /** The labels the workspace chose it for in Detect (see DetectorChoice). */
  used_for_labels?: string[];
}

/** Which detector Detect uses for each label of a workspace: label id to detector id. A label
 *  not listed has none. */
export interface DetectorChoice {
  labels: Record<string, string>;
}

function detectorChoiceOf(body: Partial<DetectorChoice>): DetectorChoice {
  return { labels: body.labels && typeof body.labels === 'object' ? body.labels : {} };
}

/** Reads which detector Detect uses for each label of the workspace. */
export async function getDetectorChoice(workspaceId: string): Promise<DetectorChoice> {
  const r = await aiFetch(
    `${AI_BASE}/detector/choice?workspace_id=${encodeURIComponent(workspaceId)}`,
  );
  if (!r.ok) throw await aiError(r, 'Could not read which detector Detect uses');
  return detectorChoiceOf(await readReply<Partial<DetectorChoice>>(r));
}

/** Sets the detector Detect uses for a label, or none (`modelId` null). */
export async function setDetectorChoice(
  workspaceId: string,
  labelId: string,
  modelId: string | null,
): Promise<DetectorChoice> {
  const r = await aiFetch(`${AI_BASE}/detector/choice`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ workspace_id: workspaceId, label_id: labelId, model_id: modelId }),
  });
  if (!r.ok) throw await aiError(r, 'Updating the detector failed');
  return detectorChoiceOf(await readReply<Partial<DetectorChoice>>(r));
}

export interface DetectorJob {
  job_id: string;
  model_id: string;
  kind: 'detector';
  status: TrainingStatus;
  progress: number;
  step?: number;
  total_steps?: number;
  epoch?: number;
  epochs?: number;
  loss?: number;
  map50?: number | null;
  map50_95?: number | null;
  message?: string;
  num_frames?: number;
  train_frames?: number;
  val_frames?: number;
  model?: DetectorModel;
  /** The epoch with the best score so far, which is the one saved. */
  best_epoch?: number;
  /** Training stops after this many epochs without improvement (null when no
   *  validation frames were set aside). */
  patience?: number | null;
  /** Epoch by epoch, for the training curves. */
  history?: { epoch: number; loss: number; map50?: number | null; map50_95?: number | null }[];
  /** Stopped early to keep the best epoch so far, which is now being scored
   *  and saved. */
  finishing?: boolean;
  /** Waiting for the people using AI from the editor, who go first: "start" before it starts,
   *  "pause" between two batches. `message` says so meanwhile. */
  waiting?: 'start' | 'pause' | null;
  /** How many times it has paused for them. */
  pauses?: number;
}

/** One training frame: the image, and each object on it as its outline (every
 *  part) or a box's four corners, in image pixels. `class` is the label's
 *  index in `label_ids`. */
export interface DetectorFrame {
  image: string;
  objects: { class: number; points: [number, number][] }[];
}

/** Starts training a detector on captured frames. Returns the job to follow. */
export async function startDetectorTraining(body: {
  frames: DetectorFrame[];
  label_ids: string[];
  name: string;
  workspace_id: string;
  samples?: string[];
  size?: DetectorSize;
  epochs?: number;
}): Promise<StartedTraining> {
  const payload = JSON.stringify(body);
  const send = () =>
    aiFetch(
      `${AI_BASE}/detector/start`,
      {
        method: 'POST',
        headers: JSON_HEADERS,
        body: payload,
      },
      300_000,
    );
  const r = await sendWaitingOutBusy(send, 3);
  if (!r.ok) {
    throw await aiError(r, 'The training did not start');
  }
  const started = await readReply<StartedTraining>(r, { job_id: 'string' });
  // Remember the job, so that a second training from this browser (SAM2 or a
  // detector) is refused before its frames are captured (see finetuneRunningHere).
  rememberTrainingJob(started.job_id, body.workspace_id, 'detector');
  return started;
}

export function getDetectorStatus(jobId: string, workspaceId: string): Promise<DetectorJob> {
  return trainingStatus<DetectorJob>('detector', jobId, workspaceId);
}

export function cancelDetectorTraining(jobId: string, workspaceId: string): Promise<void> {
  return cancelTraining('detector', jobId, workspaceId);
}

export function listDetectors(workspaceId: string): Promise<DetectorModel[]> {
  return listTrainedModels<DetectorModel>('detector', workspaceId);
}

/** Deletes a trained detector permanently; the user confirms with their password. */
export function deleteDetector(
  modelId: string,
  workspaceId: string,
  password: string,
): Promise<void> {
  return deleteTrainedModel('detector', modelId, workspaceId, password);
}

/** A detector's weights and its training report, as a ZIP. */
export function downloadDetector(
  modelId: string,
  workspaceId: string,
  name: string,
): Promise<void> {
  return downloadTrainedModel('detector', modelId, workspaceId, name);
}
