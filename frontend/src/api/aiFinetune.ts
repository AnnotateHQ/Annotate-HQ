/** SAM2 fine-tuning: its models, its training jobs, and the requests that manage them. */
import type { BaseSize, FinetuneSize, Sam2Size } from '../types/ai';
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

/** One comparison of the fine-tuned model with the base model, on frames set
 *  aside from training (all scores are IoU). */
export interface EvalSummary {
  frames: number;
  base_iou: number;
  finetuned_iou: number;
  /** finetuned_iou - base_iou. Positive means the fine-tune helped. */
  delta: number;
  /** Fraction of frames where the fine-tuned model beat base. */
  win_rate: number;
  wins: number;
  ties: number;
  losses: number;
}

/** The post-training verdict: did the fine-tuned model beat base SAM2? */
interface EvalVerdict {
  beats_base: boolean;
  recommended: boolean;
  /** Which test decided it: propagation when a clip was set aside, else prompted. */
  primary_test: 'propagation' | 'prompted' | null;
  headline: string;
  min_delta?: number;
}

/** Base-vs-fine-tuned evaluation attached to a trained model (null if it couldn't run). */
export interface FinetuneEvaluation {
  base_model: string;
  eval_frames: number;
  prompted: EvalSummary | null;
  propagation: EvalSummary | null;
  verdict: EvalVerdict;
}

export type { FinetuneSize, Sam2Size } from '../types/ai';

export interface FinetuneModel {
  model_id: string;
  name: string;
  /** What a manager wrote the model is for. */
  description?: string | null;
  /** Absent on models from versions without a size choice; those are small. */
  model_size?: Sam2Size | null;
  /** Stable label id this model was trained for (pairings key on this). */
  label_id?: string | null;
  label_name?: string | null;
  workspace_id?: string | null;
  /** Null on an uploaded model: it was not trained here. */
  best_iou?: number | null;
  /** The examples sent to the training, the ones kept aside to check it included. */
  num_frames?: number | null;
  /** The examples it trained on and the ones kept aside (managers only; absent on older
   *  models). */
  train_frames?: number | null;
  val_frames?: number | null;
  created_at?: number;
  /** An uploaded model file rather than a model trained here. */
  uploaded?: boolean;
  /** The name of the file it came from (managers only). */
  source_file?: string | null;
  /** Who trained it (display name); absent on models from versions that did
   *  not record it. */
  created_by?: string | null;
  created_by_id?: string | null;
  /** Display names of the samples the training frames came from. */
  samples?: string[];
  /** Result of the base-vs-fine-tuned test (absent on models from versions
   *  without the test). */
  evaluation?: FinetuneEvaluation | null;
  /** True when the workspace uses this model for its own label (paired). */
  active?: boolean;
  /** True when the workspace uses it for every label without a choice of its own. */
  used_for_all?: boolean;
  /** The labels that use it as their own choice, its own label included. */
  used_for_labels?: string[];
}

/** Which SAM2 model the workspace uses: `all` for every label (null: plain SAM2), and `labels`,
 *  each label's own choice in its place (a model id, or null for plain SAM2). A label not in
 *  `labels` uses `all`. */
export interface ModelChoice {
  all: string | null;
  labels: Record<string, string | null>;
  /** The size of plain SAM2 for a label on it with a size of its own. Other labels on plain SAM2
   *  use the workspace's size (`default_base_model`). */
  sizes: Record<string, BaseSize>;
}

export type { BaseSize };
/** The built-in models, in the order the lists show them. */
export const BASE_SIZES: BaseSize[] = ['large', 'small', 'surgisam2'];

/** What one label, or every label, is set to use: a model (null for plain SAM2, with `base` its
 *  size), or 'same' for the model of every label (a label only). Plain SAM2 of a size for every
 *  label sets the workspace's size. */
export type ModelUse = { model: string | null; base?: BaseSize } | 'same';

export interface FinetuneJob {
  job_id: string;
  model_id: string;
  status: TrainingStatus;
  progress: number;
  step?: number;
  total_steps?: number;
  loss?: number;
  dice?: number;
  iou?: number;
  best_iou?: number;
  /** Stopped early to keep the best epoch so far, which is now being scored
   *  and saved. */
  finishing?: boolean;
  /** Waiting for the people using AI from the editor, who go first: "start" before it starts,
   *  "pause" between two batches. `message` says so meanwhile. */
  waiting?: 'start' | 'pause' | null;
  /** How many times it has paused for them. */
  pauses?: number;
  /** The epoch reached, at most `epochs`. Training stops after `patience`
   *  epochs without improvement on the frames set aside (null when none were
   *  set aside). */
  epoch?: number;
  epochs?: number;
  patience?: number | null;
  /** The epoch saved: the one with the best IoU on the frames set aside. */
  best_epoch?: number;
  /** Epoch by epoch, for the training curves. */
  history?: {
    epoch: number;
    train_loss: number;
    train_iou: number;
    val_iou?: number | null;
    val_loss?: number | null;
  }[];
  message?: string;
  num_frames?: number;
  model?: FinetuneModel;
  status_message?: string;
  /** Present on the final ('done') status once the base comparison has run. */
  evaluation?: FinetuneEvaluation | null;
}

