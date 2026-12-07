"""Writing what a tracking run found: each chunk's results and the run's new
position in one transaction, the end of the frame range, and the last phase,
which checks the result (tracking_quality)."""

import bisect
import logging
import uuid
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime

from sqlalchemy import ColumnElement, Select, delete, func, or_, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from src.db.engine import async_session_factory
from src.models.annotation import Annotation, AnnotationSource, AnnotationType
from src.models.tracking import (
    ACTIVE,
    TrackedObject,
    TrackedShape,
    TrackingPhase,
    TrackingRun,
    TrackingStatus,
)
from src.services import (
    detection_service,
    tracking_join,
    tracking_service,
)
from src.services._locks import acquire_sample_lock
from src.workers.tracker_common import (
    ANCHORS_PER_OBJECT,
    CannotGoOn,
    RunGone,
    RunMovedOn,
    Tracked,
    of_run,
)

logger = logging.getLogger(__name__)


#: Shown to the person while the last phase (tidying) runs.
_TIDYING = "Finishing…"


def _replaced_by(run: TrackingRun) -> Select[tuple[uuid.UUID]]:
    """The objects whose shapes a run replaces within its frame range. Objects
    whose first keyframe is after the range's end are left out, because this
    run cannot reach them to track them again."""
    return select(TrackedObject.id).where(
        *of_run(run),
        TrackedObject.start_frame <= run.end_frame,
    )


async def _boxes_become_outlines(
    db: AsyncSession, run: TrackingRun, stored: dict[tuple[str, int], dict]
) -> None:
    """Turn each box the run started or continued an object from into the
    outline SAM2 made of it on that frame. The same annotation becomes a
    polygon of the object (with its track and group), and any further parts
    of the outline are added beside it. A drawn box stays a box until SAM2
    tracks from it.

    This happens when the shape is stored, not when the editor shows the
    frame, so that a frame not viewed yet, an object accepted all at once, or
    an object ended after the run never shows the box beside the outline. The
    person's shapes are locked while their own run is going, and the editor
    reloads their work when it ends. The caller has the sample's lock and has
    checked that the run may still write (why_it_cannot_go_on)."""
    if not stored:
        return
    boxes = {
        a.id: a
        for a in (
            await db.execute(
                select(Annotation).where(
                    Annotation.id.in_({uuid.UUID(g["box_id"]) for g in stored.values()}),
                    *tracking_service.layer_rows(run.sample_id, run.created_by_id, run.is_final),
                    Annotation.annotation_type == AnnotationType.bounding_box,
                )
            )
        ).scalars()
    }
    if not boxes:
        return
    objects = {
        str(o.id): o
        for o in (
            await db.execute(
                select(TrackedObject).where(
                    TrackedObject.id.in_({uuid.UUID(oid) for oid, _ in stored})
                )
            )
        ).scalars()
    }
    groups: dict[str, int | None] = {}
    for (oid, frame), geometry in sorted(stored.items(), key=lambda kv: kv[0][1]):
        box = boxes.get(uuid.UUID(geometry["box_id"]))
        obj = objects.get(oid)
        rings = [r for r in geometry.get("rings") or [] if len(r) >= 3]
        if box is None or obj is None or not rings:
            continue
        if box.frame_number != frame or box.label_id != obj.label_id:
            continue
        if oid not in groups:
            # An object keeps one group number throughout: the group of the
            # person's existing shapes of it, or else the first box's group.
            held = (
                await db.execute(
                    select(Annotation.group_id)
                    .where(
                        *tracking_service.layer_rows(
                            run.sample_id, run.created_by_id, run.is_final
                        ),
                        Annotation.track_id == obj.id,
                        Annotation.group_id.is_not(None),
                    )
                    .limit(1)
                )
            ).scalar_one_or_none()
            groups[oid] = held if held is not None else box.group_id
        text = geometry.get("text") or (box.geometry or {}).get("text")
        words = {"text": text} if text else {}
        box.annotation_type = AnnotationType.polygon
        box.geometry = {"points": rings[0], **words}
        box.source = AnnotationSource.sam2
        box.confidence = None
        box.track_id = obj.id
        box.group_id = groups[oid]
        box.instance_id = obj.number
        for ring in rings[1:]:
            db.add(
                Annotation(
                    sample_id=box.sample_id,
                    label_id=box.label_id,
                    created_by_id=box.created_by_id,
                    frame_number=frame,
                    annotation_type=AnnotationType.polygon,
                    geometry={"points": ring, **words},
                    source=AnnotationSource.sam2,
                    track_id=obj.id,
                    group_id=groups[oid],
                    instance_id=obj.number,
                    attributes={},
                    is_final=run.is_final,
                )
            )
    await db.flush()


