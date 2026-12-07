import type { EditorAnnotation } from '../stores/editor/types';
import { isOwnAnnotation, ownerKey } from '../lib/annotationOwnership';
import type { Point } from '@/lib/geometry';
import type { VideoPropagateResponse } from '../types/ai';
import { newId } from '@/lib/newId';

/**
 * Pure helpers that turn a SAM2 video-propagation response into editor annotations, and that
 * clear the previous (drifted) track before a re-propagation.
 *
 * They import nothing from React or the stores, so the tracking and clearing rules can be unit
 * tested in isolation. These rules must not regress, because a wrong clear would silently delete
 * a user's annotations.
 */

export interface SeedInfo {
  /** trackId of the annotation the user is propagating from, if it already has one. */
  trackId: string | null;
  instanceId: number | null;
  /** The object's group. The group identifies the object and decides which existing track, if
   *  any, this propagation replaces. */
  groupId: number | null;
  labelId: string;
}

export interface ResolvedIdentity {
  trackId: string;
  instanceId: number;
  groupId: number;
  /**
   * The existing track whose later frames must be cleared before the new masks are written.
   * `null` for a new track (nothing to clear).
   */
  replaceTrackId: string | null;
}

/**
 * Returns the trackId of the existing propagated track for this object's `groupId` and label,
 * or null when the group has no propagated track yet (or `groupId` is null).
 *
 * The match uses only the group, which identifies one object, so re-propagating an object only
 * replaces that object's own track. A different object (a different group) that shares the same
 * frames or label is never matched, and a null result means a new track: nothing is cleared.
 */
export function findTrackByGroup(
  annotations: EditorAnnotation[],
  groupId: number | null,
  labelId: string,
): string | null {
  if (groupId == null) return null;
  for (const a of annotations) {
    if (a.source === 'propagated' && a.labelId === labelId && a.groupId === groupId && a.trackId) {
      return a.trackId;
    }
  }
  return null;
}

/**
 * Resolves the identity (group, instance and track) to give the new propagated masks, and which
 * existing track, if any, to clear first.
 *
 * - Re-propagating an existing track reuses its trackId, instance and group, so the track stays
 *   one object across runs and its drifted later frames can be replaced.
 * - A new propagation gets a new identity, and nothing is cleared.
 */
export function resolvePropagationIdentity(
  annotations: EditorAnnotation[],
  seed: SeedInfo,
  allocate: () => { groupId: number; instanceId: number },
  newTrackId: () => string,
): ResolvedIdentity {
  const replaceTrackId = seed.trackId ?? findTrackByGroup(annotations, seed.groupId, seed.labelId);

  if (replaceTrackId) {
    // Reuse the existing track's instance/group so the whole track stays one object.
    const existing = annotations.find(
      (a) =>
        a.trackId === replaceTrackId && replaceable(a) && a.instanceId != null && a.groupId != null,
    );
    if (existing) {
      return {
        trackId: replaceTrackId,
        instanceId: existing.instanceId!,
        groupId: existing.groupId!,
        replaceTrackId,
      };
    }
    // The seed has a trackId, but no replaceable annotation uses it yet. Fall back to the
    // seed's own ids, then to a new allocation.
    const base = allocate();
    return {
      trackId: replaceTrackId,
      instanceId: seed.instanceId ?? base.instanceId,
      groupId: seed.groupId ?? base.groupId,
      replaceTrackId,
    };
  }

  // New track. Keep the seed's existing group/instance when it has them
  // (e.g. a manual group of disconnected parts) so the seed frame and the
  // propagated frames stay one object; otherwise allocate a fresh pair.
  if (seed.groupId != null && seed.instanceId != null) {
    return {
      trackId: newTrackId(),
      instanceId: seed.instanceId,
      groupId: seed.groupId,
      replaceTrackId: null,
    };
  }
  const fresh = allocate();
  return {
    trackId: newTrackId(),
    instanceId: fresh.instanceId,
    groupId: fresh.groupId,
    replaceTrackId: null,
  };
}

