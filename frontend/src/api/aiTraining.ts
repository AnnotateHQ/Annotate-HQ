/**
 * Training on the AI service, of either kind: a SAM2 fine-tune ('sam2') or an
 * object detector ('detector'). The two share the shape of their routes,
 * their job states and the models they produce, so each operation is written
 * once here, by kind.
 */
import { detailToText } from '@/lib/apiErrors';
import { saveBlob } from '@/lib/saveBlob';
import { cutAtWord } from '@/lib/fileName';
import { AI_BASE, aiError, aiFetch, AIServiceError, JSON_HEADERS } from './aiClient';
import { localStore } from '@/lib/safeStorage';
import { asObject, readJson, readReply } from '@/lib/json';
import type { OverlapRule } from './finalSet';

export type TrainingKind = 'sam2' | 'detector';

/** The state of a training job. */
export type TrainingStatus =
  'queued' | 'building' | 'training' | 'evaluating' | 'done' | 'error' | 'cancelled';

/** Each kind's route prefix. */
const ROUTE: Record<TrainingKind, string> = { sam2: 'finetune', detector: 'detector' };

/** The error messages for each kind, and the default file name for a download. */
const WORDS: Record<
  TrainingKind,
  {
    status: string;
    list: string;
    delete: string;
    describe: string;
    download: string;
    file: string;
  }
> = {
  sam2: {
    status: 'Fine-tune status failed',
    list: 'Listing models failed',
    delete: 'Deleting model failed',
    describe: 'Saving the description failed',
    download: 'Downloading model failed',
    file: 'model',
  },
  detector: {
    status: 'Training status failed',
    list: 'Listing detectors failed',
    delete: 'Deleting the detector failed',
    describe: 'Saving the description failed',
    download: 'Downloading the detector failed',
    file: 'detector',
  },
};

const ENDED = new Set<TrainingStatus>(['done', 'error', 'cancelled']);

/** The reply to a training start: the job to follow and the model it makes. */
export interface StartedTraining {
  job_id: string;
  model_id: string;
  num_frames: number;
}

function inWorkspace(workspaceId: string): string {
  return `workspace_id=${encodeURIComponent(workspaceId)}`;
}

/** Fetches a training job's progress. A job that has ended, or no longer
 *  exists, is removed from the jobs remembered in this browser. */
export async function trainingStatus<J extends { status: TrainingStatus }>(
  kind: TrainingKind,
  jobId: string,
  workspaceId: string,
): Promise<J> {
  const r = await aiFetch(`${AI_BASE}/${ROUTE[kind]}/status/${jobId}?${inWorkspace(workspaceId)}`);
  if (!r.ok) {
    const err = await aiError(r, WORDS[kind].status);
    if (finetuneStatusGivesUp(err)) forgetTrainingJob(jobId);
    throw err;
  }
  const job = await readReply<J>(r);
  if (ENDED.has(job.status)) forgetTrainingJob(jobId);
  return job;
}

/** Stops a training and keeps nothing (allowed for managers of its workspace). */
export async function cancelTraining(
  kind: TrainingKind,
  jobId: string,
  workspaceId: string,
): Promise<void> {
  const r = await aiFetch(`${AI_BASE}/${ROUTE[kind]}/cancel/${jobId}?${inWorkspace(workspaceId)}`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: '{}',
  });
  if (!r.ok) {
    throw await aiError(r, 'Stopping the training failed');
  }
}

/** Stops a training (SAM2 or detector) and keeps its best epoch so far, which
 *  is scored and saved as at a normal end. (Cancelling saves nothing.) When
 *  this is not possible right now (not training, or no epoch has ended yet), it
 *  throws an AIServiceError with status 409 whose message is the reason alone. */
export async function finishTraining(
  kind: TrainingKind,
  jobId: string,
  workspaceId: string,
): Promise<void> {
  const r = await aiFetch(`${AI_BASE}/${ROUTE[kind]}/finish/${jobId}?${inWorkspace(workspaceId)}`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: '{}',
  });
  if (r.status === 409) {
    const body = asObject(await readJson(r).catch(() => null));
    throw new AIServiceError(detailToText(body?.detail) ?? 'This cannot be done now.', 409);
  }
  if (!r.ok) {
    throw await aiError(r, 'Stopping the training failed');
  }
}

