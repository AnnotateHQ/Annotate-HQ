/**
 * What a save sends: only what changed since the server last had this
 * person's layer, in as many requests as needed.
 *
 * One request may contain at most 5,000 shapes, so sending the whole layer
 * with every save would make a large layer (an object detector run on every
 * frame of a video, for example) impossible to save. A save therefore sends
 * the rows added or changed and lists the ids of the rows deleted (the
 * server's `changes_only` mode); everything else stays on the server as it is.
 *
 * "Changed" is judged against the row as last loaded or saved. Annotations
 * are immutable objects (every edit makes a new one), so an unchanged row is
 * the same object that was stored then, and only the others are compared by
 * content.
 */
import type { AnnotationPayload } from '@/api/annotations';
import type { EditorAnnotation } from '@/stores/editor/types';

/** The most shapes one save request may contain (backend MAX_SAVE_ENTRIES). */
export const SHAPES_PER_REQUEST = 5000;
/** The most entries one request may contain, event tags and texts included
 *  (backend MAX_SAVE_REQUEST_ENTRIES). */
const ENTRIES_PER_REQUEST = 10_000;
/** The largest request body sent, in bytes, below the server's 48 MB limit. */
export const BYTES_PER_REQUEST = 32_000_000;

/** The annotation as a save sends it, its version included. */
export function toPayload(ann: EditorAnnotation, sampleId: string): AnnotationPayload {
  return {
    // Lets the server update the row in place instead of replacing it, so a
    // reviewer's verdict on it survives the save.
    id: ann.id,
    sample_id: sampleId,
    label_id: ann.labelId,
    frame_number: ann.frameNumber,
    annotation_type: ann.type,
    geometry: {
      points: ann.geometry,
      ...(ann.frameStart != null ? { frame_start: ann.frameStart } : {}),
      ...(ann.frameEnd != null ? { frame_end: ann.frameEnd } : {}),
      ...(ann.text != null ? { text: ann.text } : {}),
    },
    source: ann.source ?? 'manual',
    track_id: ann.trackId ?? undefined,
    confidence: ann.confidence ?? undefined,
    group_id: ann.groupId ?? undefined,
    instance_id: ann.instanceId ?? undefined,
    adjudicates_id: ann.adjudicatesId ?? undefined,
    // Always sent, so every row states whether it is in the final set.
    is_final: ann.isFinal ?? false,
    // The version this page last saw, so a newer one is not saved over.
    base_updated_at: ann.serverUpdatedAt ?? undefined,
  };
}

const contents = new WeakMap<EditorAnnotation, string>();

/** The row's content as a string, without its id and version: equal for two
 *  objects that a save would store the same way. Cached per object, since
 *  annotation objects never change. */
export function contentOf(ann: EditorAnnotation): string {
  let key = contents.get(ann);
  if (key === undefined) {
    const { id: _id, base_updated_at: _v, sample_id: _s, ...rest } = toPayload(ann, '');
    key = JSON.stringify(rest);
    contents.set(ann, key);
  }
  return key;
}

/**
 * Whether `now` contains an edit that `seen` (the same layer a moment before)
 * did not: a row added, removed or changed in what a save stores. A row only
 * handed to another owner does not count, so that the final set being taken
 * over by someone else during a save does not show "Edits made while saving
 * are not saved yet" when nothing was edited.
 */
export function editedSince(
  seen: readonly EditorAnnotation[],
  now: readonly EditorAnnotation[],
): boolean {
  if (now === seen) return false;
  if (now.length !== seen.length) return true;
  return now.some((a, i) => {
    const b = seen[i]!;
    return a !== b && (a.id !== b.id || contentOf(a) !== contentOf(b));
  });
}

/** Whether ``ann`` differs from the row the server has under its id. */
export function changedSince(ann: EditorAnnotation, saved: EditorAnnotation | undefined): boolean {
  return saved === undefined || (saved !== ann && contentOf(saved) !== contentOf(ann));
}

export interface SavePlan {
  /** Rows to send: new ones and changed ones. */
  changed: EditorAnnotation[];
  /** Ids to delete on the server. */
  deletions: string[];
}

/**
 * What a save of ``mine`` (the person's layer as it is now) sends.
 *
 * - ``saved``: each row as the server last had it, by id.
 * - ``known``: the ids known to be on the server. ``skip``: the known ids a
 *   save must leave alone (the final set's rows, while the person does not
 *   have the final set).
 * - ``maybeSaved``: ids sent by a save that failed without a reply, which may
 *   or may not be on the server. They are deleted along with the rest if the
 *   person has removed them since.
 */
export function planSave(
  mine: EditorAnnotation[],
  saved: Map<string, EditorAnnotation>,
  known: Set<string>,
  skip: Set<string>,
  maybeSaved: Set<string>,
): SavePlan {
  const here = new Set(mine.map((a) => a.id));
  const changed = mine.filter((a) => changedSince(a, saved.get(a.id)));
  const deletions = [
    ...[...known].filter((id) => !here.has(id) && !skip.has(id)),
    ...[...maybeSaved].filter((id) => !here.has(id) && !known.has(id)),
  ];
  return { changed, deletions };
}

const isShape = (a: EditorAnnotation) => a.type !== 'tag' && a.type !== 'text';

/** Bytes one deletion adds to its request: its id in the list of known ids,
 *  and again with its version. */
const BYTES_PER_DELETION = 120;
const NON_ASCII = /[\u0080-\uffff]/g;

/** An upper bound on a string's size in the UTF-8 request body, counting
 *  every character outside ASCII as 3 bytes. Counting characters instead would
 *  underestimate Chinese or Japanese text, and the server would refuse the
 *  request as too large. */
function utf8Size(s: string): number {
  return s.length + 2 * (s.match(NON_ASCII)?.length ?? 0);
}

/** Splits ``changed`` into batches that each fit in one request, in order.
 *  There is always at least one batch, empty when there is nothing to send (a
 *  save of deletions only). ``deletions`` is the number of row deletions sent
 *  with the first request. */
export function batchesOf(changed: EditorAnnotation[], deletions = 0): EditorAnnotation[][] {
  const batches: EditorAnnotation[][] = [];
  let current: EditorAnnotation[] = [];
  let shapes = 0;
  let bytes = deletions * BYTES_PER_DELETION;
  for (const ann of changed) {
    const size = utf8Size(contentOf(ann)) + 120;
    if (
      current.length >= ENTRIES_PER_REQUEST ||
      (isShape(ann) && shapes >= SHAPES_PER_REQUEST) ||
      // When the deletions alone fill the first request, it is sent with
      // them only.
      (bytes > 0 && bytes + size > BYTES_PER_REQUEST)
    ) {
      batches.push(current);
      current = [];
      shapes = 0;
      bytes = 0;
    }
    current.push(ann);
    if (isShape(ann)) shapes += 1;
    bytes += size;
  }
  batches.push(current);
  return batches;
}