/** Starts a fine-tuning job from captured (image, mask) pairs. Returns a job id. */
export async function startFinetune(body: {
  images: string[];
  masks: string[];
  name: string;
  label_id: string;
  label_name: string;
  workspace_id: string;
  /** Display names of the samples the frames came from (model provenance). */
  samples?: string[];
  size?: FinetuneSize;
  epochs?: number;
  /** An ordered clip (one object) set aside for the base-vs-fine-tuned propagation test. */
  eval_clip?: { frames: string[]; masks: string[] };
}): Promise<StartedTraining> {
  const payload = JSON.stringify(body);
  const send = () =>
    aiFetch(
      `${AI_BASE}/finetune/start`,
      {
        method: 'POST',
        headers: JSON_HEADERS,
        body: payload,
      },
      300_000, // uploads the full training set as base64
    );
  // The server answers "busy, retry in a few seconds" when it is already
  // handling large AI requests. The request is retried after the wait, so that
  // the captured frames are not lost.
  const r = await sendWaitingOutBusy(send, 3);
  if (!r.ok) throw await aiError(r, 'Fine-tune failed to start');
  const started = await readReply<StartedTraining>(r, { job_id: 'string' });
  rememberTrainingJob(started.job_id, body.workspace_id, 'sam2');
  return started;
}

export function getFinetuneStatus(jobId: string, workspaceId: string): Promise<FinetuneJob> {
  return trainingStatus<FinetuneJob>('sam2', jobId, workspaceId);
}

/** Stops a SAM2 training (allowed for managers of its workspace). */
export function cancelFinetune(jobId: string, workspaceId: string): Promise<void> {
  return cancelTraining('sam2', jobId, workspaceId);
}

export function listFinetuneModels(workspaceId: string): Promise<FinetuneModel[]> {
  return listTrainedModels<FinetuneModel>('sam2', workspaceId);
}

function choiceOf(body: Partial<ModelChoice>): ModelChoice {
  const sizes = body.sizes && typeof body.sizes === 'object' ? body.sizes : {};
  return {
    all: typeof body.all === 'string' ? body.all : null,
    labels: body.labels && typeof body.labels === 'object' ? body.labels : {},
    sizes: Object.fromEntries(
      Object.entries(sizes).filter(([, size]) => BASE_SIZES.includes(size)),
    ),
  };
}

/** Reads which SAM2 model the workspace uses for every label and for each label. */
export async function getModelChoice(workspaceId: string): Promise<ModelChoice> {
  const r = await aiFetch(
    `${AI_BASE}/finetune/choice?workspace_id=${encodeURIComponent(workspaceId)}`,
  );
  if (!r.ok) throw await aiError(r, 'Could not read which model AI Segment uses');
  return choiceOf(await readReply<Partial<ModelChoice>>(r));
}

/** Sets the SAM2 model the workspace uses for every label (`labelId` null) or for one label. */
export async function setModelChoice(
  workspaceId: string,
  labelId: string | null,
  use: ModelUse,
): Promise<ModelChoice> {
  const r = await aiFetch(`${AI_BASE}/finetune/choice`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      workspace_id: workspaceId,
      label_id: labelId,
      model_id: use === 'same' ? null : use.model,
      same_as_all: use === 'same',
      ...(use !== 'same' && use.model === null && use.base ? { base_model: use.base } : {}),
    }),
  });
  if (!r.ok) throw await aiError(r, 'Updating the model failed');
  return choiceOf(await readReply<Partial<ModelChoice>>(r));
}

/** Pairs or unpairs a fine-tuned model with its label across the whole workspace. */
export async function setFinetuneModelActive(
  modelId: string,
  workspaceId: string,
  active: boolean,
): Promise<void> {
  const r = await aiFetch(`${AI_BASE}/finetune/models/${modelId}/active`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ workspace_id: workspaceId, active }),
  });
  if (!r.ok) throw await aiError(r, 'Updating model failed');
}

/** Deletes a trained model permanently; the user confirms with their password. */
export function deleteFinetuneModel(
  modelId: string,
  workspaceId: string,
  password: string,
): Promise<void> {
  return deleteTrainedModel('sam2', modelId, workspaceId, password);
}

/** A fine-tuned checkpoint and its training report, as a ZIP. */
export function downloadFinetuneModel(
  modelId: string,
  workspaceId: string,
  name: string,
): Promise<void> {
  return downloadTrainedModel('sam2', modelId, workspaceId, name);
}
