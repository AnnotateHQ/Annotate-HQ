import { useEffect } from 'react';
import type { Label } from '@/api/labels';
import { useAnnotationStore, useEditorUIStore } from '@/stores/editor';

/**
 * Handles a label renamed or recoloured while the page is open. The labels are
 * fetched again every minute, and the shapes, the label chosen for drawing and
 * the one W goes back to take the label's new name and colour. Nothing is
 * saved: an annotation stores only its label's id.
 */
export function useLabelLooks(labels: Label[], labelsLoaded: boolean) {
  useEffect(() => {
    if (!labelsLoaded || labels.length === 0) return;
    const looks = new Map(labels.map((l) => [l.id, { name: l.name, color: l.color }]));
    useAnnotationStore.getState().applyLabelLooks(looks);
    const ui = useEditorUIStore.getState();
    const active = ui.activeLabelId ? looks.get(ui.activeLabelId) : undefined;
    const previous = ui.previousLabelId ? looks.get(ui.previousLabelId) : undefined;
    const patch: Partial<typeof ui> = {};
    if (active && (active.name !== ui.activeLabelName || active.color !== ui.activeLabelColor)) {
      patch.activeLabelName = active.name;
      patch.activeLabelColor = active.color;
    }
    if (
      previous &&
      (previous.name !== ui.previousLabelName || previous.color !== ui.previousLabelColor)
    ) {
      patch.previousLabelName = previous.name;
      patch.previousLabelColor = previous.color;
    }
    if (Object.keys(patch).length > 0) useEditorUIStore.setState(patch);
  }, [labels, labelsLoaded]);
}
