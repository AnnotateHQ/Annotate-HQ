import { useEffect, useRef } from 'react';
import { isRunActive, type TrackingRun } from '../../api/tracking';
import { useAuthStore } from '../../stores/authStore';
import { useTrackingStore } from '../../stores/editor/trackingStore';
import { useToastStore } from '../../stores/toastStore';
import { useEditorUIStore } from '../../stores/editor/editorUIStore';
import { refreshPairings } from '../useFinetuneSync';

/** Watches the user's Track runs on this sample. When a running job ends, it
 *  shows a toast (as a propagation does when it ends) and passes the ended
 *  runs to `onEnd`. A run that finished closes the Track panel. Nothing happens
 *  for runs on a sample the user has left. */
export function useTrackRunEnds(
  sampleId: string | undefined,
  onEnd: (ended: TrackingRun[]) => void,
) {
  const runs = useTrackingStore((s) => s.runs);
  const userId = useAuthStore((s) => s.user?.id);
  const going = useRef<{ sampleId?: string; runs: Map<string, TrackingRun> }>({
    runs: new Map(),
  });
  const handler = useRef(onEnd);
  useEffect(() => {
    handler.current = onEnd;
  });

  useEffect(() => {
    const now = new Map(
      runs.filter((r) => r.created_by_id === userId && isRunActive(r)).map((r) => [r.id, r]),
    );
    const before = going.current;
    going.current = { sampleId, runs: now };
    if (!sampleId || before.sampleId !== sampleId) return;
    // Use the run as the server lists it now, or as last seen running if it is
    // no longer listed.
    const ended = [...before.runs.values()]
      .filter((r) => !now.has(r.id))
      .map((r) => runs.find((x) => x.id === r.id) ?? r);
    if (ended.length === 0) return;
    const toast = useToastStore.getState().add;
    for (const run of ended) {
      if (run.status === 'done') {
        toast('success', 'Tracking done.');
        useEditorUIStore.getState().setTrackingOpen(false);
      } else if (run.status === 'failed') {
        toast('error', run.error ?? 'Tracking stopped.');
      } else if (run.status === 'stopped') {
        toast('info', 'Tracking stopped.');
      }
    }
    // A model paired with a label may have been deleted during the run (the
    // label is then tracked with the base model). Reload the pairings so the
    // Track panel does not name the deleted model for the next run.
    refreshPairings();
    handler.current(ended);
  }, [runs, userId, sampleId]);
}