async def _tie_drawn(
    db: AsyncSession,
    run: TrackingRun,
    tracked: list[Tracked],
    seeds: dict[str, list[tuple[int, dict]]],
    still: Callable[[str, int], bool],
) -> None:
    """Make the outlines the person drew, from which this chunk starts or
    corrects an object, part of that object, as is done for a starting box
    and for a correction: they get its track, its group and its number.

    Text written on any shape of the object then applies to all of it, and
    the shapes accepted from it join that group, so the drawn shape and its
    accepted shapes are one object. Only shapes with no track, or tied to
    another of the layer's objects (a correction of one that ended), are
    changed: the track of an editor Propagate is left as it is. In the final
    set, a shape as it was built is changed too: its track is an annotator's,
    which means nothing in the final set."""
    wanted = {
        o.id: ids
        for o in tracked
        if (
            ids := [
                uuid.UUID(i)
                for frame, seed in seeds.get(o.id, ())
                if still(o.id, frame)
                for i in seed.get("ids", ())
            ]
        )
    }
    if not wanted:
        return
    mine = tracking_service.layer_rows(run.sample_id, run.created_by_id, run.is_final)
    theirs = select(TrackedObject.id).where(
        *tracking_service.objects_of(run.sample_id, run.created_by_id, run.is_final)
    )
    may_tie = Annotation.track_id.is_(None) | Annotation.track_id.in_(theirs)
    if run.is_final:
        may_tie = may_tie | func.coalesce(Annotation.attributes.has_key("final"), False)
    numbers = dict(
        (
            await db.execute(
                select(TrackedObject.id, TrackedObject.number).where(
                    TrackedObject.id.in_([uuid.UUID(oid) for oid in wanted])
                )
            )
        )
        .tuples()
        .all()
    )
    for oid, ids in wanted.items():
        obj_id = uuid.UUID(oid)
        # An object keeps one group number throughout: the group of the
        # person's existing shapes of it, or else the group of the first shape
        # it starts from.
        group = (
            await db.execute(
                select(Annotation.group_id)
                .where(
                    *mine,
                    Annotation.track_id == obj_id,
                    Annotation.group_id.is_not(None),
                    Annotation.id.not_in(ids),
                )
                .limit(1)
            )
        ).scalar_one_or_none()
        if group is None:
            group = (
                await db.execute(
                    select(Annotation.group_id)
                    .where(*mine, Annotation.id.in_(ids), Annotation.group_id.is_not(None))
                    .order_by(Annotation.frame_number)
                    .limit(1)
                )
            ).scalar_one_or_none()
        if group is None:
            # None of the shapes has a group (created through the API, or
            # imported from a file without group_id): give them a new group,
            # as accepting would, so the accepted shapes join it instead of
            # forming a group of their own.
            highest = await db.scalar(
                select(func.max(Annotation.group_id)).where(
                    Annotation.sample_id == run.sample_id,
                    Annotation.created_by_id == run.created_by_id,
                )
            )
            group = (highest or 0) + 1
        values: dict = {"track_id": obj_id, "group_id": group}
        if numbers.get(obj_id) is not None:
            values["instance_id"] = numbers[obj_id]
        await db.execute(
            update(Annotation)
            .where(
                *mine,
                Annotation.id.in_(ids),
                may_tie,
                # Update only the rows that change: an update makes the
                # editor's copy out of date, and its next save is refused
                # until it reloads.
                or_(*(getattr(Annotation, k).is_distinct_from(v) for k, v in values.items())),
            )
            .values(**values)
        )


async def _replace_accepted(
    db: AsyncSession, run: TrackingRun, objects: ColumnElement[bool], low: int, high: int
) -> None:
    """Delete the shapes of these objects on frames ``low`` to ``high`` that
    an earlier run found and were accepted in the run's layer (source
    ``propagated``, and in the final set not as it was built:
    tracking_service.drawn_in).

    A run replaces them as it replaces its tracked shapes; otherwise they
    would hide what it found there. Shapes the person changed are kept: they
    are the person's own (``manual``) and serve as this run's keyframes. The
    shapes a single-object run started from are kept too. The caller has the
    sample's lock and has checked that the run may still write
    (why_it_cannot_go_on)."""
    await db.execute(
        delete(Annotation).where(
            *tracking_service.layer_rows(run.sample_id, run.created_by_id, run.is_final),
            ~tracking_service.drawn_in(run.is_final),
            Annotation.id.not_in([uuid.UUID(str(i)) for i in run.seed_ids or []]),
            objects,
            Annotation.frame_number >= low,
            Annotation.frame_number <= high,
        )
    )