/** The models of a kind trained in, or uploaded to, a workspace. */
export async function listTrainedModels<M>(kind: TrainingKind, workspaceId: string): Promise<M[]> {
  const r = await aiFetch(`${AI_BASE}/${ROUTE[kind]}/models?${inWorkspace(workspaceId)}`);
  if (!r.ok) throw await aiError(r, WORDS[kind].list);
  const { models } = await readReply<{ models?: M[] }>(r);
  return models ?? [];
}

/** Deletes a trained model permanently; the user confirms with their password. */
export async function deleteTrainedModel(
  kind: TrainingKind,
  modelId: string,
  workspaceId: string,
  password: string,
): Promise<void> {
  const r = await aiFetch(
    `${AI_BASE}/${ROUTE[kind]}/models/${modelId}?${inWorkspace(workspaceId)}`,
    {
      method: 'DELETE',
      headers: JSON_HEADERS,
      body: JSON.stringify({ password }),
    },
  );
  if (!r.ok) throw await aiError(r, WORDS[kind].delete);
}

/** Sets a model's description (managers only); an empty one removes it. */
export async function describeTrainedModel(
  kind: TrainingKind,
  modelId: string,
  workspaceId: string,
  description: string,
): Promise<void> {
  const r = await aiFetch(`${AI_BASE}/${ROUTE[kind]}/models/${modelId}/description`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ workspace_id: workspaceId, description }),
  });
  if (!r.ok) throw await aiError(r, WORDS[kind].describe);
}

/** Saves a model to the user's computer as a ZIP of its weights and training
 *  report. The request needs the access token, which a plain link cannot send,
 *  so the file is fetched first and then saved. */
export async function downloadTrainedModel(
  kind: TrainingKind,
  modelId: string,
  workspaceId: string,
  name: string,
): Promise<void> {
  const r = await aiFetch(
    `${AI_BASE}/${ROUTE[kind]}/models/${modelId}/download?${inWorkspace(workspaceId)}`,
    {},
    300_000, // checkpoint files are hundreds of MB
  );
  if (!r.ok) throw await aiError(r, WORDS[kind].download);
  saveBlob(
    await r.blob(),
    `${cutAtWord((name || WORDS[kind].file).replace(/[^\w.-]+/g, '_'))}.zip`,
  );
}

/** The training the AI service is running now (one at a time, SAM2 or
 *  detector), as returned by training_current in the backend's routes/ai.py. */
export interface CurrentTraining {
  /** The full job, for a user who manages its workspace and so may stop it. */
  job: {
    job_id: string;
    kind: TrainingKind;
    name: string | null;
    label_name: string | null;
    model_size: string | null;
    status: string;
    progress: number | null;
    epoch: number | null;
    epochs: number | null;
    message: string | null;
    created_by: string | null;
    workspace_id: string;
    workspace_name: string | null;
    running_for_seconds: number;
    finishing?: boolean | null;
    /** Waiting for the people using AI from the editor: "start" or "pause" (see FinetuneJob). */
    waiting?: 'start' | 'pause' | null;
    pauses?: number | null;
    best_epoch?: number | null;
    /** Epochs without gain on the frames kept aside before it stops: null when
     *  it keeps none aside (it then trains every epoch); absent when not known. */
    patience?: number | null;
  } | null;
  /** For a training the user may not see in full: only that one is running,
   *  and for how long. */
  busy: { running_for_seconds: number } | null;
}

export async function fetchCurrentTraining(): Promise<CurrentTraining> {
  const r = await aiFetch(`${AI_BASE}/training/current`);
  if (!r.ok) throw await aiError(r, 'Could not read the training');
  return readReply<CurrentTraining>(r);
}

