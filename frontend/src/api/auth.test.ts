import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockLock, mockPost } = vi.hoisted(() => ({
  mockLock: vi.fn(<T>(run: () => Promise<T>) => run()),
  mockPost: vi.fn(),
}));
vi.mock('./refreshAuth', () => ({ withCrossTabLock: mockLock }));
vi.mock('./client', () => ({ default: { post: mockPost, get: vi.fn() } }));

import { logout } from './auth';

describe('logout', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    mockLock.mockClear();
    mockPost.mockClear();
    fetchMock.mockReset().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('goes through the cross-tab refresh lock, so no refresh can re-set the cookie after it', async () => {
    await logout();
    expect(mockLock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/auth/logout',
      expect.objectContaining({ method: 'POST', credentials: 'same-origin' }),
    );
  });

  it('does not use the API client, whose refresh-on-401 would wait on the same lock', async () => {
    await logout();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('never throws: signing out locally always proceeds', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    await expect(logout()).resolves.toBeNull();
  });

  it("gives the caller the server's warning when it could not end the session", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ detail: 'Signed out here only.' }), { status: 503 }),
    );
    await expect(logout()).resolves.toBe('Signed out here only.');
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    await expect(logout()).resolves.toBeNull();
  });
});
