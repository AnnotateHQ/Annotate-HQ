import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bearer, sendWithSession } from './sessionFetch';
import { clearRefreshCooldown } from './refreshAuth';
import { useAuthStore } from '@/stores/authStore';

/** A send function that records the token of each attempt and returns the
 *  given responses in order. */
function sender(...statuses: number[]) {
  const tokens: (string | null)[] = [];
  const send = vi.fn(async (token: string | null) => {
    tokens.push(token);
    return new Response('{}', { status: statuses[tokens.length - 1] ?? 200 });
  });
  return { send, tokens };
}

describe('sendWithSession', () => {
  beforeEach(() => {
    clearRefreshCooldown();
    useAuthStore.setState({ status: 'authenticated', accessToken: 'stale', user: null });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    clearRefreshCooldown();
  });

  it('sends once with the session token when it is accepted', async () => {
    const { send, tokens } = sender(200);
    const res = await sendWithSession(send);
    expect(res.status).toBe(200);
    expect(tokens).toEqual(['stale']);
  });

  it('on a 401, renews the token once and sends again with the new one', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ access_token: 'fresh' }), { status: 200 })),
    );
    const { send, tokens } = sender(401, 200);
    const res = await sendWithSession(send);
    expect(res.status).toBe(200);
    expect(tokens).toEqual(['stale', 'fresh']);
  });

  it('ends the session when the renewal is refused', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 401 })),
    );
    const { send, tokens } = sender(401);
    const res = await sendWithSession(send);
    expect(res.status).toBe(401);
    expect(tokens).toEqual(['stale']);
    expect(useAuthStore.getState().status).toBe('anonymous');
  });

  it('keeps the session when the renewal gets no answer', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 502 })),
    );
    const { send } = sender(401);
    expect((await sendWithSession(send)).status).toBe(401);
    expect(useAuthStore.getState().status).toBe('authenticated');
  });

  it('takes a 401 without a token as the answer: no renewal', async () => {
    useAuthStore.setState({ status: 'anonymous', accessToken: null });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { send, tokens } = sender(401);
    expect((await sendWithSession(send)).status).toBe(401);
    expect(tokens).toEqual([null]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('bearer', () => {
  it('names the token, or nothing without one', () => {
    expect(bearer('t')).toEqual({ Authorization: 'Bearer t' });
    expect(bearer(null)).toEqual({});
  });
});
