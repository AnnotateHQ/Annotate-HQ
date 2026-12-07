import { Loader2 } from 'lucide-react';

/**
 * Centered spinner shown as the Suspense fallback while a lazily-loaded route
 * chunk is fetched. `min-h-[50vh]` keeps it visible both full-page (initial
 * route load) and inside the AppShell content area (dashboard navigation).
 */
export default function PageLoader() {
  return (
    <div className="flex min-h-[50vh] w-full items-center justify-center">
      <Loader2 className="h-7 w-7 animate-spin text-slate-300" />
    </div>
  );
}