/**
 * Returns all usable polygons of one frame result: the full set of disconnected components if
 * present, otherwise the single polygon, without degenerate rings (fewer than 3 points). Both the
 * preview and the committed annotations use this function, so they always agree.
 */
export function polygonsOf(result: { polygon?: number[][]; polygons?: number[][][] }): Point[][] {
  // Server rings are [x, y] pairs; malformed points are dropped at this
  // boundary so everything downstream works with checked tuples.
  const rings =
    result.polygons && result.polygons.length > 0
      ? result.polygons
      : result.polygon
        ? [result.polygon]
        : [];
  return rings
    .map((ring) => ring.filter((pt): pt is Point => pt.length === 2))
    .filter((ring) => ring.length >= 3);
}

export interface BuildParams {
  /** The source frame is skipped, because the user's seed annotation is already there. */
  sourceFrame: number | null;
  /** Frames are captured at most 1024 px on the longest side; polygons are scaled back by
   *  1/scaleFactor. */
  scaleFactor: number;
  label: { id: string; name: string; color: string };
  /** Identity applied to the first (normally only) propagated object. */
  identity: ResolvedIdentity;
  /** Identity for any ADDITIONAL SAM2 objects beyond the first (rare). */
  allocateExtra: () => { groupId: number; instanceId: number; trackId: string };
  /** Override id generation for deterministic tests. */
  makeId?: () => string;
  /** Text attached to the seed's object (for example "left hand"). The first object's masks get
   *  the same text. */
  text?: string | null;
}

/** The prompt a propagation gives SAM2: a polygon's mask, or a box. In both cases the result is
 *  written as polygons. */
export type PropagationShape = 'polygon' | 'box';

/** Whether SAM2 can track this shape across frames: a polygon, or a box drawn
 *  with the rectangle tool. */
export function isPropagatable(a: Pick<EditorAnnotation, 'type' | 'geometry'>): boolean {
  if (a.type === 'polygon') return a.geometry.length >= 3;
  if (a.type === 'bounding_box') return boxAround([a.geometry]) !== null;
  return false;
}

/** The four corners of the box around `rings`, in the order the rectangle
 *  tool draws them (start, across, opposite, down); null for no points. */
export function boxAround(rings: Point[][]): Point[] | null {
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const ring of rings) {
    for (const [x, y] of ring) {
      x1 = Math.min(x1, x);
      y1 = Math.min(y1, y);
      x2 = Math.max(x2, x);
      y2 = Math.max(y2, y);
    }
  }
  if (!Number.isFinite(x1) || x2 <= x1 || y2 <= y1) return null;
  return [
    [x1, y1],
    [x2, y1],
    [x2, y2],
    [x1, y2],
  ];
}

/**
 * Flattens a SAM2 propagate response into editor annotations.
 *
 * Each SAM2 object gets one `{groupId, instanceId, trackId}`, shared across all frames and all
 * disconnected components, which matches the grouping used for a single image. Disconnected
 * pieces (for example, a hand split in two by an object in front of it) therefore belong to the
 * same group, and the whole track is one instance.
 */
export function buildPropagatedAnnotations(
  raw: VideoPropagateResponse,
  params: BuildParams,
): EditorAnnotation[] {
  const { sourceFrame, scaleFactor, label, identity, allocateExtra } = params;
  const makeId = params.makeId ?? newId;
  const inverseScale = 1 / scaleFactor;
  const out: EditorAnnotation[] = [];

  let objIndex = 0;
  for (const [, frameResults] of Object.entries(raw.results)) {
    const first = objIndex === 0;
    const id: { groupId: number; instanceId: number; trackId: string } = first
      ? identity
      : allocateExtra();
    const words = first && params.text ? { text: params.text } : {};
    objIndex++;

    for (const [frameIdxStr, result] of Object.entries(frameResults)) {
      const frameIdx = parseInt(frameIdxStr, 10);
      if (frameIdx === sourceFrame) continue; // keep the user's seed annotation

      for (const poly of polygonsOf(result)) {
        out.push({
          id: makeId(),
          labelId: label.id,
          labelName: label.name,
          labelColor: label.color,
          frameNumber: frameIdx,
          type: 'polygon',
          geometry: poly.map((pt): Point => [pt[0] * inverseScale, pt[1] * inverseScale]),
          groupId: id.groupId,
          instanceId: id.instanceId,
          trackId: id.trackId,
          source: 'propagated',
          visible: true,
          ...words,
        });
      }
    }
  }
  return out;
}

