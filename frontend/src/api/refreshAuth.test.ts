import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { refreshAccessToken, clearRefreshCooldown, currentAccessToken } from './refreshAuth';
import { useAuthStore } from '@/stores/authStore';
import { UNREADABLE_REPLY } from '@/lib/json';

function okResponse(token = 'new-access') {
  return new Response(JSON.stringify({ access_token: token }), { status: 200 });
}

describe('refreshAccessToken', () => {
  beforeEach(() => {
    clearRefreshCooldown();
    useAuthStore.setState({ status: 'authenticated', accessToken: 'old-access', user: null });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    clearRefreshCooldown();
  });

  it('asks the server with no body: the refresh token is a cookie the browser attaches itself', async () => {
    const fetchMock = vi.fn(async () => okResponse());
    vi.stubGlobal('fetch', fetchMock);

    expect(await refreshAccessToken()).toBe('new-access');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/auth/refresh');
    expect(init.method).toBe('POST');
    expect(init.credentials).toBe('same-origin');
    expect(init.body).toBeUndefined();
    // The rotated access token is stored for every client to pick up.
    expect(useAuthStore.getState().accessToken).toBe('new-access');
  });

  it('two concurrent refreshes share ONE request (rotation cannot self-revoke)', async () => {
    const fetchMock = vi.fn(async () => okResponse());
    vi.stubGlobal('fetch', fetchMock);

    const [a, b] = await Promise.all([refreshAccessToken(), refreshAccessToken()]);
    expect(a).toBe('new-access');
    expect(b).toBe('new-access');
    // This is why the request is shared: /auth/refresh rotates single-use
    // tokens, so a second parallel call would revoke the first call's new token
    // and end the session.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('resolves null when the server rejects the refresh (session is dead)', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 401 })),
    );
    expect(await refreshAccessToken()).toBeNull();
    // The store is left alone: ending the session is the caller's decision.
    expect(useAuthStore.getState().accessToken).toBe('old-access');
  });

  it("a 403 from the server's same-site guard is a rejection too", async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 403 })),
    );
    expect(await refreshAccessToken()).toBeNull();
  });

  it.each([500, 502, 429])(
    'a server that cannot answer (HTTP %i) is not a rejection: the promise rejects and the session stays',
    async (status) => {
      // A restarting backend or a rate limit tells nothing about the session.
      // Returning null here would sign users out during every deploy.
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('{}', { status })),
      );
      await expect(refreshAccessToken()).rejects.toThrow();
      expect(useAuthStore.getState().accessToken).toBe('old-access');
    },
  );

  it('a reply without a token rejects and keeps the token it has', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 200 })),
    );
    await expect(refreshAccessToken()).rejects.toThrow(UNREADABLE_REPLY);
    expect(useAuthStore.getState().accessToken).toBe('old-access');
  });

  it('the rejection includes the status, so a rate limit can be told from a server down', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 429 })),
    );
    await expect(refreshAccessToken()).rejects.toMatchObject({ status: 429 });
  });

  it('a network error rejects the promise rather than ending the session', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    await expect(refreshAccessToken()).rejects.toThrow();
  });

  it('a fresh sign-in clears the rejection cooldown', async () => {
    // A rejected refresh opens the cooldown: the session is dead, and asking
    // again immediately cannot revive it.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 401 })),
    );
    expect(await refreshAccessToken()).toBeNull();

    // Signing in again sets a valid cookie, but within the cooldown the result
    // still comes from memory, so a single 401 would end the new session.
    const fetchMock = vi.fn(async () => okResponse('fresh'));
    vi.stubGlobal('fetch', fetchMock);
    expect(await refreshAccessToken()).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    // Which is why the sign-in path clears it.
    clearRefreshCooldown();
    expect(await refreshAccessToken()).toBe('fresh');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('serializes refreshes across tabs through the Web Locks API when the browser has it', async () => {
    // Two tabs share the cookie. Refreshing at the same instant, both present
    // the same single-use token and the second is refused; the lock makes it
    // wait and refresh with the rotated cookie instead.
    const held: string[] = [];
    const locks = {
      request: vi.fn(async (name: string, run: () => Promise<unknown>) => {
        held.push(name);
        return run();
      }),
    };
    Object.defineProperty(navigator, 'locks', { value: locks, configurable: true });
    try {
      const fetchMock = vi.fn(async () => okResponse());
      vi.stubGlobal('fetch', fetchMock);
      expect(await refreshAccessToken()).toBe('new-access');
      expect(held).toEqual(['annotatehq-refresh']);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      delete (navigator as { locks?: unknown }).locks;
    }
  });

  it('works without the Web Locks API (this test environment has none)', async () => {
    expect((navigator as { locks?: unknown }).locks).toBeUndefined();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => okResponse()),
    );
    expect(await refreshAccessToken()).toBe('new-access');
  });
});

