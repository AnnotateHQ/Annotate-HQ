import { create } from 'zustand';
import type { TrackedObject, TrackedShape, TrackingRun } from '../../api/tracking';
import type { EditorAnnotation } from './types';
import { clipHolding, type Clip } from '../../lib/sampleClips';
import { annotationsOnFrame } from '../../lib/annotationIndex';
import { ownerKey } from '../../lib/annotationOwnership';
import {
  annotationInLayer,
  drawnInLayer,
  objectInLayer,
  type TrackLayer,
} from '../../lib/trackLayer';

/** Frames per block of tracked shapes. A block is fetched, and dropped from
 *  memory, as a whole. */
export const SHAPE_BLOCK_FRAMES = 300;
/** How many blocks are kept in memory: a few minutes of video around the
 *  current frame. */
const MAX_BLOCKS = 12;

interface TrackedLabel {
  name: string;
  color: string;
}

interface TrackingState {
  runs: TrackingRun[];
  objects: TrackedObject[];
  labels: Record<string, TrackedLabel>;
  /** Tracked shapes per frame, by block, for the blocks in memory. */
  blocks: Map<number, Map<number, TrackedShape[]>>;
  /** Whether tracked shapes are shown on the picture or hidden. */
  shown: boolean;
  setShown: (shown: boolean) => void;
  /** Tracked shapes the user deleted after accepting them, as `object:frame`
   *  keys. They are neither shown nor accepted again while the server deletes
   *  them (useAcceptTracked), and until one of the user's runs tracks those
   *  frames again. */
  declined: Set<string>;
  /** Of those, the frames still to delete on the server, by object. */
  toDelete: Map<string, Set<number>>;
  decline: (pairs: [string, number][]) => void;
  /** Returns the deletes to send and empties `toDelete`. */
  takeDeletes: () => Map<string, Set<number>>;
  /** Clears the declined shapes on these frames, because a run has tracked
   *  them again and its new shapes should show. */
  undecline: (spans: [number, number][]) => void;
  /** Each object's frames that have a tracked shape, as [first, last, step]
   *  runs. The timeline uses them to mark what the user still has to look at.
   *  Null until loaded. */
  frames: Record<string, number[][]> | null;
  setFrames: (frames: Record<string, number[][]> | null) => void;
  setInfo: (runs: TrackingRun[], objects: TrackedObject[]) => void;
  setLabels: (labels: Record<string, TrackedLabel>) => void;
  putBlock: (block: number, shapes: TrackedShape[]) => void;
  /** Incremented on every forget and reset. A block requested before the
   *  latest increment is out of date when it arrives (useTracking). */
  generation: number;
  /** Forget the blocks that reach frame `from` or later: blocks a run has
   *  written to, or that are otherwise out of date. */
  forgetBlocks: (from?: number) => void;
  reset: () => void;
}

export const useTrackingStore = create<TrackingState>((set) => ({
  runs: [],
  objects: [],
  labels: {},
  blocks: new Map(),
  generation: 0,
  shown: true,
  setShown: (shown) => set({ shown }),
  declined: new Set(),
  toDelete: new Map(),
  frames: null,
  setFrames: (frames) => set({ frames }),
  decline: (pairs) =>
    set((s) => {
      if (pairs.length === 0) return {};
      const declined = new Set(s.declined);
      const toDelete = new Map([...s.toDelete].map(([id, frames]) => [id, new Set(frames)]));
      for (const [id, frame] of pairs) {
        declined.add(`${id}:${frame}`);
        const frames = toDelete.get(id);
        if (frames) frames.add(frame);
        else toDelete.set(id, new Set([frame]));
      }
      return { declined, toDelete };
    }),
  takeDeletes: () => {
    let taken = new Map<string, Set<number>>();
    set((s) => {
      taken = s.toDelete;
      return { toDelete: new Map() };
    });
    return taken;
  },
  undecline: (spans) =>
    set((s) => {
      const declined = new Set(
        [...s.declined].filter((key) => {
          const frame = Number(key.slice(key.lastIndexOf(':') + 1));
          return !spans.some(([lo, hi]) => frame >= lo && frame <= hi);
        }),
      );
      return declined.size === s.declined.size ? {} : { declined };
    }),
  setInfo: (runs, objects) => set({ runs, objects }),
  setLabels: (labels) => set({ labels }),
  putBlock: (block, shapes) =>
    set((s) => {
      const byFrame = new Map<number, TrackedShape[]>();
      for (const shape of shapes) {
        const list = byFrame.get(shape.frame);
        if (list) list.push(shape);
        else byFrame.set(shape.frame, [shape]);
      }
      const blocks = new Map(s.blocks);
      blocks.delete(block); // last in, last to go
      blocks.set(block, byFrame);
      while (blocks.size > MAX_BLOCKS) blocks.delete(blocks.keys().next().value as number);
      return { blocks };
    }),
  forgetBlocks: (from = 0) =>
    set((s) => {
      const blocks = new Map(
        [...s.blocks].filter(([block]) => (block + 1) * SHAPE_BLOCK_FRAMES <= from),
      );
      return { blocks, generation: s.generation + 1 };
    }),
  reset: () =>
    set((s) => ({
      generation: s.generation + 1,
      runs: [],
      objects: [],
      labels: {},
      blocks: new Map(),
      shown: true,
      declined: new Set(),
      toDelete: new Map(),
      frames: null,
    })),
}));

