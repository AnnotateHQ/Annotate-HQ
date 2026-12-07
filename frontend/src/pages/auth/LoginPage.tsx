import { useEffect, useId, useState } from 'react';
import AnnotateHQWordmark from '@/components/AnnotateHQWordmark';
import { Link, Navigate, useSearchParams } from 'react-router';
import AnnotateHQLogo from '@/components/AnnotateHQLogo';
import PageLoader from '@/components/ui/PageLoader';
import { fetchAuthStatus } from '@/api/auth';
import { bootstrapSession } from '@/api/session';
import { signInProblem, signInWithPassword } from '@/api/signIn';
import { useAuthStore } from '@/stores/authStore';
import { safeNextPath } from '@/lib/loginRedirect';
import { useDocumentTitle } from '@/hooks/useDocumentTitle';
import { extractErrorMessage } from '@/lib/apiErrors';

export default function LoginPage() {
  // The page to return to after signing in, set by RequireSession when it
  // sent the person here.
  const [params] = useSearchParams();
  const next = params.get('next');
  const target = safeNextPath(next);
  const status = useAuthStore((s) => s.status);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const id = useId();
  const [loading, setLoading] = useState(false);
  const [registrationOpen, setRegistrationOpen] = useState(false);

  useDocumentTitle('Sign in');

  useEffect(() => {
    fetchAuthStatus()
      .then((s) => setRegistrationOpen(s.registration_open))
      .catch(() => {});
  }, []);

  // A person who is already signed in (arriving from a bookmark, or with Back
  // after signing in) is sent on instead of being shown the form. The page has
  // to ask the server, since it cannot tell by itself whether a session exists
  // (see AuthGuard).
  useEffect(() => {
    void bootstrapSession();
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const problem = signInProblem(email, password);
    if (problem) {
      setError(problem);
      return;
    }
    setError('');
    setLoading(true);
    try {
      // On success the auth status changes, and the Navigate below takes the
      // person to the page they asked for.
      await signInWithPassword(email, password);
    } catch (err) {
      setError(extractErrorMessage(err, 'Invalid email or password'));
    } finally {
      setLoading(false);
    }
  }

  if (status === 'authenticated') return <Navigate to={target} replace />;
  if (status === 'booting') return <PageLoader />;

  return (
    <div
      className="flex min-h-screen items-center justify-center px-4"
      style={{ background: 'linear-gradient(135deg, #f7f5f0 0%, #e7e2d6 50%, #cabd9f 100%)' }}
    >
      <div className="w-full max-w-sm">
        <div className="flex items-center gap-2.5 mb-8">
          <AnnotateHQLogo size={36} />
          <span className="text-lg font-bold tracking-tight text-slate-900">
            <AnnotateHQWordmark />
          </span>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white shadow-sm">
          <div className="px-6 pt-6 pb-0">
            <h1 className="text-lg font-semibold text-slate-900">Sign in</h1>
            <p className="text-sm text-slate-500 mt-0.5">Annotation Platform</p>
          </div>

          <div className="px-6 py-5">
            {error && (
              <div
                role="alert"
                className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
              >
                {error}
              </div>
            )}

            <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
              <div className="space-y-1">
                <label
                  htmlFor={`${id}-email`}
                  className="block text-[0.625rem] font-semibold uppercase tracking-[0.14em] text-slate-500"
                >
                  Email
                </label>
                <input
                  id={`${id}-email`}
                  type="email"
                  autoComplete="username"
                  className="input"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@example.org"
                  required
                  autoFocus
                />
              </div>
              <div className="space-y-1">
                <label
                  htmlFor={`${id}-password`}
                  className="block text-[0.625rem] font-semibold uppercase tracking-[0.14em] text-slate-500"
                >
                  Password
                </label>
                <input
                  id={`${id}-password`}
                  type="password"
                  autoComplete="current-password"
                  className="input"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                />
              </div>
              <button type="submit" className="btn-primary w-full" disabled={loading}>
                {loading ? 'Signing in…' : 'Sign in'}
              </button>
            </form>
          </div>
        </div>

        {registrationOpen && (
          <p className="mt-5 text-center text-sm text-slate-500">
            No account?{' '}
            <Link
              to={next ? `/register?next=${encodeURIComponent(next)}` : '/register'}
              className="text-brand-600 hover:text-brand-700 font-medium"
            >
              Register
            </Link>
          </p>
        )}

        <p className="mt-6 text-center text-xs text-slate-500">
          Version {__APP_VERSION__} - Research
        </p>
      </div>
    </div>
  );
}