describe("a refresh that returns another user's token", () => {
  // A JWT whose payload names `sub`; the signature is irrelevant here.
  const jwtFor = (sub: string) =>
    `x.${btoa(JSON.stringify({ sub })).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')}.y`;

  beforeEach(() => {
    clearRefreshCooldown();
    localStorage.setItem('annotatehq.session', '1');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    clearRefreshCooldown();
  });

  it('ends this tab instead of adopting a token for another person', async () => {
    useAuthStore.setState({
      status: 'authenticated',
      accessToken: 'old-access',
      user: { id: 'person-x' } as never,
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => okResponse(jwtFor('person-y'))),
    );

    expect(await refreshAccessToken()).toBeNull();
    expect(useAuthStore.getState().status).toBe('anonymous');
    expect(useAuthStore.getState().accessToken).toBeNull();
    // The other tabs are the new person's: their hint is left in place, and a
    // second "end session" from the caller does not remove it either.
    useAuthStore.getState().endSession();
    expect(localStorage.getItem('annotatehq.session')).toBe('1');
  });

  it('keeps going when the token is for the same person', async () => {
    useAuthStore.setState({
      status: 'authenticated',
      accessToken: 'old-access',
      user: { id: 'person-x' } as never,
    });
    const token = jwtFor('person-x');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => okResponse(token)),
    );
    expect(await refreshAccessToken()).toBe(token);
    expect(useAuthStore.getState().status).toBe('authenticated');
  });
});

/** A token whose `exp` is this many seconds away. */
function jwt(secondsLeft: number) {
  const payload = btoa(
    JSON.stringify({ sub: 'u1', exp: Math.floor(Date.now() / 1000) + secondsLeft }),
  );
  return `h.${payload.replace(/=+$/, '')}.s`;
}

// A tab coming back from the background sends its requests together: one
// refresh serves them all, instead of each being refused and resent.
describe('currentAccessToken', () => {
  beforeEach(() => clearRefreshCooldown());
  afterEach(() => {
    vi.unstubAllGlobals();
    clearRefreshCooldown();
  });

  it('renews a token about to expire within the margin asked for', async () => {
    const fetchMock = vi.fn(async () => okResponse('fresh'));
    vi.stubGlobal('fetch', fetchMock);
    useAuthStore.setState({ status: 'authenticated', accessToken: jwt(20), user: null });
    expect(await currentAccessToken()).not.toBe('fresh');
    expect(await currentAccessToken(30)).toBe('fresh');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends a token it cannot read as it is: the server decides', async () => {
    const fetchMock = vi.fn(async () => okResponse('fresh'));
    vi.stubGlobal('fetch', fetchMock);
    useAuthStore.setState({ status: 'authenticated', accessToken: 'not-a-jwt', user: null });
    expect(await currentAccessToken()).toBe('not-a-jwt');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('gives a token still good as it is, without a request', async () => {
    const fetchMock = vi.fn(async () => okResponse());
    vi.stubGlobal('fetch', fetchMock);
    const good = jwt(600);
    useAuthStore.setState({ status: 'authenticated', accessToken: good, user: null });
    expect(await currentAccessToken()).toBe(good);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('renews an expired one first, once for all the requests waiting', async () => {
    const fetchMock = vi.fn(async () => okResponse('fresh'));
    vi.stubGlobal('fetch', fetchMock);
    useAuthStore.setState({ status: 'authenticated', accessToken: jwt(-60), user: null });
    const tokens = await Promise.all([
      currentAccessToken(),
      currentAccessToken(),
      currentAccessToken(),
    ]);
    expect(tokens).toEqual(['fresh', 'fresh', 'fresh']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sends the old one when the server does not answer: it decides', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    const old = jwt(-60);
    useAuthStore.setState({ status: 'authenticated', accessToken: old, user: null });
    expect(await currentAccessToken()).toBe(old);
  });
});