def _words_along(
    seeds: Sequence[tuple[int, dict]], before: str | None
) -> Callable[[int], str | None]:
    """Return a function giving the text for an object's shape on a frame: the
    text of the last shape up to that frame on which the person wrote any, or
    else ``before``."""
    marks = sorted((frame, seed["text"]) for frame, seed in seeds if seed.get("text"))
    frames = [frame for frame, _ in marks]

    def at(frame: int) -> str | None:
        i = bisect.bisect_right(frames, frame)
        return marks[i - 1][1] if i else before

    return at


@dataclass
class ChunkResult:
    """What a chunk found, for commit_chunk to write."""

    #: The objects tracked in the chunk, and the objects it created (not
    #: written yet).
    tracked: list[Tracked]
    new_rows: list[TrackedObject]
    #: Outlines by object and frame, and each object's mask where last seen.
    found: dict[str, dict[int, list]]
    last_seen: dict[str, dict]
    #: The checkpoint the chunk continued from: the objects being tracked and
    #: their drawn frames.
    live: dict[str, dict]
    hand: dict[str, list]
    #: What each object was seeded with, by frame.
    seeds: dict[str, list[tuple[int, dict]]]
    frontier: int
    #: The frames after the frontier that the chunk processed.
    new_frames: list[int]
    seconds: float
    #: Shapes joined because one lies inside the other, with their outlines
    #: (_merges).
    merges: tuple[list[tracking_join.Merge], list[list]] = ([], [])
    #: The text on the person's own shapes of each object (None when their
    #: shapes have none). The object's new shapes get this text unless a shape
    #: it continued from has different text. Text the person cleared in the
    #: meantime stays cleared: the text the run wrote in earlier chunks is not
    #: restored.
    texts: dict[str, str | None] = field(default_factory=dict)


async def commit_chunk(run_id: uuid.UUID, result: ChunkResult) -> None:
    """Write the chunk's results and the run's new position in one
    transaction, so either both are written or neither is, and a restart
    never finds one without the other."""
    last = result.new_frames[-1]
    async with async_session_factory() as db:
        sample_id = (
            await db.execute(select(TrackingRun.sample_id).where(TrackingRun.id == run_id))
        ).scalar_one_or_none()
        if sample_id is None:
            raise RunGone
        # Take the sample's lock first, then the run's row, in the same order
        # as a save or a delete of the sample does, so they cannot deadlock.
        # The sample lock is needed because a chunk can replace the person's
        # own shapes.
        await acquire_sample_lock(db, sample_id)
        run = await db.get(TrackingRun, run_id, with_for_update=True)
        if run is None:
            raise RunGone
        # A lease can run out during a long chunk: the run may since have been
        # stopped, or claimed and moved on by another worker.
        if run.status != TrackingStatus.running or run.frontier != result.frontier:
            raise RunMovedOn
        # Checked under the same lock that status changes take: a sample sent
        # to review while this chunk was being tracked gets nothing from it,
        # and the person's accepted shapes there are not replaced. Checked
        # only once, because the helpers below write in this same transaction.
        if why := await detection_service.why_it_cannot_go_on(db, run):
            raise CannotGoOn(why)
        await _add_objects(db, run, result.new_rows)
        made = {str(row.id) for row in result.new_rows}
        tracked = await _still_tracked(db, run, result.tracked, made)
        # Delete the shapes this frame range had before: a run replaces them.
        ids = [uuid.UUID(o.id) for o in tracked]
        await db.execute(
            delete(TrackedShape).where(
                TrackedShape.object_id.in_(_replaced_by(run)) | TrackedShape.object_id.in_(ids),
                TrackedShape.frame_number > result.frontier,
                TrackedShape.frame_number <= last,
            )
        )
        await _replace_accepted(
            db,
            run,
            Annotation.track_id.in_(_replaced_by(run)) | Annotation.track_id.in_(ids),
            result.frontier + 1,
            last,
        )
        under_way = {o.id: o for o in tracked}

        def still(oid: str, frame: int) -> bool:
            o = under_way.get(oid)
            return o is not None and (o.end_frame is None or frame <= o.end_frame)

        await _tie_drawn(db, run, tracked, result.seeds, still)
        found, merged_into = tracking_join.made(result.found, *result.merges, still)
        words = {
            o.id: _words_along(
                result.seeds.get(o.id, ()),
                # Text the person cleared on their own shapes stays cleared on
                # the run's shapes too.
                None
                if o.id in result.texts and result.texts[o.id] is None
                else (result.live.get(o.id) or {}).get("text") or result.texts.get(o.id),
            )
            for o in tracked
        }
        rows, from_boxes = _shape_rows(tracked, found, merged_into, words, result)
        for i in range(0, len(rows), 2000):
            await db.execute(insert(TrackedShape), rows[i : i + 2000])
        await _boxes_become_outlines(db, run, from_boxes)
        await _move_starts(db, tracked, made)

        run.frontier = last
        run.frames_done = run.frames_done + len(result.new_frames)
        run.chunk_done, run.chunk_started_at = 0, None
        run.chunk_models_left, run.chunk_last_frame = 0, None
        run.ai_ahead = 0
        # Keyframes that are not on the step grid count as frames too, so the
        # total can grow.
        run.frames_total = max(run.frames_total, run.frames_done)
        run.seconds_tracking = run.seconds_tracking + result.seconds
        run.checkpoint = _next_checkpoint(tracked, words, last, result)
        run.waiting_for = None
        # run.error is kept: while a run is going, it can only contain the
        # notice that a model was deleted and its label continues with the
        # base model (_record_models).
        run.lease_until = None
        run.last_chunk_at = datetime.now(UTC)
        await db.commit()


