"""Reading a tracking run's inputs: the keyframes after the run's frontier in
its layer (the person's own annotations, or the final set), the layer's
tracked objects, and, for a run started partway through, the state it
continues from."""

import uuid
from collections.abc import Sequence
from dataclasses import replace

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from src.models.annotation import Annotation, AnnotationType
from src.models.sample import Sample
from src.models.tracking import TrackedObject, TrackedShape, TrackingRun
from src.services import sample_clips, tracking_service
from src.services.tracking_plan import Keyframe
from src.workers.tracker_common import ANCHORS_PER_OBJECT, SEED_TYPES, ended, of_run

#: Half the side, in pixels, of the square drawn around a point, used to
#: decide which object a point is on.
_POINT_REACH = 8.0


def _marks(points: Sequence[tuple[float, float]]) -> tuple:
    """Points as small squares. A point has no outline of its own, and a point
    on a tracked object counts as being on it, like any shape over it."""
    r = _POINT_REACH
    return tuple(
        ((x - r, y - r), (x + r, y - r), (x + r, y + r), (x - r, y + r)) for x, y in points
    )


def _keyframes_of(rows: Sequence[Annotation], own_objects: set[str]) -> list[Keyframe]:
    """Group a person's shapes into one Keyframe per object per frame.

    The pieces of a split object share a group number, and so do the points of
    one object; a box is always its own object. The points of the other
    objects on the same frame are passed as negative points, because showing
    the model what is not the object helps it find the object."""
    grouped: dict[tuple, list[Annotation]] = {}
    for a in rows:
        solo = a.group_id is None or a.annotation_type == AnnotationType.bounding_box
        kind = a.annotation_type == AnnotationType.point
        key = (a.frame_number, a.label_id, kind, a.id if solo else a.group_id)
        grouped.setdefault(key, []).append(a)
    points_of: dict[tuple, tuple[tuple[float, float], ...]] = {
        key: tuple(
            (float(x), float(y)) for p in pieces for x, y in (p.geometry or {}).get("points", [])
        )
        for key, pieces in grouped.items()
        if key[2]
    }
    out = []
    for key, pieces in sorted(grouped.items(), key=lambda kv: kv[0][0]):
        frame, label_id = key[0], key[1]
        text = _text_of(pieces)
        if key[2]:
            points = points_of[key]
            if not points:
                continue
            others = tuple(
                p
                for other, theirs in points_of.items()
                if other[0] == frame and other != key
                for p in theirs
            )
            out.append(
                Keyframe(
                    frame=frame,
                    label_id=str(label_id),
                    rings=_marks(points),
                    object_id=_tied(pieces, own_objects),
                    points=points,
                    negatives=others,
                    text=text,
                )
            )
            continue
        rings = tuple(
            tuple((float(x), float(y)) for x, y in (p.geometry or {}).get("points", []))
            for p in pieces
        )
        rings = tuple(r for r in rings if len(r) >= 3)
        if not rings:
            continue
        box = None
        if pieces[0].annotation_type == AnnotationType.bounding_box:
            xs = [p[0] for p in rings[0]]
            ys = [p[1] for p in rings[0]]
            box = (min(xs), min(ys), max(xs), max(ys))
            if box[2] <= box[0] or box[3] <= box[1]:
                continue
        out.append(
            Keyframe(
                frame=frame,
                label_id=str(label_id),
                rings=rings,
                box=box,
                box_id=str(pieces[0].id) if box is not None else None,
                object_id=_tied(pieces, own_objects),
                text=text,
                ids=() if box is not None else tuple(str(p.id) for p in pieces),
            )
        )
    return out


def _text_of(pieces: Sequence[Annotation]) -> str | None:
    """The words written on an object's shapes, if any ("left hand")."""
    return next((t for p in pieces if (t := (p.geometry or {}).get("text"))), None)


def _tied(pieces: Sequence[Annotation], own_objects: set[str]) -> str | None:
    track = next((str(p.track_id) for p in pieces if p.track_id), None)
    return track if track in own_objects else None


async def read_keyframes(
    db: AsyncSession, run: TrackingRun
) -> tuple[list[Keyframe], dict[str, TrackedObject]]:
    """The shapes drawn in the run's layer after the frontier, and the layer's
    tracked objects.

    Read at every chunk, so a shape drawn ahead of a running run is used.
    Tracked shapes are skipped (tracking_service.drawn_in): nobody drew them,
    so they tell the model nothing it did not find itself. A run of a single
    object reads only the shapes it started from (`seed_ids`), whatever made
    them (for example a shape a Track run made), because the person chose to
    continue from those shapes, as Propagate does in the editor."""
    objects = {
        str(o.id): o
        for o in (await db.execute(select(TrackedObject).where(*of_run(run)))).scalars()
    }
    seeds = (
        (Annotation.id.in_([uuid.UUID(str(i)) for i in run.seed_ids]),)
        if run.seed_ids is not None
        else (tracking_service.drawn_in(run.is_final),)
    )
    rows = (
        (
            await db.execute(
                select(Annotation).where(
                    *seeds,
                    *tracking_service.layer_rows(run.sample_id, run.created_by_id, run.is_final),
                    Annotation.annotation_type.in_(SEED_TYPES),
                    Annotation.frame_number > run.frontier,
                    Annotation.frame_number <= run.end_frame,
                    *(
                        (Annotation.label_id.in_([uuid.UUID(str(i)) for i in run.label_ids]),)
                        if run.label_ids
                        else ()
                    ),
                )
            )
        )
        .scalars()
        .all()
    )
    keyframes = _keyframes_of(rows, set(objects))
    sample = await db.get(Sample, run.sample_id)
    clips = sample_clips.clips_of(sample) if sample is not None else None
    if clips:
        # Each clip has its own objects. A shape tied to an object from
        # another clip (a correction of a shape shown across the jump between
        # clips) becomes a new object in its own clip, instead of continuing
        # that object across the jump.
        keyframes = [
            replace(k, object_id=None)
            if k.object_id is not None
            and sample_clips.clip_holding(clips, objects[k.object_id].start_frame)
            != sample_clips.clip_holding(clips, k.frame)
            else k
            for k in keyframes
        ]
    return keyframes, objects


