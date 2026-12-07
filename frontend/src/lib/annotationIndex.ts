import type { EditorAnnotation } from '@/stores/editor/types';

/**
 * Lookups into the editor's annotations that avoid scanning the whole list.
 *
 * A layer can contain 200,000 annotations (a detector run on every frame). The
 * canvas, the side panels and the page need the current frame's shapes or the
 * selected annotation on every frame change, and scanning the full list each
 * time makes stepping through such a layer about three times slower. Each
 * version of the list is indexed once, the first time it is queried, and the
 * index is dropped together with the list. Every change to the annotations
 * creates a new list, so an index never goes stale.
 */
interface Index {
  /** Each annotation's place in the list, by id. */
  at?: Map<string, number>;
  /** The annotations of each frame, by their own frame, in list order. */
  byFrame?: Map<number, EditorAnnotation[]>;
  /** Those that can cover more than their own frame: texts, and tags with a span. */
  spans?: EditorAnnotation[];
}

const indexes = new WeakMap<readonly EditorAnnotation[], Index>();

function indexOf(list: readonly EditorAnnotation[]): Index {
  let index = indexes.get(list);
  if (!index) {
    index = {};
    indexes.set(list, index);
  }
  return index;
}

function places(list: readonly EditorAnnotation[]): Map<string, number> {
  const index = indexOf(list);
  if (!index.at) {
    const at = new Map<string, number>();
    // For a repeated id, keep the first occurrence, as Array.find would.
    for (let i = list.length - 1; i >= 0; i--) at.set(list[i]!.id, i);
    index.at = at;
  }
  return index.at;
}

/** The annotation with this id, as `list.find((a) => a.id === id)`. */
export function annotationById(
  list: readonly EditorAnnotation[],
  id: string | null | undefined,
): EditorAnnotation | undefined {
  if (id == null) return undefined;
  const i = places(list).get(id);
  return i === undefined ? undefined : list[i];
}

/** The annotations whose own frame is `frame`, in list order, as
 *  `list.filter((a) => a.frameNumber === frame)`. */
export function annotationsOnFrame(
  list: readonly EditorAnnotation[],
  frame: number,
): readonly EditorAnnotation[] {
  const index = indexOf(list);
  if (!index.byFrame) {
    const byFrame = new Map<number, EditorAnnotation[]>();
    for (const a of list) {
      const on = byFrame.get(a.frameNumber);
      if (on) on.push(a);
      else byFrame.set(a.frameNumber, [a]);
    }
    index.byFrame = byFrame;
  }
  return index.byFrame.get(frame) ?? [];
}

/** Texts and spanned tags: the few that may cover frames other than their own. */
export function spanningAnnotations(
  list: readonly EditorAnnotation[],
): readonly EditorAnnotation[] {
  const index = indexOf(list);
  index.spans ??= list.filter(
    (a) => a.type === 'text' || (a.type === 'tag' && a.frameStart != null && a.frameEnd != null),
  );
  return index.spans;
}

/** The annotations on a frame, either because they belong to that frame or
 *  because their span covers it. The candidates are the frame's own
 *  annotations and the spanning ones, `covers` decides which to keep, and each
 *  appears once, in list order. */
export function annotationsCovering(
  list: readonly EditorAnnotation[],
  frame: number,
  covers: (a: EditorAnnotation) => boolean,
): EditorAnnotation[] {
  const found = new Set<EditorAnnotation>();
  for (const a of annotationsOnFrame(list, frame)) if (covers(a)) found.add(a);
  for (const a of spanningAnnotations(list)) if (covers(a)) found.add(a);
  if (found.size < 2) return [...found];
  const at = places(list);
  return [...found].sort((a, b) => (at.get(a.id) ?? 0) - (at.get(b.id) ?? 0));
}
