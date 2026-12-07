import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { isFirefox } from '@/lib/browserSupport';
import { sessionStore } from '@/lib/safeStorage';

/** Session storage key: once closed, the notice stays closed for this tab's session. */
const CLOSED = 'browserNoticeClosed';

function closedThisSession(): boolean {
  return sessionStore.get(CLOSED) === '1';
}

/**
 * A strip across the top of every page, the sign-in page included, shown in a browser the
 * platform does not support (Firefox, see lib/browserSupport). It never blocks anything: the
 * page works below it, and it can be closed for the session. While it shows, the pages that
 * fill the window fit below it (html.top-notice in index.css).
 */
export default function BrowserNotice() {
  const [shown, setShown] = useState(() => isFirefox() && !closedThisSession());

  useEffect(() => {
    if (!shown) return;
    const root = document.documentElement;
    root.classList.add('top-notice');
    return () => root.classList.remove('top-notice');
  }, [shown]);

  if (!shown) return null;
  const close = () => {
    // Without session storage (as in some private windows), it closes for this page only.
    sessionStore.set(CLOSED, '1');
    setShown(false);
  };
  return (
    <div
      role="status"
      className="flex h-8 items-center justify-center gap-3 border-b border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950 px-4 text-xs text-amber-900 dark:text-amber-100"
    >
      <span className="truncate">
        Firefox is not supported. Please use Edge, Chrome, or Safari.
      </span>
      <button
        type="button"
        onClick={close}
        className="shrink-0 rounded p-0.5 text-amber-700 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900"
        title="Close"
        aria-label="Close"
      >
        <X size={14} />
      </button>
    </div>
  );
}
