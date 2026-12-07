import { useEffect, useRef } from 'react';
import type { Label } from '@/api/labels';
import { useAnnotationStore, useEditorUIStore } from '@/stores/editor';
import { useToastStore } from '@/stores/toastStore';
import { isOwnAnnotation } from '@/lib/annotationOwnership';

interface DeletedLabelsOptions {
  sampleId: string | undefined;
  hydratedSample: string | null;
  labels: Label[];
  labelsLoaded: boolean;
  currentUserId: string | undefined;
  hasFinalSet: boolean;
}

/**
 * Handles a label deleted from the workspace while the page is open. The label
 * disappears from the lists (they are built from the labels), it stops being
 * the active label for new shapes, and the user is warned once about their
 * shapes that use it, since the server refuses to save them.
 */
export function useDeletedLabels({
  sampleId,
  hydratedSample,
  labels,
  labelsLoaded,
  currentUserId,
  hasFinalSet,
}: DeletedLabelsOptions) {
  // Kept in a ref: the check reads it when the labels change, but a change of
  // hasFinalSet alone does not run the check again.
  const hasFinalSetRef = useRef(hasFinalSet);
  useEffect(() => {
    hasFinalSetRef.current = hasFinalSet;
  });
  const toldRef = useRef<{ sampleId: string; ids: Set<string> } | null>(null);
  useEffect(() => {
    if (!labelsLoaded || !sampleId || hydratedSample !== sampleId) return;
    const known = new Set(labels.map((l) => l.id));
    const ui = useEditorUIStore.getState();
    if (ui.activeLabelId && !known.has(ui.activeLabelId)) {
      ui.setActiveLabel(null, 'Unlabeled', '#ef4444');
    }
    if (ui.previousLabelId && !known.has(ui.previousLabelId)) {
      // Otherwise W, which restores the previous tool and label, would bring
      // the deleted label back.
      useEditorUIStore.setState({
        previousLabelId: null,
        previousLabelName: 'Unlabeled',
        previousLabelColor: '#ef4444',
      });
    }
    if (toldRef.current?.sampleId !== sampleId) {
      toldRef.current = { sampleId, ids: new Set() };
    }
    const told = toldRef.current.ids;
    const byLabel = new Map<string, { name: string; count: number }>();
    for (const a of useAnnotationStore.getState().annotations) {
      if (!a.labelId || known.has(a.labelId) || told.has(a.labelId)) continue;
      if (a.isFinal ? !hasFinalSetRef.current : !isOwnAnnotation(a, currentUserId)) continue;
      const entry = byLabel.get(a.labelId) ?? { name: a.labelName || 'Unknown', count: 0 };
      entry.count += 1;
      byLabel.set(a.labelId, entry);
    }
    for (const [id, { name, count }] of byLabel) {
      told.add(id);
      useToastStore
        .getState()
        .add(
          'warning',
          `The label "${name}" was deleted from this workspace. ${count} of your ` +
            `${count === 1 ? 'shapes uses' : 'shapes use'} it: delete ${count === 1 ? 'it' : 'them'} ` +
            'before saving, or ask a manager to add the label again.',
        );
    }
  }, [labels, labelsLoaded, sampleId, hydratedSample, currentUserId]);
}
