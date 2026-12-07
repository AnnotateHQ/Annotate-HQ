import api from './client';
import { withCrossTabLock } from './refreshAuth';
import { API_BASE_URL } from './base';
import type { TokenResponse, User } from '@/types';

export async function fetchAuthStatus(): Promise<{ registration_open: boolean }> {
  // The request-side no-cache makes the browser revalidate any copy it cached
  // of this response, so a stale registration flag is never shown. The server
  // also marks the response no-store, so later responses are not cached.
  const res = await api.get<{ registration_open: boolean }>('/auth/status', {
    headers: { 'Cache-Control': 'no-cache' },
  });
  return res.data;
}

export async function login(email: string, password: string): Promise<TokenResponse> {
  const res = await api.post<TokenResponse>('/auth/login', { email, password });
  return res.data;
}

export async function register(email: string, password: string, full_name: string): Promise<User> {
  const res = await api.post<User>('/auth/register', { email, password, full_name });
  return res.data;
}

export async function fetchMe(): Promise<User> {
  const res = await api.get<User>('/auth/me');
  return res.data;
}

/** Fetches the account a token belongs to, before the token is used (for the
 *  session panel). */
export async function fetchMeWith(accessToken: string): Promise<User> {
  const res = await api.get<User>('/auth/me', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  return res.data;
}

export async function updateMe(body: {
  full_name?: string;
  email?: string;
  /** Required by the server when the email changes. */
  current_password?: string;
}): Promise<User> {
  const res = await api.patch<User>('/auth/me', body);
  return res.data;
}

export async function changePassword(
  current_password: string,
  new_password: string,
): Promise<void> {
  await api.post('/auth/me/password', { current_password, new_password });
}

/**
 * Ends the session on the server. Resolves to the server's explanation when it
 * could not end the session, for the caller to show as a warning, else null.
 */
export async function logout(): Promise<string | null> {
  // The refresh token is an HttpOnly cookie: the browser attaches it, and the
  // response clears it. Best effort: if the call fails (offline, 5xx), local
  // state is cleared anyway, because the user must never be blocked from
  // logging out.
  //
  // The request runs under the same cross-tab lock as a refresh. Otherwise a
  // refresh in another tab could rotate the cookie after this request revoked
  // the old one, and its response would set a fresh, valid cookie again: the
  // next page load would resume the session that was just ended. It uses plain
  // fetch, not the API client: the route needs no access token, and the
  // client's refresh-on-401 would request this same lock from inside it and
  // wait forever.
  try {
    const res = await withCrossTabLock(() =>
      fetch(`${API_BASE_URL}/auth/logout`, {
        method: 'POST',
        credentials: 'same-origin',
        signal: AbortSignal.timeout(15_000),
      }),
    );
    // Signed out here, but the server could not end the session (its store was
    // briefly down), so a copy of the sign-in cookie would still work. The
    // response's detail explains this and what to do.
    if (res.status === 503) {
      const body = (await res.json().catch(() => null)) as { detail?: unknown } | null;
      if (typeof body?.detail === 'string') return body.detail;
    }
  } catch {
    /* swallow: local logout always proceeds */
  }
  return null;
}