/**
 * The message to show when polling a training run's progress has failed for
 * good, or null for a failure worth retrying (the network, the service warming
 * up). A 404 means the AI service does not know the run (jobs live only in its
 * memory, so a restart loses them); a 403 means the caller no longer manages
 * the workspace.
 */
export function finetuneStatusGivesUp(err: unknown): string | null {
  if (!(err instanceof AIServiceError)) return null;
  if (err.status === 404) {
    return (
      'This training run can no longer be found, usually because the AI service restarted. ' +
      'Start it again when the service is back.'
    );
  }
  if (err.status === 403) {
    return (
      'You no longer manage this workspace, so its training progress is not shown. ' +
      'The run itself goes on; a manager sees its model when it is done.'
    );
  }
  return null;
}

// ---------------------------------------------------------------------------
// The training runs started from this browser
// ---------------------------------------------------------------------------

// Kept across tabs and reloads until they are seen to end. The AI service
// trains one model at a time; when a run started from this browser is known to
// be under way, a second start is refused before its frames are captured and
// uploaded. The service cannot be asked whether someone else's run is under
// way, so in that case the service itself refuses after the upload.
const TRAINING_JOBS = 'trainingJobs';
/** The key earlier versions used for this list, still read as a fallback. */
const LEGACY_TRAINING_JOBS_KEY = 'annotatehq:finetune-jobs';
/** After this long, a run is certainly over, whatever its last known state. */
const FINETUNE_JOB_MAX_AGE_MS = 12 * 60 * 60 * 1000;

interface RememberedJob {
  jobId: string;
  workspaceId: string;
  at: number;
  /** A detector's training; absent for SAM2's. */
  kind?: 'detector';
}

function readTrainingJobs(): RememberedJob[] {
  try {
    const list: unknown = JSON.parse(
      localStore.get(TRAINING_JOBS, LEGACY_TRAINING_JOBS_KEY) ?? '[]',
    );
    if (!Array.isArray(list)) return [];
    return list.filter((item: unknown): item is RememberedJob => {
      const j = asObject(item);
      return (
        !!j &&
        typeof j.jobId === 'string' &&
        typeof j.workspaceId === 'string' &&
        typeof j.at === 'number' &&
        Date.now() - j.at < FINETUNE_JOB_MAX_AGE_MS
      );
    });
  } catch {
    return [];
  }
}

function writeTrainingJobs(list: RememberedJob[]): void {
  // If storage is refused (a private window), the service still refuses a
  // second run itself, only later.
  if (list.length > 0) {
    localStore.set(TRAINING_JOBS, JSON.stringify(list), LEGACY_TRAINING_JOBS_KEY);
  } else {
    localStore.remove(TRAINING_JOBS, LEGACY_TRAINING_JOBS_KEY);
  }
}

/** Remembers a training just started from this browser. */
export function rememberTrainingJob(jobId: string, workspaceId: string, kind: TrainingKind): void {
  writeTrainingJobs([
    ...readTrainingJobs().filter((j) => j.jobId !== jobId),
    { jobId, workspaceId, at: Date.now(), ...(kind === 'detector' ? { kind } : {}) },
  ]);
}

function forgetTrainingJob(jobId: string): void {
  const list = readTrainingJobs();
  if (list.some((j) => j.jobId === jobId)) {
    writeTrainingJobs(list.filter((j) => j.jobId !== jobId));
  }
}

/** The first remembered training selected by `wanted` that is still running. */
async function runningHere(wanted: (j: RememberedJob) => boolean): Promise<RememberedJob | null> {
  for (const j of readTrainingJobs()) {
    if (!wanted(j)) continue;
    try {
      const job = await trainingStatus(j.kind ?? 'sam2', j.jobId, j.workspaceId);
      if (!ENDED.has(job.status)) return j;
    } catch {
      // The service is unreachable, or the job is no longer visible to this
      // user. If the service is still busy, it refuses the next start itself.
    }
  }
  return null;
}

/** The message for a user starting a training while one started from this
 *  browser is still under way, or null when none is known to be. */
