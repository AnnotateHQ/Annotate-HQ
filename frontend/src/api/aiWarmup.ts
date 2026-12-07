/**
 * The AI service's state: whether it is up with its model loaded, its
 * machine's stats, and the wait for it to start.
 */
import type { AIStatus, BaseSize, SystemStats } from '../types/ai';
import { AI_BASE, aiError, aiFetch, AIServiceError } from './aiClient';
import { AI_FACTS_MAX_AGE_MS, aiBaseModelNow, markReady, recentlyReady } from './aiSession';
import { readReply } from '@/lib/json';

export async function getAIStatus(): Promise<AIStatus> {
  try {
    const r = await aiFetch(`${AI_BASE}/status`, {}, 10_000);
    if (!r.ok) return { available: false, error: `HTTP ${r.status}` };
    return await readReply<AIStatus>(r);
  } catch (e) {
    return { available: false, error: String(e) };
  }
}

let lastStats: { at: number; data: SystemStats | null } | null = null;
let statsOnTheWay: Promise<SystemStats | null> | null = null;

/** The service's stats, with at most one request every 30 seconds for the page. */
export function getSystemStats(): Promise<SystemStats | null> {
  const age = lastStats ? Date.now() - lastStats.at : Infinity;
  if (lastStats && age >= 0 && age < AI_FACTS_MAX_AGE_MS) {
    return Promise.resolve(lastStats.data);
  }
  if (!statsOnTheWay) {
    statsOnTheWay = (async () => {
      let data: SystemStats | null = null;
      try {
        const r = await aiFetch(`${AI_BASE}/stats`, {}, 10_000);
        if (r.ok) data = await readReply<SystemStats>(r);
      } catch {
        data = null;
      }
      lastStats = { at: Date.now(), data };
      return data;
    })().finally(() => {
      statsOnTheWay = null;
    });
  }
  return statsOnTheWay;
}

/** The reply to a warm-up request. */
interface WarmUpReply {
  success: boolean;
  model_loaded: boolean;
  checkpoint?: AIStatus['checkpoint'];
}

/**
 * Wakes the service and loads the model (allowed for any signed-in user). On a
 * scale-to-zero GPU deployment this starts the instance; it resolves once the
 * model is loaded, so that the first segmentation does not wait for a cold start.
 */
async function warmUpAI(): Promise<WarmUpReply> {
  const r = await aiFetch(
    `${AI_BASE}/warmup?base_model=${aiBaseModelNow()}`,
    { method: 'POST' },
    120_000, // waits for the model to load; a cold GPU instance takes a while
  );
  if (!r.ok) throw await aiError(r, 'Warm-up failed');
  return await readReply<WarmUpReply>(r);
}

/** The sizes already asked for by preloadBaseModel on this page. */
const preloaded = new Set<string>();

/**
 * Asks the service, once per page, to load plain SAM2 of a size other than the workspace's, for
 * a label that has a size of its own, so the first click with that label does not wait for the
 * model to load. Errors are ignored: the segmentation request loads the model anyway.
 */
export function preloadBaseModel(size: BaseSize): void {
  if (size === aiBaseModelNow() || preloaded.has(size)) return;
  preloaded.add(size);
  aiFetch(`${AI_BASE}/warmup?base_model=${size}`, { method: 'POST' }, 120_000).catch(() => {
    preloaded.delete(size);
  });
}

type WarmState = 'warming' | 'ready';

// One warm-up at a time for the whole page, shared by every caller waiting on
// it, so that several open tools do not each poll and spend the user's rate
// limit, which their saves share.
let warming: Promise<void> | null = null;
let warmState: WarmState | null = null;
const warmWatchers = new Set<(s: WarmState) => void>();

/** How often the service's state is checked while waiting (a cheap call). */
const WARM_POLL_MS = 5000;
/** The minimum interval between requests to load the model again, so that a
 *  model that fails to build is not rebuilt every few seconds for each open tool. */
const WARM_RELOAD_MS = 30_000;

/** The AI service cannot load its model because its file failed the start-up
 *  check. This is the only error that ends a warm-up early; any other error is
 *  waited out. */
export class AIModelUnavailable extends AIServiceError {
  constructor() {
    super(
      "The AI service can't load its model file right now. It retries every few minutes; if this continues, ask an administrator to check the server log.",
      500,
    );
    this.name = 'AIModelUnavailable';
  }
}

