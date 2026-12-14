import { create } from 'zustand';
import type { Point } from '@/lib/geometry';
import { isOwnAnnotation } from '@/lib/annotationOwnership';
import { mergedClips, type Clip } from '@/lib/sampleClips';
import { MAX_ANNOTATIONS_PER_PERSON, RANGE_OVER_LIMIT } from '@/lib/saveLimits';
import { SHAPE_TEXT_MAX, shapesOfObject, withText } from '@/lib/shapeText';
import { useAuthStore } from '../authStore';
import { isTrackedObject, trackedFramesIn, trackedUnder, useTrackingStore } from './trackingStore';
import type { EditorAnnotation, HistoryEntry } from './types';
import { useToastStore } from '../toastStore';
import { frameNaming } from '../../lib/frameNaming';
import { newId } from '@/lib/newId';

/** Whether an annotation is a shape: anything except an event tag or a text. */
const isShape = (a: Pick<EditorAnnotation, 'type'> | undefined): boolean =>
  !!a && a.type !== 'tag' && a.type !== 'text';

/** An annotation as a patch would leave it, when the patch changes its type or
 *  label (a relabel into a locked label is refused too), else undefined. */
function changedTo(
  a: EditorAnnotation | undefined,
  patch: Partial<EditorAnnotation>,
): Pick<EditorAnnotation, 'type' | 'labelId'> | undefined {
  if (!a || (!patch.type && !patch.labelId)) return undefined;
  return { type: patch.type ?? a.type, labelId: patch.labelId ?? a.labelId };
}

let shapesNoticeAt = 0;

/** What the lock looks at: its message, and the labels it covers. */
type ShapeLock = { shapesLocked: string | null; lockedLabelIds: string[] | null };

/** Whether the lock covers this annotation: a shape of a locked label. */
function lockCovers(
  lock: ShapeLock,
  a: Pick<EditorAnnotation, 'type' | 'labelId'> | undefined,
): boolean {
  if (!lock.shapesLocked || !a || !isShape(a)) return false;
  return lock.lockedLabelIds === null || lock.lockedLabelIds.includes(a.labelId);
}

/** Shows why a change was refused, at most once every three seconds, so a drag
 *  or a repeating key does not add one toast per event. */
function lockNotice(message: string): void {
  const now = Date.now();
  if (now - shapesNoticeAt > 3000) {
    shapesNoticeAt = now;
    useToastStore.getState().add('warning', message);
  }
}

/**
 * Whether a change to these annotations must be refused because their shapes
 * are locked (shapesLocked). The shapes of the labels a Track run of the user
 * tracks are locked while it runs on this sample, because the run reads and
 * writes them. Other labels, events and texts can still be changed.
 */
function shapesRefused(
  lock: ShapeLock,
  affected: (Pick<EditorAnnotation, 'type' | 'labelId'> | undefined)[],
): boolean {
  if (!lock.shapesLocked || !affected.some((a) => lockCovers(lock, a))) return false;
  lockNotice(lock.shapesLocked);
  return true;
}

/** Whether going from one snapshot to the other changes a shape the lock covers. */
function changesLockedShapes(
  lock: ShapeLock,
  from: EditorAnnotation[],
  to: EditorAnnotation[],
): boolean {
  const before = new Map(from.map((a) => [a.id, a]));
  const after = new Map(to.map((a) => [a.id, a]));
  for (const [id, a] of after) {
    const was = before.get(id);
    if (was !== a && (lockCovers(lock, a) || lockCovers(lock, was))) return true;
  }
  for (const [id, a] of before) if (!after.has(id) && lockCovers(lock, a)) return true;
  return false;
}

const MAX_UNDO = 20;

export interface UndoDiff {
  added: EditorAnnotation[];
  removed: EditorAnnotation[];
  /** Annotations present in both snapshots under the same id but as different
   *  objects: a moved shape, a dragged vertex, a relabel. Snapshots share
   *  object references for untouched annotations (every mutator replaces only
   *  what it changes, and applyServerIds renames through a per-object cache),
   *  so a different reference means exactly that this step changed it. */
  modified: EditorAnnotation[];
}

/** What changed between two annotation snapshots. A geometry edit keeps the
 *  annotation's id, so comparing ids alone would miss it. Callers need to see
 *  such edits: an edit can only be made in the workspace mode (Shapes or
 *  Events) that shows it, but Ctrl+Z can be pressed in the other mode, where
 *  the undo would change something out of sight. */
function diffSnapshots(before: EditorAnnotation[], after: EditorAnnotation[]): UndoDiff {
  const beforeById = new Map(before.map((a) => [a.id, a]));
  const afterIds = new Set(after.map((a) => a.id));
  return {
    added: after.filter((a) => !beforeById.has(a.id)),
    removed: before.filter((a) => !afterIds.has(a.id)),
    modified: after.filter((a) => {
      const prev = beforeById.get(a.id);
      return prev !== undefined && prev !== a;
    }),
  };
}

