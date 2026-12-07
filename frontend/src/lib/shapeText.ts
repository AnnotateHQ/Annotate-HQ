import type { EditorAnnotation } from '../stores/editor/types';
import { isOwnAnnotation, ownerKey } from './annotationOwnership';

/** Longest text on a shape: a few words ("left hand"), not a paragraph. */
export const SHAPE_TEXT_MAX = 200;

const isShape = (a: Pick<EditorAnnotation, 'type'>) => a.type !== 'tag' && a.type !== 'text';

/**
 * The shapes that a text written on ``clicked`` goes on (for example "left
 * hand" or "right hand"): every shape of the object it is part of, on every
 * frame. These are the shapes of its track (made by Track or Propagate) and the
 * pieces of its group, with the same label, person and layer. A shape on its
 * own is the only one. The person is compared by owner, not by the stored
 * author: an accepted tracked shape that is not saved yet has no author while
 * its saved siblings do, so comparing authors would leave some of them out.
 */
export function shapesOfObject(
  annotations: readonly EditorAnnotation[],
  clicked: EditorAnnotation,
  userId: string | undefined,
): Set<string> {
  const out = new Set<string>();
  if (!isShape(clicked)) return out;
  out.add(clicked.id);
  for (const a of annotations) {
    if (
      !isShape(a) ||
      a.labelId !== clicked.labelId ||
      ownerKey(a, userId) !== ownerKey(clicked, userId) ||
      Boolean(a.isFinal) !== Boolean(clicked.isFinal) ||
      !isOwnAnnotation(a, userId)
    ) {
      continue;
    }
    const sameTrack = clicked.trackId != null && a.trackId === clicked.trackId;
    const sameGroup = clicked.groupId != null && a.groupId === clicked.groupId;
    if (sameTrack || sameGroup) out.add(a.id);
  }
  return out;
}

/** Returns ``a`` with these words on it, or with no text when ``words`` is empty. */
export function withText(a: EditorAnnotation, words: string): EditorAnnotation {
  if (words) return { ...a, text: words };
  const { text: _gone, ...rest } = a;
  return rest;
}

/** The words written on a shape's object, read from any shape of the object that has them. */
export function textOfObject(
  annotations: readonly EditorAnnotation[],
  clicked: EditorAnnotation,
  userId: string | undefined,
): string {
  if (clicked.text) return clicked.text;
  const ids = shapesOfObject(annotations, clicked, userId);
  return annotations.find((a) => ids.has(a.id) && a.text)?.text ?? '';
}
