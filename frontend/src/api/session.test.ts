import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { bootstrapSession, establishSession, resumeLostSession } from './session';
import { useAuthStore, hasRememberedSession, rememberSession } from '@/stores/authStore';
import type { User } from '@/types';

const { mockRefresh, mockFetchMe, mockFetchMeWith, mockClearCooldown } = vi.hoisted(() => ({
  mockRefresh: vi.fn(),
  mockFetchMe: vi.fn(),
  mockFetchMeWith: vi.fn(),
  mockClearCooldown: vi.fn(),
}));
vi.mock('./refreshAuth', () => ({
  refreshAccessToken: mockRefresh,
  clearRefreshCooldown: mockClearCooldown,
}));
vi.mock('./auth', () => ({ fetchMe: mockFetchMe, fetchMeWith: mockFetchMeWith }));

const user = { id: 'u1', email: 'a@example.com', full_name: 'A', is_superuser: false } as User;

describe('bootstrapSession', () => {
  beforeEach(() => {
    localStorage.clear();
    mockRefresh.mockReset();
    mockFetchMe.mockReset();
    useAuthStore.setState({ status: 'booting', accessToken: null, user: null });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('goes anonymous without a request when no session is remembered', async () => {
    await bootstrapSession();
    expect(useAuthStore.getState().status).toBe('anonymous');
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  // Storage that can be read but not written (full, or a private window that
  // refuses writes) never keeps the hint, so the cookie is asked every time.
  it('asks the cookie when the hint cannot be stored, and resumes the session', async () => {
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    mockRefresh.mockResolvedValue('tok');
    mockFetchMe.mockResolvedValue(user);
    try {
      await bootstrapSession();
    } finally {
      write.mockRestore();
    }
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(useAuthStore.getState().status).toBe('authenticated');
  });

  it('resumes the session from the cookie: one refresh, then the user', async () => {
    rememberSession();
    mockRefresh.mockResolvedValue('tok');
    mockFetchMe.mockResolvedValue(user);

    await bootstrapSession();

    const s = useAuthStore.getState();
    expect(s.status).toBe('authenticated');
    expect(s.accessToken).toBe('tok');
    expect(s.user).toEqual(user);
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(hasRememberedSession()).toBe(true);
  });

  it('a refused refresh ends the session and drops the hint: asking again cannot help', async () => {
    rememberSession();
    mockRefresh.mockResolvedValue(null);

    await bootstrapSession();

    expect(useAuthStore.getState().status).toBe('anonymous');
    expect(hasRememberedSession()).toBe(false);
    expect(mockFetchMe).not.toHaveBeenCalled();
  });

  it('retries when the server cannot answer, and recovers if a retry succeeds', async () => {
    vi.useFakeTimers();
    rememberSession();
    mockRefresh.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce('tok');
    mockFetchMe.mockResolvedValue(user);

    const done = bootstrapSession();
    await vi.advanceTimersByTimeAsync(1_000);
    await done;

    expect(mockRefresh).toHaveBeenCalledTimes(2);
    expect(useAuthStore.getState().status).toBe('authenticated');
  });

  it('gives up after the retries and goes anonymous', async () => {
    vi.useFakeTimers();
    rememberSession();
    mockRefresh.mockRejectedValue(new Error('offline'));

    const done = bootstrapSession();
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    await done;

    expect(mockRefresh).toHaveBeenCalledTimes(3);
    expect(useAuthStore.getState().status).toBe('anonymous');
    // Nothing was refused: the cookie may still be valid, so the next page load
    // should ask again instead of asking for a password. Removing the hint here
    // would sign users out for reloading during a deploy.
    expect(hasRememberedSession()).toBe(true);
  });

  it('a user lookup that fails without an answer ends this tab only, keeping the hint', async () => {
    rememberSession();
    mockRefresh.mockImplementation(async () => {
      useAuthStore.getState().setAccessToken('tok');
      return 'tok';
    });
    mockFetchMe.mockRejectedValue(new Error('network down'));
    await bootstrapSession();
    expect(useAuthStore.getState().status).toBe('anonymous');
    expect(useAuthStore.getState().accessToken).toBeNull();
    expect(hasRememberedSession()).toBe(true);
  });

  const httpError = (status: number) => ({ isAxiosError: true, response: { status } });

  it('a user lookup the server refuses drops the hint', async () => {
    rememberSession();
    mockRefresh.mockResolvedValue('tok');
    mockFetchMe.mockRejectedValue(httpError(401));
    await bootstrapSession();
    expect(useAuthStore.getState().status).toBe('anonymous');
    expect(hasRememberedSession()).toBe(false);
  });

  it('a user lookup that is only rate-limited keeps the hint, so other tabs stay signed in', async () => {
    rememberSession();
    mockRefresh.mockResolvedValue('tok');
    mockFetchMe.mockRejectedValue(httpError(429));
    await bootstrapSession();
    expect(useAuthStore.getState().status).toBe('anonymous');
    // Removing the hint would fire a storage event that signs out every other tab.
    expect(hasRememberedSession()).toBe(true);
  });

  it('a user lookup refused for too many requests says so, not that the server is out of reach', async () => {
    rememberSession();
    mockRefresh.mockResolvedValue('tok');
    mockFetchMe.mockRejectedValue(httpError(429));
    await bootstrapSession();
    expect(useAuthStore.getState().rateLimited).toBe(true);
    expect(hasRememberedSession()).toBe(true);
  });

  it('a refresh refused for too many requests is not asked again at once', async () => {
    rememberSession();
    mockRefresh.mockRejectedValue(Object.assign(new Error('HTTP 429'), { status: 429 }));
    await bootstrapSession();
    // Each retry would only use up more of the same minute's allowance.
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(useAuthStore.getState().status).toBe('anonymous');
    expect(useAuthStore.getState().rateLimited).toBe(true);
    expect(hasRememberedSession()).toBe(true);
  });

  it('a sign-out in another tab during the boot is not undone by it', async () => {
    rememberSession();
    mockRefresh.mockResolvedValue('tok');
    mockFetchMe.mockImplementation(async () => {
      localStorage.removeItem('annotatehq.session'); // the other tab signs out
      return user;
    });
    await bootstrapSession();
    expect(useAuthStore.getState().status).toBe('anonymous');
    expect(hasRememberedSession()).toBe(false);
  });

  it('shares one boot between concurrent callers (a guard that mounts twice)', async () => {
    rememberSession();
    mockRefresh.mockResolvedValue('tok');
    mockFetchMe.mockResolvedValue(user);
    await Promise.all([bootstrapSession(), bootstrapSession()]);
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(mockFetchMe).toHaveBeenCalledTimes(1);
  });

  it('does nothing once the session has settled', async () => {
    useAuthStore.setState({ status: 'authenticated', accessToken: 'tok', user });
    await bootstrapSession();
    expect(mockRefresh).not.toHaveBeenCalled();
    expect(useAuthStore.getState().status).toBe('authenticated');
  });
});

describe('establishSession', () => {
  beforeEach(() => {
    localStorage.clear();
    mockFetchMe.mockReset();
    mockClearCooldown.mockReset();
    useAuthStore.setState({ status: 'anonymous', accessToken: null, user: null });
  });

  it('puts the token in the store before fetching the user, then signs in', async () => {
    let tokenSeenByFetchMe: string | null = null;
    mockFetchMe.mockImplementation(async () => {
      tokenSeenByFetchMe = useAuthStore.getState().accessToken;
      return user;
    });

    expect(await establishSession('tok')).toEqual(user);

    // The request for the user's own record is authenticated with the token
    // just issued: it must be in the store before that request goes out.
    expect(tokenSeenByFetchMe).toBe('tok');
    const s = useAuthStore.getState();
    expect(s.status).toBe('authenticated');
    expect(s.accessToken).toBe('tok');
    expect(s.user).toEqual(user);
    expect(hasRememberedSession()).toBe(true);
    // A sign-in ends any refresh cooldown left by a previous, dead session.
    expect(mockClearCooldown).toHaveBeenCalled();
  });
});

/**
 * After the user signs in again on the "session ended" panel in one tab, the
 * other open tabs showing the panel resume without asking for the password.
 */
describe('resumeLostSession (another tab signed in)', () => {
  const lost = { id: user.id, email: user.email, full_name: user.full_name };

  beforeEach(() => {
    localStorage.clear();
    mockRefresh.mockReset();
    mockFetchMeWith.mockReset();
    mockClearCooldown.mockReset();
    useAuthStore.setState({ status: 'anonymous', accessToken: null, user: null, lostUser: lost });
  });

  it('resumes silently when the shared cookie is for the same user', async () => {
    mockRefresh.mockImplementation(async () => {
      useAuthStore.getState().setAccessToken('tok');
      return 'tok';
    });
    mockFetchMeWith.mockResolvedValue(user);
    await resumeLostSession();
    const s = useAuthStore.getState();
    expect(s.status).toBe('authenticated');
    expect(s.user).toEqual(user);
    expect(s.lostUser).toBeNull();
    // Otherwise the refusal that ended this session would be returned from memory.
    expect(mockClearCooldown).toHaveBeenCalled();
  });

  it("stays on the panel, without the token, when the cookie is another user's", async () => {
    mockRefresh.mockImplementation(async () => {
      useAuthStore.getState().setAccessToken('bobs');
      return 'bobs';
    });
    mockFetchMeWith.mockResolvedValue({ ...user, id: 'u2' });
    await resumeLostSession();
    const s = useAuthStore.getState();
    expect(s.status).toBe('anonymous');
    expect(s.accessToken).toBeNull();
    expect(s.lostUser).toEqual(lost);
  });

  it('stays on the panel when the refresh is refused or gets no answer', async () => {
    mockRefresh.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('offline'));
    await resumeLostSession();
    await resumeLostSession();
    expect(useAuthStore.getState().status).toBe('anonymous');
    expect(useAuthStore.getState().lostUser).toEqual(lost);
    expect(mockFetchMeWith).not.toHaveBeenCalled();
  });

  it('does nothing in a tab without the panel', async () => {
    useAuthStore.setState({ status: 'authenticated', accessToken: 'tok', user, lostUser: null });
    await resumeLostSession();
    expect(mockRefresh).not.toHaveBeenCalled();
  });
});