/**
 * Returns the pieces a propagation starts from when the user clicks `clicked`: every piece of
 * that object on its frame, as drawn by one person.
 *
 * Only pieces by the clicked shape's author are included. Group numbers are not unique across
 * annotators, and a reviewer's correction is a copy that keeps the original's group, so matching
 * on the group alone would also take in the shape that the correction replaces. For the same
 * reason, a clicked correction is propagated on its own (two corrections can copy the same group
 * number from two annotators).
 *
 * A piece by someone else that a reviewer has corrected is replaced by its correction (the
 * caller's own correction if there are several), because the review rejected the original and
 * fine-tuning already trains on the correction instead. The caller's own pieces are always used
 * as they are: replacing one with somebody else's correction would start the run from that
 * person's shape and create a new track beside the caller's, instead of continuing the caller's
 * track.
 */
export function propagationSeedMembers(
  all: readonly EditorAnnotation[],
  clicked: EditorAnnotation,
  userId: string | undefined,
): EditorAnnotation[] {
  // A box is used alone: SAM2 takes a single box per object, so the rest of the box's group (if
  // any) is left out.
  const members =
    clicked.type === 'polygon' && clicked.groupId != null && clicked.adjudicatesId == null
      ? all.filter(
          (a) =>
            a.type === 'polygon' &&
            a.frameNumber === clicked.frameNumber &&
            a.groupId === clicked.groupId &&
            ownerKey(a, userId) === ownerKey(clicked, userId) &&
            a.adjudicatesId == null &&
            a.geometry.length >= 3,
        )
      : [clicked];
  if (!members.some((m) => m.id === clicked.id)) members.push(clicked);
  return members.map((m) => {
    if (m.adjudicatesId || isOwnAnnotation(m, userId)) return m;
    const fixes = all.filter(
      (c) =>
        c.adjudicatesId === m.id &&
        c.type === m.type &&
        c.frameNumber === m.frameNumber &&
        c.geometry.length >= 3,
    );
    return fixes.find((c) => isOwnAnnotation(c, userId)) ?? fixes[0] ?? m;
  });
}

/**
 * Whether a propagation from this seed continues the seed's own track (its track id, group and
 * instance), or starts a new track owned by the caller.
 *
 * Starting from somebody else's shape starts a new track of the caller's own. Reusing their track
 * id, group and instance would make the result replace their track on screen and copy their
 * numbers into the caller's annotations. The same applies to the caller's own copy of their shape
 * (a reviewer's correction), which starts out with their track id and numbers, so the check is
 * whether anyone else's annotation is on that track.
 */
export function seedContinuesOwnTrack(
  seedAnn: EditorAnnotation | undefined,
  seedTrackId: string | null,
  annotations: EditorAnnotation[],
  uid: string | undefined,
): boolean {
  // A correction that has no track yet has the group and instance numbers of the shape it
  // corrects, and those numbers belong to that shape's author. Matching them against the
  // caller's own tracks could pick up a track made for another annotator's object that happens
  // to share the numbers, and the run would clear it. So the correction starts a track of its
  // own; the run gives the correction that track, and later runs from it continue it.
  if (seedAnn?.adjudicatesId != null && seedTrackId == null) return false;
  // Corrections are not counted. A reviewer's correction is a copy that keeps the track id of
  // the shape it corrects, so counting it would make the author's next re-propagation start a
  // second track over their own instead of replacing the drifted one.
  const trackIsShared =
    seedTrackId != null &&
    annotations.some(
      (a) => a.trackId === seedTrackId && !isOwnAnnotation(a, uid) && a.adjudicatesId == null,
    );
  return (!seedAnn || isOwnAnnotation(seedAnn, uid)) && !trackIsShared;
}