async def _add_objects(db: AsyncSession, run: TrackingRun, new_rows: list[TrackedObject]) -> None:
    """Add the objects the chunk started, each numbered after the layer's
    other objects of its label (the person's own, or the final set's)."""
    for row in new_rows:
        row.sample_id = run.sample_id
        row.owner_id = run.created_by_id
        row.is_final = run.is_final
        layer = (
            (TrackedObject.is_final.is_(True),)
            if run.is_final
            else (TrackedObject.owner_id == run.created_by_id, TrackedObject.is_final.is_(False))
        )
        number = (
            await db.execute(
                select(func.coalesce(func.max(TrackedObject.number), 0)).where(
                    TrackedObject.sample_id == run.sample_id,
                    *layer,
                    TrackedObject.label_id == row.label_id,
                )
            )
        ).scalar_one()
        row.number = number + 1
        row.step = run.step
        db.add(row)
        await db.flush()
    if run.object_ids is not None and new_rows:
        # A run of a single object: the object it created is its object from
        # now on, and the shapes it started from are tied to that object, as
        # a correction is.
        run.object_ids = [*run.object_ids, *(str(row.id) for row in new_rows)]
        await db.execute(
            update(Annotation)
            .where(
                Annotation.id.in_([uuid.UUID(str(i)) for i in run.seed_ids or []]),
                Annotation.created_by_id == run.created_by_id,
                Annotation.is_final.is_(run.is_final),
            )
            .values(track_id=new_rows[0].id)
        )


async def _still_tracked(
    db: AsyncSession, run: TrackingRun, tracked: list[Tracked], made: set[str]
) -> list[Tracked]:
    """The chunk's objects that still exist, each with its current end frame:
    someone can end or remove an object while its chunk is being tracked.

    The rows are locked, so an end or a delete being written right now is
    waited for instead of read half done (which would store shapes past the
    end, or on an object that no longer exists)."""
    ends = dict(
        (
            await db.execute(
                select(TrackedObject.id, TrackedObject.end_frame)
                .where(TrackedObject.id.in_([uuid.UUID(o.id) for o in tracked if o.id not in made]))
                .with_for_update()
            )
        )
        .tuples()
        .all()
    )
    tracked = [o for o in tracked if o.id in made or uuid.UUID(o.id) in ends]
    for o in tracked:
        if o.id in made:
            continue
        o.end_frame = ends[uuid.UUID(o.id)]
        await db.execute(
            update(TrackedObject)
            .where(TrackedObject.id == uuid.UUID(o.id))
            .values(step=func.greatest(TrackedObject.step, run.step))
        )
    return tracked


