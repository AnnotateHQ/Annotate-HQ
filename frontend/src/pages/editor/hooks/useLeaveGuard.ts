import { useEffect } from 'react';
import { useBlocker } from 'react-router';
import { useAnnotationStore, useEditorUIStore } from '@/stores/editor';

/** The question to ask before leaving the editor, naming what would be lost,
 *  or null when nothing would be lost. A Propagate in progress stops when the
 *  editor is left, so it is treated like unsaved work. */
function leaveWarning(): string | null {
  const unsaved = useAnnotationStore.getState().isDirty;
  const propagating = useEditorUIStore.getState().propagationRunning;
  if (unsaved && propagating)
    return 'You have unsaved annotations, and Propagate is still running. Leave without saving, and stop it?';
  if (unsaved) return 'You have unsaved annotations. Leave without saving?';
  if (propagating) return 'Propagate is still running. Leaving stops it. Leave anyway?';
  return null;
}

/**
 * Asks for confirmation before the editor is left with unsaved work or a
 * Propagate running. The beforeunload handler covers closing or reloading the
 * tab, and the router's blocker covers moving to another page or sample.
 */
export function useLeaveGuard() {
  useEffect(() => {
    const handler = (e: BeforeUnloadEvent) => {
      if (leaveWarning()) e.preventDefault();
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, []);

  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      leaveWarning() !== null && currentLocation.pathname !== nextLocation.pathname,
  );
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    if (window.confirm(leaveWarning() ?? 'Leave this sample?')) {
      blocker.proceed();
    } else {
      blocker.reset();
    }
  }, [blocker]);

  // The status bar stays mounted after the editor closes, so the user's
  // propagation is cleared on leaving. Otherwise its queue position would stay
  // on screen on the next page.
  useEffect(() => () => useEditorUIStore.getState().setMyPropagation(null), []);
}
