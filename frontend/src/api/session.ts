import { fetchMe, fetchMeWith } from './auth';
import { clearRefreshCooldown, refreshAccessToken } from './refreshAuth';
import { hasRememberedSession, useAuthStore } from '@/stores/authStore';
import type { User } from '@/types';
import { queryClient } from '@/queryClient';
import { httpStatus } from '@/lib/apiErrors';

/**
 * The session's lifecycle, from the browser's side.
 *
 * The server issues two credentials. The access token comes back in the
 * login and refresh responses and is kept in memory (stores/authStore.ts),
 * where it is lost when the page unloads. The refresh token never reaches this
 * code: the server sets it as an HttpOnly cookie, the browser attaches it to
 * /api/auth/* by itself, and no script can read it. This module exchanges the
 * refresh cookie for an access token at the two moments that matter: right
 * after a sign-in, and on every page load.
 */

/**
 * Turns a newly issued access token into a signed-in session. The token goes
 * into the store first, so that the request for the user's own record sends it.
 */
export async function establishSession(accessToken: string): Promise<User> {
  const previous = useAuthStore.getState().user?.id;
  useAuthStore.getState().setAccessToken(accessToken);
  // A rejected refresh opens a short cooldown in which refreshing returns null
  // from memory without asking the server. A sign-in makes that cooldown
  // outdated, and if it stayed set, a single 401 just after sign-in would end
  // the new session at once.
  clearRefreshCooldown();
  const user = await fetchMe();
  if (previous && previous !== user.id) {
    // Someone else signed in over a live session (the login page does not
    // sign the previous user out). Nothing cached for the previous user may be
    // shown to the new one: organizations, assignments, annotations.
    await queryClient.cancelQueries().catch(() => {});
    queryClient.clear();
  }
  useAuthStore.getState().signIn(accessToken, user);
  return user;
}

/**
 * Called when another tab has just signed in while this one shows "Your
 * session has ended" (AuthGuard). The sign-in cookie is shared by every tab,
 * so this tab can often continue without asking for the password a second
 * time: one silent refresh, and the session resumes if, and only if, the token
 * is for the same user the panel is for. Another user's token is not used (the
 * refresh itself refuses it, see refreshAuth.ts), and the panel stays.
 */
export async function resumeLostSession(): Promise<void> {
  const lost = useAuthStore.getState().lostUser;
  if (!lost || useAuthStore.getState().status !== 'anonymous') return;
  // A refusal shortly before (perhaps the one that ended this session) would
  // otherwise return "no" from memory, but the other tab's sign-in is new.
  clearRefreshCooldown();
  let token: string | null = null;
  try {
    token = await refreshAccessToken();
    if (!token) return;
    const me = await fetchMeWith(token);
    const now = useAuthStore.getState();
    // The user may have left the page in the meantime, or signed in on it.
    if (me.id !== lost.id || now.status !== 'anonymous' || now.lostUser?.id !== lost.id) {
      if (now.status === 'anonymous') useAuthStore.setState({ accessToken: null });
      return;
    }
    useAuthStore.getState().signIn(token, me);
  } catch {
    // No answer: the panel stays, and signing in on it still works.
    if (token && useAuthStore.getState().status === 'anonymous') {
      useAuthStore.setState({ accessToken: null });
    }
  }
}

/** Pauses between boot-time refresh attempts when the server cannot answer. */
const BOOT_RETRY_DELAYS_MS = [1_000, 2_000];

let booting: Promise<void> | null = null;

/**
 * Resumes the session on page load.
 *
 * A reload starts with no access token. The refresh cookie survives it, and
 * one call to /auth/refresh turns it back into a working session. Nothing here
 * can see the cookie, so the local hint (stores/authStore.ts) decides whether
 * asking is worth a request: a new visitor goes straight to the login page.
 *
 * Three outcomes. A token and a user: authenticated. The server refusing the
 * cookie: anonymous, and the hint is dropped, since asking again cannot help.
 * The server unable to answer (a network error, a restarting backend): a
 * couple of short retries, then anonymous for now with the hint KEPT. Nothing
 * was refused, the cookie may still be valid, and the next page load should
 * ask again instead of asking for a password.
 *
 * Shared across concurrent callers, so a guard that mounts twice still boots
 * once.
 */
export function bootstrapSession(): Promise<void> {
  if (!booting) {
    booting = boot().finally(() => {
      booting = null;
    });
  }
  return booting;
}

async function boot(): Promise<void> {
  const store = useAuthStore.getState();
  if (store.status !== 'booting') return;
  if (!hasRememberedSession()) {
    store.endSession();
    return;
  }

  let token: string | null = null;
  for (let attempt = 0; ; attempt++) {
    try {
      token = await refreshAccessToken();
      break;
    } catch (err) {
      // Too many requests: the server is up but refusing for a minute. Asking
      // again at once would only use up more of that minute's allowance.
      if ((err as { status?: unknown } | null)?.status === 429) {
        store.endSession({ keepHint: true, unreachable: true, rateLimited: true });
        return;
      }
      if (attempt >= BOOT_RETRY_DELAYS_MS.length) {
        store.endSession({ keepHint: true, unreachable: true });
        return;
      }
      await sleep(BOOT_RETRY_DELAYS_MS[attempt]!);
    }
  }
  if (!token) {
    store.endSession();
    return;
  }

  try {
    const user = await fetchMe();
    // Signed out in another tab while this one was booting. A tab still booting
    // ignores the storage event that ends other tabs' sessions, and signing in
    // here would restore the session hint and resume a session the user has
    // just ended.
    if (!hasRememberedSession()) {
      store.endSession();
      return;
    }
    store.signIn(token, user);
  } catch (err) {
    // Only a refusal ends the remembered session. Anything else (the per-user
    // rate limit, which every tab shares; a 5xx; a dropped connection) tells
    // nothing about the session, and removing the hint here would sign out
    // every other open tab, losing unsaved editor work.
    const status = httpStatus(err);
    store.endSession(
      status === 401 || status === 403
        ? undefined
        : { keepHint: true, unreachable: true, rateLimited: status === 429 },
    );
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
