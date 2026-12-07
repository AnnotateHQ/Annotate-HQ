import type { Point } from '@/lib/geometry';
import type { TrackedObject, TrackedShape } from '../../api/tracking';
import { refusedAsReadOnly, refusedAsShapesLocked } from './readOnlyNotice';
import { annotationInLayer } from '../../lib/trackLayer';
import { useAnnotationStore, type EditorAnnotation } from '../../stores/editor';
import { groupOfObject, useTrackingStore } from '../../stores/editor/trackingStore';
import { newId } from '@/lib/newId';

/**
 * Copies a tracked shape on a frame into the object's layer so it can be
 * edited: the final set for an object of the final set, else the user's own
 * shapes. The copy becomes a keyframe of the object, and a Track run started
 * from this frame continues from it. The copy is one undo step.
 *
 * The copy sets isFinal itself, since while the final set is open a new shape
 * goes into it unless it says otherwise. It takes the object's text (for
 * example "left hand") from the object's shapes in its layer when there are
 * any, else the text the run stored.
 */
export function fixTrackedShape(
  shape: TrackedShape,
  object: TrackedObject,
  frame: number,
  userId: string | undefined,
): void {
  if (refusedAsReadOnly()) return;
  const store = useAnnotationStore.getState();
  // Checked before pushUndo, so a refused fix does not leave an empty undo step.
  if (refusedAsShapesLocked([object.label_id])) return;
  const label = useTrackingStore.getState().labels[object.label_id];
  const final = !!object.is_final;
  // All shapes of one object share one group.
  const { groupId, instanceId } =
    groupOfObject(store.annotations, object.id, userId, final) ??
    store.getNextGroupAndInstance(object.label_id);
  // The text on the object's shapes in its layer wins over the run's text,
  // even when the user has cleared it.
  const held = store.annotations.filter(
    (a) => a.trackId === object.id && annotationInLayer(a, { final, userId }),
  );
  const text = held.length > 0 ? (held.find((a) => a.text)?.text ?? '') : shape.text;
  const pieces: EditorAnnotation[] = shape.rings.map((ring) => ({
    id: newId(),
    labelId: object.label_id,
    labelName: label?.name ?? '',
    labelColor: label?.color ?? '#888888',
    frameNumber: frame,
    type: 'polygon',
    geometry: ring as Point[],
    groupId,
    instanceId,
    trackId: object.id,
    source: 'manual',
    visible: true,
    isFinal: final,
    ...(text ? { text } : {}),
  }));
  store.pushUndo();
  for (const piece of pieces) store.addAnnotationSilent(piece);
  if (pieces[0]) store.setSelectedAnnotationId(pieces[0].id);
}