/**
 * Whether a re-propagation replaces this annotation on the track it runs on. Two kinds are
 * replaced: shapes an earlier run wrote (source `propagated`), and final-set shapes (`isFinal`)
 * whatever their source. A built final shape has the source of the annotators' shapes it is
 * made from (often `manual` or `sam2`), and a run started from one of them tracks the object
 * again. If those shapes were not replaced, the object would appear twice on every frame, next
 * to the new masks.
 */
export function replaceable(a: Pick<EditorAnnotation, 'source' | 'isFinal'>): boolean {
  return a.source === 'propagated' || a.isFinal === true;
}

/**
 * Removes the later frames of the previous propagation before a new one is written.
 *
 * Deletes only annotations that are: replaceable (above), belong to `replaceTrackId`, sit at
 * `frame >= fromFrame`, and are not the seed frame the user re-propagates from.
 * Because it is scoped to the track, it stops naturally at that track's extent and
 * never touches earlier frames, other objects, other labels, manual edits, or
 * independent annotations later in the video. A `null` trackId is a no-op. On a
 * sample made of clips, `toFrame` limits the clearing to the clip the run covers, because the
 * run does not continue into the next clip and nothing would replace the object there.
 */
export function clearTrackForRepropagation(
  annotations: EditorAnnotation[],
  params: {
    replaceTrackId: string | null;
    fromFrame: number;
    toFrame?: number | null;
    keepFrame: number;
    /** Shapes the run took as the object on the way, which stay. */
    keepIds?: ReadonlySet<string>;
    /** Only annotations this function accepts (the caller's own) are removed. Without it,
     *  another annotator's masks on the same track would disappear from this screen only (the
     *  save never sends them) and come back on reload. */
    isMine?: (a: EditorAnnotation) => boolean;
  },
): EditorAnnotation[] {
  const { replaceTrackId, fromFrame, toFrame, keepFrame, keepIds, isMine } = params;
  if (!replaceTrackId) return annotations;
  return annotations.filter(
    (a) =>
      !(
        replaceable(a) &&
        !keepIds?.has(a.id) &&
        a.trackId === replaceTrackId &&
        a.frameNumber >= fromFrame &&
        (toFrame == null || a.frameNumber <= toFrame) &&
        a.frameNumber !== keepFrame &&
        (!isMine || isMine(a))
      ),
  );
}

/** All the pieces of one of the person's objects on one frame, which a Propagate run may take
 *  as the object it follows when it reaches that frame (pickUpCandidates). */
export interface PickUpCandidate {
  frame: number;
  ids: string[];
  polygons: Point[][];
  /** Boxes (drawn or found by the detector), which SAM2 is given as a box prompt, as for a box
   *  a run starts from. Otherwise outlines, given as a mask. */
  box?: boolean;
}

/**
 * The person's own shapes a Propagate run may take as the object on the way, as a Track run
 * takes a drawn shape that overlaps the object: outlines and boxes of the run's label on the
 * run's other frames, drawn (or found by the detector) rather than made by Propagate or
 * tracking, and not part of another object's track. The outlines of one object on a frame (one
 * group) are one candidate, and its boxes another. At most `max`, those nearest the seed frame.
 */
