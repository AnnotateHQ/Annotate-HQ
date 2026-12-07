import type { TrackedObject, TrackingRun } from '../api/tracking';
import type { EditorAnnotation } from '../stores/editor/types';
import { isOwnAnnotation } from './annotationOwnership';

/**
 * The layer Track works in: the user's own annotations, or the sample's final
 * set for the person who has it (`final`, the annotation store's
 * `finalLayer`). A run, its objects and the shapes accepted from them are in
 * one layer, and the two layers never mix: the final set shows and accepts
 * only its own objects, and a person's own annotations only theirs.
 */
export interface TrackLayer {
  final: boolean;
  userId: string | undefined;
}

/** Whether a run is the user's run in this layer. */
export function runInLayer(
  run: Pick<TrackingRun, 'created_by_id' | 'is_final'>,
  layer: TrackLayer,
): boolean {
  return run.created_by_id === layer.userId && !!run.is_final === layer.final;
}

/** Whether a tracked object is in this layer: an object of the final set, or
 *  one of the user's own objects. */
export function objectInLayer(
  object: Pick<TrackedObject, 'owner_id' | 'is_final'>,
  layer: TrackLayer,
): boolean {
  return layer.final ? !!object.is_final : !object.is_final && object.owner_id === layer.userId;
}

/** Whether an annotation is in this layer: a final-set row, or one of the
 *  user's own rows outside the final set. */
export function annotationInLayer(
  a: Pick<EditorAnnotation, 'isFinal' | 'createdById'>,
  layer: TrackLayer,
): boolean {
  return layer.final ? !!a.isFinal : !a.isFinal && isOwnAnnotation(a, layer.userId);
}

/** The ids of the final set's tracked objects. */
export function finalObjectIds(objects: readonly Pick<TrackedObject, 'id' | 'is_final'>[]) {
  return new Set(objects.filter((o) => o.is_final).map((o) => o.id));
}

/**
 * Whether a shape of a layer counts as drawn: a keyframe or a correction that
 * a run starts from, rather than a shape a run found. That is any shape not
 * made by tracking or Propagate and, in the final set, any shape of the set
 * as it was built too, whatever its source: a built shape keeps the source of
 * the annotators' shapes, and is the reviewer's to track from, also once a
 * run has tied it to an object. The server decides the same way.
 */
export function drawnInLayer(
  a: Pick<EditorAnnotation, 'source' | 'built'>,
  final: boolean,
): boolean {
  return a.source !== 'propagated' || (final && !!a.built);
}
