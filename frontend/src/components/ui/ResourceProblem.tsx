import { Link } from 'react-router';
import { SearchX, AlertCircle, WifiOff } from 'lucide-react';
import { useAuthStore } from '@/stores/authStore';
import {
  extractErrorMessage,
  isNotFoundError,
  isUnreachableError,
  httpStatus,
} from '@/lib/apiErrors';

type Kind = 'organization' | 'workspace' | 'dataset';

const NOT_FOUND: Record<Kind, { title: string; hint: string }> = {
  organization: {
    title: 'This organization does not exist or you are not a member.',
    hint: 'Check the address, or ask an owner or admin of the organization to add you.',
  },
  workspace: {
    title: 'This workspace does not exist or you do not have access to it.',
    hint: 'It may have been deleted, or the link may be wrong or incomplete.',
  },
  dataset: {
    title: 'This dataset does not exist or you do not have access to it.',
    hint: 'It may have been deleted, or the link may be wrong or incomplete.',
  },
};

interface Props {
  /** The kind of item the address names. */
  kind: Kind;
  /** The error the query failed with; null for a mismatch found locally
   *  (a workspace that belongs to another organization than the address's). */
  error: unknown;
  /** Retries the request; offered when the failure was not a "not found". */
  onRetry?: () => void;
  /** A nearer way back than home, e.g. the organization a missing workspace
   *  was looked for in. */
  back?: { to: string; label: string };
}

/**
 * What a page shows instead of its content when the thing in its address
 * cannot be opened. Deliberately bare: no create or upload controls, nothing
 * that suggests an empty project the person could start filling.
 */
export default function ResourceProblem({ kind, error, onRetry, back }: Props) {
  // A request with no response at all does not mean the item does not exist, so it is shown
  // as the server being unreachable, not as "does not exist" or "not a member". A query that
  // never ran because the browser is offline has no error either, hence the second check.
  const unreachable =
    isUnreachableError(error) ||
    (error == null && typeof navigator !== 'undefined' && navigator.onLine === false);
  const notFound = !unreachable && (error == null || isNotFoundError(error));
  // A 401 means the session could not be renewed. The page says so in plain words (never the
  // server's "Invalid or expired token") and offers to sign in again. Ending the session here
  // keeps the page behind the sign-in panel (AuthGuard).
  const sessionLost = !unreachable && httpStatus(error) === 401;
  return (
    <div className="mx-auto max-w-lg py-16 text-center" role="alert">
      <div className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-slate-100">
        {unreachable ? (
          <WifiOff size={24} className="text-slate-400" />
        ) : notFound ? (
          <SearchX size={24} className="text-slate-400" />
        ) : (
          <AlertCircle size={24} className="text-red-400" />
        )}
      </div>
      <h2 className="text-sm font-semibold text-slate-900">
        {unreachable
          ? 'The server could not be reached.'
          : sessionLost
            ? 'Your session could not be renewed.'
            : notFound
              ? NOT_FOUND[kind].title
              : `This ${kind} could not be loaded.`}
      </h2>
      <p className="mt-1 text-xs text-slate-500">
        {unreachable
          ? 'Check your connection, then try again.'
          : sessionLost
            ? `Sign in again to see this ${kind}, or try again in a moment.`
            : notFound
              ? NOT_FOUND[kind].hint
              : extractErrorMessage(error, 'Something went wrong. Try again in a moment.')}
      </p>
      <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
        {sessionLost && (
          <button
            className="btn-primary text-xs"
            onClick={() => useAuthStore.getState().endSession()}
          >
            Sign in again
          </button>
        )}
        {!notFound && onRetry && (
          <button
            className={sessionLost ? 'btn-secondary text-xs' : 'btn-primary text-xs'}
            onClick={onRetry}
          >
            Try again
          </button>
        )}
        {back && (
          <Link to={back.to} className="btn-secondary text-xs">
            {back.label}
          </Link>
        )}
        <Link
          to="/"
          className={back ? 'text-xs text-slate-500 hover:text-slate-700' : 'btn-secondary text-xs'}
        >
          Back to your organizations
        </Link>
      </div>
    </div>
  );
}