interface AnnotationState {
  annotations: EditorAnnotation[];
  /**
   * When true, the editing actions below are refused: adding, changing and
   * deleting annotations, undo and redo, drawing points and history entries.
   * Set while the person is an annotator on a sample that is under review or
   * approved, which the server refuses writes to, and while the sample's
   * saved annotations are still loading. The tools, shortcuts and AI results
   * go through those actions. Code that replaces the set wholesale
   * (`setAnnotations`, the editor's load, an import, a propagation result
   * written with setState) is not covered and checks `readOnly` itself.
   */
  readOnly: boolean;
  /** The sentence shown to the user when an action is refused while read-only. */
  readOnlyMessage: string;
  /** True when read-only lasts only a moment, while the video loads the frame
   *  shown. Gestures are refused meanwhile, but results of work started
   *  earlier (a propagation's masks, accepted tracked shapes) are still added. */
  readOnlyTransient: boolean;
  setReadOnly: (v: boolean, message?: string, transient?: boolean) => void;
  /** Why shapes cannot be changed now, or null when they can. The shapes of
   *  the labels a Track run of the user tracks are locked while it runs on
   *  this sample, because the run reads and writes them as it goes. Set by the
   *  editor page. */
  shapesLocked: string | null;
  /** The labels whose shapes are locked: null for every label. Other labels,
   *  events and texts can still be changed. */
  lockedLabelIds: string[] | null;
  setShapesLocked: (message: string | null, labelIds?: string[] | null) => void;
  setAnnotations: (anns: EditorAnnotation[]) => void;
  /** Clear the work of the previously opened sample: its annotations, its undo
   *  history and any drawing or polygon extension in progress. The fields are
   *  set directly rather than through clearDrawingPoints, which would put a
   *  polygon being extended back into the list, and the next save would then
   *  store it on the new sample. */
  resetForSample: () => void;
  addAnnotation: (ann: EditorAnnotation) => void;
  /** Whether what the user draws goes into the sample's final set, which is
   *  the case when they review the sample and have its final set. Set by the
   *  editor page. */
  finalLayer: boolean;
  setFinalLayer: (on: boolean) => void;
  /** The sample is approved, so its final set (for those who see it) is fixed.
   *  Set by the editor page. */
  finalFrozen: boolean;
  setFinalFrozen: (on: boolean) => void;
  /** Why the final set's shapes cannot be changed here, when they cannot
   *  (another reviewer has the final set, nobody has it, or the sample is
   *  approved). */
  finalLockedReason: string;
  setFinalLockedReason: (reason: string) => void;
  /** Give the final set's rows on this page to `owner`, as the server records
   *  them: the reviewer who has the final set can edit them, everyone else
   *  sees them read-only. This is not an edit, so it neither marks the page
   *  dirty nor adds an undo step. */
  assignFinal: (owner: string) => void;
  /** Gives the annotations of each label in `looks` its current name and
   *  colour (a label renamed or recoloured while the page is open), in the
   *  undo history too. Not an edit: an annotation is saved with its label's
   *  id only. */
  applyLabelLooks: (looks: ReadonlyMap<string, { name: string; color: string }>) => void;
  updateAnnotation: (id: string, patch: Partial<EditorAnnotation>) => void;
  updateAnnotationSilent: (id: string, patch: Partial<EditorAnnotation>) => void;
  /** Add without an undo entry, for an operation that has already taken its
   *  one snapshot (pushUndo) and changes several annotations, such as a cut
   *  with the slice tool or the parts of one AI mask, so that one Ctrl+Z undoes
   *  all of it. */
  addAnnotationSilent: (ann: EditorAnnotation) => void;
  /** Add tracked shapes when their frames are shown (useAcceptTracked): into
   *  the final set while the user has it (only its objects are accepted then),
   *  else into the user's own layer. Without an undo entry: Ctrl+Z undoes the
   *  user's own last change, and a tracked shape removed by an undo would be
   *  added again the next time its frame is shown. Returns false when
   *  refused: read-only, or the user's annotations on the sample would exceed
   *  the per-person limit. */
  acceptTracked: (pieces: EditorAnnotation[]) => boolean;
  /** Show or hide an annotation locally. This is view state only and does not
   *  mark the page dirty. */
  setAnnotationVisibility: (id: string, visible: boolean) => void;
  removeAnnotation: (id: string) => void;
  /** Replace some shapes with others as one undo step, as when a CT object is
   *  corrected on another view (lib/scanCorrect). Returns false when refused:
   *  read-only, shapes locked, or over the per-person annotation limit. */
  replaceShapes: (removed: string[], added: EditorAnnotation[]) => boolean;
  /** Give several shapes new outlines as one undo step, as when the points of
   *  every outline of a label are reduced at once (ShapeBar). One pass over
   *  the annotations, however many change. Returns false when refused:
   *  read-only, or shapes locked. */
  reshapeMany: (geometries: ReadonlyMap<string, Point[]>) => boolean;
  /** Outlines drawn in place of some shapes' own while the points slider of
   *  the shape bar is moved, by annotation id; null when none are. Not an
   *  edit: nothing changes until Apply. */
  outlinePreview: ReadonlyMap<string, Point[]> | null;
  setOutlinePreview: (preview: ReadonlyMap<string, Point[]> | null) => void;
  /** Delete the shapes of one tracked object that the user may change (every
   *  part of it: their own rows, or final-set rows while they have the final
   *  set; a track's rows are all in one of those layers), on every frame or
   *  only on frames `from` to `to`.
   *  With `decline`, the object's tracked shapes on those frames are declined
   *  too, so they are not accepted again when their frames are shown; without
   *  it, the caller has already ended or deleted the object. `only`, when
   *  given, limits the deletion to the shapes it accepts (for example, a run
   *  that replaces model output keeps what the user drew). One undo step.
   *  Returns how many shapes were deleted. */
  removeTrack: (
    trackId: string,
    from?: number,
    to?: number,
    decline?: boolean,
    only?: (a: EditorAnnotation) => boolean,
  ) => number;
  /** Set a text (such as "left hand") on the object a shape belongs to, that
   *  is, on every shape of that object on every frame (shapesOfObject). An
   *  empty text removes it. Setting a text does not count as editing the
   *  shape, so a tracked shape keeps its source. One undo step. Returns how
   *  many shapes changed. */
  setObjectText: (id: string, text: string) => number;
  /** Delete the user's own annotations of `labelId` that fall in
   *  [fromFrame, toFrame] (events match on span overlap), and decline the
   *  user's tracked shapes of that label there. A tag spanning frames outside
   *  the window is cut, not removed: what lies outside stays tagged. Pass
   *  `groupId` to limit it to one object (group). Returns the number of
   *  annotations removed or cut plus the tracked shapes declined. Undoable. */
  deleteAnnotationsInRange: (
    labelId: string,
    fromFrame: number,
    toFrame: number,
    groupId?: number | null,
  ) => number;
  /** Tag every frame of [from, to] with `label`: one tag (frameStart..frameEnd)
   *  for each stretch of frames the user has not tagged with it yet, however
   *  long. When `allowedFrames` is set (keyframe-sampled clips), only those
   *  frames are tagged, one tag each, because the frames between them are not
   *  part of the sample. When `clips` is set, only frames inside the clips are
   *  tagged and no tag spans the gap between two clips. All tags share one
   *  group and instance and are undone as one step. Returns the number of
   *  frames tagged, or RANGE_OVER_LIMIT (saveLimits; eventRangeRefusal turns
   *  it into a message). */
  addEventRange: (
    label: { id: string; name: string; color: string },
    from: number,
    to: number,
    allowedFrames?: number[] | null,
    clips?: Clip[] | null,
  ) => number;

  selectedAnnotationId: string | null;
  setSelectedAnnotationId: (id: string | null) => void;

  drawingPoints: Point[];
  setDrawingPoints: (pts: Point[]) => void;
  addDrawingPoint: (pt: Point) => void;
  clearDrawingPoints: () => void;

