import { useAnnotationStore } from '../../stores/editor/annotationStore';

/** Whether the user's own Track run locks the shapes of a label: every label
 *  for a run of every label, else the labels it tracks. The label lists show a
 *  lock (LabelLock) next to such a label. */
export function useLabelLocked(): (labelId: string) => boolean {
  const shapesLocked = useAnnotationStore((s) => s.shapesLocked);
  const lockedLabelIds = useAnnotationStore((s) => s.lockedLabelIds);
  return (labelId) =>
    !!shapesLocked && (lockedLabelIds === null || lockedLabelIds.includes(labelId));
}
