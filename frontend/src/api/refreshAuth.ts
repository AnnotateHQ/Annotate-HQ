import { useAuthStore } from '@/stores/authStore';
import { tokenSecondsLeft, tokenSubject } from '@/lib/jwt';
import { API_BASE_URL } from './base';
import { readReply } from '@/lib/json';

/** The refresh in flight, shared by every caller in this tab. */
let inFlight: Promise<string | null> | null = null;

/**
 * When a refresh was last REJECTED. A rejection means the session is dead, and
 * asking again at once cannot revive it, while callers that retry in a loop
 * (the propagation status poll, about once a second) would each use up an
 * allowance of the login rate limit and lock out everyone behind that address.
 * Within the cooldown the result is null, returned without a request.
 */
let rejectedAt = 0;
const REJECTED_COOLDOWN_MS = 10_000;

/** Lets a new sign-in refresh again immediately. */
export function clearRefreshCooldown(): void {
  rejectedAt = 0;
}

/**
 * The access token to send now. It is renewed first when it expires within
 * `marginSeconds`, so that requests sent together by a tab coming back from
 * the background share one refresh instead of each being refused and resent.
 * When the refresh gets no answer, the old token is sent and the server decides.
 */
export async function currentAccessToken(marginSeconds = 10): Promise<string | null> {
  const token = useAuthStore.getState().accessToken;
  if (!token) return null;
  const left = tokenSecondsLeft(token);
  if (left === null || left >= marginSeconds) return token;
  try {
    return (await refreshAccessToken()) ?? token;
  } catch {
    return token;
  }
}

/**
 * The lock that serializes refreshes ACROSS TABS. The in-flight promise above
 * only covers one tab. The cookie is shared by every tab of the site, and two
 * tabs refreshing at the same instant present the same single-use token, so
 * the second request to arrive is refused and ends its session. The lock makes
 * the second tab wait, then refresh with the rotated cookie the first one left
 * behind. In browsers without the Web Locks API, refreshes are not serialized.
 */
const CROSS_TAB_LOCK = 'annotatehq-refresh';
const REQUEST_TIMEOUT_MS = 15_000;

export function withCrossTabLock<T>(run: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  return locks ? locks.request(CROSS_TAB_LOCK, run) : run();
}

/**
 * The single access-token refresh for the whole app.
 *
 * Every request goes through this, sharing one in-flight request.
 * `/auth/refresh` rotates (single-use) refresh tokens, so two concurrent
 * refreshes would revoke each other's token and end the session.
 *
 * The refresh token itself is an HttpOnly cookie: the browser attaches it to
 * the request and this code never sees it. The request has no body.
 *
 * Resolves to the new access token, or `null` when the refresh is *rejected*
 * (401: no cookie, or a revoked or expired one; 403: the server's same-site
 * guard refused the request). The session is dead and the caller should end
 * it. It *rejects* (throws) when the server cannot answer properly: a network
 * error, a 5xx, a rate limit. Those tell nothing about the session, so a
 * temporary failure must not sign the user out.
 */
export function refreshAccessToken(): Promise<string | null> {
  if (inFlight) return inFlight;
  if (rejectedAt && Date.now() - rejectedAt < REJECTED_COOLDOWN_MS) {
    return Promise.resolve(null);
  }

  inFlight = withCrossTabLock(() =>
    // The timeout matters more than usual: a request that never returns would
    // keep the cross-tab lock and stall every other tab's refresh.
    fetch(`${API_BASE_URL}/auth/refresh`, {
      method: 'POST',
      credentials: 'same-origin',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }),
  )
    .then(async (r) => {
      if (r.status === 401 || r.status === 403) {
        // Rejected: the caller ends the session. Remember the rejection, so
        // that a retrying caller does not ask again every second.
        rejectedAt = Date.now();
        return null;
      }
      if (!r.ok) {
        // Attach the status, so that a rate limit (429) can be told apart from
        // a server that is down (api/session.ts).
        throw Object.assign(new Error(`Session refresh failed (HTTP ${r.status})`), {
          status: r.status,
        });
      }
      const { access_token } = await readReply<{ access_token: string }>(r, {
        access_token: 'string',
      });
      // The refresh cookie is shared by every tab, and signing in on /login
      // replaces it without signing anyone out. A tab still showing the
      // previous user would then refresh into the NEW user's token and keep
      // working as that user: its next save would replace that user's
      // annotations with the ones on screen. So a token for someone else ends
      // this tab's session instead. Only this tab's: the session hint stays,
      // because the user who just signed in is still signed in elsewhere.
      // The same applies to a tab showing "Your session has ended" for a user
      // (lostUser): it can continue only as that user.
      const state = useAuthStore.getState();
      const current = state.user?.id ?? state.lostUser?.id;
      const owner = tokenSubject(access_token);
      if (current && owner && owner !== current) {
        rejectedAt = Date.now();
        useAuthStore.getState().endSession({ keepHint: true });
        return null;
      }
      useAuthStore.getState().setAccessToken(access_token);
      rejectedAt = 0;
      return access_token;
    })
    // No .catch: a network error rejects so callers can keep the session.
    .finally(() => {
      inFlight = null;
    });

  return inFlight;
}
