import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  AIServiceError,
  AIModelUnavailable,
  addVideoPrompt,
  assertAIUsable,
  ensureAIReady,
  fetchPropagationLimit,
  propagateVideo,
  segmentWithPoints,
  setAiBaseModel,
} from './ai';
import type { PropagationProgress } from './aiPropagation';
import { clearRefreshCooldown } from './refreshAuth';
import { aiFetch } from './aiClient';
import { useAuthStore } from '@/stores/authStore';
import { UNREADABLE_REPLY } from '@/lib/json';

/** Build a fetch mock that serves the start POST then each status poll in order. */
function mockFetchSequence(startBody: object, statusBodies: object[]) {
  let statusIdx = 0;
  return vi.fn(async (u: string) => {
    if (u.endsWith('/video/propagate')) {
      return new Response(JSON.stringify(startBody), { status: 202 });
    }
    if (u.includes('/video/propagate/status/')) {
      const body = statusBodies[Math.min(statusIdx, statusBodies.length - 1)];
      statusIdx += 1;
      return new Response(JSON.stringify(body), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${u}`);
  });
}

describe('propagateVideo (enqueue-and-poll transport)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('starts a job, polls to done, and reports queue position + progress', async () => {
    const fetchMock = mockFetchSequence({ job_id: 'j1', status: 'queued' }, [
      { status: 'queued', progress: 0, ahead: 1 },
      { status: 'running', progress: 40, ahead: 0 },
      { status: 'done', progress: 100, ahead: 0, results: { '1': {} }, num_frames: 30 },
    ]);
    vi.stubGlobal('fetch', fetchMock);

    const seen: PropagationProgress[] = [];
    const resultP = propagateVideo('sess', [1], 'both', (p) => seen.push(p));
    await vi.advanceTimersByTimeAsync(4000);
    const result = await resultP;

    expect(result.success).toBe(true);
    expect(result.num_frames).toBe(30);
    // The waiting user sees their queue position, then live percent.
    expect(seen[0]).toMatchObject({ status: 'queued', ahead: 1 });
    expect(seen[1]).toMatchObject({ status: 'running', progress: 40 });
    // One start POST and three polls, all short requests (no connection stays open).
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('sends the shapes to take on the way and reads back which were taken', async () => {
    const fetchMock = mockFetchSequence({ job_id: 'j1', status: 'queued' }, [
      {
        status: 'done',
        progress: 100,
        ahead: 0,
        results: { '1': {} },
        num_frames: 30,
        picked: { '1': { '12': 0 } },
      },
    ]);
    vi.stubGlobal('fetch', fetchMock);

    const pickUp = [{ object_id: 1, frame_idx: 2, mask: 'png' }];
    const resultP = propagateVideo('sess', [1], 'both', undefined, undefined, pickUp);
    await vi.advanceTimersByTimeAsync(2000);
    const result = await resultP;

    const start = (fetchMock.mock.calls[0] as unknown[])[1] as RequestInit;
    expect(JSON.parse(start.body as string).pick_up).toEqual(pickUp);
    expect(result.picked).toEqual({ '1': { '12': 0 } });
  });

  it('does not throw away a finished job because one poll failed', async () => {
    // A propagation queued behind another one can wait long enough for the
    // access token to expire, so that a status poll returns "Not authenticated"
    // while the finished masks are complete on the server. A failed poll is not
    // a failed job: the client refreshes its access token (the refresh token is
    // a cookie the browser sends by itself, so the refresh is a separate
    // request) and polls again.
    clearRefreshCooldown();
    useAuthStore.setState({ status: 'authenticated', accessToken: 'stale', user: null });
    let polls = 0;
    let retryAuthorization: string | undefined;
    const fetchMock = vi.fn(async (u: string, init?: RequestInit) => {
      if (u.endsWith('/video/propagate')) {
        return new Response(JSON.stringify({ job_id: 'j1' }), { status: 200 });
      }
      if (u.endsWith('/auth/refresh')) {
        return new Response(JSON.stringify({ access_token: 'fresh' }), { status: 200 });
      }
      polls += 1;
      if (polls === 1) {
        return new Response(JSON.stringify({ detail: 'Not authenticated' }), { status: 401 });
      }
      retryAuthorization = (init?.headers as Record<string, string> | undefined)?.Authorization;
      return new Response(
        JSON.stringify({
          status: 'done',
          progress: 100,
          ahead: 0,
          results: { '1': {} },
          num_frames: 30,
        }),
        { status: 200 },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const resultP = propagateVideo('sess', [1], 'both');
    await vi.advanceTimersByTimeAsync(4000);
    await expect(resultP).resolves.toMatchObject({ success: true, num_frames: 30 });
    // The retried poll sends the token that the refresh has just issued.
    expect(retryAuthorization).toBe('Bearer fresh');
  });

  it('rides out a network drop mid-propagation', async () => {
    const start = new Response(JSON.stringify({ job_id: 'j1' }), { status: 200 });
    const done = new Response(
      JSON.stringify({ status: 'done', progress: 100, ahead: 0, results: {}, num_frames: 5 }),
      { status: 200 },
    );
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(start)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(done);
    vi.stubGlobal('fetch', fetchMock);

    const resultP = propagateVideo('sess', [1], 'both');
    await vi.advanceTimersByTimeAsync(6000);
    await expect(resultP).resolves.toMatchObject({ success: true });
  });

  it('gives up on a job the server does not have', async () => {
    // 404 is the only final answer: retrying cannot bring back a job that is
    // gone (the server restarted, or the job was pruned).
    const start = new Response(JSON.stringify({ job_id: 'j1' }), { status: 200 });
    const gone = () => new Response(JSON.stringify({ detail: 'Job not found' }), { status: 404 });
    const fetchMock = vi.fn().mockResolvedValueOnce(start).mockResolvedValue(gone());
    vi.stubGlobal('fetch', fetchMock);

    const resultP = propagateVideo('sess', [1], 'both');
    const assertion = expect(resultP).rejects.toThrow(/status failed/i);
    await vi.advanceTimersByTimeAsync(4000);
    await assertion;
    // Two calls only: the start, and the single 404 that ended it.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('stops after a run of failures rather than polling forever', async () => {
    const start = new Response(JSON.stringify({ job_id: 'j1' }), { status: 200 });
    const broken = () => new Response(JSON.stringify({ detail: 'boom' }), { status: 500 });
    const fetchMock = vi.fn().mockResolvedValueOnce(start).mockResolvedValue(broken());
    vi.stubGlobal('fetch', fetchMock);

    const resultP = propagateVideo('sess', [1], 'both');
    const assertion = expect(resultP).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(30_000);
    await assertion;
  });

  it('waits behind the sign-in panel and collects the result after signing in again', async () => {
    const statusCalls: number[] = [];
    const fetchMock = vi.fn(async (u: string) => {
      if (u.endsWith('/video/propagate')) {
        return new Response(JSON.stringify({ job_id: 'j3', status: 'queued' }), { status: 202 });
      }
      statusCalls.push(Date.now());
      return new Response(
        JSON.stringify({ status: 'done', progress: 100, results: { '1': {} }, num_frames: 5 }),
        { status: 200 },
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    const before = useAuthStore.getState();
    useAuthStore.setState({
      lostUser: { id: 'u1', email: 'a@example.com', full_name: 'A' },
      status: 'anonymous',
    });
    try {
      const resultP = propagateVideo('sess', [1], 'both');
      // Longer than eight failed polls would take: none is sent meanwhile.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(statusCalls).toHaveLength(0);
      useAuthStore.setState({ lostUser: null, status: before.status });
      await vi.advanceTimersByTimeAsync(2000);
      const result = await resultP;
      expect(result.num_frames).toBe(5);
      expect(statusCalls).toHaveLength(1);
    } finally {
      useAuthStore.setState({ lostUser: before.lostUser, status: before.status });
    }
  });

  it('surfaces a failed job as an error instead of hanging', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetchSequence({ job_id: 'j2', status: 'queued' }, [
        { status: 'error', error: 'Session not found or expired' },
      ]),
    );
    const resultP = propagateVideo('sess', [1]);
    const assertion = expect(resultP).rejects.toThrow('Session not found or expired');
    await vi.advanceTimersByTimeAsync(2000);
    await assertion;
  });

  it('refuses a finished job whose masks are not an object', async () => {
    vi.stubGlobal(
      'fetch',
      mockFetchSequence({ job_id: 'j2' }, [{ status: 'done', results: [], num_frames: 3 }]),
    );
    const resultP = propagateVideo('sess', [1]);
    const assertion = expect(resultP).rejects.toThrow(
      'Propagation finished but returned no masks.',
    );
    await vi.advanceTimersByTimeAsync(2000);
    await assertion;
  });

  it('stops with a readable error on a status reply that is not an object', async () => {
    const start = new Response(JSON.stringify({ job_id: 'j1' }), { status: 200 });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(start)
      .mockResolvedValue(new Response('null', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const resultP = propagateVideo('sess', [1]);
    const assertion = expect(resultP).rejects.toThrow(UNREADABLE_REPLY);
    await vi.advanceTimersByTimeAsync(2000);
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('the timeout of an AI request', () => {
  afterEach(() => vi.unstubAllGlobals());

  // A caller's own signal was silently replaced by the timeout, so none is accepted.
  it('is its only signal', async () => {
    const fetchMock = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);
    // @ts-expect-error aiFetch takes no signal of its own.
    await aiFetch('/api/ai/x', { signal: new AbortController().signal }, 5_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('a 401 from the AI routes', () => {
  beforeEach(() => {
    clearRefreshCooldown();
    useAuthStore.setState({ status: 'authenticated', accessToken: 'stale', user: null });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    clearRefreshCooldown();
  });

  it('ends the session when the refresh is refused', async () => {
    // Like the axios client, this client ends the session on this response.
    // Otherwise, with the AI tools open, a dead session would keep polling with
    // a token the server refuses, and keep spending refresh attempts.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ detail: 'no' }), { status: 401 })),
    );
    expect(await fetchPropagationLimit(640, 360)).toBeNull();
    expect(useAuthStore.getState().status).toBe('anonymous');
  });

  it('keeps the session when the refresh could not be answered', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/auth/refresh')) return new Response('{}', { status: 502 });
        return new Response(JSON.stringify({ detail: 'expired' }), { status: 401 });
      }),
    );
    expect(await fetchPropagationLimit(640, 360)).toBeNull();
    expect(useAuthStore.getState().status).toBe('authenticated');
  });
});

describe('initVideoSession capacity handling', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // The words the AI service says when a new video session does not fit,
  // with its code.
  const busy = () =>
    new Response(
      JSON.stringify({
        detail: 'Not enough free memory for a new video session. Please retry shortly.',
        code: 'ai_busy',
      }),
      { status: 503, headers: { 'Retry-After': '5' } },
    );
  const ok = () =>
    new Response(JSON.stringify({ success: true, session_id: 's1', num_frames: 2 }), {
      status: 200,
    });

  it('honours Retry-After and succeeds when capacity frees up', async () => {
    const { initVideoSession } = await import('./ai');
    const responses = [busy(), busy(), ok()];
    const fetchMock = vi.fn(async () => responses.shift()!);
    vi.stubGlobal('fetch', fetchMock);

    const resultP = initVideoSession(['f0', 'f1']);
    await vi.advanceTimersByTimeAsync(11_000);
    const result = await resultP;
    expect(result.session_id).toBe('s1');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('gives up after bounded retries with a message naming the training cause', async () => {
    const { initVideoSession } = await import('./ai');
    const fetchMock = vi.fn(async () => busy());
    vi.stubGlobal('fetch', fetchMock);

    const resultP = initVideoSession(['f0']).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(20_000);
    const err = await resultP;
    expect((err as Error).name).toBe('AIServiceError');
    expect((err as Error).message).toMatch(/fine-tune|training/i);
    expect((err as AIServiceError).busy).toBe(true);
    // initial + 3 retries
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('keeps the words of a 503 that is not a lack of memory', async () => {
    const { initVideoSession } = await import('./ai');
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              detail: 'The server is busy. Nothing was changed: try again in a moment.',
              code: 'server_busy',
            }),
            { status: 503 },
          ),
      ),
    );
    const err = (await initVideoSession(['f0']).catch((e: unknown) => e)) as Error;
    expect(err.message).toBe(
      'Failed to init video session: The server is busy. Nothing was changed: try again in a moment.',
    );
  });
});

/**
 * "Busy, retry" is the AI service refusing work it has no memory for, with a
 * `retry_after` attached. It is a temporary refusal, not a failure, so the
 * client waits and retries instead of showing "failed" and leaving the user to
 * click the same point again. These tests check that the waiting happens in
 * code, and just as importantly that it stops when it should.
 */
describe('waiting out a busy AI service', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /**
   * The response the BACKEND sends, not the one SAM2 sends: the browser never
   * reaches SAM2, and the gateway re-raises SAM2's 503 as a FastAPI error, which
   * replaces the whole body. `retry_after` therefore arrives as the standard
   * Retry-After header, and the body contains only {detail}. A test body that
   * includes retry_after would match no real response.
   */
  const busy = () =>
    new Response(JSON.stringify({ detail: 'AI service is at memory capacity.', code: 'ai_busy' }), {
      status: 503,
      headers: { 'Retry-After': '5' },
    });
  const ok = () => new Response(JSON.stringify({ polygon: [[1, 1]] }), { status: 200 });

  const segment = () => segmentWithPoints('data:image/jpeg;base64,xxx', [], true);

  it('retries a busy segmentation and returns the eventual success', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(busy()).mockResolvedValueOnce(ok());
    vi.stubGlobal('fetch', fetchMock);

    const promise = segment();
    await vi.advanceTimersByTimeAsync(5_000); // the retry_after the service asked for
    await expect(promise).resolves.toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("reads the backend's own busy answer as busy, not as starting up", () => {
    const err = new AIServiceError(
      'The server is busy. Nothing was changed: try again in a moment.',
      503,
      'server_busy',
    );
    expect(err.busy).toBe(true);
    expect(err.warming).toBe(false);
  });

  it('gives up after two attempts rather than hanging on a spinner', async () => {
    // Segmentation is interactive and the user is waiting, so an error is better
    // than waiting forever.
    const fetchMock = vi.fn().mockResolvedValue(busy());
    vi.stubGlobal('fetch', fetchMock);

    const promise = segment().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(30_000);
    const err = await promise;
    expect(err).toBeInstanceOf(Error);
    expect(fetchMock).toHaveBeenCalledTimes(3); // first try + 2 retries
  });

  it('does not retry a 503 without a retry hint', async () => {
    // No hint means the service is down, not busy. Waiting would only delay the
    // bad news, and the caller shows a "starting up" state for this case.
    const down = new Response(JSON.stringify({ detail: 'Video model not loaded' }), {
      status: 503,
    });
    const fetchMock = vi.fn().mockResolvedValue(down);
    vi.stubGlobal('fetch', fetchMock);

    const err = await segment().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry a non-503 failure', async () => {
    const bad = new Response(JSON.stringify({ error: 'bad points' }), { status: 400 });
    const fetchMock = vi.fn().mockResolvedValue(bad);
    vi.stubGlobal('fetch', fetchMock);

    await expect(segment()).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

/**
 * The frame limit is advisory: the panel uses it to warn before an over-long
 * range is captured and uploaded. A successful response must pass through
 * unchanged, and every kind of failure must return null, so that the panel
 * leaves the decision to the server and never blocks the user on a temporary
 * error.
 */
describe('fetchPropagationLimit', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('passes the size through and returns the server verdict', async () => {
    const fetchMock = vi.fn(
      async (_url: string) =>
        new Response(
          JSON.stringify({ success: true, max_frames: 420, ceiling: 1000, limiting: 'ram' }),
          { status: 200 },
        ),
    );
    vi.stubGlobal('fetch', fetchMock);

    const limit = await fetchPropagationLimit(1024, 576);
    expect(limit).toMatchObject({ max_frames: 420, limiting: 'ram' });
    const url = fetchMock.mock.calls[0]![0];
    expect(url).toContain('/video/limit?width=1024&height=576');
  });

  it('rounds fractional dimensions instead of sending them raw', async () => {
    const fetchMock = vi.fn(
      async (_url: string) =>
        new Response(
          JSON.stringify({ success: true, max_frames: 1, ceiling: 1, limiting: 'config' }),
          { status: 200 },
        ),
    );
    vi.stubGlobal('fetch', fetchMock);

    await fetchPropagationLimit(1023.6, 575.7);
    expect(fetchMock.mock.calls[0]![0]).toContain('width=1024&height=576');
  });

  it('returns null on an error status', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('gateway timeout', { status: 504 })),
    );
    expect(await fetchPropagationLimit(1024, 576)).toBeNull();
  });

  it('returns null when the service is unreachable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    expect(await fetchPropagationLimit(1024, 576)).toBeNull();
  });
});

describe('fine-tuned model requests name their workspace', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  // The server lets a fine-tuned model be used only from the workspace that
  // owns it, so a request naming a model without a workspace is refused.
  async function bodyOf(call: (ai: typeof import('./ai')) => Promise<unknown>) {
    vi.resetModules();
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ success: true, session_id: 's' }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const ai = await import('./ai');
    ai.setAiWorkspaceId('ws-1');
    await call(ai);
    const init = fetchMock.mock.calls[0]?.[1];
    return JSON.parse(init?.body as string) as Record<string, unknown>;
  }

  it('sends the workspace with a model on a point segmentation', async () => {
    const body = await bodyOf((ai) =>
      ai.segmentWithPoints('img', [{ x: 1, y: 2, label: 1 }], true, 'm-1'),
    );
    expect(body).toMatchObject({ finetune_model_id: 'm-1', workspace_id: 'ws-1' });
  });

  it('sends the workspace with a model on a video session', async () => {
    const body = await bodyOf((ai) => ai.initVideoSession(['f0'], [0], 'm-1'));
    expect(body).toMatchObject({ finetune_model_id: 'm-1', workspace_id: 'ws-1' });
  });

  it("sends a label's own size of plain SAM2, and nothing for Large", async () => {
    const point = [{ x: 1, y: 2, label: 1 as const }];
    let body = await bodyOf((ai) => ai.segmentWithPoints('img', point, true, null, 'small'));
    expect(body).toMatchObject({ base_model: 'small' });
    body = await bodyOf((ai) => ai.initVideoSession(['f0'], [0], null, 'small'));
    expect(body).toMatchObject({ base_model: 'small' });
    body = await bodyOf((ai) => ai.segmentWithPoints('img', point, true, null, 'large'));
    expect(body).not.toHaveProperty('base_model');
  });

  it('sends neither when the base model is used', async () => {
    const body = await bodyOf((ai) => ai.segmentWithPoints('img', [{ x: 1, y: 2, label: 1 }]));
    expect(body).not.toHaveProperty('finetune_model_id');
    expect(body).not.toHaveProperty('workspace_id');
  });
});

// While the API restarts, nginx answers with an HTML error page such as
// "502 Bad Gateway". The error message must not include that HTML.
describe('an error page in place of an answer', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('is reported as a sentence, not as its HTML', async () => {
    const page = [
      '<html>',
      '<head><title>502 Bad Gateway</title></head>',
      '<body>',
      '<center><h1>502 Bad Gateway</h1></center>',
      '<hr><center>nginx/1.27.5</center>',
      '</body>',
      '</html>',
    ].join('\r\n');
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(page, { status: 502, headers: { 'Content-Type': 'text/html' } }),
      ),
    );
    const err = await addVideoPrompt('s', 0, [{ x: 1, y: 1, label: 1 }]).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(
      'Failed to add video prompt: The server is restarting or busy. Try again in a moment.',
    );
  });

  it('keeps a plain text answer as it is', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Bad prompt', { status: 400 })),
    );
    const err = await addVideoPrompt('s', 0, [{ x: 1, y: 1, label: 1 }]).catch((e: Error) => e);
    expect((err as Error).message).toBe('Failed to add video prompt: Bad prompt');
    // The error keeps its status, like every other AI service refusal.
    expect(err).toBeInstanceOf(AIServiceError);
    expect((err as AIServiceError).status).toBe(400);
  });

  it('gives the JSON answer as written when its error is not text', async () => {
    const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 400 });
    const fetchMock = vi.fn(async () => reply({ error: 'Bad prompt' }));
    vi.stubGlobal('fetch', fetchMock);
    const said = () =>
      addVideoPrompt('s', 0, [{ x: 1, y: 1, label: 1 }]).catch((e: Error) => e.message);
    expect(await said()).toBe('Failed to add video prompt: Bad prompt');
    fetchMock.mockResolvedValue(reply({ error: { why: 'no frame' } }));
    expect(await said()).toBe('Failed to add video prompt: {"error":{"why":"no frame"}}');
  });
});

describe('warming up the AI service', () => {
  type Status = { available: boolean; model_loaded: boolean; checkpoint?: string };
  let statuses: Status[];
  let warmups: number;
  let warmUrls: string[];
  let warmupReply: () => Response;

  beforeEach(() => {
    vi.useFakeTimers();
    setAiBaseModel('large');
    useAuthStore.setState({ status: 'authenticated', accessToken: 'tok', user: null });
    warmups = 0;
    warmUrls = [];
    warmupReply = () => new Response(JSON.stringify({ success: true, model_loaded: true }));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (u: string) => {
        if (u.endsWith('/status')) {
          const s = statuses.length > 1 ? statuses.shift()! : statuses[0]!;
          return new Response(JSON.stringify(s));
        }
        if (u.includes('/warmup')) {
          warmups += 1;
          warmUrls.push(u);
          return warmupReply();
        }
        throw new Error(`unexpected fetch: ${u}`);
      }),
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    setAiBaseModel('large');
  });

  const starting = { available: true, model_loaded: false, checkpoint: 'starting' };
  const checked = { available: true, model_loaded: false, checkpoint: 'ready' };

  it('waits out the start-up check of the model file, then asks to load it once', async () => {
    statuses = [starting, starting, checked];
    const seen: string[] = [];
    const done = ensureAIReady((s) => seen.push(s));
    await vi.advanceTimersByTimeAsync(11_000);
    await done;
    // No warm-up request is sent while the file is being checked, because it
    // would load nothing.
    expect(warmups).toBe(1);
    expect(seen).toEqual(['warming', 'ready']);
  });

  it('a file that failed its check ends the wait, for a workspace on the large model', async () => {
    statuses = [{ available: true, model_loaded: false, checkpoint: 'failed' }];
    await expect(ensureAIReady()).rejects.toBeInstanceOf(AIModelUnavailable);
    await expect(assertAIUsable()).rejects.toBeInstanceOf(AIModelUnavailable);
  });

  it('but not for one on the small model, which does not use that file', async () => {
    setAiBaseModel('small');
    statuses = [{ available: true, model_loaded: false, checkpoint: 'failed' }];
    await ensureAIReady();
    expect(warmups).toBe(1);
    await expect(assertAIUsable()).resolves.toBeUndefined();
  });

  it('a workspace on SurgiSAM2 warms SurgiSAM2, and the large file does not stop it', async () => {
    setAiBaseModel('surgisam2');
    statuses = [{ available: true, model_loaded: false, checkpoint: 'failed' }];
    await ensureAIReady();
    expect(warmUrls.at(-1)).toContain('base_model=surgisam2');
    await expect(assertAIUsable()).resolves.toBeUndefined();
  });

  it('a propagation is told to wait while the file is being checked', async () => {
    statuses = [starting];
    await expect(assertAIUsable()).rejects.toThrow(/still starting/);
  });

  it('a passing error (the API restarting) is waited out, not reported', async () => {
    statuses = [checked];
    let calls = 0;
    warmupReply = () =>
      ++calls === 1
        ? new Response('<html>502 Bad Gateway</html>', { status: 502 })
        : new Response(JSON.stringify({ success: true, model_loaded: true }));
    const done = ensureAIReady();
    await vi.advanceTimersByTimeAsync(31_000);
    await expect(done).resolves.toBeUndefined();
    expect(calls).toBe(2);
  });

  it('two callers share one wait, and one who joins late is told it is warming', async () => {
    statuses = [checked];
    warmupReply = () => new Response(JSON.stringify({ success: false, model_loaded: false }));
    const first = vi.fn();
    const late = vi.fn();
    const a = ensureAIReady(first);
    await vi.advanceTimersByTimeAsync(0);
    const b = ensureAIReady(late);
    expect(late).toHaveBeenCalledWith('warming');
    statuses = [{ available: true, model_loaded: true }];
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all([a, b]);
    expect(warmups).toBe(1);
    expect(first).toHaveBeenLastCalledWith('ready');
    expect(late).toHaveBeenLastCalledWith('ready');
  });

  it('stops asking once nobody waits, and starts nothing for a caller already gone', async () => {
    statuses = [checked];
    warmupReply = () => new Response(JSON.stringify({ success: false, model_loaded: false }));
    const controller = new AbortController();
    const done = ensureAIReady(() => {}, controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await vi.advanceTimersByTimeAsync(5_000);
    await done;
    const fetches = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length;
    await ensureAIReady(() => {}, controller.signal);
    await vi.advanceTimersByTimeAsync(60_000);
    expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(fetches);
  });
});

/** A fresh copy of this module (its sessions, jobs and caches empty), signed in. */
async function freshAI() {
  vi.resetModules();
  const ai = await import('./ai');
  const { useAuthStore: auth } = await import('@/stores/authStore');
  auth.setState({ status: 'authenticated', accessToken: 'tok', user: null });
  return ai;
}

type FetchCall = [string, RequestInit | undefined];
const urlOf = (c: FetchCall) => c[0];
const sentBody = (c: FetchCall) =>
  JSON.parse((c[1]?.body as string | undefined) ?? '{}') as Record<string, unknown>;

describe('telling a busy AI apart from one starting up', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('all slots taken is busy, anything else of a 503 is a start-up', async () => {
    const { AIServiceError: E } = await freshAI();
    const full = new E(
      'Segmentation failed: AI service is at memory capacity. Please retry shortly.',
      503,
      'ai_busy',
    );
    expect(full.busy).toBe(true);
    expect(full.warming).toBe(false);
    const down = new E('Segmentation failed: SAM2 service not reachable', 503, 'ai_unreachable');
    expect(down.busy).toBe(false);
    expect(down.warming).toBe(true);
    // The code decides, not the words.
    expect(new E('Segmentation failed: no room just now', 503, 'ai_busy').busy).toBe(true);
    expect(new E('Segmentation failed: at memory capacity', 503).busy).toBe(false);
  });

  it('reads the code from the reply', async () => {
    const ai = await freshAI();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ detail: 'Still starting.', code: 'ai_starting' }), {
            status: 503,
          }),
      ),
    );
    const err = await ai.segmentWithPoints('img', []).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ai.AIServiceError);
    expect((err as AIServiceError).serverCode).toBe('ai_starting');
    expect((err as AIServiceError).warming).toBe(true);
  });

  it('a deleted model is told apart from other failures, on a propagation too', async () => {
    const ai = await freshAI();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ detail: 'Fine-tuned model not found', code: 'model_not_found' }),
            { status: 404 },
          ),
      ),
    );
    const err = await ai.initVideoSession(['f0'], [0], 'm-1').catch((e: unknown) => e);
    expect(ai.isMissingFinetuneModel(err)).toBe(true);
    expect(ai.isMissingFinetuneModel(new ai.AIServiceError('Session not found', 404))).toBe(false);
    expect(
      ai.isMissingFinetuneModel(new ai.AIServiceError('Fine-tuned model not found', 404)),
    ).toBe(false);
  });
});

describe('AI Segment sessions are released once, including after a late reply', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('two simultaneous releases send one request', async () => {
    const ai = await freshAI();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ polygon: [] })));
    vi.stubGlobal('fetch', fetchMock);
    await ai.segmentWithPoints('img', [{ x: 1, y: 1, label: 1 }]);
    await Promise.all([ai.releaseSession(), ai.releaseSession()]);
    const releases = (fetchMock.mock.calls as unknown as FetchCall[]).filter((c) =>
      urlOf(c).endsWith('/session/release'),
    );
    expect(releases).toHaveLength(1);
  });

  it('a reply that comes back after the release has its session released again', async () => {
    const ai = await freshAI();
    let answer: (r: Response) => void = () => {};
    const fetchMock = vi.fn(async (url: string) =>
      url.endsWith('/segment/point')
        ? new Promise<Response>((res) => (answer = res))
        : new Response('{}'),
    );
    vi.stubGlobal('fetch', fetchMock);
    const segment = ai.segmentWithPoints('img', [{ x: 1, y: 1, label: 1 }]);
    await Promise.resolve();
    // The user leaves the tool while the request is in flight.
    await ai.releaseSession();
    answer(new Response(JSON.stringify({ polygon: [] })));
    await segment;
    const calls = fetchMock.mock.calls as unknown as FetchCall[];
    const sent = sentBody(calls.find((c) => urlOf(c).endsWith('/segment/point'))!).session_id;
    const releases = calls.filter((c) => urlOf(c).endsWith('/session/release'));
    expect(releases).toHaveLength(2);
    expect(releases.every((c) => sentBody(c).session_id === sent)).toBe(true);
  });
});

describe('closing or reloading the tab releases everything the page uses', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('cancels the propagation, closes its session and releases AI Segment, with the token', async () => {
    const ai = await freshAI();
    const fetchMock = vi.fn(async (u: string) => {
      if (u.endsWith('/video/init')) {
        return new Response(JSON.stringify({ success: true, session_id: 'vs1', num_frames: 1 }));
      }
      if (u.endsWith('/video/propagate')) return new Response(JSON.stringify({ job_id: 'j1' }));
      if (u.includes('/video/propagate/status/')) {
        return new Response(JSON.stringify({ status: 'running', progress: 10, ahead: 0 }));
      }
      return new Response(JSON.stringify({ polygon: [] }));
    });
    vi.stubGlobal('fetch', fetchMock);
    await ai.segmentWithPoints('img', [{ x: 1, y: 1, label: 1 }]);
    await ai.initVideoSession(['f0'], [0]);
    void ai.propagateVideo('vs1', [1]).catch(() => {});
    await vi.advanceTimersByTimeAsync(1300);
    const segmentSession = sentBody(
      (fetchMock.mock.calls as unknown as FetchCall[]).find((c) =>
        urlOf(c).endsWith('/segment/point'),
      )!,
    ).session_id;

    fetchMock.mockClear();
    window.dispatchEvent(new Event('pagehide'));
    // Copies of this module loaded by earlier tests also listen for pagehide,
    // so this test finds its own requests by their ids.
    const calls = fetchMock.mock.calls as unknown as FetchCall[];
    const sentTo = (end: string, session?: unknown) =>
      calls.find(
        (c) =>
          urlOf(c).endsWith(end) && (session === undefined || sentBody(c).session_id === session),
      );
    const cancel = sentTo('/video/propagate/cancel/j1');
    const close = sentTo('/video/close', 'vs1');
    const release = sentTo('/session/release', segmentSession);
    for (const c of [cancel, close, release]) {
      expect(c).toBeDefined();
      // A keepalive request outlives the page and, unlike sendBeacon, can send
      // the Authorization header.
      expect(c![1]?.keepalive).toBe(true);
      expect((c![1]?.headers as Record<string, string>)['Authorization']).toBe('Bearer tok');
    }
  });

  it('sends nothing for sessions already released', async () => {
    const ai = await freshAI();
    const fetchMock = vi.fn(async (url: string) =>
      url.endsWith('/video/init')
        ? new Response(JSON.stringify({ success: true, session_id: 'vs9', num_frames: 1 }))
        : new Response('{}'),
    );
    vi.stubGlobal('fetch', fetchMock);
    await ai.initVideoSession(['f0'], [0]);
    await ai.closeVideoSession('vs9');
    // A second close (the run failing after the user clicked Close) sends nothing.
    await ai.closeVideoSession('vs9');
    const closes = (fetchMock.mock.calls as unknown as FetchCall[]).filter((c) =>
      urlOf(c).endsWith('/video/close'),
    );
    expect(closes).toHaveLength(1);
    fetchMock.mockClear();
    window.dispatchEvent(new Event('pagehide'));
    expect(
      (fetchMock.mock.calls as unknown as FetchCall[]).some(
        (c) => sentBody(c).session_id === 'vs9',
      ),
    ).toBe(false);
  });

  it('a propagation cancelled meanwhile ends instead of being waited for', async () => {
    const ai = await freshAI();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/video/propagate')
          ? new Response(JSON.stringify({ job_id: 'j2' }))
          : new Response(JSON.stringify({ status: 'cancelled', progress: 0, ahead: 0 })),
      ),
    );
    const result = ai.propagateVideo('vs1', [1]).catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(1300);
    expect(((await result) as Error).message).toMatch(/cancelled before it finished/);
  });
});

describe('asking the AI service less often', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('reads the stats at most once every 30 seconds, however often they are asked for', async () => {
    const ai = await freshAI();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ device: 'cpu' })));
    vi.stubGlobal('fetch', fetchMock);
    await Promise.all([ai.getSystemStats(), ai.getSystemStats()]);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await ai.getSystemStats()).toEqual({ device: 'cpu' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(11_000);
    await ai.getSystemStats();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not ask whether the AI is ready each time the tool opens, once it was', async () => {
    const ai = await freshAI();
    const fetchMock = vi.fn(async (url: string) =>
      url.endsWith('/status')
        ? new Response(JSON.stringify({ available: true, model_loaded: true }))
        : new Response(JSON.stringify({ polygon: [] })),
    );
    vi.stubGlobal('fetch', fetchMock);
    await ai.ensureAIReady();
    const seen: string[] = [];
    await ai.ensureAIReady((s) => seen.push(s));
    await ai.assertAIUsable();
    expect(seen).toEqual(['ready']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // A successful segmentation also shows that the AI is ready.
    await vi.advanceTimersByTimeAsync(31_000);
    await ai.segmentWithPoints('img', [{ x: 1, y: 1, label: 1 }]);
    await ai.ensureAIReady();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Half a minute later, the status is requested again.
    await vi.advanceTimersByTimeAsync(31_000);
    await ai.ensureAIReady();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe('a second training started from this browser', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('is known to be running before its frames are captured, and forgotten once it ends', async () => {
    const ai = await freshAI();
    let status = 'training';
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/finetune/start')
          ? new Response(JSON.stringify({ job_id: 'ft1', model_id: 'm', num_frames: 2 }))
          : new Response(JSON.stringify({ job_id: 'ft1', model_id: 'm', status, progress: 0.5 })),
      ),
    );
    expect(await ai.finetuneRunningHere()).toBeNull();
    await ai.startFinetune({
      images: ['a', 'b'],
      masks: ['a', 'b'],
      name: 'n',
      label_id: 'l',
      label_name: 'L',
      workspace_id: 'ws',
    });
    expect(await ai.finetuneRunningHere()).toMatch(/training already/);
    status = 'done';
    expect(await ai.finetuneRunningHere()).toBeNull();
    expect(localStorage.getItem('annotatehq.trainingJobs')).toBeNull();
  });

  it('is refused when the start reply names no job, and nothing is remembered', async () => {
    const ai = await freshAI();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ model_id: 'm', num_frames: 2 }))),
    );
    await expect(
      ai.startDetectorTraining({ frames: [], name: 'n', label_ids: ['l'], workspace_id: 'ws' }),
    ).rejects.toThrow(UNREADABLE_REPLY);
    expect(localStorage.getItem('annotatehq.trainingJobs')).toBeNull();
  });
});

describe('stopping a training and keeping its best epoch', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('gives the reason alone when it cannot be done now', async () => {
    const ai = await freshAI();
    const answer = vi.fn<() => Response>();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => answer()),
    );
    answer.mockReturnValue(
      new Response(JSON.stringify({ detail: 'Wait until the first epoch ends, or use Stop.' }), {
        status: 409,
      }),
    );
    await expect(ai.finishTraining('detector', 'j1', 'ws1')).rejects.toMatchObject({
      status: 409,
      message: 'Wait until the first epoch ends, or use Stop.',
    });
    answer.mockReturnValue(new Response('', { status: 409 }));
    await expect(ai.finishTraining('sam2', 'j1', 'ws1')).rejects.toMatchObject({
      status: 409,
      message: 'This cannot be done now.',
    });
    answer.mockReturnValue(new Response(JSON.stringify({ finishing: true })));
    await expect(ai.finishTraining('sam2', 'j1', 'ws1')).resolves.toBeUndefined();
  });
});
