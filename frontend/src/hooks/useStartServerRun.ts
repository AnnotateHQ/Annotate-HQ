import { useEffect, useRef } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useAnnotationStore } from '@/stores/editor';
import { useToastStore } from '@/stores/toastStore';
import { extractErrorMessage, isUnreachableError } from '@/lib/apiErrors';

interface StartServerRun<TVars, TRun> {
  /** The ids of the user's runs on the sample that the page knows now. */
  knownRuns: readonly string[];
  /** Saves the user's unsaved work. Resolves to whether the save worked. */
  save: () => Promise<boolean>;
  /** What is said when the save fails, so the run does not start. */
  notSaved: string;
  /** Sends the start request. */
  start: (vars: TVars) => Promise<TRun>;
  /** What is said once the run has started. */
  started: string;
  /** What is said when the start fails and the server gave no reason. */
  failed: string;
  /** Fetches the runs again; given the run when the reply brought it. */
  refresh: (run?: TRun) => unknown;
  /** Handles a refusal itself; returns true when it did. */
  onRefused?: (err: unknown, vars: TVars) => boolean;
}

/**
 * Starts a run the server performs on the sample for the user (Track, Detect,
 * TotalSegmentator): unsaved work is saved first, since the run reads the
 * saved shapes and the page reloads from the server afterwards.
 *
 * A start whose reply was lost may still have gone through. So after any
 * error the runs are fetched again rather than assumed not started (otherwise
 * the run's status and Stop button would not show until the next poll), and
 * once a run shows that the page did not know when the start was pressed, the
 * "server could not be reached" message is taken down, since it no longer
 * applies.
 */
export function useStartServerRun<TVars, TRun>({
  knownRuns,
  save,
  notSaved,
  start,
  started,
  failed,
  refresh,
  onRefused,
}: StartServerRun<TVars, TRun>) {
  const lostStart = useRef<{ toast: number; known: Set<string> } | null>(null);
  const knownKey = knownRuns.join(',');
  useEffect(() => {
    const lost = lostStart.current;
    if (lost && knownKey.split(',').some((id) => id !== '' && !lost.known.has(id))) {
      useToastStore.getState().remove(lost.toast);
      lostStart.current = null;
    }
  }, [knownKey]);

  return useMutation({
    onMutate: () => {
      lostStart.current = null;
      return { known: new Set(knownRuns) };
    },
    mutationFn: async (vars: TVars) => {
      if (useAnnotationStore.getState().isDirty && !(await save())) throw new Error(notSaved);
      return start(vars);
    },
    onSuccess: (run) => {
      useToastStore.getState().add('success', started);
      void refresh(run);
    },
    onError: (err, vars, context) => {
      if (onRefused?.(err, vars)) return;
      const shown = useToastStore
        .getState()
        .add('error', extractErrorMessage(err, failed), { cause: err });
      if (isUnreachableError(err) && context) {
        lostStart.current = { toast: shown, known: context.known };
      }
      void refresh();
    },
  });
}
