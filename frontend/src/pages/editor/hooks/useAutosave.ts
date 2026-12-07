import { useEffect, useLayoutEffect, useRef } from 'react';
import { useAnnotationStore } from '@/stores/editor';
import { useAuthStore } from '@/stores/authStore';

/** How long unsaved changes wait before they are saved automatically. */
export const AUTOSAVE_MS = 120_000;
/** How often the page checks whether an autosave is due. */
const CHECK_MS = 2_000;
/** An autosave waits until nothing was edited for this long, so that it does
 *  not start in the middle of a word or of a series of quick edits. */
const PAUSE_MS = 2_000;

interface AutosaveOptions {
  sampleId: string | undefined;
  handleSave: (options?: { auto?: boolean }) => Promise<boolean>;
  /** The page cannot save now: read-only, a save refused as stale (the user
   *  chooses what to keep), the video changed, a server change or a reload in
   *  progress. */
  paused: boolean;
}

/**
 * Saves unsaved changes two minutes after the first of them, with the same
 * save as the Save button. It waits while a shape is being drawn, dragged or
 * extended, and until two seconds have passed since the last edit. A save
 * that fails shows its message like any save, and the next try comes two
 * minutes later.
 */
export function useAutosave({ sampleId, handleSave, paused }: AutosaveOptions) {
  const saveRef = useRef(handleSave);
  const pausedRef = useRef(paused);
  useLayoutEffect(() => {
    saveRef.current = handleSave;
    pausedRef.current = paused;
  });

  useEffect(() => {
    if (!sampleId) return;
    const start = useAnnotationStore.getState();
    // When the next autosave is due, or null while nothing is unsaved.
    let dueAt: number | null = start.isDirty ? Date.now() + AUTOSAVE_MS : null;
    let lastEdit = 0;
    const unsubscribe = useAnnotationStore.subscribe((state, previous) => {
      const now = Date.now();
      if (state.annotations !== previous.annotations) lastEdit = now;
      if (!state.isDirty) dueAt = null;
      else if (!previous.isDirty) dueAt = now + AUTOSAVE_MS;
      // After any save, the Save button's included, changes still unsaved
      // (made during the save, or a save that failed) wait two more minutes.
      if (previous.isSaving && !state.isSaving && state.isDirty) dueAt = now + AUTOSAVE_MS;
    });
    const timer = window.setInterval(() => {
      const now = Date.now();
      if (dueAt === null || now < dueAt || pausedRef.current) return;
      if (useAuthStore.getState().status !== 'authenticated') return;
      const s = useAnnotationStore.getState();
      if (!s.isDirty || s.isSaving) return;
      if (s.drawingPoints.length > 0 || s.editingShape || s.extendSource) return;
      if (now - lastEdit < PAUSE_MS) return;
      dueAt = now + AUTOSAVE_MS;
      void saveRef.current({ auto: true });
    }, CHECK_MS);
    return () => {
      unsubscribe();
      window.clearInterval(timer);
    };
  }, [sampleId]);
}