  undoStack: HistoryEntry[];
  redoStack: HistoryEntry[];
  pushUndo: () => void;
  /** Revert or reapply one step. Returns what changed (by id) so callers can
   *  tell when the step is not visible in the current workspace mode: history
   *  covers both modes, and the user must be told about a change in the hidden
   *  one. While a shape is being drawn, undo removes its last point instead
   *  (see the action). */
  undo: () => UndoDiff | null;
  redo: () => UndoDiff | null;
  /** After a save, rename annotations to the ids the server assigned, in the
   *  current set and also throughout the undo history and the selection and
   *  hover pointers. A save changes ids without changing content. Old ids left
   *  in the history would make the first undo after Ctrl+S look as if the
   *  whole saved set had been rewritten, and would restore annotations under
   *  ids the server does not know. */
  applyServerIds: (
    assigned: Map<string, { id: string; createdById: string | null; updatedAt?: string | null }>,
  ) => void;
  /** The last save's renames, from old id to server id. A gesture in progress
   *  when the save's reply arrives still refers to the old id, so
   *  useCanvasInteractions and VideoPropagationPanel use this map to follow
   *  their shapes to the new id. */
  renamedIds: Record<string, string>;

  isDirty: boolean;
  setIsDirty: (v: boolean) => void;
  isSaving: boolean;
  setIsSaving: (v: boolean) => void;

  hoveredAnnotationId: string | null;
  setHoveredAnnotationId: (id: string | null) => void;
  hoveredVertex: { annotationId: string; index: number } | null;
  setHoveredVertex: (v: { annotationId: string; index: number } | null) => void;

  editingShape: { id: string; type: 'move' | 'resize' | 'vertex'; vertexIndex?: number } | null;
  setEditingShape: (
    v: { id: string; type: 'move' | 'resize' | 'vertex'; vertexIndex?: number } | null,
  ) => void;

  isShiftDrawing: boolean;
  setIsShiftDrawing: (v: boolean) => void;

  // Source annotation when extending a polygon from a vertex (preserves label/group)
  extendSource: EditorAnnotation | null;
  /** Start extending `ann` from one of its vertices: the polygon comes off the
   *  canvas and `outline` (its vertices, from the one clicked) becomes the
   *  drawing. Takes a single undo snapshot for the whole extension. */
  startExtension: (ann: EditorAnnotation, outline: Point[]) => void;
  /** Finish the extension in progress: the same annotation (same id) comes
   *  back with `geometry` as its outline, within the undo step taken at the
   *  start. Returns false when no extension is in progress (the caller then
   *  adds a new polygon). */
  finishExtension: (geometry: Point[]) => boolean;

  nextGroupId: number;
  instanceCounters: Record<string, number>;
  /** Start the group / instance counters above every id already in `anns`. */
  seedIdentityCounters: (anns: EditorAnnotation[]) => void;
  getNextGroupAndInstance: (labelId: string) => { groupId: number; instanceId: number };
}

/** The frames a tag covers, inclusive: its span, or its own frame. */
export function tagSpan(a: EditorAnnotation): [number, number] {
  if (a.frameStart != null && a.frameEnd != null) {
    return [Math.min(a.frameStart, a.frameEnd), Math.max(a.frameStart, a.frameEnd)];
  }
  return [a.frameNumber, a.frameNumber];
}

/** The frame stretches some tags cover, in order, with stretches that overlap
 *  or touch merged into one. */
export function tagStretches(tags: EditorAnnotation[]): [number, number][] {
  return mergedClips(tags.map(tagSpan));
}

/** The video stretches that tags on a sample of sampled frames (such as one
 *  at 1 fps) stand for. A sampled frame stands for the video up to the next
 *  one, so tags on neighbouring sampled frames make one stretch, which ends
 *  just before the next sampled frame, or at `end` after the last one. */
export function sampledTagStretches(
  tags: EditorAnnotation[],
  frames: number[],
  end: number,
): [number, number][] {
  const tagged = tagStretches(tags);
  const sorted = [...frames].sort((a, b) => a - b);
  const out: [number, number][] = [];
  const holding = new Set<number>();
  let at = 0;
  let start: number | null = null;
  for (const f of sorted) {
    while (at < tagged.length && tagged[at]![1] < f) at++;
    const inTag = at < tagged.length && tagged[at]![0] <= f;
    if (inTag) holding.add(at);
    if (inTag && start === null) start = f;
    else if (!inTag && start !== null) {
      out.push([start, f - 1]);
      start = null;
    }
  }
  if (start !== null) {
    // Before the video's length is known, the stretch ends at its last frame.
    const last = Number.isFinite(end) ? end : sorted[sorted.length - 1]!;
    out.push([start, Math.max(start, last)]);
  }
  // A tag on no sampled frame, such as one imported, keeps its own frames.
  return mergedClips([...out, ...tagged.filter((_, i) => !holding.has(i))]);
}

/** The frames of [lo, hi] that no `covered` span includes, as stretches of
 *  consecutive frames. Computed from the spans rather than frame by frame,
 *  since an hour of video at 60 fps has 216,000 frames. */
function freeStretches(lo: number, hi: number, covered: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  let next = lo;
  for (const [s, e] of [...covered].sort((a, b) => a[0] - b[0])) {
    if (e < next) continue;
    if (s > hi) break;
    if (s > next) out.push([next, s - 1]);
    next = e + 1;
    if (next > hi) return out;
  }
  if (next <= hi) out.push([next, hi]);
  return out;
}

/** A copy of tag `a` reduced to frames [start, end], under `id`. A one-frame
 *  result is stored as a single-frame tag without a span, the kind that
 *  pressing the label again on that frame removes. A copy under a new id has
 *  no server version yet. */
function tagPart(a: EditorAnnotation, start: number, end: number, id: string): EditorAnnotation {
  return {
    ...a,
    id,
    frameNumber: start,
    frameStart: end > start ? start : null,
    frameEnd: end > start ? end : null,
    ...(id === a.id ? {} : { serverUpdatedAt: null }),
  };
}

/** Whether an annotation of `labelId` falls within the frame window [lo, hi].
 *  When `groupId` is given, also require the annotation to be in that group (so a
 *  single object can be deleted without touching other objects of the label).
 *  Shapes match on their frame; events (tags) and texts match if their span
 *  overlaps. */
export function annotationMatchesRange(
  a: EditorAnnotation,
  labelId: string,
  lo: number,
  hi: number,
  groupId?: number | null,
): boolean {
  if (a.labelId !== labelId) return false;
  if (groupId != null && a.groupId !== groupId) return false;
  if (a.type === 'tag' || a.type === 'text') {
    const s = a.frameStart ?? a.frameNumber;
    const e = a.frameEnd ?? a.frameNumber;
    return s <= hi && e >= lo;
  }
  return a.frameNumber >= lo && a.frameNumber <= hi;
}

