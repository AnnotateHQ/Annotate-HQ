import { deleteTrackedObject, endTrackedObject, type TrackedObject } from '../../api/tracking';
import { refusedAsReadOnly, refusedAsShapesLocked } from './readOnlyNotice';
import { refreshTracking } from '../useTracking';
import { isOthersAnnotation, isOwnAnnotation } from '../../lib/annotationOwnership';
import { objectInLayer } from '../../lib/trackLayer';
import { useAnnotationStore, type EditorAnnotation } from '../../stores/editor';
import { useTrackingStore } from '../../stores/editor/trackingStore';
import { useToastStore } from '../../stores/toastStore';
import { extractErrorMessage } from '@/lib/apiErrors';

/** Where to delete: on the given frame only, from that frame to the end, or
 *  on every frame. */
export type ObjectDelete = 'frame' | 'on' | 'all';

/** The object a shape belongs to across frames: its `trackId`, plus the
 *  user's Track object with that id if there is one. Shapes from a Propagate
 *  run, and Track shapes that were accepted all at once, have no Track
 *  object. A shape with no `trackId` belongs to its group (label and group
 *  number), when the group has shapes on several frames, as each structure
 *  TotalSegmentator finds. */
export interface ShapeObject {
  trackId: string | null;
  object: TrackedObject | null;
  name: string;
  group?: { labelId: string; groupId: number };
}

/** The object's display name, for example "Suction Tool 2", as the Track
 *  panel names it. */
export function trackedObjectName(o: TrackedObject): string {
  return `${useTrackingStore.getState().labels[o.label_id]?.name ?? 'Object'} ${o.number}`;
}

/** The object that a shape the user may change belongs to, if any: one of
 *  their own shapes, or, while they have the final set, a final-set shape of
 *  one of the final set's Track objects. */
export function objectOfShape(a: EditorAnnotation, userId: string | undefined): ShapeObject | null {
  if (!a.trackId) return groupOfShape(a, userId);
  const final = !!a.isFinal;
  if (final ? !useAnnotationStore.getState().finalLayer : isOthersAnnotation(a, userId)) {
    return null;
  }
  const object =
    useTrackingStore
      .getState()
      .objects.find((o) => o.id === a.trackId && objectInLayer(o, { final, userId })) ?? null;
  if (final && !object) return null;
  const name = object
    ? trackedObjectName(object)
    : [a.labelName, a.instanceId].filter((x) => x != null && x !== '').join(' ');
  return { trackId: a.trackId, object, name };
}

/** The user's own object, by group, that a shape with no `trackId` belongs
 *  to, if the group has shapes on more than one frame. */
function groupOfShape(a: EditorAnnotation, userId: string | undefined): ShapeObject | null {
  const { groupId, labelId } = a;
  if (groupId == null || a.type === 'tag' || a.type === 'text') return null;
  if (a.isFinal || !isOwnAnnotation(a, userId)) return null;
  const spans = useAnnotationStore
    .getState()
    .annotations.some(
      (b) =>
        b.groupId === groupId &&
        b.labelId === labelId &&
        b.frameNumber !== a.frameNumber &&
        b.type !== 'tag' &&
        b.type !== 'text' &&
        !b.isFinal &&
        isOwnAnnotation(b, userId),
    );
  if (!spans) return null;
  const name = [a.labelName, a.instanceId].filter((x) => x != null && x !== '').join(' ');
  return { trackId: null, object: null, name, group: { labelId, groupId } };
}

/**
 * Deletes one object, with all its parts, on one frame, from a frame to the
 * end, or on every frame. This lets the user clean up after a run that went
 * wrong in one action, instead of deleting shape by shape, frame by frame and
 * part by part.
 *
 * For a Track object, deleting from a frame onwards ends the object on the
 * frame before, and deleting on every frame deletes it on the server. Either
 * way, no later run brings it back. Deleting on one frame also declines the
 * object's tracked shape on that frame, which would otherwise be accepted
 * again when shown. Removing the user's shapes is one undo step, but the
 * change on the server cannot be undone.
 */
export async function deleteObjectShapes(
  { trackId, object, group }: Pick<ShapeObject, 'trackId' | 'object' | 'group'>,
  frame: number,
  how: ObjectDelete,
  sampleId: string | undefined,
): Promise<void> {
  if (refusedAsReadOnly()) return;
  const store = useAnnotationStore.getState();
  const labelIds = [
    object?.label_id,
    group?.labelId,
    ...store.annotations
      .filter((a) => trackId != null && a.trackId === trackId)
      .map((a) => a.labelId),
  ];
  if (refusedAsShapesLocked(labelIds)) return;
  if (trackId == null) {
    // An object known by its group: its shapes go as with Delete across
    // frames for one object.
    if (group) {
      const from = how === 'all' ? -Infinity : frame;
      const to = how === 'frame' ? frame : Infinity;
      store.deleteAnnotationsInRange(group.labelId, from, to, group.groupId);
    }
    return;
  }
  if (how === 'frame') {
    store.removeTrack(trackId, frame, frame, true);
    return;
  }
  const whole = how === 'all' || (object != null && frame <= object.start_frame);
  if (object == null) {
    store.removeTrack(trackId, whole ? -Infinity : frame);
    return;
  }
  try {
    if (whole) {
      await deleteTrackedObject(object.id);
    } else if (object.end_frame == null || object.end_frame >= frame) {
      // Only move the end earlier, never later: a later end would let a run
      // track the object further than before.
      await endTrackedObject(object.id, frame - 1);
    }
  } catch (err) {
    useToastStore
      .getState()
      .add('error', extractErrorMessage(err, 'This object could not be deleted.'), { cause: err });
    return;
  }
  // Update the tracked objects before removing the shapes; otherwise the frame
  // on screen would accept the tracked shapes again straight away.
  const tracking = useTrackingStore.getState();
  tracking.setInfo(
    tracking.runs,
    whole
      ? tracking.objects.filter((o) => o.id !== object.id)
      : tracking.objects.map((o) =>
          o.id === object.id
            ? { ...o, end_frame: Math.min(o.end_frame ?? Infinity, frame - 1) }
            : o,
        ),
  );
  useAnnotationStore.getState().removeTrack(trackId, whole ? -Infinity : frame);
  if (sampleId) void refreshTracking(sampleId);
}