/** The tracked shapes shown on a frame. An object tracked every few frames
 *  keeps showing its last shape on the frames in between, up to its own step.
 *  A shape is never shown past the start of a clip: otherwise the last shape
 *  of one clip would show on the first frames of the next, and a fix of it
 *  would tie the next clip's object to the previous clip's. */
export function shapesOnFrame(
  blocks: Map<number, Map<number, TrackedShape[]>>,
  frame: number,
  objects: Pick<TrackedObject, 'id' | 'step' | 'end_frame'>[],
  clips: Clip[] | null = null,
): TrackedShape[] {
  const byId = new Map(objects.map((o) => [o.id, o]));
  const hold = Math.max(1, ...objects.map((o) => o.step)) - 1;
  const clipStart = clips ? (clipHolding(clips, frame)?.[0] ?? frame) : 0;
  const found = new Map<string, TrackedShape>();
  for (let f = frame; f >= Math.max(0, frame - hold, clipStart); f--) {
    for (const shape of blocks.get(Math.floor(f / SHAPE_BLOCK_FRAMES))?.get(f) ?? []) {
      const object = byId.get(shape.object_id);
      if (!object || found.has(shape.object_id) || frame - f >= object.step) continue;
      if (object.end_frame != null && frame > object.end_frame) continue;
      found.set(shape.object_id, shape);
    }
  }
  return [...found.values()];
}

type OnFrame = Pick<EditorAnnotation, 'trackId'> &
  Partial<
    Pick<
      EditorAnnotation,
      'type' | 'source' | 'labelId' | 'createdById' | 'geometry' | 'groupId' | 'isFinal' | 'built'
    >
  >;