/** The user's tag of `labelId` on `frame`, as the Labels tab uses it.
 *  `single` is a tag of that one frame (pressing the label again removes it).
 *  `inRange` is true when a tag spanning several frames covers the frame; such
 *  a tag is left alone, because one key press must not cut a range. Other
 *  raters' tags are ignored, since each rater's layer is their own. */
export function ownTagOnFrame(
  annotations: EditorAnnotation[],
  labelId: string,
  frame: number,
  uid: string | undefined,
): { single: EditorAnnotation | null; inRange: boolean } {
  let single: EditorAnnotation | null = null;
  let inRange = false;
  for (const a of annotations) {
    if (a.type !== 'tag' || a.labelId !== labelId || !isOwnAnnotation(a, uid)) continue;
    if (a.frameStart != null && a.frameEnd != null) {
      if (frame >= a.frameStart && frame <= a.frameEnd) inRange = true;
    } else if (a.frameNumber === frame && !single) {
      single = a;
    }
  }
  return { single, inRange };
}

/** The user's tag of `labelId` spanning several frames that covers `frame`,
 *  as [first, last]; null when there is none. */
export function ownRangeOnFrame(
  annotations: EditorAnnotation[],
  labelId: string,
  frame: number,
  uid: string | undefined,
): [number, number] | null {
  for (const a of annotations) {
    if (a.type !== 'tag' || a.labelId !== labelId || a.frameStart == null || a.frameEnd == null)
      continue;
    if (!isOwnAnnotation(a, uid)) continue;
    const [s, e] = tagSpan(a);
    if (frame >= s && frame <= e) return [s, e];
  }
  return null;
}

/** The message shown when pressing a label on a frame inside the user's own
 *  range of that label does nothing, because one key press must not cut a
 *  range. */
export function insideRangeNotice(labelName: string, [s, e]: [number, number]): string {
  const n = frameNaming();
  return (
    `This ${n.word} is already tagged \u201c${labelName}\u201d, by your range of ${n.span(s, e)}. ` +
    `To take ${n.words} out of it, use Delete across ${n.words}.`
  );
}

const DEFAULT_READ_ONLY_MESSAGE = 'This sample cannot be edited right now.';

/** A new annotation as it is added: it goes into the final set while the
 *  user has the final set, unless the annotation already sets isFinal (as a
 *  copy of an existing one does). */
function asDrawnNow(ann: EditorAnnotation, finalLayer: boolean): EditorAnnotation {
  return finalLayer && ann.isFinal === undefined ? { ...ann, isFinal: true } : ann;
}

/** The polygon an extension produces: the original annotation, with the same
 *  id and every other field, and its new outline. Keeping the id (as a vertex
 *  drag does) means the save updates the row instead of deleting it, so a
 *  reviewer's verdict on it, the link from a correction of it, and the link
 *  from a reviewer's correction to what it corrects are all kept. */
function extendedAnnotation(src: EditorAnnotation, geometry: Point[]): EditorAnnotation {
  return { ...src, geometry, visible: true };
}

/** The sources of shapes a model made: the object detector, TotalSegmentator,
 *  Track and Propagate, and AI Segment. */
const MODEL_SOURCES: ReadonlySet<EditorAnnotation['source']> = new Set([
  'detected',
  'segmented',
  'propagated',
  'sam2',
]);

/** `a` with `patch` applied. A shape a model made becomes the user's own
 *  ('manual') once they move, reshape or relabel it, whatever the model. A
 *  later run of the model does not replace a correction: detection and
 *  TotalSegmentator leave it, Track continues from it as a fix of its object,
 *  and Propagate leaves the frame as corrected (commitPropagation). */
function edited(a: EditorAnnotation, patch: Partial<EditorAnnotation>): EditorAnnotation {
  const next = { ...a, ...patch };
  const changed =
    patch.source === undefined &&
    (('geometry' in patch && patch.geometry !== a.geometry) ||
      ('labelId' in patch && patch.labelId !== a.labelId) ||
      ('frameNumber' in patch && patch.frameNumber !== a.frameNumber));
  if (changed && MODEL_SOURCES.has(a.source)) {
    next.source = 'manual';
    // The detector's score applies to the box it found, not to the edited one.
    next.confidence = null;
  }
  return next;
}

/** Decline the tracked shapes behind the user's deleted shapes. When the user
 *  deletes their shape of a tracked object and has no other shape of that
 *  object left on that frame, the object's tracked shape there is declined;
 *  otherwise useAcceptTracked would accept it again as soon as the frame is
 *  shown. The same applies to the tracked shape that matches a shape the user
 *  drew on a keyframe (trackedUnder), and to the pairs given in `also`. */
function declineDeleted(
  before: readonly EditorAnnotation[],
  after: readonly EditorAnnotation[],
  uid: string | undefined,
  also: [string, number][] = [],
) {
  const gone = new Set<string>(also.map(([id, frame]) => `${id}:${frame}`));
  const kept = new Set(after.map((a) => a.id));
  for (const a of before) {
    if (kept.has(a.id) || !isOwnAnnotation(a, uid)) continue;
    if (a.trackId && isTrackedObject(a.trackId)) gone.add(`${a.trackId}:${a.frameNumber}`);
    else if (!a.trackId) {
      for (const [id, frame] of trackedUnder(a, uid, before)) gone.add(`${id}:${frame}`);
    }
  }
  if (gone.size === 0) return;
  for (const a of after) {
    if (a.trackId && isOwnAnnotation(a, uid)) gone.delete(`${a.trackId}:${a.frameNumber}`);
  }
  useTrackingStore.getState().decline(
    [...gone].map((key) => {
      const at = key.lastIndexOf(':');
      return [key.slice(0, at), Number(key.slice(at + 1))] as [string, number];
    }),
  );
}

