import { useEffect, useId, useState } from 'react';
import AnnotateHQWordmark from '@/components/AnnotateHQWordmark';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router';
import AnnotateHQLogo from '@/components/AnnotateHQLogo';
import PageLoader from '@/components/ui/PageLoader';
import { register, fetchAuthStatus } from '@/api/auth';
import { bootstrapSession } from '@/api/session';
import { signInProblem, signInWithPassword } from '@/api/signIn';
import { useAuthStore } from '@/stores/authStore';
import { safeNextPath } from '@/lib/loginRedirect';
import { useDocumentTitle } from '@/hooks/useDocumentTitle';
import { isBlankName } from '@/lib/names';
import { MAX_LENGTH } from '@/lib/fieldChecks';
import { extractErrorMessage } from '@/lib/apiErrors';

export default function RegisterPage() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const next = params.get('next');
  const target = safeNextPath(next);
  const status = useAuthStore((s) => s.status);
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  useDocumentTitle('Create your account');

  // A person who is already signed in is sent on instead of being shown the
  // form.
  useEffect(() => {
    void bootstrapSession();
  }, []);

  // With registration closed, the login page keeps the page that was asked for.
  useEffect(() => {
    fetchAuthStatus()
      .then((s) => {
        if (!s.registration_open)
          void navigate(next ? `/login?next=${encodeURIComponent(next)}` : '/login', {
            replace: true,
          });
      })
      .catch(() => {});
  }, [navigate, next]);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const id = useId();

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    // `required` lets a name of spaces (or of invisible characters) through.
    if (isBlankName(fullName)) {
      setError('Enter your full name.');
      return;
    }
    // The browser accepts "a@b", which the server would refuse with its raw
    // validation message, so the address is checked here first.
    const problem = signInProblem(email, password);
    if (problem) {
      setError(problem);
      return;
    }
    setError('');
    setLoading(true);
    try {
      await register(email.trim(), password, fullName.trim());
    } catch (err: unknown) {
      setError(extractErrorMessage(err, 'Registration failed'));
      setLoading(false);
      return;
    }
    try {
      // Once signed in, the Navigate below takes the person on.
      await signInWithPassword(email, password);
    } catch {
      setError('Account created. Sign in to continue.');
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
            <h1 className="text-lg font-semibold text-slate-900">Create your account</h1>
            <p className="text-sm text-slate-500 mt-0.5">Get started with Annotate HQ</p>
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
                  htmlFor={`${id}-name`}
                  className="block text-[0.625rem] font-semibold uppercase tracking-[0.14em] text-slate-500"
                >
                  Full name
                </label>
                <input
                  id={`${id}-name`}
                  type="text"
                  className="input"
                  value={fullName}
                  maxLength={MAX_LENGTH.personName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="Dr. Jane Smith"
                  required
                  autoFocus
                />
              </div>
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
                  autoComplete="new-password"
                  className="input"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  minLength={12}
                />
                <p className="text-[0.6875rem] text-slate-400 mt-1">
                  Min 12 characters, with uppercase, lowercase, and a digit
                </p>
              </div>
              <button type="submit" className="btn-primary w-full" disabled={loading}>
                {loading ? 'Creating account…' : 'Create account'}
              </button>
            </form>
          </div>
        </div>

        <p className="mt-5 text-center text-sm text-slate-500">
          Already have an account?{' '}
          <Link
            to={next ? `/login?next=${encodeURIComponent(next)}` : '/login'}
            className="text-brand-600 hover:text-brand-700 font-medium"
          >
            Sign in
          </Link>
        </p>
      </div>
    </div>
  );
}