def _shape_rows(
    tracked: list[Tracked],
    found: dict[str, dict[int, list]],
    merged_into: dict[tuple[str, int], list],
    words: dict[str, Callable[[int], str | None]],
    result: ChunkResult,
) -> tuple[list[dict], dict[tuple[str, int], dict]]:
    """The tracked shapes to store, and, among them, those stored on a frame
    where a box started or continued the object."""
    rows = []
    from_boxes: dict[tuple[str, int], dict] = {}
    # The box each object started from on a frame, if it did (see Keyframe.box_id).
    from_box = {
        (oid, frame): seed["box_id"]
        for oid, frames in result.seeds.items()
        for frame, seed in frames
        if seed.get("box_id")
    }
    for o in tracked:
        for frame, rings in found.get(o.id, {}).items():
            if frame <= result.frontier or (o.end_frame is not None and frame > o.end_frame):
                continue
            geometry: dict = {"rings": rings}
            if text := words[o.id](frame):
                geometry["text"] = text
            if (o.id, frame) in merged_into:
                # The objects whose shapes were joined with this one on this
                # frame.
                geometry["merged"] = merged_into[(o.id, frame)]
            if (o.id, frame) in from_box:
                geometry["box_id"] = from_box[(o.id, frame)]
                from_boxes[(o.id, frame)] = geometry
            rows.append({"object_id": uuid.UUID(o.id), "frame_number": frame, "geometry": geometry})
    return rows, from_boxes


async def _move_starts(db: AsyncSession, tracked: list[Tracked], made: set[str]) -> None:
    """An object started again in this chunk now starts here, unless shapes
    of it from before remain; then it keeps its start frame."""
    for o in tracked:
        if o.starts_at is None or o.id in made:
            continue
        earliest = (
            await db.execute(
                select(func.min(TrackedShape.frame_number)).where(
                    TrackedShape.object_id == uuid.UUID(o.id)
                )
            )
        ).scalar_one()
        if earliest is None or earliest >= o.starts_at:
            await db.execute(
                update(TrackedObject)
                .where(TrackedObject.id == uuid.UUID(o.id))
                .values(start_frame=o.starts_at)
            )


def _next_checkpoint(
    tracked: list[Tracked],
    words: dict[str, Callable[[int], str | None]],
    last: int,
    result: ChunkResult,
) -> dict:
    """What the next chunk continues from: each object still being tracked,
    at its last mask, and the frames the person drew it on."""
    next_live: dict[str, dict] = {}
    for o in tracked:
        if o.end_frame is not None and o.end_frame <= last:
            continue
        seen = result.last_seen.get(o.id)
        if seen is not None:
            next_live[o.id] = seen
        elif o.id in result.live:
            next_live[o.id] = result.live[o.id]
        else:
            # Too small to outline at this size: continue from its seed mask.
            frame, seed = result.seeds[o.id][0]
            next_live[o.id] = {"frame": frame, "mask": seed["mask"]}
        # Cleared text is removed from the checkpoint too, in case the person
        # later has no shape of the object and the run's own text would apply
        # again.
        next_live[o.id] = {k: v for k, v in next_live[o.id].items() if k != "text"}
        if text := words[o.id](last):
            next_live[o.id]["text"] = text
    next_hand: dict[str, list] = {k: list(v) for k, v in result.hand.items() if k in next_live}
    for o in tracked:
        drawn = [
            {"frame": frame, "mask": seed["mask"]}
            for frame, seed in result.seeds.get(o.id, ())
            if seed.get("drawn")
        ]
        if drawn and o.id in next_live:
            next_hand[o.id] = (next_hand.get(o.id, []) + drawn)[-ANCHORS_PER_OBJECT:]
    return {"live": next_live, "hand": next_hand}


async def finish(run_id: uuid.UUID, status: TrackingStatus, error: str | None = None) -> None:
    async with async_session_factory() as db:
        run = await db.get(TrackingRun, run_id, with_for_update=True)
        # A run already ended keeps how it ended: one stopped while its chunk
        # outlasted the lease is not turned into "failed" when the chunk ends.
        if run is None or run.status not in ACTIVE:
            return
        run.status = status
        # Without an error of its own (a stop), the run keeps its notice
        # about a model deleted in the meantime (_record_models).
        if error:
            run.error = error[:500]
        run.waiting_for = None
        run.lease_until = None
        run.stop_requested = False
        run.chunk_done, run.chunk_started_at = 0, None
        run.chunk_models_left, run.chunk_last_frame = 0, None
        run.ai_ahead = 0
        if status in (TrackingStatus.done, TrackingStatus.failed, TrackingStatus.stopped):
            run.finished_at = datetime.now(UTC)
        await db.commit()


