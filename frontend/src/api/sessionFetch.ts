import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import { currentAccessToken, refreshAccessToken } from './refreshAuth';

/** The message shown when a request's token was refused and renewing it got
 *  no answer (the server is unreachable, busy or restarting). */
export const RENEWAL_UNANSWERED =
  'Your session could not be renewed just now (no answer, or the server is busy). Try again in a moment.';

/**
 * Renews the token after a request sent with the session's access token was
 * refused (401) because the token expired or was revoked. It renews once, with
 * the shared refresh, and returns the token to resend the request with, or
 * null when there is none. A refused refresh ends the session. A refresh that
 * got no answer keeps the session, so that a network blip does not sign anyone
 * out, and shows a toast instead.
 */
export async function renewAfterRefusal(): Promise<string | null> {
  try {
    const token = await refreshAccessToken();
    if (!token) useAuthStore.getState().endSession();
    return token;
  } catch {
    useToastStore.getState().add('error', RENEWAL_UNANSWERED, { aboutSession: true });
    return null;
  }
}

/** The Authorization header for a token, or no header without one. */
export function bearer(token: string | null): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/**
 * Sends a request made with fetch the way the API client sends its own: with
 * the session's access token, renewed first when it is about to expire, and,
 * when that token is refused, once more with a renewed one. `send` is called
 * for each attempt with the token to put on it.
 */
export async function sendWithSession(
  send: (token: string | null) => Promise<Response>,
): Promise<Response> {
  const token = await currentAccessToken();
  const res = await send(token);
  // A 401 on a request without a token is a real answer, not an expired token.
  if (res.status !== 401 || !token) return res;
  const fresh = await renewAfterRefusal();
  return fresh ? send(fresh) : res;
}
