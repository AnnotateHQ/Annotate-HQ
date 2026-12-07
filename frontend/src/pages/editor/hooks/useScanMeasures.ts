import { useEffect } from 'react';
import { getScanMeasures } from '@/api/scanMeasures';
import { useScanStore } from '@/stores/editor/scanStore';
import { useAnnotationStore } from '@/stores/editor';
import { useToastStore } from '@/stores/toastStore';
import { fromRow, ownMeasuresKey } from '@/lib/scanMeasureSync';

/**
 * The measurements on a CT sample: loaded when the sample opens, cleared when
 * it closes. A change to the user's own makes the work unsaved, so the next
 * save (Save, autosave) sends them (useAnnotationSave).
 */
export function useScanMeasures(
  sampleId: string | undefined,
  isCt: boolean,
  userId: string | undefined,
): void {
  useEffect(() => {
    useScanStore.getState().loadMeasures(null, [], '[]');
    if (!sampleId || !isCt || !userId) return;
    let live = true;
    getScanMeasures(sampleId)
      .then((rows) => {
        if (!live) return;
        const stored = rows.map((row) => fromRow(row, userId));
        // Measurements made while these loaded are kept, and are unsaved.
        const meanwhile = useScanStore.getState().measures.filter((m) => !m.createdById);
        useScanStore
          .getState()
          .loadMeasures(sampleId, [...stored, ...meanwhile], ownMeasuresKey(stored));
      })
      .catch(() => {
        if (live) {
          useToastStore
            .getState()
            .add('error', 'The measurements could not be loaded. Reload the page to try again.');
        }
      });
    return () => {
      live = false;
      useScanStore.getState().loadMeasures(null, [], '[]');
    };
  }, [sampleId, isCt, userId]);

  useEffect(
    () =>
      useScanStore.subscribe((now, before) => {
        if (now.measures === before.measures || now.measuresSample === null) return;
        if (useAnnotationStore.getState().readOnly) return;
        if (ownMeasuresKey(now.measures) !== now.savedMeasures) {
          useAnnotationStore.getState().setIsDirty(true);
        }
      }),
    [],
  );
}