/** The state of the start-up check of the model file, as it applies to this
 *  workspace. The check is of the large model's file, so for a workspace on
 *  the small model this returns null. */
function largeModelCheck(s: { checkpoint?: AIStatus['checkpoint'] }): 'starting' | 'failed' | null {
  if (aiBaseModelNow() !== 'large') return null;
  return s.checkpoint === 'starting' || s.checkpoint === 'failed' ? s.checkpoint : null;
}

async function runWarmUp(maxWaitMs: number): Promise<void> {
  const tell = (s: WarmState) => {
    warmState = s;
    if (s === 'ready') markReady();
    warmWatchers.forEach((w) => w(s));
  };
  const deadline = Date.now() + maxWaitMs;
  let lastAsk = -Infinity;
  for (let first = true; Date.now() < deadline; first = false) {
    if (!first) {
      await new Promise((res) => setTimeout(res, WARM_POLL_MS));
      // Nobody is waiting any more (the AI tool was closed): stop polling.
      if (warmWatchers.size === 0) return;
    }
    const s = await getAIStatus();
    if (s.available && s.model_loaded) {
      tell('ready');
      return;
    }
    const check = largeModelCheck(s);
    if (check === 'failed') throw new AIModelUnavailable();
    if (warmState !== 'warming') tell('warming');
    // Ask the service to load the model (which also wakes a scaled-to-zero
    // instance) at once, and again only after WARM_RELOAD_MS. Not while the
    // service is still checking its model file: it would answer "not loaded"
    // at once and load nothing. The request is sent as soon as the check is over.
    if (check !== 'starting' && Date.now() - lastAsk >= WARM_RELOAD_MS) {
      lastAsk = Date.now();
      try {
        const r = await warmUpAI();
        if (r.model_loaded) {
          tell('ready');
          return;
        }
        if (largeModelCheck(r) === 'starting') lastAsk = -Infinity;
      } catch {
        // Unreachable, busy or restarting: keep waiting, and ask again later.
      }
    }
  }
  throw new AIServiceError('AI service is still starting up. Please try again shortly.', 503);
}

/**
 * Ensures SAM2 is up *and the model is loaded* before the user starts segmenting.
 *
 * Calls `onState('warming')` while waiting and `onState('ready')` once loaded.
 * When `signal` aborts, it stops calling `onState`, and once no other caller is
 * waiting it stops polling. Throws AIServiceError with status 503 if the
 * service is still not ready after `maxWaitMs`, or AIModelUnavailable if the
 * service cannot load its model.
 */
export function ensureAIReady(
  onState?: (s: WarmState) => void,
  signal?: AbortSignal,
  maxWaitMs = 120_000,
): Promise<void> {
  // The caller has already gone (the tool was closed before a late reply came
  // back): there is nothing to wait for, and no polling loop to start.
  if (signal?.aborted) return Promise.resolve();
  // Ready a moment ago (a segmentation succeeded, or the last opening of the
  // tool checked): do not check again each time the tool opens.
  if (!warming && recentlyReady()) {
    onState?.('ready');
    return Promise.resolve();
  }
  const watcher = onState ?? (() => {});
  warmWatchers.add(watcher);
  signal?.addEventListener('abort', () => warmWatchers.delete(watcher), { once: true });
  if (!warming) {
    warming = runWarmUp(maxWaitMs).finally(() => {
      warming = null;
      warmState = null;
    });
  } else if (warmState === 'warming') {
    // A caller joining a warm-up already under way is told its current state.
    watcher('warming');
  }
  return warming.finally(() => warmWatchers.delete(watcher));
}

/** Throws, with a message for the user, when the AI service cannot load its
 *  model now (its file failed the start-up check) or is still checking it.
 *  Called before a propagation captures and uploads its frames. */
export async function assertAIUsable(): Promise<void> {
  // A loaded model has passed its file check: nothing to verify.
  if (recentlyReady()) return;
  const check = largeModelCheck(await getAIStatus());
  if (check === 'failed') throw new AIModelUnavailable();
  if (check === 'starting') {
    throw new AIServiceError(
      'The AI service is still starting: it is checking its model file. Try again in a moment.',
      503,
    );
  }
}