export async function finetuneRunningHere(): Promise<string | null> {
  return (await runningHere(() => true))
    ? 'A model is training already (see Training now, where it can be stopped). The AI ' +
        'service trains one model at a time: start this one once that run is done.'
    : null;
}

/** The job id of a detector training started from this browser for this
 *  workspace and still running, so that a reopened training view can follow
 *  it (and stop it). */
export async function detectorRunningHere(workspaceId: string): Promise<string | null> {
  const job = await runningHere((j) => j.kind === 'detector' && j.workspaceId === workspaceId);
  return job?.jobId ?? null;
}

// ---------------------------------------------------------------------------
// What a training learns from
// ---------------------------------------------------------------------------

/**
 * Which layer of annotations a fine-tune learns from, per sample. The default
 * ('auto') takes the sample's final set where it has one, else the final set
 * its rule would build from its annotators' layers, else the user's own (see
 * the backend's training_service).
 */
export type TrainingSource = 'auto' | 'final' | 'all' | 'mine' | 'person';

/** The layer a sample's examples came from: one of the choices, or 'rule',
 *  the final set its rule would build, which the default picks. */
export type SampleLayer = Exclude<TrainingSource, 'auto'> | 'rule';

/** One sample's training objects, and the layer they came from. */
/** A video the clips of a joined video come from (as named when it was joined). */
export interface ClipSource {
  id: string;
  name: string;
}

export interface TrainingSampleExamples {
  sample_id: string;
  sample_name: string;
  dataset_id: string;
  dataset_name: string;
  fps: number;
  source: SampleLayer;
  /** How many annotators' layers the rule combined (else null). */
  layers: number | null;
  /** The rule a 'rule' layer was combined by (else null). */
  rule?: OverlapRule | null;
  examples: number;
  /** A note on the sample's examples, such as why it has none or why another
   *  layer was used (else null). */
  note: string | null;
  /** The objects are known but their outlines are not computed yet. A list
   *  request returns this for a 'rule' layer, leaving the costly part for
   *  when training starts. */
  pending?: boolean;
  /** For a video joined from clips, the videos its clips come from. */
  clips_from?: ClipSource[];
  /** Per frame, one entry per object (one training mask), in video pixels. */
  frames: { frame: number; objects: { key: string; polygons: [number, number][][] }[] }[];
}

/** A user who has drawn the label, whose layer can be chosen as the source. */
export interface TrainingPerson {
  id: string;
  name: string;
  shapes: number;
}

export interface TrainingExamples {
  source: TrainingSource;
  samples: TrainingSampleExamples[];
  people: TrainingPerson[];
}

/** Fetches what a fine-tune of a label would learn from, in the whole
 *  workspace or in one sample. */
export async function fetchTrainingExamples(params: {
  workspaceId: string;
  labelId: string;
  source: TrainingSource;
  personId?: string;
  sampleId?: string;
  /** Only these samples; a run requests the ones it was started with. */
  sampleIds?: string[];
  /** When false, objects combined by a rule come without their outlines (`pending`). */
  outlines?: boolean;
  /** Include drawn boxes as well as outlines, for training an object detector. */
  boxes?: boolean;
}): Promise<TrainingExamples> {
  const q = new URLSearchParams({
    workspace_id: params.workspaceId,
    label_id: params.labelId,
    source: params.source,
  });
  if (params.personId) q.set('person_id', params.personId);
  if (params.sampleId) q.set('sample_id', params.sampleId);
  if (params.sampleIds) q.set('sample_ids', params.sampleIds.join(','));
  if (params.outlines === false) q.set('outlines', 'false');
  if (params.boxes) q.set('boxes', 'true');
  // Combining the annotators' shapes for a whole workspace can take a while: the
  // server stops after ANNOTATEHQ_TRAINING_COMBINE_SECONDS (540 by default)
  // and lists the samples not reached. The proxy ends a request at 600 s.
  const r = await aiFetch(`${AI_BASE}/finetune/examples?${q}`, {}, 600_000);
  if (!r.ok) {
    throw await aiError(r, 'Could not read the training examples');
  }
  return await readReply<TrainingExamples>(r);
}