export const useAnnotationStore = create<AnnotationState>((set, get) => ({
  annotations: [],
  readOnly: false,
  readOnlyMessage: DEFAULT_READ_ONLY_MESSAGE,
  readOnlyTransient: false,
  setReadOnly: (v, message, transient = false) =>
    set({
      readOnly: v,
      readOnlyMessage: message ?? DEFAULT_READ_ONLY_MESSAGE,
      readOnlyTransient: v && transient,
    }),
  setAnnotations: (anns) => set({ annotations: anns }),
  resetForSample: () =>
    set({
      annotations: [],
      isDirty: false,
      undoStack: [],
      redoStack: [],
      extendSource: null,
      drawingPoints: [],
      outlinePreview: null,
    }),
  shapesLocked: null,
  lockedLabelIds: null,
  setShapesLocked: (message, labelIds = null) =>
    set({ shapesLocked: message, lockedLabelIds: message ? labelIds : null }),
  addAnnotation: (ann) => {
    if (get().readOnly) return;
    if (shapesRefused(get(), [ann])) return;
    const state = get();
    state.pushUndo();
    set({ annotations: [...state.annotations, asDrawnNow(ann, state.finalLayer)], isDirty: true });
  },
  finalLayer: false,
  setFinalLayer: (on) => set({ finalLayer: on }),
  finalFrozen: false,
  setFinalFrozen: (on) => set({ finalFrozen: on }),
  finalLockedReason: '',
  setFinalLockedReason: (reason) => set({ finalLockedReason: reason }),
  assignFinal: (owner) =>
    set((s) => {
      const stray = (list: EditorAnnotation[]) =>
        list.some((a) => a.isFinal && a.createdById !== owner);
      const history = [...s.undoStack, ...s.redoStack];
      if (!stray(s.annotations) && !history.some((h) => stray(h.annotations))) return s;
      // Change the owner in the undo history too. Otherwise an undo would bring
      // the rows back with their previous owner, editable again after an
      // approval or a takeover, and the save would leave those edits out. One
      // copy is made per object, as in applyServerIds, so snapshots keep
      // sharing the same objects.
      const moved = new Map<EditorAnnotation, EditorAnnotation>();
      const move = (a: EditorAnnotation): EditorAnnotation => {
        if (!a.isFinal || a.createdById === owner) return a;
        const cached = moved.get(a);
        if (cached) return cached;
        const next = { ...a, createdById: owner };
        moved.set(a, next);
        return next;
      };
      const moveAll = (h: HistoryEntry): HistoryEntry =>
        stray(h.annotations) ? { annotations: h.annotations.map(move) } : h;
      return {
        annotations: s.annotations.map(move),
        undoStack: s.undoStack.map(moveAll),
        redoStack: s.redoStack.map(moveAll),
      };
    }),
  applyLabelLooks: (looks) =>
    set((s) => {
      const stale = (a: EditorAnnotation) => {
        const look = looks.get(a.labelId);
        return !!look && (look.name !== a.labelName || look.color !== a.labelColor);
      };
      const history = [...s.undoStack, ...s.redoStack];
      if (!s.annotations.some(stale) && !history.some((h) => h.annotations.some(stale))) return s;
      // One copy per object, as in assignFinal, so snapshots keep sharing
      // the same objects.
      const copies = new Map<EditorAnnotation, EditorAnnotation>();
      const fix = (a: EditorAnnotation): EditorAnnotation => {
        if (!stale(a)) return a;
        const cached = copies.get(a);
        if (cached) return cached;
        const look = looks.get(a.labelId)!;
        const next = { ...a, labelName: look.name, labelColor: look.color };
        copies.set(a, next);
        return next;
      };
      const fixAll = (h: HistoryEntry): HistoryEntry =>
        h.annotations.some(stale) ? { annotations: h.annotations.map(fix) } : h;
      return {
        annotations: s.annotations.map(fix),
        undoStack: s.undoStack.map(fixAll),
        redoStack: s.redoStack.map(fixAll),
      };
    }),
  updateAnnotation: (id, patch) => {
    if (get().readOnly) return;
    if (
      shapesRefused(get(), [
        get().annotations.find((a) => a.id === id),
        changedTo(
          get().annotations.find((a) => a.id === id),
          patch,
        ),
      ])
    )
      return;
    const state = get();
    state.pushUndo();
    set({
      annotations: state.annotations.map((a) => (a.id === id ? edited(a, patch) : a)),
      isDirty: true,
    });
  },
  updateAnnotationSilent: (id, patch) => {
    if (get().readOnly) return;
    if (
      shapesRefused(get(), [
        get().annotations.find((a) => a.id === id),
        changedTo(
          get().annotations.find((a) => a.id === id),
          patch,
        ),
      ])
    )
      return;
    set((s) => ({
      annotations: s.annotations.map((a) => (a.id === id ? edited(a, patch) : a)),
      isDirty: true,
    }));
  },
  addAnnotationSilent: (ann) => {
    if (get().readOnly) return;
    if (shapesRefused(get(), [ann])) return;
    set((s) => ({
      annotations: [...s.annotations, asDrawnNow(ann, s.finalLayer)],
      isDirty: true,
    }));
  },
  acceptTracked: (pieces) => {
    const s = get();
    if (pieces.length === 0) return true;
    // A transient read-only state (the video loading a frame) only blocks
    // gestures, so accepting still works then.
    if (s.readOnly && !s.readOnlyTransient) return false;
    const uid = useAuthStore.getState().user?.id;
    const layer = s.annotations.filter((a) =>
      a.isFinal ? s.finalLayer : isOwnAnnotation(a, uid),
    ).length;
    // A piece whose id is already in the set replaces that annotation (for
    // example a box becoming SAM2's outline of it), and the save updates that
    // row on the server.
    const held = new Set(s.annotations.map((a) => a.id));
    const byId = new Map(pieces.filter((p) => held.has(p.id)).map((p) => [p.id, p]));
    const added = pieces.filter((p) => !held.has(p.id));
    if (layer + added.length > MAX_ANNOTATIONS_PER_PERSON) return false;
    set({
      annotations: [
        ...s.annotations.map((a) => {
          const piece = byId.get(a.id);
          return piece ? { ...piece, isFinal: s.finalLayer } : a;
        }),
        ...added.map((p) => ({ ...p, isFinal: s.finalLayer })),
      ],
      isDirty: true,
    });
    return true;
  },
  setAnnotationVisibility: (id, visible) => {
    set((s) => ({
      annotations: s.annotations.map((a) => (a.id === id ? { ...a, visible } : a)),
    }));
  },
  removeAnnotation: (id) => {
    if (get().readOnly) return;
    if (shapesRefused(get(), [get().annotations.find((a) => a.id === id)])) return;
    const state = get();
    // An id that is not in the set (a stale hover, a second press on an id
    // already removed) does nothing. Otherwise an empty undo entry would be
    // added and the page marked as having unsaved changes for no change.
    if (!state.annotations.some((a) => a.id === id)) return;
    state.pushUndo();
    const next = state.annotations.filter((a) => a.id !== id);
    set({ annotations: next, isDirty: true });
    declineDeleted(state.annotations, next, useAuthStore.getState().user?.id);
  },
  replaceShapes: (removed, added) => {
    const state = get();
    if (state.readOnly) return false;
    const gone = new Set(removed);
    const leaving = state.annotations.filter((a) => gone.has(a.id));
    if (shapesRefused(state, [...leaving, ...added])) return false;
    if (leaving.length === 0 && added.length === 0) return true;
    const uid = useAuthStore.getState().user?.id;
    const kept = state.annotations.filter((a) => !gone.has(a.id));
    const layer = kept.filter((a) => (a.isFinal ? state.finalLayer : isOwnAnnotation(a, uid)));
    if (layer.length + added.length > MAX_ANNOTATIONS_PER_PERSON) return false;
    state.pushUndo();
    set({
      annotations: [...kept, ...added.map((a) => asDrawnNow(a, state.finalLayer))],
      isDirty: true,
    });
    return true;
  },
  removeTrack: (trackId, from = -Infinity, to = Infinity, decline = false, only) => {
    const state = get();
    if (state.readOnly) return 0;
    const uid = useAuthStore.getState().user?.id;
    const goes = (a: EditorAnnotation) =>
      a.trackId === trackId &&
      a.frameNumber >= from &&
      a.frameNumber <= to &&
      (a.isFinal ? state.finalLayer : isOwnAnnotation(a, uid)) &&
      (!only || only(a));
    if (shapesRefused(state, state.annotations.filter(goes))) return 0;
    const next = state.annotations.filter((a) => !goes(a));
    const removed = state.annotations.length - next.length;
    if (removed > 0) {
      state.pushUndo();
      set({ annotations: next, isDirty: true });
      if (decline) declineDeleted(state.annotations, next, uid);
    }
    return removed;
  },
  setObjectText: (id, text) => {
    const state = get();
    if (state.readOnly) return 0;
    const uid = useAuthStore.getState().user?.id;
    const clicked = state.annotations.find((a) => a.id === id);
    if (!clicked || !isOwnAnnotation(clicked, uid)) return 0;
    const words = text.trim().slice(0, SHAPE_TEXT_MAX);
    const ids = shapesOfObject(state.annotations, clicked, uid);
    const changes = (a: EditorAnnotation) => ids.has(a.id) && (a.text ?? '') !== words;
    const changing = state.annotations.filter(changes);
    if (changing.length === 0) return 0;
    if (shapesRefused(state, changing)) return 0;
    state.pushUndo();
    set({
      annotations: state.annotations.map((a) => (changes(a) ? withText(a, words) : a)),
      isDirty: true,
    });
    return changing.length;
  },
  deleteAnnotationsInRange: (labelId, fromFrame, toFrame, groupId) => {
    if (get().readOnly) return 0;
    const lo = Math.min(fromFrame, toFrame);
    const hi = Math.max(fromFrame, toFrame);
    // While shapes are locked, a range that includes shapes is refused; one
    // with only events or texts can still be deleted.
    if (
      shapesRefused(
        get(),
        get().annotations.filter((a) => annotationMatchesRange(a, labelId, lo, hi, groupId)),
      )
    ) {
      return 0;
    }
    const state = get();
    // Only the user's own annotations are deleted. A reviewer sees every
    // rater's layer, but the save never sends other people's annotations, so
    // removing them here would only hide them until the next reload.
    const uid = useAuthStore.getState().user?.id;
    const remaining: EditorAnnotation[] = [];
    let removed = 0;
    for (const a of state.annotations) {
      if (!(annotationMatchesRange(a, labelId, lo, hi, groupId) && isOwnAnnotation(a, uid))) {
        remaining.push(a);
        continue;
      }
      removed += 1;
      if (a.type !== 'tag' && a.type !== 'text') continue;
      // A long event loses only the stretch deleted. The part before keeps
      // the tag's identity (a reviewer's verdict on it stays); the part
      // after is a new tag, unless there is no part before.
      const [s, e] = tagSpan(a);
      if (s < lo) remaining.push(tagPart(a, s, lo - 1, a.id));
      if (e > hi) remaining.push(tagPart(a, hi + 1, e, s < lo ? newId() : a.id));
    }
    if (removed > 0) {
      state.pushUndo();
      set({ annotations: remaining, isDirty: true });
    }
    // Tracked shapes of the label on those frames are declined too: only those
    // of the given object when a group is given (found through its shapes'
    // trackId), otherwise those of every object of the label.
    const only =
      groupId == null
        ? undefined
        : new Set(
            state.annotations
              .filter((a) => a.groupId === groupId && a.labelId === labelId && a.trackId)
              .map((a) => a.trackId as string),
          );
    // Each deleted shape is counted once: tracked frames already declined are
    // skipped, and those the user had accepted as annotations were counted in
    // `removed` above.
    const { declined } = useTrackingStore.getState();
    const held = new Set(state.annotations.map((a) => `${a.trackId}:${a.frameNumber}`));
    const tracked = trackedFramesIn(labelId, lo, hi, uid, only, state.finalLayer).filter(
      ([id, frame]) => !declined.has(`${id}:${frame}`),
    );
    if (removed > 0 || tracked.length > 0)
      declineDeleted(state.annotations, remaining, uid, tracked);
    return removed + tracked.filter(([id, frame]) => !held.has(`${id}:${frame}`)).length;
  },
  addEventRange: (label, from, to, allowedFrames, clips) => {
    if (get().readOnly) return 0;
    const lo = Math.min(from, to);
    const hi = Math.max(from, to);
    // Skip frames the user has already tagged with this label. Otherwise ranges
    // hidden by the current view, or a range marked twice with [ and ], would
    // add duplicates that only show up in exports and agreement statistics.
    // Other raters' tags are not counted, since each rater's layer is their own.
    const uid = useAuthStore.getState().user?.id;
    const covered = get()
      .annotations.filter(
        (a) => a.type === 'tag' && a.labelId === label.id && isOwnAnnotation(a, uid),
      )
      .map(tagSpan);
    // One tag per stretch, however long: an event is one annotation, not one
    // per frame. The frames of a keyframe-sampled clip are separate pictures,
    // so each is tagged on its own.
    const stretches: [number, number][] = allowedFrames?.length
      ? allowedFrames
          .filter((f) => f >= lo && f <= hi && !covered.some(([s, e]) => f >= s && f <= e))
          .map((f) => [f, f])
      : (clips ?? [[lo, hi] as Clip]).flatMap(([first, last]) =>
          first > hi || last < lo
            ? []
            : freeStretches(Math.max(first, lo), Math.min(last, hi), covered),
        );
    if (stretches.length === 0) return 0;
    const state = get();
    // Refuse to go over the per-person annotation limit: the save sends the
    // user's whole layer (and the final set too, when they have it), and the
    // server would refuse every later save.
    const layer = state.annotations.filter((a) =>
      a.isFinal ? state.finalLayer : isOwnAnnotation(a, uid),
    ).length;
    if (layer + stretches.length > MAX_ANNOTATIONS_PER_PERSON) return RANGE_OVER_LIMIT;
    const { groupId, instanceId } = state.getNextGroupAndInstance(label.id);
    const tags: EditorAnnotation[] = stretches.map(([s, e]) => ({
      id: newId(),
      labelId: label.id,
      labelName: label.name,
      labelColor: label.color,
      frameNumber: s,
      ...(e > s ? { frameStart: s, frameEnd: e } : {}),
      type: 'tag',
      geometry: [],
      groupId,
      instanceId,
      source: 'manual',
      visible: true,
    }));
    state.pushUndo();
    set({
      annotations: [...state.annotations, ...tags.map((t) => asDrawnNow(t, state.finalLayer))],
      isDirty: true,
    });
    return stretches.reduce((n, [s, e]) => n + e - s + 1, 0);
  },

  selectedAnnotationId: null,
  setSelectedAnnotationId: (id) => set({ selectedAnnotationId: id }),

  drawingPoints: [],
  setDrawingPoints: (pts) => {
    // Removing every point of an extension (right-click, one point at a time)
    // ends the extension, and the polygon goes back as it was. An extension
    // left running with no points would be replaced by the next vertex
    // clicked, and the original polygon would be lost from the set and from
    // the save.
    if (pts.length === 0 && get().extendSource) {
      get().clearDrawingPoints();
      return;
    }
    set({ drawingPoints: pts });
  },
  addDrawingPoint: (pt) => {
    if (get().readOnly) return;
    set((s) => ({ drawingPoints: [...s.drawingPoints, pt] }));
  },
  clearDrawingPoints: () => {
    // Extending a polygon takes the original off the canvas and turns its
    // outline into the drawing buffer. Every way of finishing the extension
    // clears extendSource first, so if it is still set here, the drawing was
    // abandoned (Escape, a tool switch) and the original goes back as it was.
    // Otherwise the polygon would be lost, and the next polygon drawn would
    // take its label and group.
    const src = get().extendSource;
    if (src) {
      const { annotations, undoStack } = get();
      // The extension took one undo snapshot when it started (startExtension).
      // If nothing else has changed since, that snapshot is exactly the state
      // to return to, with the polygon in its old place. Restore it and drop
      // the entry, so the next Ctrl+Z does not undo an extension that never
      // happened (which would visibly do nothing).
      const top = undoStack[undoStack.length - 1];
      const rest = top?.annotations.filter((a) => a.id !== src.id);
      if (
        top &&
        rest &&
        rest.length === top.annotations.length - 1 &&
        rest.length === annotations.length &&
        rest.every((a, i) => a === annotations[i])
      ) {
        set({
          drawingPoints: [],
          extendSource: null,
          annotations: top.annotations,
          undoStack: undoStack.slice(0, -1),
        });
        return;
      }
      const present = annotations.some((a) => a.id === src.id);
      set({
        drawingPoints: [],
        extendSource: null,
        ...(present ? {} : { annotations: [...annotations, src] }),
      });
      return;
    }
    set({ drawingPoints: [] });
  },

  undoStack: [],
  redoStack: [],
  reshapeMany: (geometries) => {
    const state = get();
    if (state.readOnly) return false;
    const changing = state.annotations.filter((a) => geometries.has(a.id));
    if (shapesRefused(state, changing)) return false;
    if (changing.length === 0) return true;
    state.pushUndo();
    set((s) => ({
      annotations: s.annotations.map((a) => {
        const geometry = geometries.get(a.id);
        return geometry ? edited(a, { geometry }) : a;
      }),
      isDirty: true,
    }));
    return true;
  },
  outlinePreview: null,
  setOutlinePreview: (preview) => set({ outlinePreview: preview }),
  pushUndo: () => {
    // While read-only nothing can change, so there is no step to record, and
    // an entry would only clear the redo stack.
    if (get().readOnly) return;
    set((s) => ({
      undoStack: [...s.undoStack.slice(-MAX_UNDO + 1), { annotations: s.annotations }],
      redoStack: [],
    }));
  },
  undo: () => {
    if (get().readOnly) return null;
    // Undo during a polygon extension cancels the extension (the polygon goes
    // back as it was) and does nothing else. Undoing history during the
    // extension would put the polygon back while it is still being extended,
    // and finishing would then create a second annotation with the same id.
    if (get().extendSource) {
      get().clearDrawingPoints();
      return null;
    }
    // While a shape is half drawn, undo removes its last point, as in other
    // drawing tools; removing the last point cancels the drawing. Undoing the
    // previous step instead could change a shape on another frame, out of
    // sight, while the drawing stayed on screen.
    const drawing = get().drawingPoints;
    if (drawing.length > 0) {
      set({ drawingPoints: drawing.slice(0, -1) });
      return null;
    }
    const { undoStack, annotations } = get();
    if (undoStack.length === 0) return null;
    const prev = undoStack[undoStack.length - 1]!; // length checked above
    // While shapes are locked, an undo step that changes a shape is refused;
    // a step that changes only events or texts is allowed.
    if (get().shapesLocked && changesLockedShapes(get(), annotations, prev.annotations)) {
      lockNotice(get().shapesLocked!);
      return null;
    }
    set({
      undoStack: undoStack.slice(0, -1),
      redoStack: [...get().redoStack, { annotations }],
      annotations: prev.annotations,
      isDirty: true,
    });
    return diffSnapshots(annotations, prev.annotations);
  },
  redo: () => {
    if (get().readOnly) return null;
    if (get().extendSource) {
      get().clearDrawingPoints();
      return null;
    }
    const { redoStack, annotations } = get();
    if (redoStack.length === 0) return null;
    const next = redoStack[redoStack.length - 1]!; // length checked above
    if (get().shapesLocked && changesLockedShapes(get(), annotations, next.annotations)) {
      lockNotice(get().shapesLocked!);
      return null;
    }
    set({
      redoStack: redoStack.slice(0, -1),
      undoStack: [...get().undoStack, { annotations }],
      annotations: next.annotations,
      isDirty: true,
    });
    return diffSnapshots(annotations, next.annotations);
  },
  applyServerIds: (assigned) =>
    set((s) => {
      // Renames are cached per source object, not computed per call: the same
      // annotation object appears in the current set and in many history
      // snapshots, and they must keep sharing one instance afterwards. Fresh
      // copies per snapshot would make the first undo after a save report
      // every saved annotation as modified, which is what applyServerIds
      // exists to prevent.
      const renamed = new Map<EditorAnnotation, EditorAnnotation>();
      const rename = (a: EditorAnnotation): EditorAnnotation => {
        const to = assigned.get(a.id);
        const target = a.adjudicatesId ? assigned.get(a.adjudicatesId) : undefined;
        if (!to && !target) return a;
        const cached = renamed.get(a);
        if (cached) return cached;
        const next = {
          ...a,
          id: to ? to.id : a.id,
          createdById: to ? (to.createdById ?? a.createdById ?? null) : a.createdById,
          adjudicatesId: target ? target.id : a.adjudicatesId,
          // The server's new version stamp, in the history too: an undo after a
          // save restores content, not the old version stamp. Otherwise the
          // next save would be refused as stale because of this editor's own
          // earlier save.
          serverUpdatedAt: to ? (to.updatedAt ?? a.serverUpdatedAt ?? null) : a.serverUpdatedAt,
        };
        renamed.set(a, next);
        return next;
      };
      // The server may answer a new tag or text with the id of a row this page
      // already has under another object: an identical one saved from another
      // tab, which the server stores as one row. Renaming the new one onto
      // that id would show the row twice, and deleting one would delete both,
      // so the new one is dropped and the existing one is kept.
      const stays = (id: string) => (assigned.get(id)?.id ?? id) === id;
      const held = new Set(s.annotations.filter((a) => stays(a.id)).map((a) => a.id));
      const twinned = new Set(
        [...assigned].filter(([from, to]) => to.id !== from && held.has(to.id)).map(([f]) => f),
      );
      const renameIn = (list: EditorAnnotation[]): EditorAnnotation[] => {
        const ids = twinned.size > 0 ? new Set(list.map((a) => a.id)) : null;
        const kept = ids
          ? list.filter((a) => !(twinned.has(a.id) && ids.has(assigned.get(a.id)!.id)))
          : list;
        return kept.map(rename);
      };
      const renameAll = (h: HistoryEntry): HistoryEntry => ({
        annotations: renameIn(h.annotations),
      });
      const repoint = (id: string | null) => (id && assigned.get(id)?.id) || id;
      const renamedIds: Record<string, string> = {};
      for (const [from, to] of assigned) if (to.id !== from) renamedIds[from] = to.id;
      return {
        renamedIds,
        annotations: renameIn(s.annotations),
        // Rename in the history too, so an id assigned by the save refers to
        // the same annotation in every snapshot. Otherwise the first undo after
        // a save would report the entire saved set as changed.
        undoStack: s.undoStack.map(renameAll),
        redoStack: s.redoStack.map(renameAll),
        // Rename the polygon being extended as well, since a save includes it.
        // With its old version stamp, the next save would be refused as stale.
        extendSource: s.extendSource ? rename(s.extendSource) : null,
        selectedAnnotationId: repoint(s.selectedAnnotationId),
        hoveredAnnotationId: repoint(s.hoveredAnnotationId),
        hoveredVertex: s.hoveredVertex
          ? {
              ...s.hoveredVertex,
              annotationId: repoint(s.hoveredVertex.annotationId) as string,
            }
          : null,
      };
    }),

  renamedIds: {},
  isDirty: false,
  setIsDirty: (v) => set({ isDirty: v }),
  isSaving: false,
  setIsSaving: (v) => set({ isSaving: v }),

  hoveredAnnotationId: null,
  setHoveredAnnotationId: (id) => set({ hoveredAnnotationId: id }),
  hoveredVertex: null,
  setHoveredVertex: (v) => set({ hoveredVertex: v }),

  editingShape: null,
  setEditingShape: (v) => set({ editingShape: v }),

  isShiftDrawing: false,
  setIsShiftDrawing: (v) => set({ isShiftDrawing: v }),

  extendSource: null,
  // The whole extension is one undo step. The snapshot is taken here, and the
  // polygon is removed and added back directly rather than through
  // removeAnnotation and addAnnotation, which would each push a snapshot of
  // their own. One Ctrl+Z after an extension therefore restores the polygon
  // as it was, instead of showing the set without it.
  startExtension: (ann, outline) => {
    if (get().readOnly) return;
    if (shapesRefused(get(), [ann])) return;
    get().pushUndo();
    set((s) => ({
      extendSource: ann,
      annotations: s.annotations.filter((a) => a.id !== ann.id),
      drawingPoints: outline,
      isDirty: true,
    }));
  },
  finishExtension: (geometry) => {
    const src = get().extendSource;
    if (!src || get().readOnly) return false;
    set((s) => ({
      // If a copy of the polygon has come back in the meantime, it is replaced,
      // so there is one annotation per id.
      annotations: [
        ...s.annotations.filter((a) => a.id !== src.id),
        asDrawnNow(extendedAnnotation(src, geometry), s.finalLayer),
      ],
      extendSource: null,
      drawingPoints: [],
      isDirty: true,
    }));
    return true;
  },

  nextGroupId: 1,
  instanceCounters: {},
  // Seeded from the loaded annotations, so a new object always gets a group
  // and instance number of its own, also after a page reload. A reused number
  // would make a propagation match the older object's track by group and
  // write the new masks over it, and fine-tuning and "delete this group"
  // would merge the two objects.
  seedIdentityCounters: (anns) => {
    let maxGroup = 0;
    const perLabel: Record<string, number> = {};
    for (const a of anns) {
      if (a.groupId != null && a.groupId > maxGroup) maxGroup = a.groupId;
      if (a.instanceId != null && a.instanceId > (perLabel[a.labelId] ?? 0)) {
        perLabel[a.labelId] = a.instanceId;
      }
    }
    set({ nextGroupId: maxGroup + 1, instanceCounters: perLabel });
  },
  getNextGroupAndInstance: (labelId) => {
    const { nextGroupId, instanceCounters } = get();
    const currentInstance = instanceCounters[labelId] || 0;
    const instanceId = currentInstance + 1;
    set({
      nextGroupId: nextGroupId + 1,
      instanceCounters: { ...instanceCounters, [labelId]: instanceId },
    });
    return { groupId: nextGroupId, instanceId };
  },
}));
