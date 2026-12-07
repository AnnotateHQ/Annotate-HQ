import { create } from 'zustand';
import type { User } from '@/types';
import { localStore } from '@/lib/safeStorage';
import { SESSION_HINT_NAME } from '@/lib/sessionHint';

/**
 * Whether the app knows yet if there is a session.
 *
 * The access token lives only in memory, so every page load starts without
 * one. `booting` means the boot sequence (api/session.ts) has not yet asked
 * the server to turn the refresh cookie back into a session; the route guards
 * show a loader until it settles into one of the other two.
 */
type SessionStatus = 'booting' | 'authenticated' | 'anonymous';

interface AuthState {
  status: SessionStatus;
  /** The boot sequence ended anonymous because the server could not answer
   *  (a restart, an update), not because it refused the session. The route
   *  guard then offers to try again instead of asking for the password. */
  unreachable: boolean;
  /** Set together with `unreachable` when the server did answer, but with 429
   *  (too many requests in the last minute). The message then reports the rate
   *  limit instead of a server that is down. */
  rateLimited: boolean;
  accessToken: string | null;
  user: User | null;
  /**
   * The user who was signed in when the session ended without a sign-out in
   * this tab (signed out in another tab, password changed elsewhere, a refresh
   * refused). The page stays where it is, hidden behind a "sign in again" panel
   * for that user (AuthGuard), so unsaved work in it survives. Redirecting to
   * /login would unmount the editor and lose that work without warning.
   */
  lostUser: Pick<User, 'id' | 'email' | 'full_name'> | null;
  /** The session ended by signing out in this tab. The login page that
   *  follows then does not lead back to the page that was open, because the
   *  next person to sign in on that computer is often someone else. */
  signedOut: boolean;
  /** Abandons the page kept for `lostUser` (to sign in as someone else). */
  abandonLostSession: () => void;
  /** Stores a rotated access token during the session. */
  setAccessToken: (token: string) => void;
  setUser: (user: User) => void;
  /** Starts a session, after a sign-in or when the boot sequence resumes one. */
  signIn: (token: string, user: User) => void;
  /**
   * Ends the session locally, without telling the server.
   *
   * Used when the server has already refused (a rejected refresh): asking it
   * to revoke a token it just refused would be a wasted request.
   *
   * `keepHint` is for cases where nothing was refused: the boot sequence could
   * not reach the server, or got a response that tells nothing about the
   * session (a rate limit, a server error), or a refresh returned another
   * user's token. The cookie may still be valid, so the next page load should
   * try it again instead of asking for a password, and the other tabs stay
   * signed in.
   */
  endSession: (options?: {
    keepHint?: boolean;
    unreachable?: boolean;
    rateLimited?: boolean;
    signedOut?: boolean;
  }) => void;
  /** Retries the boot sequence after the server could not answer (see `unreachable`). */
  retryBoot: () => void;
  /** Signs the user out: revokes the session on the server and ends it here. Resolves to the
   *  server's warning when it could not end the session, else null. */
  logout: () => Promise<string | null>;
}

/** The current access token, for code outside React. Requests should use
 *  currentAccessToken() (api/refreshAuth.ts), which renews it first if needed. */
export function getAccessToken(): string | null {
  return useAuthStore.getState().accessToken;
}

/**
 * Nothing that grants access is ever persisted. The refresh token is an
 * HttpOnly cookie that the server sets and the browser attaches by itself; the
 * access token is kept here, in memory, and is gone when the page unloads. A
 * reload therefore starts with no access token and asks /auth/refresh for one.
 *
 * What is persisted is a single flag saying a session is worth resuming. The
 * cookie is invisible to scripts, so without the flag the app would have to
 * ask the server on every visit, including a new visitor's first one, and show
 * a loader before the login page. The flag contains no secret: a wrong value
 * costs one request or one sign-in, nothing more.
 */
/** The key earlier versions used for the hint (lib/sessionHint.ts has the current one). It is
 *  still read, so that a session started before an upgrade resumes after it. */
