"""Tracking runs as the API sees them: starting, stopping, reading the results.
The work itself is done by the tracking worker (workers/tracker.py).

A run works in one layer: the person's own annotations, or the sample's final
set for the final set's owner (``is_final``). Its keyframes are read from that
layer, its objects belong to it, and the shapes accepted from them are written
to it. The two layers never mix (layer_rows, drawn_in, objects_of)."""

import asyncio
import json
import re
import uuid
from collections.abc import AsyncIterator, Iterable, Mapping, Sequence
from datetime import UTC, datetime
from xml.sax.saxutils import escape, quoteattr

from sqlalchemy import (
    ColumnElement,
    Integer,
    Row,
    Select,
    and_,
    any_,
    delete,
    false,
    func,
    insert,
    literal,
    or_,
    select,
)
from sqlalchemy.dialects.postgresql import ARRAY
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlalchemy.orm import defer

from src.config import settings
from src.models.annotation import Annotation, AnnotationSource, AnnotationType
from src.models.dataset import Dataset, VideoStatus
from src.models.label import Label, LabelType
from src.models.sample import Sample, SampleType
from src.models.tracking import (
    ACTIVE,
    TrackedObject,
    TrackedShape,
    TrackingRun,
    TrackingStatus,
)
from src.models.user import User
from src.services import media_words, runs, sample_clips, tracking_eta, tracking_plan
from src.services.annotation_service import MAX_OWN_PER_SAMPLE
from src.services.annotation_space import coordinate_space
from src.services.errors import ServiceRefused
from src.services.export_formats import polygon_area
from src.services.export_service import coco_categories
from src.services.tracking_quality import overlap, touching

#: Frames read from the database at a time, for an export of a whole video.
_EXPORT_FRAMES = 500
#: The overlap (IoU) above which a tracked shape counts as the same as a drawn
#: outline on its frame.
_SAME_SHAPE_IOU = 0.5
#: Characters XML 1.0 cannot contain at all, not even escaped.
_NOT_XML = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]")


class TrackingRefused(ServiceRefused):
    """A refused tracking request."""


def layer_rows(sample_id: uuid.UUID, user_id: uuid.UUID | None, final: bool) -> tuple:
    """Query conditions selecting the rows of the layer a run works in: the
    person's own annotations, or the final set, all of which is its owner's
    (``user_id``). A reviewer's correction of someone's shape is in neither."""
    return (
        Annotation.sample_id == sample_id,
        Annotation.created_by_id == user_id,
        Annotation.is_final.is_(final),
        Annotation.adjudicates_id.is_(None),
    )


def objects_of(sample_id: uuid.UUID, user_id: uuid.UUID | None, final: bool) -> tuple:
    """Query conditions selecting the tracked objects of a layer: the person's
    own objects, or the final set's (which belong to its owner)."""
    return (
        TrackedObject.sample_id == sample_id,
        TrackedObject.owner_id == user_id,
        TrackedObject.is_final.is_(final),
    )


def drawn_in(final: bool) -> ColumnElement[bool]:
    """The condition that a row of a layer counts as drawn: a keyframe or a
    correction, from which a run starts, and not a tracked shape. That is
    every shape not made by tracking or Propagate (``propagated``) and, in the
    final set, every shape of the set as it was built too, whatever its
    source: a built shape keeps the source of the annotators' shapes, and is
    the reviewer's to track from, also once a run has tied it to an object.

    The source decides rather than the object a shape is tied to, because the
    shapes of an editor Propagate are tied to no tracked object and are not
    keyframes either."""
    made_by_tracking = Annotation.source == AnnotationSource.propagated
    if not final:
        return ~made_by_tracking
    return or_(~made_by_tracking, func.coalesce(Annotation.attributes.has_key("final"), false()))


def _own_keyframes(
    sample_id: uuid.UUID,
    user_id: uuid.UUID,
    start: int,
    end: int,
    label_ids: list[uuid.UUID] | None = None,
    final: bool = False,
) -> Select[tuple[int]]:
    """The first frame of the shapes drawn in a layer (of those labels) in a
    frame range: where a run starts."""
    labels = () if label_ids is None else (Annotation.label_id.in_(label_ids),)
    return select(func.min(Annotation.frame_number)).where(
        *labels,
        *layer_rows(sample_id, user_id, final),
        drawn_in(final),
        Annotation.annotation_type.in_(
            (AnnotationType.polygon, AnnotationType.bounding_box, AnnotationType.point)
        ),
        Annotation.frame_number >= start,
        Annotation.frame_number <= end,
    )


async def _goes_on_from(
    db: AsyncSession,
    sample_id: uuid.UUID,
    user_id: uuid.UUID,
    start: int,
    label_ids: list[uuid.UUID] | None = None,
    final: bool = False,
) -> bool:
    """Whether one of the layer's objects (of those labels) is already being
    tracked before ``start``, judged from its tracked shapes."""
    earlier = (
        select(TrackedShape.object_id)
        .where(TrackedShape.object_id == TrackedObject.id, TrackedShape.frame_number < start)
        .exists()
    )
    row = (
        await db.execute(
            select(TrackedObject.id)
            .where(
                *objects_of(sample_id, user_id, final),
                *(() if label_ids is None else (TrackedObject.label_id.in_(label_ids),)),
                (TrackedObject.start_frame < start) | earlier,
                (TrackedObject.end_frame.is_(None)) | (TrackedObject.end_frame >= start),
            )
            .limit(1)
        )
    ).first()
    return row is not None


