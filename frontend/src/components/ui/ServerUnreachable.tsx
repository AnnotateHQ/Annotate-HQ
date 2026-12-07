import { WifiOff } from 'lucide-react';

/**
 * A page that could not be opened because the server did not answer (the
 * page's code had not been downloaded yet when the connection was lost), with
 * a way to try again. Shown inside the app, which stays usable around it.
 */
export default function ServerUnreachable({
  onRetry,
  busy = false,
}: {
  onRetry: () => void;
  busy?: boolean;
}) {
  return (
    <div className="mx-auto max-w-lg px-4 py-16 text-center" role="alert">
      <div className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-slate-100">
        <WifiOff size={24} className="text-slate-400" />
      </div>
      <h2 className="text-sm font-semibold text-slate-900">The server could not be reached.</h2>
      <p className="mt-1 text-xs text-slate-500">
        This page could not be opened. Check your connection, then try again.
      </p>
      <div className="mt-5">
        <button className="btn-primary text-xs" onClick={onRetry} disabled={busy}>
          {busy ? 'Trying again…' : 'Try again'}
        </button>
      </div>
    </div>
  );
}