async def continuing(
    db: AsyncSession,
    run: TrackingRun,
    objects: dict[str, TrackedObject],
    clips: Sequence[sample_clips.Clip] | None = None,
) -> tuple[dict[str, dict], dict[str, list]]:
    """The starting state of a run that begins partway through an object's
    track ("re-run from here"): the checkpoint's objects and hand-drawn frames,
    computed when the run has no checkpoint yet.

    Each object continues from the latest thing known about it before the run:
    its tracked shapes, the person's corrections of it, and shapes of it
    accepted as annotations (a frame that was corrected or accepted has no
    tracked shape, or an outdated one). The person's drawn shapes stay in the
    model's memory, as they would in a run that had reached this frame itself.
    In a sample of clips, only shapes in the clip where the object started
    count."""
    is_drawn = tracking_service.drawn_in(run.is_final).label("drawn")
    found = (
        await db.execute(
            select(Annotation, is_drawn).where(
                *tracking_service.layer_rows(run.sample_id, run.created_by_id, run.is_final),
                Annotation.annotation_type.in_(SEED_TYPES),
                Annotation.frame_number <= run.frontier,
            )
        )
    ).all()
    # All of the layer's objects on the sample, not only this run's.
    # Otherwise a run of a single object would treat shapes tied to the
    # person's other objects of the same label as untied, and take them.
    everyone = (
        await db.execute(
            select(TrackedObject.id, TrackedObject.label_id).where(
                *tracking_service.objects_of(run.sample_id, run.created_by_id, run.is_final)
            )
        )
    ).all()
    own = {str(oid) for oid, _ in everyone}
    drawn = _keyframes_of([a for a, yes in found if yes], own)
    accepted = _keyframes_of([a for a, yes in found if not yes], own)
    live: dict[str, dict] = {}
    hand: dict[str, list] = {}
    for oid, obj in objects.items():
        if ended(obj, run.frontier):
            continue
        label = str(obj.label_id)
        # Keyframes without an object id belong to this object when it is the
        # only object of its label. Otherwise only a keyframe on the object's
        # start frame is used, and only when it is the only such shape.
        alone = sum(lid == obj.label_id for _, lid in everyone) == 1
        # A run of a single object continues only from shapes tied to it.
        first = (
            []
            if run.object_ids is not None
            else [
                k
                for k in drawn
                if k.object_id is None
                and k.label_id == label
                and (alone or k.frame == obj.start_frame)
            ]
        )
        mine = [k for k in drawn if k.object_id == oid] + (
            first if alone or len(first) == 1 else []
        )
        if clips is not None:
            home = sample_clips.clip_holding(clips, obj.start_frame)
            mine = [k for k in mine if home is not None and home[0] <= k.frame <= home[1]]
        mine.sort(key=lambda k: k.frame)
        # Outlines the person drew. The outline of a box or of points is not
        # the object's shape, so those are skipped.
        ways = [(k.frame, 1, k.rings) for k in mine if not k.points and k.box is None]
        ways += [(k.frame, 0, k.rings) for k in accepted if k.object_id == oid]
        shape = (
            await db.execute(
                select(TrackedShape)
                .where(
                    TrackedShape.object_id == obj.id,
                    TrackedShape.frame_number <= run.frontier,
                )
                .order_by(TrackedShape.frame_number.desc())
                .limit(1)
            )
        ).scalar_one_or_none()
        if shape is not None:
            ways.append((shape.frame_number, 0, shape.geometry.get("rings", [])))
        if not ways:
            continue
        frame, _, rings = max(ways, key=lambda way: way[:2])
        live[oid] = {"frame": frame, "rings": [list(map(list, ring)) for ring in rings]}
        hand[oid] = [
            {"frame": k.frame, "rings": [list(map(list, ring)) for ring in k.rings]}
            for k in mine
            if k.box is None and not k.points
        ][-ANCHORS_PER_OBJECT:]
    return live, hand


async def object_texts(
    db: AsyncSession, run: TrackingRun, objects: dict[str, TrackedObject]
) -> dict[str, str | None]:
    """The text on the shapes of each object in the run's layer ("left
    hand"): the latest written, or None when it was cleared. A run puts this
    text on the shapes it adds (tracking_service.words_held)."""
    held = await tracking_service.words_held(
        db, run.sample_id, {uuid.UUID(oid): (run.created_by_id, run.is_final) for oid in objects}
    )
    return {str(track): text for track, text in held.items()}