function boxOf(points: number[][]): [number, number, number, number] {
  const xs = points.map((p) => p[0]!);
  const ys = points.map((p) => p[1]!);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** Whether two shapes are much the same: their bounding boxes have an
 *  intersection over union of at least 0.5. On a keyframe, the tracked shape
 *  is the outline the user drew, as the model received it; a shape that only
 *  touches it is another object. */
function sameShape(one: number[][], other: number[][]): boolean {
  const [ax0, ay0, ax1, ay1] = boxOf(one);
  const [bx0, by0, bx1, by1] = boxOf(other);
  const shared =
    Math.max(0, Math.min(ax1, bx1) - Math.max(ax0, bx0)) *
    Math.max(0, Math.min(ay1, by1) - Math.max(ay0, by0));
  const all = (ax1 - ax0) * (ay1 - ay0) + (bx1 - bx0) * (by1 - by0) - shared;
  return all > 0 && shared / all >= 0.5;
}

/** The drawn shapes that a tracked shape corresponds to on a keyframe: a
 *  single outline or box, or all the pieces of an object drawn in several
 *  parts (one group), compared together as a run uses them. Compared one by
 *  one, pieces far apart are each too unlike the whole, and the object would
 *  show twice. The caller passes one person's shapes only, so the group key
 *  leaves out the author: a piece not saved yet has no author while its saved
 *  siblings do, and including it would split the group. */
function drawnAs<T extends OnFrame>(drawn: readonly T[], rings: number[][]): T[] {
  const out = new Set<T>();
  const groups = new Map<string, T[]>();
  for (const a of drawn) {
    if (sameShape(a.geometry as number[][], rings)) out.add(a);
    if (a.type === 'polygon' && a.groupId != null) {
      const key = `${a.labelId}:${a.groupId}`;
      groups.set(key, [...(groups.get(key) ?? []), a]);
    }
  }
  for (const pieces of groups.values()) {
    if (
      pieces.length > 1 &&
      sameShape(
        pieces.flatMap((p) => p.geometry as number[][]),
        rings,
      )
    ) {
      for (const piece of pieces) out.add(piece);
    }
  }
  return [...out];
}

/** The tracked shapes to draw on a frame. None are drawn while tracked shapes
 *  are hidden. Also left out are declined shapes, those in a hidden
 *  annotator's layer, and any shape the owner already has an annotation for on
 *  this frame: either one tied to the object (accepted, or a fix), or the
 *  outline drawn on a keyframe, where a run also stores a tracked shape.
 *  The final set's objects are shown only in the final set (`layer`), and the
 *  user's own objects only outside it; other people's objects are shown in
 *  both, as their layers are. */
export function visibleShapes(
  state: Pick<TrackingState, 'blocks' | 'objects' | 'shown'> &
    Partial<Pick<TrackingState, 'declined'>>,
  frame: number,
  annotations: OnFrame[],
  hiddenOwners: Set<string>,
  clips: Clip[] | null = null,
  layer: TrackLayer = { final: false, userId: undefined },
): TrackedShape[] {
  if (!state.shown) return [];
  const fixed = new Set(annotations.map((a) => a.trackId).filter(Boolean));
  const outlines = annotations.filter(
    (a) => (a.type === 'polygon' || a.type === 'bounding_box') && (a.geometry?.length ?? 0) > 0,
  );
  const shown = state.objects.filter((o) =>
    layer.final ? o.is_final || o.owner_id !== layer.userId : !o.is_final,
  );
  const byId = new Map(shown.map((o) => [o.id, o]));
  return shapesOnFrame(state.blocks, frame, shown, clips).filter((s) => {
    const object = byId.get(s.object_id);
    if (fixed.has(s.object_id)) return false;
    if (state.declined?.has(`${s.object_id}:${s.frame}`)) return false;
    if (object?.owner_id && hiddenOwners.has(object.owner_id)) return false;
    const final = !!object?.is_final;
    const theirs = outlines.filter(
      (a) =>
        a.labelId === object?.label_id &&
        !!a.isFinal === final &&
        (final || (a.createdById ?? object?.owner_id) === object?.owner_id) &&
        drawnInLayer({ source: a.source ?? 'manual', built: a.built }, final),
    );
    return drawnAs(theirs, s.rings.flat()).length === 0;
  });
}

/** Whether this is the id of a tracked object of the sample open. */
export function isTrackedObject(id: string | null | undefined): boolean {
  return id != null && useTrackingStore.getState().objects.some((o) => o.id === id);
}

/** The group and instance number of the shapes of a tracked object in its
 *  layer (the user's own, or the final set's), if there are any, so that one
 *  object keeps one group on every frame. */
export function groupOfObject(
  annotations: readonly EditorAnnotation[],
  objectId: string,
  userId: string | undefined,
  final = false,
): { groupId: number | null; instanceId: number | null } | null {
  const held = annotations.find(
    (a) => a.trackId === objectId && annotationInLayer(a, { final, userId }),
  );
  return held ? { groupId: held.groupId ?? null, instanceId: held.instanceId ?? null } : null;
}

/** The tracked shapes of a layer (the user's own, or the final set's with
 *  `final`) shown on these frames that are not yet in it. Each is added to
 *  that layer when its frame is shown (useAcceptTracked), just as a
 *  propagation's shapes become the user's at once.
 *  A shape is accepted on its own frame only, even though an object tracked
 *  every few frames also shows its last shape on the frames in between.
 *  Skipped are shapes the user already has (accepted, or fixed by hand) and
 *  the shape on a keyframe where the user drew the outline, since it is the
 *  same object as their own shape there.
 *
 *  On a keyframe where the run started the object from a box (drawn, or found
 *  by the detector), the shape is returned with that box so that SAM2's
 *  outline replaces it: running SAM2 after a detector turns each box into a
 *  segmentation. Only that box is replaced; a box drawn or found later over a
 *  tracked shape stays a box. */
export function shapesToAccept(
  state: Pick<TrackingState, 'blocks' | 'objects'> & Partial<Pick<TrackingState, 'declined'>>,
  frames: number[],
  annotations: readonly EditorAnnotation[],
  userId: string,
  clips: Clip[] | null = null,
  final = false,
): { shape: TrackedShape; object: TrackedObject; box?: EditorAnnotation }[] {
  const layer = { final, userId };
  const mine = state.objects.filter((o) => objectInLayer(o, layer));
  if (mine.length === 0) return [];
  const byId = new Map(mine.map((o) => [o.id, o]));
  const done = new Set<string>();
  const out: { shape: TrackedShape; object: TrackedObject; box?: EditorAnnotation }[] = [];
  for (const frame of frames) {
    for (const shape of shapesOnFrame(state.blocks, frame, mine, clips)) {
      const key = `${shape.object_id}:${shape.frame}`;
      if (done.has(key) || state.declined?.has(key)) continue;
      done.add(key);
      const object = byId.get(shape.object_id)!;
      const own = annotationsOnFrame(annotations, shape.frame).filter((a) =>
        annotationInLayer(a, layer),
      );
      if (own.some((a) => a.trackId === object.id)) continue;
      const drawnHere = drawnAs(
        own.filter(
          (a) =>
            (a.type === 'polygon' || a.type === 'bounding_box') &&
            drawnInLayer(a, final) &&
            a.labelId === object.label_id &&
            a.geometry.length > 0,
        ),
        shape.rings.flat(),
      );
      if (drawnHere.length === 0) {
        out.push({ shape, object });
        continue;
      }
      // The box the run started the object from (named by the shape's box_id),
      // with no outline drawn there, becomes the outline. Any other box stays
      // a box, whether drawn by hand or found by the detector.
      const box = shape.box_id ? drawnHere.find((a) => a.id === shape.box_id) : undefined;
      if (box?.type === 'bounding_box' && drawnHere.every((a) => a.type === 'bounding_box')) {
        out.push({ shape, object, box });
      }
    }
  }
  return out;
}

/** The tracked shapes of the user's layer that correspond to a shape they
 *  drew, on its frame (the tracked shape it hides there, see visibleShapes):
 *  the final set's objects for a final-set shape, else their own objects. The drawn
 *  shape is compared alone, or together with the other pieces of its object
 *  found in `pieces` (same frame, label, owner and group). When the drawn
 *  shape is deleted, these tracked shapes are declined with it; otherwise one
 *  would take its place at once. Read from the blocks in memory, which always
 *  include the frame on screen. */
export function trackedUnder(
  a: Pick<
    EditorAnnotation,
    'id' | 'frameNumber' | 'labelId' | 'geometry' | 'type' | 'groupId' | 'createdById' | 'isFinal'
  >,
  userId: string | undefined,
  pieces: readonly EditorAnnotation[] = [],
): [string, number][] {
  if ((a.type !== 'polygon' && a.type !== 'bounding_box') || a.geometry.length === 0) return [];
  const { blocks, objects } = useTrackingStore.getState();
  const final = !!a.isFinal;
  const mine = new Set(
    objects
      .filter((o) => objectInLayer(o, { final, userId }) && o.label_id === a.labelId)
      .map((o) => o.id),
  );
  if (mine.size === 0) return [];
  const shapes = blocks.get(Math.floor(a.frameNumber / SHAPE_BLOCK_FRAMES))?.get(a.frameNumber);
  const group =
    a.type === 'polygon' && a.groupId != null
      ? pieces.filter(
          (p) =>
            p.id !== a.id &&
            p.type === 'polygon' &&
            !!p.isFinal === final &&
            drawnInLayer(p, final) &&
            p.frameNumber === a.frameNumber &&
            p.labelId === a.labelId &&
            ownerKey(p, userId) === ownerKey(a, userId) &&
            p.groupId === a.groupId &&
            p.geometry.length > 0,
        )
      : [];
  const drawn = [a, ...group];
  return (shapes ?? [])
    .filter((s) => mine.has(s.object_id) && drawnAs(drawn, s.rings.flat()).includes(a))
    .map((s) => [s.object_id, s.frame]);
}

/** Every frame from `lo` to `hi` with a tracked shape of a label's objects in
 *  the user's layer (their own, or the final set's with `final`; only of the
 *  objects in `only`, if given). Deleting a label's shapes across frames uses
 *  it to delete the tracked shapes there too. */
export function trackedFramesIn(
  labelId: string,
  lo: number,
  hi: number,
  userId: string | undefined,
  only?: Set<string>,
  final = false,
): [string, number][] {
  const { objects, frames } = useTrackingStore.getState();
  const out: [string, number][] = [];
  for (const o of objects) {
    if (!objectInLayer(o, { final, userId }) || o.label_id !== labelId) continue;
    if (only && !only.has(o.id)) continue;
    for (const [first, last, step] of frames?.[o.id] ?? []) {
      for (let f = first!; f <= last!; f += Math.max(1, step!)) {
        if (f >= lo && f <= hi) out.push([o.id, f]);
      }
    }
  }
  return out;
}
