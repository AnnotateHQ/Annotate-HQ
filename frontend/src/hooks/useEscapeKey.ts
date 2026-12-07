import { useEffect } from 'react';
import { pageTakesKeys } from '@/stores/authStore';

/**
 * Close-on-Escape for overlays that aren't built on `ui/Modal` (which has its
 * own handler). Users expect Escape to dismiss a dialog, and the editor's modals sit above a
 * canvas, where moving the pointer to the close button interrupts the work.
 *
 * Capture phase: the editor binds global shortcuts on window, and several of
 * them treat Escape as "cancel the current tool". Handling it here first and
 * stopping propagation means Escape closes the top-most dialog without also
 * resetting the tool underneath it.
 */
export function useEscapeKey(onEscape: () => void, active = true): void {
  useEffect(() => {
    if (!active) return;
    const handler = (e: KeyboardEvent) => {
      // Ignore Escape when the session has ended: the dialog is then hidden behind the
      // "Your session has ended" panel.
      // Escape while an input method is composing only cancels the word.
      if (e.key !== 'Escape' || e.isComposing || !pageTakesKeys()) return;
      e.stopPropagation();
      onEscape();
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, [onEscape, active]);
}