export function pickUpCandidates(
  own: EditorAnnotation[],
  run: {
    labelId: string;
    frames: number[];
    seedFrame: number;
    seedIds: string[];
    /** The track the run continues or replaces: its shapes may be taken. */
    trackIds: (string | null)[];
    max: number;
  },
): PickUpCandidate[] {
  const frames = new Set(run.frames);
  const seeds = new Set(run.seedIds);
  const groups = new Map<string, PickUpCandidate>();
  for (const a of own) {
    const box = a.type === 'bounding_box';
    if (
      a.labelId !== run.labelId ||
      !isPropagatable(a) ||
      a.source === 'propagated' ||
      a.frameNumber === run.seedFrame ||
      !frames.has(a.frameNumber) ||
      seeds.has(a.id) ||
      (a.trackId != null && !run.trackIds.includes(a.trackId))
    ) {
      continue;
    }
    const key = `${a.frameNumber}:${box ? 'box' : 'outline'}:${a.groupId ?? a.id}`;
    const group = groups.get(key);
    if (group) {
      group.ids.push(a.id);
      group.polygons.push(a.geometry);
    } else {
      groups.set(key, {
        frame: a.frameNumber,
        ids: [a.id],
        polygons: [a.geometry],
        ...(box ? { box } : {}),
      });
    }
  }
  return [...groups.values()]
    .sort((x, y) => Math.abs(x.frame - run.seedFrame) - Math.abs(y.frame - run.seedFrame))
    .slice(0, run.max)
    .sort((x, y) => x.frame - y.frame);
}

/** The ids of the candidates a run took, from its answer: by frame, the index of the candidate
 *  among those sent for that frame, in order. */
export function pickedIdsOf(
  candidates: PickUpCandidate[],
  picked: Record<string, number> | undefined,
): string[] {
  if (!picked) return [];
  const byFrame = new Map<number, PickUpCandidate[]>();
  for (const c of candidates) byFrame.set(c.frame, [...(byFrame.get(c.frame) ?? []), c]);
  return Object.entries(picked).flatMap(
    ([frame, index]) => byFrame.get(Number(frame))?.[index]?.ids ?? [],
  );
}

export interface CommitParams {
  identity: ResolvedIdentity;
  /**
   * Ids of the seed-frame annotations the user propagated from, one for each disconnected
   * component of the object. The caller's own ones join the track, so the whole group stays one
   * object.
   */
  seedIds: string[];
  /** Ids of the person's shapes the run took as the object on the way (pickUpCandidates). They
   *  join the track as the seed does, and the run adds nothing on their frames. */
  pickedIds?: string[];
  fromFrame: number;
  /** See clearTrackForRepropagation. */
  toFrame?: number | null;
  keepFrame: number;
  newAnnotations: EditorAnnotation[];
  /** See clearTrackForRepropagation. */
  isMine?: (a: EditorAnnotation) => boolean;
  /** For a run started from a box: SAM2's outline on the seed frame, which
   *  takes the box's place (outlineOnFrame). */
  seedOutline?: Point[][];
  /** For each box the run took on the way (in `pickedIds`), by its id: SAM2's outline on its
   *  frame, which takes the box's place as `seedOutline` does for the seed's box. */
  pickedOutlines?: ReadonlyMap<string, Point[][]>;
}

/** SAM2's outline of the object a run follows on one frame (the first object's
 *  rings), in annotation coordinates. */
export function outlineOnFrame(
  raw: VideoPropagateResponse,
  frame: number,
  scaleFactor: number,
): Point[][] {
  const first = Object.values(raw.results)[0];
  const result = first?.[String(frame)];
  if (!result) return [];
  return polygonsOf(result).map((poly) =>
    poly.map((pt): Point => [pt[0] / scaleFactor, pt[1] / scaleFactor]),
  );
}

/** SAM2's outline on its frame of each box the run took on the way (`pickedIds`), by the box's
 *  id, which takes the box's place as in a Track run. One box per frame: SAM2 was given one there. */
export function pickedBoxOutlines(
  annotations: readonly EditorAnnotation[],
  pickedIds: readonly string[],
  raw: VideoPropagateResponse,
  scaleFactor: number,
): Map<string, Point[][]> {
  const picked = new Set(pickedIds);
  const out = new Map<string, Point[][]>();
  const frames = new Set<number>();
  for (const a of annotations) {
    if (!picked.has(a.id) || a.type !== 'bounding_box' || frames.has(a.frameNumber)) continue;
    frames.add(a.frameNumber);
    out.set(a.id, outlineOnFrame(raw, a.frameNumber, scaleFactor));
  }
  return out;
}

