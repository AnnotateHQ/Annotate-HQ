import type { EditorAnnotation } from '@/stores/editor/types';
import { ownerKey } from './annotationOwnership';

type Grouped = Pick<EditorAnnotation, 'id' | 'labelId' | 'groupId' | 'trackId'>;

/** Key of the object a shape belongs to within one layer: its label plus its
 *  group (or else its track, or else the shape itself). */
export function objectKey(a: Grouped): string {
  return a.groupId != null
    ? `${a.labelId}|g${a.groupId}`
    : a.trackId
      ? `${a.labelId}|t${a.trackId}`
      : `${a.labelId}|i${a.id}`;
}

/**
 * How many objects these shapes make. The pieces of one object (a group, the
 * strokes painted as one object on a CT slice) count once, within each
 * person's layer and the final set.
 */
export function objectCount(
  shapes: readonly (Grouped & Pick<EditorAnnotation, 'createdById' | 'isFinal'>)[],
  userId: string | undefined,
): number {
  return new Set(
    shapes.map((a) => `${a.isFinal ? 'final' : (ownerKey(a, userId) ?? '')}|${objectKey(a)}`),
  ).size;
}

/**
 * The shapes in the labels' order (`rank`, the order of the timeline's rows),
 * then by object (group number, shapes with none after), else in their given
 * order. Labels missing from `rank` (a deleted label) come last, by name. The
 * objects list shows a frame's shapes this way, so that they keep their places
 * whatever added them (a Track run, TotalSegmentator, a reload).
 */
export function inLabelOrder<T extends Pick<EditorAnnotation, 'labelId' | 'labelName' | 'groupId'>>(
  shapes: readonly T[],
  rank: ReadonlyMap<string, number>,
): T[] {
  const of = (a: T) => rank.get(a.labelId) ?? Number.MAX_SAFE_INTEGER;
  return [...shapes].sort(
    (a, b) =>
      of(a) - of(b) ||
      (of(a) === Number.MAX_SAFE_INTEGER
        ? (a.labelName ?? '').localeCompare(b.labelName ?? '')
        : 0) ||
      (a.groupId ?? Number.MAX_SAFE_INTEGER) - (b.groupId ?? Number.MAX_SAFE_INTEGER),
  );
}
