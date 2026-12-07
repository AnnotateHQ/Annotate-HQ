import { useAnnotationStore } from '../../stores/editor/annotationStore';
import type { EditorAnnotation } from '../../stores/editor/types';
import { useToastStore } from '../../stores/toastStore';
import { eventWords } from '../../lib/eventWords';

let lastShownAt = 0;

/**
 * Whether an edit must be refused because the editor is read-only (saved
 * annotations still loading, a sample under review, a newer version being
 * loaded). When it is, the reason is shown as a toast, at most once every three
 * seconds, so that a drag or a repeating key does not add one toast per event.
 * The store refuses the edit in any case; this function exists so the user
 * sees why nothing happened, and so callers can stop early (for example a
 * Delete then leaves the selection as it is).
 */
export function refusedAsReadOnly(): boolean {
  const { readOnly, readOnlyMessage } = useAnnotationStore.getState();
  if (!readOnly) return false;
  const now = Date.now();
  if (now - lastShownAt > 3000) {
    lastShownAt = now;
    useToastStore.getState().add('warning', readOnlyMessage);
  }
  return true;
}

let othersShownAt = 0;

/**
 * Shows why a gesture on a shape owned by someone else changes nothing. An
 * annotator's shapes are never edited by anyone else (the final set is built
 * from them in the Final tab), and only the reviewer who has the final set can
 * change it. The toast is shown at most once every three seconds, as above.
 */
export function refusedAsOthers(target: EditorAnnotation): void {
  const { finalLayer, finalLockedReason } = useAnnotationStore.getState();
  const message = target.isFinal
    ? finalLockedReason || 'Another reviewer has the final set.'
    : finalLayer
      ? "You can't edit an annotator's shape. Edit the final set's shape instead (marked Final)."
      : "You can't edit an annotator's shape. The final set is built from it in the Final tab.";
  const now = Date.now();
  if (now - othersShownAt > 3000) {
    othersShownAt = now;
    useToastStore.getState().add('warning', message);
  }
}

/** The reason shown while the user's own Track run is in progress on the
 *  sample, in the words of a video or of a CT scan. A run of every label
 *  (``everyLabel``) locks every shape; a run of some labels locks only theirs,
 *  which the label lists mark with a lock (LabelLock), so the reason does not
 *  name them. The page stores it in shapesLocked, and every refused shape
 *  change shows it. */
export function shapesLockedWords(isScan: boolean, everyLabel = true): string {
  if (everyLabel) {
    return `Your Track run is going: shapes cannot be used until it ends. ${eventWords(isScan).mode} and Text can be used.`;
  }
  return `Your Track run is going: ${TRACKED_LOCKED.toLowerCase()}.`;
}

/** What a run of some labels locks, as the strip and the Track panel say it. */
export const TRACKED_LOCKED = 'Tracked labels are locked until it ends';

/** "Hook", "Hook and Liver", "Hook, Liver and Gallbladder". */
export function namesList(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

let lockedShownAt = 0;

function showLocked(message: string): void {
  const now = Date.now();
  if (now - lockedShownAt > 3000) {
    lockedShownAt = now;
    useToastStore.getState().add('warning', message);
  }
}

/** Whether the lock of the user's Track run covers shapes of this label (any
 *  label when it locks every shape), as its reason, or null. */
export function labelLockedWords(labelId: string | null | undefined): string | null {
  const { shapesLocked, lockedLabelIds } = useAnnotationStore.getState();
  if (!shapesLocked) return null;
  if (lockedLabelIds === null) return shapesLocked;
  return labelId && lockedLabelIds.includes(labelId) ? shapesLocked : null;
}

/**
 * Whether a change to shapes must be refused because the user's Track run is
 * in progress. The run reads and writes the shapes of the labels it tracks,
 * so the page sets shapesLocked (to shapesLockedWords) and the labels for as
 * long as it runs. With ``labelIds``, the change is refused when one of them
 * is locked; without, only when every label is (a tool picked before its
 * label). When the change is refused, the reason is shown at most once every
 * three seconds, as above.
 */
export function refusedAsShapesLocked(labelIds?: (string | null | undefined)[]): boolean {
  const { shapesLocked, lockedLabelIds } = useAnnotationStore.getState();
  if (!shapesLocked) return false;
  const covered =
    lockedLabelIds === null || (labelIds ?? []).some((id) => !!id && lockedLabelIds.includes(id));
  if (!covered) return false;
  showLocked(shapesLocked);
  return true;
}

/** Whether a change that may touch shapes of any label (an import) must be
 *  refused because a Track run of the user locks some of them. */
export function refusedAsAnyShapesLocked(): boolean {
  const { shapesLocked } = useAnnotationStore.getState();
  if (!shapesLocked) return false;
  showLocked(shapesLocked);
  return true;
}
