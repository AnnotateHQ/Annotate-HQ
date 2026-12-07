import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AxiosRequestConfig } from 'axios';
import api from './client';
import { useAuthStore } from '@/stores/authStore';
import { refreshAccessToken } from './refreshAuth';
import { RENEWAL_UNANSWERED } from './sessionFetch';
import { useToastStore } from '@/stores/toastStore';

vi.mock('./refreshAuth', () => ({
  refreshAccessToken: vi.fn(),
  // Returns the stored token unchanged: these test tokens are not JWTs, so they
  // are never treated as expired.
  currentAccessToken: async () =>
    (await import('@/stores/authStore')).useAuthStore.getState().accessToken,
}));

/** Install a fake transport: returns 200, or throws a 401-shaped error the
 *  first `failures` times a URL is requested. Records every attempt. */
function installAdapter(failures = 0) {
  const calls: AxiosRequestConfig[] = [];
  let failed = 0;
  api.defaults.adapter = async (config) => {
    calls.push(config);
    if (failed < failures) {
      failed += 1;
      const err = new Error('Unauthorized') as Error & {
        config: unknown;
        response: { status: number };
      };
      err.config = config;
      err.response = { status: 401 };
      throw err;
    }
    return { data: { ok: true }, status: 200, statusText: 'OK', headers: {}, config };
  };
  return calls;
}

describe('api client interceptors', () => {
  beforeEach(() => {
    vi.mocked(refreshAccessToken).mockReset();
    useAuthStore.setState({ status: 'authenticated', accessToken: null, user: null });
  });

  it('attaches the bearer token from the auth store', async () => {
    useAuthStore.setState({ accessToken: 'tok-1' });
    const calls = installAdapter();
    await api.get('/samples');
    expect(calls[0]!.headers?.Authorization).toBe('Bearer tok-1');
  });

  it('sends no Authorization header when logged out', async () => {
    const calls = installAdapter();
    await api.get('/samples');
    expect(calls[0]!.headers?.Authorization).toBeUndefined();
  });

  it('on 401: refreshes once and replays the request with the new token', async () => {
    useAuthStore.setState({ accessToken: 'stale' });
    // The real refresh stores the new token; the request interceptor re-reads it
    // on the replay, so the mock must honor that contract.
    vi.mocked(refreshAccessToken).mockImplementation(async () => {
      useAuthStore.setState({ accessToken: 'fresh' });
      return 'fresh';
    });
    const calls = installAdapter(1);
    const r = await api.get('/samples');
    expect(r.status).toBe(200);
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.headers?.Authorization).toBe('Bearer fresh');
  });

  it('on 401 with a dead session (refresh rejected): ends the session', async () => {
    useAuthStore.setState({ accessToken: 'stale' });
    vi.mocked(refreshAccessToken).mockResolvedValue(null);
    installAdapter(99);
    await expect(api.get('/samples')).rejects.toThrow();
    expect(useAuthStore.getState().accessToken).toBeNull();
    expect(useAuthStore.getState().status).toBe('anonymous');
  });

  it('on 401 with a network blip during refresh: keeps the session', async () => {
    useAuthStore.setState({ accessToken: 'stale' });
    vi.mocked(refreshAccessToken).mockRejectedValue(new Error('offline'));
    installAdapter(99);
    await expect(api.get('/samples')).rejects.toThrow();
    // Not logged out: a flaky connection must not end the session.
    expect(useAuthStore.getState().status).toBe('authenticated');
    expect(useAuthStore.getState().accessToken).toBe('stale');
    expect(useToastStore.getState().toasts.map((t) => t.message)).toContain(RENEWAL_UNANSWERED);
  });

  it('keeps a token the caller supplied, and does not renew it on a 401', async () => {
    // Asking whose account a token belongs to (the session panel) must send that
    // token, and its refusal is the answer, not a reason to renew the session.
    useAuthStore.setState({ accessToken: 'session-token' });
    const calls = installAdapter(99);
    await expect(
      api.get('/auth/me', { headers: { Authorization: 'Bearer named-token' } }),
    ).rejects.toThrow();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers?.Authorization).toBe('Bearer named-token');
    expect(refreshAccessToken).not.toHaveBeenCalled();
    expect(useAuthStore.getState().status).toBe('authenticated');
  });

  it('does not refresh after a 401 on a request sent without a token', async () => {
    // A wrong password on /auth/login returns 401. Refreshing on it would
    // spend a second request of the login rate limit on every typo, and
    // ending a session that does not exist would wipe the login page's state.
    useAuthStore.setState({ status: 'anonymous', accessToken: null });
    installAdapter(99);
    await expect(api.post('/auth/login', { email: 'a@b.c', password: 'nope' })).rejects.toThrow();
    expect(refreshAccessToken).not.toHaveBeenCalled();
    expect(useAuthStore.getState().status).toBe('anonymous');
  });
});
