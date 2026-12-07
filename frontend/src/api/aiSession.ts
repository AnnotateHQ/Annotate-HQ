/**
 * The page's state on the AI service: the workspace and base model its
 * requests name, what it last learned about the service's readiness, and the
 * sessions and jobs it opened there, which are released when the page closes.
 */
import { AI_BASE, aiFetch, JSON_HEADERS } from './aiClient';
import { sendKeepalive } from './keepalive';
import { newId } from '@/lib/newId';
import type { BaseSize } from '../types/ai';

// ---------------------------------------------------------------------------
// The workspace and base model
// ---------------------------------------------------------------------------

// The built-in model the current workspace uses: SAM2 "large" (default) or "small" (faster,
// CPU-friendly), or "surgisam2". The editor sets it when it loads a workspace; segmentation
// and propagation requests name it so the service uses the matching model. Kept at
// module scope because the editor works in one workspace at a time.
let aiBaseModel: BaseSize = 'large';

export function setAiBaseModel(bm: string | null | undefined): void {
  aiBaseModel = bm === 'small' || bm === 'surgisam2' ? bm : 'large';
  // The readiness known so far applies to the previous workspace's model.
  knownReady = null;
}

/** The base SAM2 model the workspace uses, as last set. The Track panel reads
 *  it to name the model, because runs on the server use the workspace's base
 *  model. */
export function aiBaseModelNow(): BaseSize {
  return aiBaseModel;
}

/** The base model for a request body: `size` (a label's own size) or the workspace's,
 *  included only when it is not the service's default (large). */
export function baseModelBody(size?: BaseSize | null): { base_model?: string } {
  const base = size ?? aiBaseModel;
  return base === 'large' ? {} : { base_model: base };
}

// The workspace the editor is working in. A fine-tuned model can only be used
// by members of the workspace it was trained in, so a request that names a
// model has to name the workspace too; the server checks both.
let aiWorkspaceId: string | null = null;

export function setAiWorkspaceId(id: string | null | undefined): void {
  aiWorkspaceId = id ?? null;
}

/** A fine-tuned model in a request body, with the workspace it belongs to. */
export function finetuneBody(finetuneModelId?: string | null): {
  finetune_model_id?: string;
  workspace_id?: string;
} {
  if (!finetuneModelId) return {};
  return {
    finetune_model_id: finetuneModelId,
    ...(aiWorkspaceId ? { workspace_id: aiWorkspaceId } : {}),
  };
}

// ---------------------------------------------------------------------------
// What is known of the service's readiness
// ---------------------------------------------------------------------------

/** How long a response about the service (its readiness, its stats) is reused
 *  before it is requested again. Each request counts against the user's rate
 *  limit, which their saves share. */
export const AI_FACTS_MAX_AGE_MS = 30_000;

// When the service last reported its model loaded, and for which base model.
// If the AI tool is opened again within 30 seconds, readiness is not requested
// again.
let knownReady: { base: string; at: number } | null = null;

export function markReady(): void {
  knownReady = { base: aiBaseModel, at: Date.now() };
}

/** Forgets that the service was ready (after it answered that it is starting). */
export function forgetReady(): void {
  knownReady = null;
}

export function recentlyReady(): boolean {
  if (!knownReady || knownReady.base !== aiBaseModel) return false;
  const age = Date.now() - knownReady.at;
  return age >= 0 && age < AI_FACTS_MAX_AGE_MS;
}

// ---------------------------------------------------------------------------
// The AI Segment session
// ---------------------------------------------------------------------------

let currentSessionId: string | null = null;

/** The AI Segment session's id, created on first use. */
export function segmentSessionId(): string {
  if (!currentSessionId) {
    currentSessionId = newId();
    watchPageExit();
  }
  return currentSessionId;
}

/** Whether this id is still the AI Segment session in use. */
export function isCurrentSegmentSession(sessionId: string): boolean {
  return currentSessionId === sessionId;
}

/**
 * Releases the AI Segment session. The service keeps a predictor for each
 * session, out of a few dozen shared by everybody, until the session is
 * released or its ten-minute lease expires.
 */
export async function releaseSession(): Promise<void> {
  // Cleared before the request: two simultaneous exits from the tool must not
  // send the release twice, and a click made in the meantime must start a new
  // session.
  const sid = currentSessionId;
  currentSessionId = null;
  if (sid) await releaseSessionId(sid);
}

export async function releaseSessionId(sid: string): Promise<void> {
  try {
    await aiFetch(`${AI_BASE}/session/release`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ session_id: sid }),
    });
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// Leaving the page
// ---------------------------------------------------------------------------

// The propagation jobs and video sessions this page has on the AI service.
// Each video session takes about 3 GB of GPU memory, and the propagation
// queue is shared by every organization.
const liveJobs = new Set<string>();
const liveVideoSessions = new Set<string>();

/** Tracks a propagation job started here, so that it is cancelled if the page
 *  closes before the job ends. */
export function trackJob(jobId: string): void {
  liveJobs.add(jobId);
  watchPageExit();
}

export function untrackJob(jobId: string): void {
  liveJobs.delete(jobId);
}

/** Tracks a video session opened here, so that it is closed if the page closes first. */
export function trackVideoSession(sessionId: string): void {
  liveVideoSessions.add(sessionId);
  watchPageExit();
}

/** Stops tracking a video session. Returns false when it was not tracked
 *  (already closed), so that it is closed only once. */
export function untrackVideoSession(sessionId: string): boolean {
  return liveVideoSessions.delete(sessionId);
}

/** A POST to the AI service that outlives the page. */
function sendOnExit(path: string, body?: object): void {
  sendKeepalive(AI_BASE, 'POST', path, body);
}

/**
 * Releases everything this page has on the AI service when the page goes away
 * (closed, reloaded, or left for another site), so that a propagation does not
 * keep running for nobody while others wait behind it, and sessions are freed
 * before their leases expire.
 */
function releaseAIOnPageExit(): void {
  for (const job of liveJobs) sendOnExit(`/video/propagate/cancel/${job}`);
  for (const sid of liveVideoSessions) sendOnExit('/video/close', { session_id: sid });
  if (currentSessionId) sendOnExit('/session/release', { session_id: currentSessionId });
  liveJobs.clear();
  liveVideoSessions.clear();
  currentSessionId = null;
}

let watchingPageExit = false;

/**
 * Starts listening for the page closing, once the page first has something on
 * the AI service. It listens for pagehide rather than beforeunload, because
 * beforeunload also fires before a "Leave site?" prompt that the user may
 * answer with Stay, and would end a propagation the user is still waiting for.
 */
function watchPageExit(): void {
  if (watchingPageExit || typeof window === 'undefined') return;
  watchingPageExit = true;
  window.addEventListener('pagehide', releaseAIOnPageExit);
}