export const LEGACY_SESSION_HINT_KEY = 'annotatehq-session';

export function rememberSession(): void {
  localStore.set(SESSION_HINT_NAME, '1');
}

export function forgetSession(): void {
  localStore.remove(SESSION_HINT_NAME, LEGACY_SESSION_HINT_KEY);
}

/**
 * When a tab last signed in. It is written at each sign-in so that the other
 * tabs are notified (the browser sends a storage event to every OTHER tab). A
 * tab showing "Your session has ended" for the same user then tries the shared
 * cookie instead of asking for the password a second time. The session hint
 * above cannot do this: it is often '1' already, and writing the same value
 * again sends no event. Only a time is written, nothing about who signed in.
 */
export const SIGNED_IN_KEY = localStore.key('signedIn');

function announceSignIn(): void {
  localStore.set('signedIn', String(Date.now()));
}

export function hasRememberedSession(): boolean {
  // If storage cannot be read, ask the server rather than assume nobody is
  // signed in: the cookie may well be there, and one refused request is the
  // cheaper mistake.
  if (!localStore.available()) return true;
  if (localStore.get(SESSION_HINT_NAME, LEGACY_SESSION_HINT_KEY) === '1') return true;
  // The same where storage refuses writes (full, or a private window): the
  // hint could not be kept at sign-in, so its absence says nothing.
  return !localStore.writable();
}

export const useAuthStore = create<AuthState>()((set, get) => ({
  status: 'booting',
  unreachable: false,
  rateLimited: false,
  accessToken: null,
  user: null,
  lostUser: null,
  signedOut: false,
  setAccessToken: (token) => set({ accessToken: token }),
  setUser: (user) => set({ user }),
  signIn: (token, user) => {
    rememberSession();
    announceSignIn();
    set({
      accessToken: token,
      user,
      status: 'authenticated',
      unreachable: false,
      rateLimited: false,
      lostUser: null,
      signedOut: false,
    });
  },
  abandonLostSession: () => {
    if (get().lostUser === null) return;
    set({ lostUser: null });
  },
  retryBoot: () => {
    if (get().status === 'anonymous')
      set({ status: 'booting', unreachable: false, rateLimited: false });
  },
  endSession: (options) => {
    // Only the first call has an effect. A second call on a session that is
    // already over would otherwise remove the session hint that the first call
    // deliberately kept, and so sign out every other tab (see refreshAuth.ts).
    if (get().status === 'anonymous') return;
    if (!options?.keepHint) forgetSession();
    // The session ended while a user was signed in, and not by a sign-out here
    // or because the server could not be reached: keep the page for that user.
    const previous = get().user;
    const lostUser =
      get().status === 'authenticated' && previous && !options?.signedOut && !options?.unreachable
        ? { id: previous.id, email: previous.email, full_name: previous.full_name }
        : null;
    set({
      accessToken: null,
      user: null,
      status: 'anonymous',
      unreachable: !!options?.unreachable,
      rateLimited: !!options?.unreachable && !!options?.rateLimited,
      lostUser,
      signedOut: !!options?.signedOut,
    });
  },
  logout: () => {
    // Best effort: the server revokes the refresh token and clears the cookie.
    // A script cannot remove an HttpOnly cookie, so the server's response is the
    // only way to remove it. Local state is cleared regardless, and a token left
    // behind because the server was unreachable still expires on its own.
    // api/auth is imported lazily because it imports this store (through the
    // API client).
    const ended = import('@/api/auth').then((m) => m.logout()).catch(() => null);
    get().endSession({ signedOut: true });
    return ended;
  },
}));

/**
 * Whether the page should act on key presses now.
 *
 * Not while the session is down: the page is then kept, hidden, behind the
 * "Your session has ended" panel (AuthGuard), and the editor's window-wide
 * shortcuts must not undo an unsaved box, play the video or step frames while
 * the user is signing in again.
 */
export function pageTakesKeys(): boolean {
  return useAuthStore.getState().status === 'authenticated';
}
