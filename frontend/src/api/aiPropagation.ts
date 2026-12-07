/**
 * Video propagation: a session of frames on the AI service, prompts on some
 * of them, and a job that follows the objects through the rest.
 */
import type {
  BaseSize,
  PickUpShape,
  PointPrompt,
  VideoInitResponse,
  VideoPropagateResponse,
  VideoPromptResponse,
} from '../types/ai';
import {
  AI_BASE,
  aiError,
  aiFetch,
  AIServiceError,
  JSON_HEADERS,
  sendWaitingOutBusy,
} from './aiClient';
import {
  baseModelBody,
  finetuneBody,
  trackJob,
  trackVideoSession,
  untrackJob,
  untrackVideoSession,
} from './aiSession';
import { ErrorCode } from '@/lib/errorCodes';
import { useAuthStore } from '@/stores/authStore';
import {
  asNumber,
  asObject,
  asString,
  type JsonObject,
  readJson,
  readReply,
  replyAs,
} from '@/lib/json';

/** Thrown when a propagation poll is deliberately stopped (the panel closed,
 *  another propagation started, the sample was left). Callers treat it as
 *  "the user stopped this", never as a failure to report. */
export class PropagationAborted extends Error {
  constructor() {
    super('Propagation polling stopped');
    this.name = 'PropagationAborted';
  }
}

/** A status poll failure worth retrying. It is always caught inside the polling loop. */
class TransientPollFailure extends Error {
  constructor(public status: number) {
    super(`Transient status-poll failure (HTTP ${status})`);
    this.name = 'TransientPollFailure';
  }
}

export interface PropagationLimit {
  /** Frames of this size a new propagation could span right now. */
  max_frames: number;
  /** The configured absolute ceiling: SAM2_MAX_VIDEO_FRAMES, or the API's own
   *  per-request frame budget when that is smaller. The API caps both numbers,
   *  so any range it offers is one that /video/init accepts. */
  ceiling: number;
  /** What limits max_frames right now: 'ram', 'vram', or 'config'. */
  limiting: 'ram' | 'vram' | 'config';
}

/**
 * Asks the server how many frames of the given size a propagation could span
 * right now. The answer is advisory: it changes with server memory, and
 * /video/init checks again with the same arithmetic. Returns null when the
 * service is unreachable, so that the server decides later instead of the user
 * being blocked now.
 */
export async function fetchPropagationLimit(
  width: number,
  height: number,
): Promise<PropagationLimit | null> {
  try {
    const r = await aiFetch(
      `${AI_BASE}/video/limit?width=${Math.round(width)}&height=${Math.round(height)}`,
      {},
      10_000,
    );
    if (!r.ok) return null;
    return await readReply<PropagationLimit>(r, { max_frames: 'number' });
  } catch {
    return null;
  }
}

export async function initVideoSession(
  frames: string[],
  frameIndices?: number[],
  finetuneModelId?: string | null,
  baseModel?: BaseSize | null,
): Promise<VideoInitResponse> {
  const send = () =>
    aiFetch(
      `${AI_BASE}/video/init`,
      {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          frames,
          frame_indices: frameIndices,
          ...finetuneBody(finetuneModelId),
          ...baseModelBody(baseModel),
        }),
      },
      300_000, // uploads every frame as base64; large videos take minutes
    );

  // The service accepts a new video session only when it has memory to spare,
  // and a fine-tune in progress uses most of it. The service's retry hint is
  // followed a few times, and a final refusal explains the likely cause.
  const r = await sendWaitingOutBusy(send, 3);
  if (!r.ok) {
    const err = await aiError(r, 'Failed to init video session');
    if (err.status === 503 && err.serverCode === ErrorCode.AI_BUSY) {
      // The message does not mention the GPU, because the deployment may run on a CPU.
      // The error keeps its status and code, so that it is still busy and a model
      // deleted in the meantime can still be recognised (see isMissingFinetuneModel).
      throw new AIServiceError(
        'The AI service is out of memory for a new session. A fine-tune may be ' +
          'training right now; wait for it to finish, then propagate again.',
        r.status,
        err.serverCode,
      );
    }
    throw err;
  }
  const resp = await readReply<VideoInitResponse>(r);
  if (resp.session_id) trackVideoSession(resp.session_id);
  return resp;
}

export async function addVideoPrompt(
  sessionId: string,
  frameIdx: number,
  points?: PointPrompt[],
  mask?: string,
  box?: [number, number, number, number],
  objectId?: number,
): Promise<VideoPromptResponse> {
  const r = await aiFetch(
    `${AI_BASE}/video/prompt`,
    {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        session_id: sessionId,
        frame_idx: frameIdx,
        points,
        // Base64 PNG mask; when present the server seeds with add_new_mask (exact
        // shape) instead of the points.
        mask,
        box,
        object_id: objectId,
      }),
    },
    120_000,
  );
  if (!r.ok) throw await aiError(r, 'Failed to add video prompt');
  return await readReply<VideoPromptResponse>(r);
}

export interface PropagationProgress {
  /** 'queued' or 'running' while the job goes on, then the state it ended in. */
  status: string;
  progress: number; // 0 to 100, percent of frames done (only meaningful while running)
  ahead: number; // how many propagations must finish before this one starts
}