def reduced_stride(sample: Sample) -> int | None:
    """The stride of a sample at a reduced frame rate (it has every Nth frame),
    or None for any other sample."""
    if sample.sample_type != SampleType.reduced_fps:
        return None
    return max(1, int((sample.keyframes or {}).get("stride") or 1))


async def start_run(
    db: AsyncSession,
    sample: Sample,
    user: User,
    start_frame: int | None,
    end_frame: int | None,
    step: int,
    label_ids: list[uuid.UUID] | None = None,
    seed_ids: list[uuid.UUID] | None = None,
    every_frame: bool = False,
    scan_window: dict | None = None,
    final: bool = False,
) -> TrackingRun:
    """Start a run that goes forward only, from the first frame each object is
    drawn on (or from ``start_frame``, for objects already tracked up to
    there), for the labels given (all when None). With ``seed_ids``, the run
    tracks one object only, starting from those shapes of the person, on
    their frame. With ``every_frame``, on a sample at a reduced frame rate,
    SAM2 also reads the frames between the sample's frames. With ``final``,
    the run works in the sample's final set, which the caller owns (checked
    by the route)."""
    object_ids: list[str] | None = None
    if seed_ids:
        seeds = (
            (
                await db.execute(
                    select(Annotation).where(
                        Annotation.id.in_(seed_ids),
                        *layer_rows(sample.id, user.id, final),
                        Annotation.annotation_type.in_(
                            (AnnotationType.polygon, AnnotationType.bounding_box)
                        ),
                    )
                )
            )
            .scalars()
            .all()
        )
        if len(seeds) != len(seed_ids):
            raise TrackingRefused(
                "That shape cannot be tracked: save your work, then try again.", 400
            )
        if len({(a.frame_number, a.label_id) for a in seeds}) != 1:
            w = media_words.words(await db.get(Dataset, sample.dataset_id))
            raise TrackingRefused(f"Those shapes are not one object on one {w.frame}.", 400)
        start_frame, label_ids = seeds[0].frame_number, [seeds[0].label_id]
        # A correction of one of their tracked objects continues as that
        # object.
        tied = {a.track_id for a in seeds if a.track_id is not None}
        known = (
            set(
                (
                    await db.execute(
                        select(TrackedObject.id).where(
                            TrackedObject.id.in_(tied),
                            *objects_of(sample.id, user.id, final),
                            TrackedObject.label_id == label_ids[0],
                        )
                    )
                ).scalars()
            )
            if tied
            else set()
        )
        object_ids = [str(i) for i in known][:1]
    dataset = await db.get(Dataset, sample.dataset_id)
    w = media_words.words(dataset)
    if dataset is None or dataset.video_status != VideoStatus.ready or not dataset.hls_path:
        raise TrackingRefused(f"The {w.video} is not ready yet.", 409)
    if sample.sample_type == SampleType.keyframes:
        # For a scan, the message asks for consecutive slices, because
        # "Tracking needs scan" would not make sense.
        needs = "slices in a row" if w is media_words.SCAN else "video"
        raise TrackingRefused(f"Tracking needs {needs}: this sample is separate {w.frames}.", 400)
    last_of_video = (dataset.frame_count or 0) - 1
    if last_of_video < 0:
        raise TrackingRefused(f"The {w.video}'s length is not known yet.", 409)
    low = sample.start_frame or 0
    high = min(last_of_video, sample.end_frame if sample.end_frame is not None else last_of_video)
    start = low if start_frame is None else start_frame
    end = high if end_frame is None else end_frame
    if start < low or end > high or start > end:
        raise TrackingRefused(f"This sample has {w.frames} {w.show(low)} to {w.show(high)}.", 400)
    stride = reduced_stride(sample)
    every_frame = every_frame and stride is not None and stride > 1
    if stride is not None:
        # A video at a lower frame rate: its frames, every Nth from its first,
        # are the ones a run goes through in order and keeps shapes on (with
        # every_frame, SAM2 also reads the frames in between).
        step = stride
        start = low + -(-(start - low) // stride) * stride
        if start > end:
            raise TrackingRefused(f"No {w.frame} of this sample is in that stretch.", 400)
    if label_ids:
        found = set(
            (
                await db.execute(
                    select(Label.id).where(
                        Label.id.in_(label_ids),
                        Label.workspace_id == dataset.workspace_id,
                        Label.label_type == LabelType.shape,
                    )
                )
            ).scalars()
        )
        if found != set(label_ids):
            raise TrackingRefused("That label is not a shape label of this workspace.", 400)

    inside = sample_clips.test_of(sample_clips.clips_of(sample))
    if tracking_plan.frames_planned(start, end, step, inside) == 0:
        # A range between two clips is refused here, instead of starting a
        # run that would fail with "Nothing to track".
        raise TrackingRefused(f"No {w.frame} of this sample is in that stretch.", 400)
    first_drawn = (
        start
        if seed_ids
        else (
            await db.execute(_own_keyframes(sample.id, user.id, start, end, label_ids, final))
        ).scalar()
    )
    goes_on = (
        False if seed_ids else await _goes_on_from(db, sample.id, user.id, start, label_ids, final)
    )
    if first_drawn is None and not goes_on:
        raise TrackingRefused(
            "Nothing to track: draw the object first (a polygon, a box or points)."
            if not label_ids
            else "Nothing to track: draw an object of that label first.",
            400,
        )
    # Forward only: from the first frame drawn, unless objects are already
    # being tracked from before.
    begins = start if goes_on else max(start, first_drawn or start)
    other = (
        await db.execute(
            select(TrackingRun.id).where(
                TrackingRun.sample_id == sample.id,
                TrackingRun.created_by_id == user.id,
                TrackingRun.is_final.is_not(final),
                TrackingRun.status.in_(ACTIVE),
            )
        )
    ).first()
    if other is not None:
        # One run at a time per person on a sample: a run in the other layer
        # is named, since the panel shows only the runs of the layer open.
        raise TrackingRefused(
            "Track is running in your own annotations on this sample. Stop it first."
            if final
            else "Track is running in the final set of this sample. Stop it first.",
            409,
        )
    run = TrackingRun(
        sample_id=sample.id,
        created_by_id=user.id,
        is_final=final,
        status=TrackingStatus.queued,
        start_frame=start,
        end_frame=end,
        step=step,
        every_frame=every_frame,
        scan_window=scan_window,
        label_ids=[str(i) for i in label_ids] if label_ids else None,
        seed_ids=[str(i) for i in seed_ids] if seed_ids else None,
        object_ids=object_ids,
        frontier=start - 1,
        checkpoint={},
        chunk_frames=settings.tracking_chunk_frames,
        # The frames SAM2 reads, which is what progress counts.
        frames_total=tracking_plan.frames_planned(begins, end, 1 if every_frame else step, inside),
        frames_done=0,
        seconds_tracking=0.0,
    )
    try:
        async with db.begin_nested():
            db.add(run)
    except IntegrityError as exc:
        raise TrackingRefused(
            "You already have tracking running on this sample. Stop it first.", 409
        ) from exc
    return run


async def stop_run(db: AsyncSession, run: TrackingRun) -> None:
    """Stop a run. A run no worker is processing stops now; one being
    processed stops at the next check during its chunk (within a few
    seconds)."""
    await runs.stop_run(db, run)


async def resume_run(db: AsyncSession, run: TrackingRun) -> None:
    if run.status in ACTIVE:
        return
    if run.status == TrackingStatus.done:
        raise TrackingRefused("This run has finished. Start a new one to track again.", 409)
    try:
        async with db.begin_nested():
            run.status = TrackingStatus.queued
            run.error = None
            run.waiting_for = None
            run.stop_requested = False
            run.finished_at = None
            run.chunk_frames = settings.tracking_chunk_frames
    except IntegrityError as exc:
        raise TrackingRefused(
            "You already have a tracking run on this sample. Stop it first.", 409
        ) from exc


async def runs_of_sample(
    db: AsyncSession, sample_id: uuid.UUID, user_id: uuid.UUID, include_all: bool
) -> list[TrackingRun]:
    """The caller's latest run in each layer (their own annotations, and the
    final set), and every active run they are allowed to see. Those who do
    not see every layer see no run in the final set."""
    stmt = (
        select(TrackingRun)
        .options(defer(TrackingRun.checkpoint), defer(TrackingRun.quality))
        .where(TrackingRun.sample_id == sample_id)
        .order_by(TrackingRun.created_at.desc())
    )
    if not include_all:
        stmt = stmt.where(TrackingRun.created_by_id == user_id, TrackingRun.is_final.is_(False))
    runs = list((await db.execute(stmt)).scalars().all())
    active = [r for r in runs if r.status in ACTIVE]
    for final in (False, True):
        own = next((r for r in runs if r.created_by_id == user_id and r.is_final == final), None)
        if own is not None and own not in active:
            active.append(own)
    await _say_turns(db, active)
    return active


async def _say_turns(db: AsyncSession, runs: Sequence[TrackingRun]) -> None:
    """Set on each active run how many other runs take turns with it, chunk by
    chunk, and when it ends and gets its next turn (tracking_eta)."""
    going = [r for r in runs if r.status in ACTIVE]
    if not going:
        return
    others = (
        await db.execute(
            select(func.count()).select_from(TrackingRun).where(TrackingRun.status.in_(ACTIVE))
        )
    ).scalar_one() - 1
    for r in going:
        r.turns_with = max(0, others)
    await tracking_eta.fill(db, going, datetime.now(UTC))


async def objects_of_sample(
    db: AsyncSession, sample_id: uuid.UUID, user_id: uuid.UUID, include_all: bool
) -> list[dict]:
    counts = (
        select(
            TrackedShape.object_id,
            func.count().label("frames"),
            func.min(TrackedShape.frame_number).label("first"),
            func.max(TrackedShape.frame_number).label("last"),
        )
        # This sample's runs, not the whole table: this is read every few seconds
        # while a run is going.
        .join(TrackedObject, TrackedObject.id == TrackedShape.object_id)
        .where(TrackedObject.sample_id == sample_id)
        .group_by(TrackedShape.object_id)
        .subquery()
    )
    stmt = (
        select(TrackedObject, counts.c.frames, counts.c.first, counts.c.last)
        .outerjoin(counts, counts.c.object_id == TrackedObject.id)
        .where(TrackedObject.sample_id == sample_id)
        .order_by(TrackedObject.start_frame, TrackedObject.number)
    )
    if not include_all:
        stmt = stmt.where(*_own_only(user_id))
    return [
        {
            "id": o.id,
            "label_id": o.label_id,
            "owner_id": o.owner_id,
            "is_final": o.is_final,
            "number": o.number,
            "start_frame": o.start_frame,
            "end_frame": o.end_frame,
            "step": o.step,
            "tracked_frames": frames or 0,
            "first_frame": first,
            "last_frame": last,
        }
        for o, frames, first, last in (await db.execute(stmt)).all()
    ]


def _own_only(user_id: uuid.UUID) -> tuple:
    """For someone who does not see every layer: only their own objects, never
    the final set's."""
    return (TrackedObject.owner_id == user_id, TrackedObject.is_final.is_(False))


def frame_runs(frames: Sequence[int]) -> list[list[int]]:
    """Sorted frames as [first, last, step] runs, so a whole video's frames fit
    in a few numbers."""
    runs: list[list[int]] = []
    for frame in frames:
        if runs:
            run = runs[-1]
            gap = frame - run[1]
            if run[0] == run[1] or gap == run[2]:
                run[2] = gap
                run[1] = frame
                continue
        runs.append([frame, frame, 1])
    return runs


async def tracked_frames(
    db: AsyncSession, sample_id: uuid.UUID, user_id: uuid.UUID, include_all: bool
) -> dict[uuid.UUID, list[list[int]]]:
    """Which frames each object has a tracked shape on. The editor uses it to
    count the frames the person has not seen yet (an object whose frames
    they have all seen is done)."""
    stmt = (
        select(TrackedShape.object_id, TrackedShape.frame_number)
        .join(TrackedObject, TrackedObject.id == TrackedShape.object_id)
        .where(TrackedObject.sample_id == sample_id)
        .order_by(TrackedShape.object_id, TrackedShape.frame_number)
    )
    if not include_all:
        stmt = stmt.where(*_own_only(user_id))
    by_object: dict[uuid.UUID, list[int]] = {}
    for object_id, frame in (await db.execute(stmt)).tuples():
        by_object.setdefault(object_id, []).append(frame)
    return {object_id: frame_runs(frames) for object_id, frames in by_object.items()}


async def final_shapes_left(db: AsyncSession, sample_id: uuid.UUID) -> int:
    """On how many frames the final set's objects have tracked shapes that are
    not in the set yet, counted as the editor counts them before an approval
    (shapesLeftToSee), so that approving from the dataset page asks the same
    question. A tracked shape is in the set when a shape of the set on its
    frame is tied to its object, or when the set has a shape drawn there with
    the object's label (heldFrames)."""
    finals = select(TrackedObject.id).where(
        TrackedObject.sample_id == sample_id, TrackedObject.is_final.is_(True)
    )
    in_set = (
        select(Annotation.id)
        .where(
            Annotation.sample_id == sample_id,
            Annotation.is_final.is_(True),
            Annotation.frame_number == TrackedShape.frame_number,
            or_(
                Annotation.track_id == TrackedShape.object_id,
                and_(
                    Annotation.label_id == TrackedObject.label_id,
                    # A shape tied to one of the annotators' objects, kept by
                    # the build, counts as drawn in the final set.
                    or_(Annotation.track_id.is_(None), Annotation.track_id.not_in(finals)),
                    drawn_in(True),
                    Annotation.annotation_type.in_(
                        (AnnotationType.polygon, AnnotationType.bounding_box, AnnotationType.point)
                    ),
                    func.jsonb_array_length(Annotation.geometry["points"]) > 0,
                ),
            ),
        )
        .exists()
    )
    left = await db.scalar(
        select(func.count())
        .select_from(TrackedShape)
        .join(TrackedObject, TrackedObject.id == TrackedShape.object_id)
        .where(TrackedObject.sample_id == sample_id, TrackedObject.is_final.is_(True), ~in_set)
    )
    return left or 0


async def shapes_in_window(
    db: AsyncSession,
    sample_id: uuid.UUID,
    user_id: uuid.UUID,
    include_all: bool,
    start: int,
    end: int,
) -> list[dict]:
    stmt = (
        select(TrackedShape.object_id, TrackedShape.frame_number, TrackedShape.geometry)
        .join(TrackedObject, TrackedObject.id == TrackedShape.object_id)
        .where(
            TrackedObject.sample_id == sample_id,
            TrackedShape.frame_number >= start,
            TrackedShape.frame_number <= end,
        )
        .order_by(TrackedShape.frame_number)
    )
    if not include_all:
        stmt = stmt.where(*_own_only(user_id))
    return [
        {
            "object_id": oid,
            "frame": frame,
            "rings": (geometry or {}).get("rings", []),
            # The box the object started from on this frame, which becomes
            # this outline.
            "box_id": (geometry or {}).get("box_id"),
            # Text on the object ("left hand"), from the shapes it continued
            # from.
            "text": (geometry or {}).get("text"),
        }
        for oid, frame, geometry in (await db.execute(stmt)).all()
    ]


async def end_object(db: AsyncSession, obj: TrackedObject, frame: int | None) -> None:
    """End an object: it is no longer the same object after ``frame``. Shapes
    tracked after that frame are deleted at once; a running run stops
    following it at its next chunk."""
    if frame is not None and frame < obj.start_frame:
        sample = await db.get(Sample, obj.sample_id)
        w = media_words.words(await db.get(Dataset, sample.dataset_id) if sample else None)
        raise TrackingRefused(
            f"Its first keyframe is on {w.frame} {w.show(obj.start_frame):,}: it can be ended "
            "from there on.",
            400,
        )
    obj.end_frame = frame
    if frame is not None:
        await db.execute(
            delete(TrackedShape).where(
                TrackedShape.object_id == obj.id, TrackedShape.frame_number > frame
            )
        )


async def delete_shapes(db: AsyncSession, obj: TrackedObject, frames: Sequence[int]) -> None:
    """Delete an object's tracked shapes on these frames, after the person
    deleted the shape they had accepted there (the editor accepts a frame's
    shapes when it is shown, and would otherwise accept this one again). The
    object stays, even with no shape left, because their shapes on other
    frames are still tied to it."""
    await db.execute(
        delete(TrackedShape).where(
            TrackedShape.object_id == obj.id,
            # One query argument however many frames, because asyncpg accepts at
            # most 32,767 arguments.
            TrackedShape.frame_number == any_(literal(sorted(set(frames)), ARRAY(Integer))),
        )
    )


async def delete_objects(db: AsyncSession, object_ids: Iterable[uuid.UUID]) -> None:
    ids: Sequence[uuid.UUID] = list(object_ids)
    if ids:
        await db.execute(delete(TrackedObject).where(TrackedObject.id.in_(ids)))


async def words_held(
    db: AsyncSession,
    sample_id: uuid.UUID,
    owner_of: Mapping[uuid.UUID, tuple[uuid.UUID | None, bool]],
) -> dict[uuid.UUID, str | None]:
    """The current text on each object ("left hand"), from its owner's shapes
    of it in the object's layer (``owner_of``: each object's owner, and
    whether it is the final set's): the latest text written, or None when
    none of those shapes has text (for example, after it was cleared).

    This takes precedence over the text a run put on its shapes, which is the
    text from when it ran, so text the person cleared does not come back when
    shapes are accepted. An object of which the owner has no shape is left
    out, and the run's text applies."""
    words = Annotation.geometry["text"].astext
    held: dict[uuid.UUID, str | None] = {}
    ids = list(owner_of)
    for i in range(0, len(ids), 5000):
        rows = await db.execute(
            select(Annotation.track_id, Annotation.created_by_id, Annotation.is_final, words)
            .where(
                Annotation.sample_id == sample_id,
                Annotation.track_id.in_(ids[i : i + 5000]),
                Annotation.adjudicates_id.is_(None),
            )
            .order_by(Annotation.updated_at)
        )
        for track, owner, final, text in rows:
            # The object's own layer, like a run's keyframes.
            if owner is None or (owner, final) != owner_of.get(track):
                continue
            if text:
                held[track] = text
            else:
                held.setdefault(track, None)
    return held


async def accept_shapes(
    db: AsyncSession,
    sample: Sample,
    user: User,
    object_ids: Sequence[uuid.UUID],
    start: int | None,
    end: int | None,
    final: bool = False,
) -> int:
    """Turn tracked shapes into the person's annotations, so they count as work
    like any other in review, agreement and the final set. Meant for frame
    ranges a person reviews frame by frame: the editor loads all of a person's
    annotations at once, so a whole video stays as tracked shapes, read one
    window at a time. With ``final``, the objects are the final set's and
    their shapes become final-set rows of its owner (the route checks that
    the caller is that owner).

    The shapes are moved, not copied, since a frame has only one shape of an
    object. Returns the number of annotations created."""
    busy = (
        await db.execute(
            select(TrackingRun.id).where(
                TrackingRun.sample_id == sample.id,
                TrackingRun.is_final.is_(final),
                *(() if final else (TrackingRun.created_by_id == user.id,)),
                TrackingRun.status.in_(ACTIVE),
            )
        )
    ).first()
    if busy is not None:
        raise TrackingRefused(
            "Track is running in the final set. Stop it first."
            if final
            else "A tracking run is going on this sample. Stop it first.",
            409,
        )
    objects = (
        (
            await db.execute(
                select(TrackedObject).where(
                    TrackedObject.id.in_(object_ids), *objects_of(sample.id, user.id, final)
                )
            )
        )
        .scalars()
        .all()
    )
    if len(objects) != len(set(object_ids)):
        raise TrackingRefused("Tracked object not found", 404)
    inside: list[ColumnElement[bool]] = [TrackedShape.object_id.in_([o.id for o in objects])]
    if start is not None:
        inside.append(TrackedShape.frame_number >= start)
    if end is not None:
        inside.append(TrackedShape.frame_number <= end)
    # Counted before anything is read, because an object can have 100,000
    # shapes.
    pieces = (
        await db.execute(
            select(
                func.coalesce(func.sum(func.jsonb_array_length(TrackedShape.geometry["rings"])), 0)
            ).where(*inside)
        )
    ).scalar_one()
    held, last_group = (
        await db.execute(
            select(func.count(), func.coalesce(func.max(Annotation.group_id), 0)).where(
                Annotation.sample_id == sample.id, Annotation.created_by_id == user.id
            )
        )
    ).one()
    room = max(0, MAX_OWN_PER_SAMPLE - held)
    if pieces > room:
        raise TrackingRefused(
            f"That is {pieces:,} shapes, and you have room for {room:,} more annotations on this "
            "sample. Accept a shorter stretch with From and To: what stays tracked is exported "
            "all the same.",
            409,
        )
    shapes = (await db.execute(select(TrackedShape).where(*inside))).scalars().all()
    # A frame where the person already corrected, drew or accepted the object
    # has it already: its tracked shape is deleted instead of becoming a
    # second annotation.
    held_rows = (
        (
            await db.execute(
                select(Annotation.track_id, Annotation.frame_number, Annotation.group_id)
                .where(
                    # The objects' layer only: the other layer's numbering is
                    # not the objects'.
                    *layer_rows(sample.id, user.id, final),
                    Annotation.track_id.in_([o.id for o in objects]),
                )
                .order_by(Annotation.updated_at)
            )
        )
        .tuples()
        .all()
    )
    occupied = {(track, frame) for track, frame, _ in held_rows}
    # An object keeps one group number throughout: the group of the person's
    # existing shapes of it (accepted frame by frame in the editor), or else a
    # new one.
    held_group = {track: group for track, _, group in held_rows if group is not None}
    # And its current text ("left hand"), from their own shapes of it.
    held_text = await words_held(db, sample.id, {o.id: (user.id, final) for o in objects})
    group_of = {o.id: held_group.get(o.id, last_group + 1 + i) for i, o in enumerate(objects)}
    by_id = {o.id: o for o in objects}
    drawn_on = await _drawn_outlines(db, sample, user, shapes, by_id, final)
    dataset = await db.get(Dataset, sample.dataset_id)
    size = coordinate_space(dataset) if dataset else (1, 1)
    rows = []
    for shape in shapes:
        if (shape.object_id, shape.frame_number) in occupied:
            continue
        obj = by_id[shape.object_id]
        drawn = drawn_on.get((shape.frame_number, obj.label_id))
        if drawn and _on_it((shape.geometry or {}).get("rings", []), drawn, size):
            continue
        # Text written or cleared since on the person's shapes of the object
        # takes precedence over the text the run had when it ran.
        text = held_text[obj.id] if obj.id in held_text else (shape.geometry or {}).get("text")
        words = {"text": text} if text else {}
        for ring in (shape.geometry or {}).get("rings", []):
            rows.append(
                {
                    "id": uuid.uuid4(),
                    "sample_id": sample.id,
                    "label_id": obj.label_id,
                    "created_by_id": user.id,
                    "frame_number": shape.frame_number,
                    "annotation_type": AnnotationType.polygon,
                    "geometry": {"points": ring, **words},
                    "track_id": obj.id,
                    "source": AnnotationSource.propagated,
                    "group_id": group_of[obj.id],
                    "instance_id": obj.number,
                    "attributes": {},
                    "is_final": final,
                }
            )
    for i in range(0, len(rows), 2000):
        await db.execute(insert(Annotation), rows[i : i + 2000])
    frames = [s.frame_number for s in shapes]
    if frames:
        await db.execute(
            delete(TrackedShape).where(
                TrackedShape.object_id.in_([o.id for o in objects]),
                TrackedShape.frame_number >= min(frames),
                TrackedShape.frame_number <= max(frames),
            )
        )
    # The objects stay, with no tracked shapes left (the editor lists them as
    # accepted), as when their frames are seen one by one: a later run from
    # the same shape then continues the object and replaces the shapes
    # accepted here, instead of adding a second object beside them.
    return len(rows)


async def _drawn_outlines(
    db: AsyncSession,
    sample: Sample,
    user: User,
    shapes: Sequence[TrackedShape],
    objects: dict[uuid.UUID, TrackedObject],
    final: bool = False,
) -> dict[tuple[int, uuid.UUID], list]:
    """The polygons and boxes drawn in a layer (drawn_in) on the frames of
    some tracked shapes, by frame and label, each as its outlines. A keyframe has no id
    saying which object it is, and a run stores a shape on it as on any other
    frame. An object drawn in pieces (one group) is also included whole, as a
    run uses it, because each piece alone is too unlike the whole to match
    it, and the object would then be shown twice."""
    frames = sorted({s.frame_number for s in shapes})
    if not frames:
        return {}
    rows = (
        await db.execute(
            select(
                Annotation.frame_number,
                Annotation.label_id,
                Annotation.geometry,
                Annotation.group_id,
                Annotation.annotation_type,
            ).where(
                *layer_rows(sample.id, user.id, final),
                drawn_in(final),
                Annotation.annotation_type.in_(
                    (AnnotationType.polygon, AnnotationType.bounding_box)
                ),
                Annotation.label_id.in_({o.label_id for o in objects.values()}),
                Annotation.frame_number >= frames[0],
                Annotation.frame_number <= frames[-1],
            )
        )
    ).all()
    out: dict[tuple[int, uuid.UUID], list] = {}
    groups: dict[tuple[int, uuid.UUID, int], list] = {}
    for frame, label_id, geometry, group_id, kind in rows:
        points = (geometry or {}).get("points", [])
        if len(points) < 3:
            continue
        out.setdefault((frame, label_id), []).append([points])
        if group_id is not None and kind == AnnotationType.polygon:
            groups.setdefault((frame, label_id, group_id), []).append(points)
    for (frame, label_id, _), pieces in groups.items():
        if len(pieces) > 1:
            out[(frame, label_id)].append(pieces)
    return out


def _on_it(rings: list, drawn: list, size: tuple[int, int]) -> bool:
    """Whether a tracked shape is the same as a shape drawn on its frame
    (``drawn``: each as its outlines). On a keyframe, the tracked shape is the
    drawn shape as the model interpreted it. A tracked shape that only
    touches a drawn shape is another object, with its own shape there."""
    return any(
        touching(rings, outlines) and overlap(rings, outlines, *size)[0] >= _SAME_SHAPE_IOU
        for outlines in drawn
    )


async def tracked_coco(
    factory: async_sessionmaker[AsyncSession],
    sample_id: uuid.UUID,
    user_id: uuid.UUID,
    include_all: bool,
) -> AsyncIterator[bytes]:
    """A sample's tracked shapes as a COCO file, written out as it is read: a
    whole video has hundreds of thousands, which would not fit in memory.
    The same fields as an annotation export, an object's parts as several
    outlines of one annotation, ``source`` "tracked" and the object's id as
    ``track_id``."""
    async with factory() as db:
        sample = await db.get(Sample, sample_id)
        dataset = await db.get(Dataset, sample.dataset_id) if sample else None
        if sample is None or dataset is None:
            return  # deleted since the route read it: nothing to write
        labels = list(
            (
                await db.execute(
                    select(Label)
                    .where(Label.workspace_id == dataset.workspace_id)
                    .order_by(Label.sort_order)
                )
            )
            .scalars()
            .all()
        )
        cat_id_map, categories = coco_categories(labels)
        names = {label.id: label.name for label in labels}
        owned = select(TrackedObject).where(TrackedObject.sample_id == sample_id)
        if not include_all:
            owned = owned.where(*_own_only(user_id))
        objects = {o.id: o for o in (await db.execute(owned)).scalars().all()}
        people = {
            uid: name
            for uid, name in (
                await db.execute(
                    select(User.id, User.full_name).where(
                        User.id.in_({o.owner_id for o in objects.values() if o.owner_id})
                    )
                )
            ).all()
        }
        width, height = coordinate_space(dataset)
        ids = list(objects)
        # The current text from each owner's own shapes, as accepting writes it.
        held = await words_held(
            db, sample_id, {oid: (o.owner_id, o.is_final) for oid, o in objects.items()}
        )
        frames = (
            (
                await db.execute(
                    select(TrackedShape.frame_number)
                    .where(TrackedShape.object_id.in_(ids))
                    .distinct()
                    .order_by(TrackedShape.frame_number)
                )
            )
            .scalars()
            .all()
        )
        joined = sample_clips.clips_from(dataset.made_from)
        info = {
            "description": f"Annotate HQ tracked shapes: {dataset.name} / {sample.name}",
            "schema": "annotatehq-coco-1",
            "date_created": datetime.now(UTC).isoformat(),
            "dataset": {"id": str(dataset.id), "name": dataset.name},
            **({"clips_from": joined} if joined else {}),
            "sample": {
                "id": str(sample.id),
                "name": sample.name,
                **sample_clips.described(sample),
            },
            "video": {"fps": dataset.fps, "frame_count": dataset.frame_count},
            "coordinate_space": {"width": width, "height": height},
            "note": "Found by tracking from the frames people drew, and not reviewed by anyone.",
        }
        yield f'{{"info": {json.dumps(info)},\n"images": [\n'.encode()
        image_of = {frame: i + 1 for i, frame in enumerate(frames)}
        for start in range(0, len(frames), 5000):
            part = ",\n".join(
                json.dumps(
                    {
                        "id": image_of[frame],
                        "file_name": f"{sample.name}_frame_{frame:06d}.jpg",
                        "width": width,
                        "height": height,
                        "frame_number": frame,
                    }
                )
                for frame in frames[start : start + 5000]
            )
            yield ((",\n" if start else "") + part).encode()
        yield b'\n],\n"annotations": [\n'
        next_id = 1
        for start in range(0, len(frames), _EXPORT_FRAMES):
            window = frames[start : start + _EXPORT_FRAMES]
            rows = (
                await db.execute(
                    select(TrackedShape.object_id, TrackedShape.frame_number, TrackedShape.geometry)
                    .where(
                        TrackedShape.object_id.in_(ids),
                        TrackedShape.frame_number >= window[0],
                        TrackedShape.frame_number <= window[-1],
                    )
                    .order_by(TrackedShape.frame_number, TrackedShape.object_id)
                )
            ).all()
            await db.commit()  # no transaction stays open while the client reads
            # Drop shapes a running run added since the list of frames was read.
            rows = [row for row in rows if row[1] in image_of]

            def write(rows: Sequence[Row] = rows, first: int = next_id) -> str:
                out = []
                for n, (object_id, frame, geometry) in enumerate(rows):
                    obj = objects[object_id]
                    text = held[object_id] if object_id in held else (geometry or {}).get("text")
                    rings = (geometry or {}).get("rings", [])
                    points = [p for ring in rings for p in ring]
                    xs = [p[0] for p in points]
                    ys = [p[1] for p in points]
                    out.append(
                        json.dumps(
                            {
                                "id": first + n,
                                "image_id": image_of[frame],
                                "category_id": cat_id_map.get(obj.label_id, 0),
                                "iscrowd": 0,
                                "annotation_type": "polygon",
                                "segmentation": [[c for p in ring for c in p] for ring in rings],
                                "bbox": [
                                    min(xs),
                                    min(ys),
                                    max(xs) - min(xs),
                                    max(ys) - min(ys),
                                ]
                                if points
                                else [0, 0, 0, 0],
                                "area": sum(polygon_area(ring) for ring in rings),
                                "frame_number": frame,
                                "track_id": str(object_id),
                                "object": f"{names.get(obj.label_id, 'Object')} {obj.number}",
                                "source": "tracked",
                                "created_by": people.get(obj.owner_id),
                                # Tracked in the final set, as an annotation
                                # export marks the final set's rows.
                                "final": obj.is_final,
                                **({"text": text} if text else {}),
                            }
                        )
                    )
                return ",\n".join(out)

            text = await asyncio.to_thread(write)
            # A window emptied in the meantime (shapes accepted or deleted
            # while the file is read) writes nothing, since a lone comma would
            # make invalid JSON.
            if text:
                yield ((",\n" if next_id > 1 else "") + text).encode()
            next_id += len(rows)
        yield f'\n],\n"categories": {json.dumps(categories)}}}\n'.encode()


def _xml_name(name: str) -> str:
    """A name as an XML attribute value, quotes included."""
    return quoteattr(_NOT_XML.sub("", name))


def _xml_text(text: str) -> str:
    """Text as the content of an XML element."""
    return escape(_NOT_XML.sub("", text))


def _points_of(ring: Sequence[Sequence[float]]) -> str:
    return ";".join(f"{float(x):.2f},{float(y):.2f}" for x, y in ring)


async def tracked_cvat(
    factory: async_sessionmaker[AsyncSession],
    sample_id: uuid.UUID,
    user_id: uuid.UUID,
    include_all: bool,
) -> AsyncIterator[bytes]:
    """A sample's tracked shapes as CVAT XML, written out as it is read, with an
    image for every frame of the sample, a polygon per outline, and each object
    a group of its own."""
    async with factory() as db:
        sample = await db.get(Sample, sample_id)
        dataset = await db.get(Dataset, sample.dataset_id) if sample else None
        if sample is None or dataset is None:
            return  # deleted since the route read it: nothing to write
        labels = (
            (
                await db.execute(
                    select(Label)
                    .where(Label.workspace_id == dataset.workspace_id)
                    .order_by(Label.sort_order)
                )
            )
            .scalars()
            .all()
        )
        names = {label.id: label.name for label in labels}
        owned = (
            select(TrackedObject)
            .where(TrackedObject.sample_id == sample_id)
            .order_by(TrackedObject.start_frame, TrackedObject.number)
        )
        if not include_all:
            owned = owned.where(*_own_only(user_id))
        objects = list((await db.execute(owned)).scalars().all())
        group_of = {o.id: i + 1 for i, o in enumerate(objects)}
        label_of = {o.id: o.label_id for o in objects}
        ids = list(group_of)
        width, height = coordinate_space(dataset)
        first = sample.start_frame or 0
        last = (dataset.frame_count or 1) - 1
        if sample.end_frame is not None:
            last = min(last, sample.end_frame)
        in_sample = sample_clips.test_of(sample_clips.clips_of(sample))
        head = "".join(f"<label><name>{_xml_text(name)}</name></label>" for name in names.values())
        yield (
            '<?xml version="1.0" encoding="utf-8"?>\n<annotations>\n'
            f"<meta><job><labels>{head}</labels></job></meta>\n"
        ).encode()
        for start in range(first, last + 1, _EXPORT_FRAMES):
            stop = min(last, start + _EXPORT_FRAMES - 1)
            rows = (
                await db.execute(
                    select(TrackedShape.object_id, TrackedShape.frame_number, TrackedShape.geometry)
                    .where(
                        TrackedShape.object_id.in_(ids),
                        TrackedShape.frame_number >= start,
                        TrackedShape.frame_number <= stop,
                    )
                    .order_by(TrackedShape.frame_number, TrackedShape.object_id)
                )
            ).all()
            await db.commit()  # no transaction stays open while the client reads
            by_frame: dict[int, list] = {}
            for object_id, frame, geometry in rows:
                by_frame.setdefault(frame, []).append((object_id, geometry))

            def write(
                begin: int = start, end: int = stop, shapes: dict[int, list] = by_frame
            ) -> str:
                out = []
                for frame in range(begin, end + 1):
                    if in_sample is not None and not in_sample(frame):
                        continue
                    file = _xml_name(f"{sample.name}_frame_{frame:06d}.jpg")
                    head = f'<image id="{frame}" name={file} width="{width}" height="{height}"'
                    polygons = [
                        f"<polygon label={_xml_name(names.get(label_of[object_id], 'Object'))} "
                        f'points="{_points_of(ring)}" occluded="0" z_order="0" '
                        f'group_id="{group_of[object_id]}"/>'
                        for object_id, geometry in shapes.get(frame, ())
                        for ring in (geometry or {}).get("rings", [])
                    ]
                    out.append(
                        f"{head}>{''.join(polygons)}</image>\n" if polygons else f"{head}/>\n"
                    )
                return "".join(out)

            yield (await asyncio.to_thread(write)).encode()
        yield b"</annotations>\n"