async def forward_done(run_id: uuid.UUID) -> None:
    """The end of the frame range is reached: move on to the last phase
    (tidying). Tracking goes forward only, from the first frame each object is
    drawn on, so nothing before that frame is tracked."""
    async with async_session_factory() as db:
        sample_id = (
            await db.execute(select(TrackingRun.sample_id).where(TrackingRun.id == run_id))
        ).scalar_one_or_none()
        if sample_id is None:
            return
        await acquire_sample_lock(db, sample_id)
        run = await db.get(TrackingRun, run_id, with_for_update=True)
        # A run stopped meanwhile (its lease ran out) keeps what it has.
        if run is None or run.status != TrackingStatus.running:
            return
        # A run replaces its whole frame range, and every object may have
        # ended well before the range's end. Shapes an earlier run left there
        # would otherwise appear to continue where this run stopped.
        await db.execute(
            delete(TrackedShape).where(
                TrackedShape.object_id.in_(_replaced_by(run)),
                TrackedShape.frame_number > run.frontier,
                TrackedShape.frame_number <= run.end_frame,
            )
        )
        # Only while the person may still change their annotations on this
        # sample, as for a save.
        if await detection_service.why_it_cannot_go_on(db, run) is None:
            await _replace_accepted(
                db,
                run,
                Annotation.track_id.in_(_replaced_by(run)),
                run.frontier + 1,
                run.end_frame,
            )
        await _drop_empty_objects(db, run)
        run.phase = TrackingPhase.tidying.value
        run.waiting_for = _TIDYING
        # Set the total to the frames actually processed: gaps where no
        # object was being tracked, and clips with nothing drawn in them, are
        # not tracked.
        run.frames_total = run.frames_done
        run.lease_until = None
        run.chunk_done, run.chunk_started_at = 0, None
        run.last_chunk_at = datetime.now(UTC)
        await db.commit()


async def tidy(run_id: uuid.UUID) -> None:
    """The last phase: mark the run done. It runs in one transaction, so it can
    simply be run again."""
    async with async_session_factory() as db:
        if await db.get(TrackingRun, run_id) is None:
            raise RunGone
        # Only a run still going: one stopped meanwhile stays stopped.
        await db.execute(
            update(TrackingRun)
            .where(TrackingRun.id == run_id, TrackingRun.status == TrackingStatus.running)
            .values(
                status=TrackingStatus.done,
                frames_done=TrackingRun.frames_total,
                checkpoint={},
                waiting_for=None,
                lease_until=None,
                chunk_done=0,
                chunk_started_at=None,
                stop_requested=False,
                finished_at=datetime.now(UTC),
            )
        )
        await db.commit()


async def _drop_empty_objects(db: AsyncSession, run: TrackingRun) -> None:
    """Delete the objects a new run did not find again, which are left with
    no shapes."""
    has_shapes = select(TrackedShape.object_id).where(TrackedShape.object_id == TrackedObject.id)
    await db.execute(
        delete(TrackedObject).where(
            *of_run(run),
            ~has_shapes.exists(),
        )
    )


async def set_waiting(run_id: uuid.UUID, why: str | None) -> None:
    async with async_session_factory() as db:
        await db.execute(
            update(TrackingRun)
            .where(TrackingRun.id == run_id)
            .values(
                waiting_for=why,
                lease_until=None,
                last_chunk_at=datetime.now(UTC),
                # The abandoned chunk is tracked again from its start.
                chunk_done=0,
                chunk_started_at=None,
                chunk_models_left=0,
                chunk_last_frame=None,
            )
        )
        await db.commit()


async def shrink(run_id: uuid.UUID, floor: int, halve: bool = True) -> bool:
    """Halve the run's chunk size (or, with ``halve`` False, only release the
    chunk so that it is retried). Returns False when the size cannot go any
    lower."""
    async with async_session_factory() as db:
        run = await db.get(TrackingRun, run_id, with_for_update=True)
        if run is None:
            raise RunGone
        if halve and run.chunk_frames <= floor:
            return False
        if halve:
            run.chunk_frames = max(floor, run.chunk_frames // 2)
        run.lease_until = None
        run.chunk_done, run.chunk_started_at = 0, None
        run.chunk_models_left, run.chunk_last_frame = 0, None
        await db.commit()
        if halve:
            logger.warning("run %s: chunks of %d frames from now on", run_id, run.chunk_frames)
        return True