export async function propagateVideo(
  sessionId: string,
  objectIds?: number[],
  direction: 'forward' | 'backward' | 'both' = 'both',
  onProgress?: (info: PropagationProgress) => void,
  /** Lets the caller stop polling: the user closed the panel, or left the
   *  sample, and nobody is watching the job any more. */
  signal?: AbortSignal,
  /** Shapes the person drew on other frames. One that is the object when the
   *  run reaches its frame is taken as the object there, so the run follows it
   *  instead of drifting. */
  pickUp?: PickUpShape[],
): Promise<VideoPropagateResponse> {
  // Start the job (returns immediately), then poll for the result. Each request
  // is short, so nothing in the chain (browser, proxy, load balancer) can time
  // out a minutes-long open connection, and a worker restart mid-compute does
  // not drop the request. onProgress reports queue position and percent done.
  const start = await aiFetch(`${AI_BASE}/video/propagate`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({
      session_id: sessionId,
      object_ids: objectIds,
      return_polygons: true,
      direction,
      ...(pickUp?.length ? { pick_up: pickUp } : {}),
    }),
  });
  if (!start.ok) throw await aiError(start, 'Propagation failed');
  const job_id = asObject(await readJson(start))?.job_id;
  if (typeof job_id !== 'string') {
    throw new AIServiceError('Propagation failed: the server gave no job to follow.', start.status);
  }
  // Track the job so that it is cancelled if the page closes before the job ends.
  trackJob(job_id);
  try {
    return await pollPropagation(job_id, onProgress, signal);
  } finally {
    untrackJob(job_id);
  }
}

/** Polls a started propagation until it ends (see propagateVideo). */
async function pollPropagation(
  job_id: string,
  onProgress: ((info: PropagationProgress) => void) | undefined,
  signal: AbortSignal | undefined,
): Promise<VideoPropagateResponse> {
  const POLL_MS = 1200;
  const deadline = Date.now() + 20 * 60 * 1000; // safety cap
  // A failed poll is not a failed job: the work runs on the server and its
  // result waits there to be collected. One bad response (an expired access
  // token, a network blip, a restarted proxy) must not discard a finished
  // propagation, especially a queued job that waits long enough for an access
  // token to expire. The poll is repeated, and the client gives up only if the
  // failures continue.
  let consecutiveFailures = 0;
  const MAX_CONSECUTIVE_FAILURES = 8;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    if (signal?.aborted) {
      // Nobody is waiting for the result any more: cancel the job so that it
      // does not keep the queue occupied.
      void cancelPropagation(job_id);
      throw new PropagationAborted();
    }
    // While the page is kept behind the "sign in again" panel, nothing can be
    // asked and every poll would be refused: the poll waits, without counting
    // failures, and collects the result once the person signs in again.
    if (useAuthStore.getState().lostUser) {
      if (Date.now() > deadline) throw new Error('Propagation timed out');
      continue;
    }

    // Every transient step is inside this try, reading the body included: a
    // cut-off response rejects on .json() just as a dropped connection
    // rejects on fetch.
    let body: unknown;
    try {
      const s = await aiFetch(`${AI_BASE}/video/propagate/status/${job_id}`);
      if (!s.ok) {
        // 404 is the only final answer: the job does not exist (the service
        // restarted, or the job was pruned), and polling again cannot bring it back.
        if (s.status === 404) {
          throw await aiError(s, 'Propagation status failed');
        }
        throw new TransientPollFailure(s.status);
      }
      body = await readJson(s);
    } catch (err) {
      if (err instanceof AIServiceError) throw err; // the 404
      if (++consecutiveFailures > MAX_CONSECUTIVE_FAILURES) {
        throw new Error(
          'Lost contact with the server while propagating. The job may still be ' +
            'running; reopen the sample in a moment to check.',
        );
      }
      // The deadline is checked here too, so a server that fails forever cannot
      // outlive the safety cap simply by never reaching the success path.
      if (Date.now() > deadline) throw new Error('Propagation timed out');
      continue;
    }

    consecutiveFailures = 0;
    const job = replyAs<JsonObject>(body);
    const status = asString(job.status);
    onProgress?.({
      status: status ?? 'queued',
      progress: asNumber(job.progress) ?? 0,
      ahead: asNumber(job.ahead) ?? 0,
    });
    if (status === 'done') {
      // A finished job without results is malformed, not a success: the
      // caller would get `undefined` where it expects masks.
      const results = asObject(job.results);
      const numFrames = asNumber(job.num_frames);
      if (!results || numFrames === undefined) {
        throw new Error('Propagation finished but returned no masks.');
      }
      const picked = asObject(job.picked);
      return {
        success: true,
        results: replyAs<VideoPropagateResponse['results']>(results),
        num_frames: numFrames,
        ...(picked
          ? { picked: replyAs<NonNullable<VideoPropagateResponse['picked']>>(picked) }
          : {}),
      };
    }
    if (status === 'error') {
      throw new Error(asString(job.error) || 'Propagation failed');
    }
    // Cancelled without a request from this page: the page cancelled it while
    // unloading, and the browser then restored the page from its back/forward
    // cache. The job will never finish.
    if (status === 'cancelled') {
      throw new Error('The propagation was cancelled before it finished');
    }
    if (Date.now() > deadline) {
      throw new Error('Propagation timed out');
    }
  }
}

/**
 * Tells the service to cancel a propagation job, so that it does not keep
 * running for nobody while every job queued behind it waits. Best effort and
 * silent: a failed cancel is not worth an error on top of whatever made the
 * page stop waiting.
 */
async function cancelPropagation(jobId: string): Promise<void> {
  try {
    await aiFetch(`${AI_BASE}/video/propagate/cancel/${jobId}`, {
      method: 'POST',
    });
  } catch {
    /* ignore */
  }
}

/** Closes a video session this page opened. Each way a run can end (closed,
 *  failed, the editor left) closes the session, and only the first call sends
 *  the request. */
export async function closeVideoSession(sessionId: string): Promise<void> {
  if (!untrackVideoSession(sessionId)) return;
  await aiFetch(`${AI_BASE}/video/close`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ session_id: sessionId }),
  });
}
