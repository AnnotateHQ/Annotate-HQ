/**
 * Side effects of session changes, kept in one place: the query cache, the
 * toasts, the uploads, and the site's other open tabs. The auth store only
 * keeps the session state; installSessionEffects(), called once at start-up in
 * main.tsx, subscribes to it and reacts.
 */
import { focusManager } from '@tanstack/react-query';
import { resumeLostSession } from '@/api/session';
import { queryClient } from '@/queryClient';
import { SESSION_HINT_KEY } from '@/lib/sessionHint';
import {
  hasRememberedSession,
  LEGACY_SESSION_HINT_KEY,
  SIGNED_IN_KEY,
  useAuthStore,
} from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import { useUploadStore } from '@/stores/uploadStore';

type AuthState = ReturnType<typeof useAuthStore.getState>;

/** Clears everything cached for the user who was signed in. In-flight
 *  requests are cancelled first, so that a late response cannot refill the
 *  cache while the login page shows. */
function dropCachedData(): void {
  void queryClient
    .cancelQueries()
    .catch(() => {})
    .then(() => queryClient.clear());
}

/** Whether the page is kept, hidden behind the "Your session has ended" panel. */
function pageKept(state: AuthState): boolean {
  return state.status === 'anonymous' && state.lostUser !== null;
}

/**
 * While the page is kept behind the sign-in panel, the cache acts as if the
 * window were in the background: no periodic refetch and no refetch on focus,
 * since every request would be refused until someone signs in. Once the page
 * is signed in again or abandoned, focus is read from the browser again.
 */
function pauseRefetchesWhileKept(state: AuthState, previous: AuthState): void {
  const kept = pageKept(state);
  if (kept !== pageKept(previous)) focusManager.setFocused(kept ? false : undefined);
}

function onSessionChange(state: AuthState, previous: AuthState): void {
  applySessionChange(state, previous);
  // After the rest, so that the refetch on focus joins the requests the
  // resumed session has already started.
  pauseRefetchesWhileKept(state, previous);
}

function applySessionChange(state: AuthState, previous: AuthState): void {
  const resumed = previous.status !== 'authenticated' && state.status === 'authenticated';

  if (previous.status !== 'anonymous' && state.status === 'anonymous') {
    if (state.lostUser) {
      // The session ended but the page stays (hidden behind the sign-in panel)
      // and keeps what it shows; only the requests in flight are stopped.
      void queryClient.cancelQueries().catch(() => {});
    } else {
      dropCachedData();
    }
  }

  if (previous.status === 'authenticated' && state.status !== 'authenticated') {
    // Stop the uploads this session started, and those waiting for their turn:
    // they must not continue under the next user to sign in. When the page is kept for the same user, the names
    // of the interrupted uploads are remembered, so that the user can be told
    // after signing back in.
    const { sending, queued } = useUploadStore.getState();
    const cut = state.lostUser
      ? Object.fromEntries(
          [...Object.entries(sending), ...Object.entries(queued)].map(([id, u]) => [
            id,
            u.fileName,
          ]),
        )
      : {};
    useUploadStore.getState().stopAll();
    useUploadStore.setState({ interrupted: cut });
    return;
  }

  if (resumed) {
    // Error toasts from the session that ended do not apply to this one.
    useToastStore.setState((s) => ({ toasts: s.toasts.filter((t) => !t.fromEndedSession) }));
    if (previous.lostUser !== null) {
      // Signed back in on the page that was kept: refetch everything it shows
      // (the requests made while signed out failed), and tell the user which
      // uploads were interrupted.
      void queryClient.invalidateQueries();
      tellInterruptedUploads();
    }
    return;
  }

  // The kept page was abandoned to sign in as someone else: clear its cached
  // data and the list of interrupted uploads, which belong to the previous user.
  if (previous.lostUser !== null && state.lostUser === null) {
    dropCachedData();
    useUploadStore.setState({ interrupted: {} });
  }
}

function tellInterruptedUploads(): void {
  const names = Object.values(useUploadStore.getState().interrupted);
  const toast = useToastStore.getState().add;
  if (names.length === 1) {
    toast(
      'warning',
      `Your upload of ${names[0]} was interrupted when your session ended, and nothing of ` +
        "it was kept. Start it again from the dataset's page.",
    );
  } else if (names.length > 1) {
    toast(
      'warning',
      `Your uploads of ${names.join(', ')} were interrupted when your session ended, and ` +
        "nothing of them was kept. Start them again from their datasets' pages.",
    );
  }
}

/**
 * Reacts to another tab changing local storage.
 *
 * Signing out in one tab signs out the others: each tab keeps its own access
 * token in memory and would otherwise keep working, showing the previous user's
 * data, until the token expired. The session hint is the one value every tab
 * can see, and the browser sends the storage event to the OTHER tabs when it is
 * removed (never to the tab that removed it, so this cannot loop). When another
 * tab signs in while this tab shows the "Your session has ended" panel, this tab
 * tries to resume the session as the same user.
 */
function onStorage(event: StorageEvent): void {
  const hintRemoved =
    ((event.key === SESSION_HINT_KEY || event.key === LEGACY_SESSION_HINT_KEY) &&
      event.newValue === null) ||
    // localStorage.clear() reports a null key.
    (event.key === null && !hasRememberedSession());
  if (hintRemoved && useAuthStore.getState().status === 'authenticated') {
    useAuthStore.getState().endSession();
  }
  const { status, lostUser } = useAuthStore.getState();
  if (event.key === SIGNED_IN_KEY && event.newValue && status === 'anonymous' && lostUser) {
    void resumeLostSession();
  }
}

let installed = false;

/** Starts reacting to session changes. Only the first call has an effect. */
export function installSessionEffects(): void {
  if (installed) return;
  installed = true;
  useAuthStore.subscribe(onSessionChange);
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
}