/**
 * Returns the next annotation list after a successful propagation:
 *
 * 1. Clear the drifted later frames of the previous track (only this object's track).
 * 2. Fold the seed frame's pieces into the track, so a redrawn or manual seed (including every
 *    disconnected piece) shares the track's id, instance and group and becomes one object. Their
 *    geometry, label and source stay unchanged. The shapes the run took on the way join the same
 *    way.
 * 3. For a run started from a box, replace the box with SAM2's outline on the seed frame, and
 *    each box the run took on the way with SAM2's outline on its frame.
 * 4. Append the newly propagated masks, except on frames where the person's own shape of the
 *    track stays (a shape they corrected, a shape the run took on the way, or a frame a run
 *    started from).
 *
 * The function is pure: callers handle undo, the dirty flag and the store update.
 */
export function commitPropagation(
  annotations: EditorAnnotation[],
  params: CommitParams,
): EditorAnnotation[] {
  const {
    identity,
    seedIds,
    pickedIds = [],
    fromFrame,
    toFrame,
    keepFrame,
    newAnnotations,
    isMine,
    seedOutline,
    pickedOutlines,
  } = params;
  const pickedSet = new Set(pickedIds);
  const seedSet = new Set([...seedIds, ...pickedIds]);
  const kept = clearTrackForRepropagation(annotations, {
    replaceTrackId: identity.replaceTrackId,
    fromFrame,
    toFrame,
    keepFrame,
    keepIds: pickedSet,
    isMine,
  });
  // Only the caller's own seed pieces join the new track. A reviewer can propagate from an
  // annotator's shape; retagging that shape (even only on this screen) would put someone else's
  // annotation on the reviewer's track, and the next re-propagation from it would find the track
  // shared and add a duplicate track instead of replacing the drifted one.
  const retagged = kept.map((a) =>
    seedSet.has(a.id) && (!isMine || isMine(a))
      ? {
          ...a,
          trackId: identity.trackId,
          instanceId: identity.instanceId,
          groupId: identity.groupId,
        }
      : a,
  );
  // A frame of the track where the person's own shape stays (a shape corrected by hand is
  // 'manual', which a run does not replace, and so is a frame a run started from) keeps that
  // shape alone: the run adds nothing there, instead of a second outline of the object.
  const corrected = new Set(
    retagged
      .filter(
        (a) =>
          a.trackId != null && (!replaceable(a) || pickedSet.has(a.id)) && (!isMine || isMine(a)),
      )
      .map((a) => `${a.trackId}:${a.frameNumber}`),
  );
  const added = newAnnotations.filter((a) => !corrected.has(`${a.trackId}:${a.frameNumber}`));
  // For a run started from a box, the box becomes SAM2's outline of the object on its frame and
  // keeps the box's id, as a Track run does. So does each box the run took on the way. If an
  // outline has several parts, the other parts are added beside it with new ids.
  const mine = (a: EditorAnnotation) => a.type === 'bounding_box' && (!isMine || isMine(a));
  const outlines = new Map<string, Point[][]>();
  const seedBox = retagged.find((a) => seedIds.includes(a.id) && mine(a));
  if (seedBox) outlines.set(seedBox.id, seedOutline ?? []);
  for (const [id, rings] of pickedOutlines ?? []) {
    const taken = retagged.find((a) => a.id === id);
    if (taken && pickedSet.has(id) && mine(taken)) outlines.set(id, rings);
  }
  const outlineOf = (box: EditorAnnotation): EditorAnnotation[] | null => {
    const rings = (outlines.get(box.id) ?? []).filter((r) => r.length >= 3);
    if (rings.length === 0) return null;
    return rings.map((ring, i) => ({
      ...box,
      id: i === 0 ? box.id : newId(),
      type: 'polygon',
      geometry: ring,
      source: 'sam2',
      confidence: null,
    }));
  };
  return [...retagged.flatMap((a) => (outlines.has(a.id) ? (outlineOf(a) ?? [a]) : [a])), ...added];
}
