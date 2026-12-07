import { useEffect, useId, useState } from 'react';
import { Link, Navigate } from 'react-router';
import { useAuthStore } from '@/stores/authStore';
import { useToastStore } from '@/stores/toastStore';
import { bootstrapSession } from '@/api/session';
import { DifferentAccountError, signInProblem, signInWithPassword } from '@/api/signIn';
import PageLoader from '@/components/ui/PageLoader';
import { extractErrorMessage } from '@/lib/apiErrors';

/**
 * Lets only signed-in people through.
 *
 * The access token is not persisted, so after a page load nobody is signed in yet: the boot
 * sequence first asks the server to exchange the refresh cookie for a session. Until the
 * server answers, the guard shows a loader rather than a login page that would vanish a
 * moment later. Once it has answered, the person is either signed in or sent to sign in. When
 * the server could not be reached at all (a restart, an update), the session may still be
 * valid, so the person is offered a retry rather than asked for their password.
 */
export default function AuthGuard({ children }: { children: React.ReactNode }) {
  const status = useAuthStore((s) => s.status);
  const unreachable = useAuthStore((s) => s.unreachable);
  const rateLimited = useAuthStore((s) => s.rateLimited);
  const lostUser = useAuthStore((s) => s.lostUser);

  useEffect(() => {
    void bootstrapSession();
  }, []);

  if (status === 'booting') return <PageLoader />;
  if (status === 'anonymous' && unreachable) {
    return (
      <div className="flex min-h-[60vh] w-full items-center justify-center px-4">
        <div className="page-section max-w-md px-6 py-5 text-center space-y-3">
          {rateLimited ? (
            <>
              <p className="text-sm font-semibold text-slate-900 dark:text-white">
                Too many requests.
              </p>
              <p className="text-sm text-slate-600 dark:text-slate-300">
                You are still signed in. Wait a minute, then try again.
              </p>
            </>
          ) : (
            <>
              <p className="text-sm font-semibold text-slate-900 dark:text-white">
                Annotate HQ cannot reach its server right now.
              </p>
              <p className="text-sm text-slate-600 dark:text-slate-300">
                You are still signed in. This usually passes within a minute (a restart, an update,
                or a moment of heavy use).
              </p>
            </>
          )}
          <div className="flex items-center justify-center gap-3">
            <button
              className="btn-primary text-sm"
              onClick={() => {
                useAuthStore.getState().retryBoot();
                void bootstrapSession();
              }}
            >
              Try again
            </button>
            <Link
              to="/login"
              className="text-sm text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
            >
              Sign in instead
            </Link>
          </div>
        </div>
      </div>
    );
  }
  if (status === 'anonymous' && !lostUser) return <Navigate to="/login" replace />;
  // The page is always rendered in the same place, so that hiding it behind
  // the panel below keeps it mounted, and its unsaved work with it.
  const kept = status === 'anonymous';
  return (
    <>
      <div
        className={kept ? 'invisible' : 'contents'}
        aria-hidden={kept || undefined}
        inert={kept || undefined}
      >
        {children}
      </div>
      {kept && lostUser && <SessionEndedPanel user={lostUser} />}
    </>
  );
}

/**
 * Shown when the session ended by itself while the page was open (signed out in another tab,
 * the password changed elsewhere, a refresh refused).
 *
 * The page stays mounted but hidden, so any unsaved work in it survives, and the same person
 * can sign in again here and continue. Someone else goes through the login page, which
 * discards the page (the editor asks first if it has unsaved work).
 */
function SessionEndedPanel({ user }: { user: { id: string; email: string; full_name: string } }) {
  const [password, setPassword] = useState('');
  // The email may have changed since this page signed in (in another tab, or by an admin),
  // so the same account can sign in with its new email.
  const [email, setEmail] = useState(user.email);
  const [editingEmail, setEditingEmail] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // Leaving discards the page, unsaved work included, so it asks for confirmation first: the
  // page's own unsaved-work guards are unmounted along with it.
  const [leaving, setLeaving] = useState(false);
  const fieldId = useId();

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const problem = signInProblem(email, password);
    if (problem) {
      setError(problem);
      return;
    }
    setError('');
    setBusy(true);
    try {
      // Only the same account may continue with this page and its content.
      await signInWithPassword(email, password, user.id);
    } catch (err) {
      if (err instanceof DifferentAccountError && err.signOutWarning)
        useToastStore.getState().add('warning', err.signOutWarning);
      setError(
        err instanceof DifferentAccountError
          ? `That is a different account. This page has ${user.full_name}'s work: to sign ` +
              'in as someone else, leave it first.'
          : extractErrorMessage(err, 'Invalid email or password'),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-100 dark:bg-gray-950 px-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby={`${fieldId}-title`}
    >
      <form
        onSubmit={(e) => void submit(e)}
        className="w-full max-w-sm space-y-4 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-gray-800 p-6 shadow-sm"
      >
        <div className="space-y-1">
          <h1
            id={`${fieldId}-title`}
            className="text-lg font-semibold text-slate-900 dark:text-white"
          >
            Your session has ended
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-300">
            Sign in again to continue. Anything not yet saved on this page is kept until you leave
            it.
          </p>
        </div>
        {editingEmail ? (
          <div className="field-stack">
            <label className="field-label" htmlFor={`${fieldId}-email`}>
              Email
            </label>
            <input
              id={`${fieldId}-email`}
              type="email"
              className="input"
              autoComplete="username"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
        ) : (
          <div className="field-stack">
            <span className="field-label">Email</span>
            <p className="text-sm text-slate-900 dark:text-white break-all">{user.email}</p>
            <button
              type="button"
              className="self-start text-xs text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
              onClick={() => setEditingEmail(true)}
            >
              Changed your email?
            </button>
          </div>
        )}
        <div className="field-stack">
          <label className="field-label" htmlFor={`${fieldId}-pw`}>
            Password
          </label>
          <input
            id={`${fieldId}-pw`}
            type="password"
            className="input"
            autoComplete="current-password"
            autoFocus
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </div>
        {error && (
          <p className="text-sm text-red-600 dark:text-red-400" role="alert">
            {error}
          </p>
        )}
        {leaving ? (
          <div className="space-y-3 rounded-md border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950 p-3">
            <p className="text-sm text-amber-900 dark:text-amber-100">
              Anything not saved on this page will be lost.
            </p>
            <div className="flex justify-end gap-3">
              <button
                type="button"
                className="text-sm text-slate-600 dark:text-slate-300 hover:text-slate-800 dark:hover:text-slate-100"
                onClick={() => setLeaving(false)}
              >
                Back
              </button>
              <button
                type="button"
                className="btn-secondary text-sm"
                onClick={() => useAuthStore.getState().abandonLostSession()}
              >
                Leave this page
              </button>
            </div>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-3">
            <button
              type="button"
              className="text-sm text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
              onClick={() => setLeaving(true)}
            >
              Sign in as someone else
            </button>
            <button
              type="submit"
              className="btn-primary text-sm"
              disabled={busy || !password || !email.trim()}
            >
              {busy ? 'Signing in…' : 'Sign in'}
            </button>
          </div>
        )}
      </form>
    </div>
  );
}
