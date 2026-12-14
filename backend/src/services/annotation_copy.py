"""Annotations copied into a sample made from the frames of other samples.

A sample of clips, and the Full video sample of a dataset of joined clips,
start with a copy of the annotations inside their clips: every person's,
each keeping its author, and the final set. A copy is placed on the frame it
was on, moved to where its clip starts in the new sample (``at``), and, in a
joined video, to where the clip's picture is in the new picture.

Each clip has its own objects, as when the clips are tracked: an object's
number and track are new in each clip, so an object that went on past the
end of one clip is a new object in the next.
"""

from __future__ import annotations

import json
import uuid
from collections import defaultdict
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass
from typing import Any

from sqlalchemy import insert, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from src.models.annotation import Annotation, AnnotationType
from src.models.sample import Sample
from src.services.annotation_space import ANNOTATION_HEIGHT, even_scaled_width

#: Moves a point of a source sample's picture to the new sample's picture.
Place = Callable[[float, float], tuple[float, float]]


@dataclass(frozen=True)
class Piece:
    """The frames ``first`` to ``last`` of some samples of one video, placed
    from frame ``at`` of the new sample."""

    sample_ids: tuple[uuid.UUID, ...]
    first: int
    last: int
    at: int
    place: Place | None = None
    #: The new sample has one frame in this many of the piece: its first and
    #: every ``step``-th after it, the frames a sample at a reduced frame rate
    #: has. They follow one another there.
    step: int = 1


def _rescale(a: int, b: int, c: int) -> int:
    """a * b / c rounded to the nearest whole number, as ffmpeg's av_rescale."""
    return (a * b + c // 2) // c


def placement(src_width: int, src_height: int, width: int, height: int) -> Place | None:
    """Where a point of a video's annotation space goes in the annotation space
    of a joined video ``width`` by ``height``, whose picture is the video's
    scaled to fit, with black bars where the shapes differ, as clip_join._part
    makes it (ffmpeg's scale with force_original_aspect_ratio=decrease and
    force_divisible_by=2, then pad in the middle on even pixels). None when
    nothing moves."""
    sw = even_scaled_width(ANNOTATION_HEIGHT, src_width, src_height) or 0
    jw = even_scaled_width(ANNOTATION_HEIGHT, width, height) or 0
    if sw <= 0 or jw <= 0 or width <= 0 or height <= 0:
        return None
    cw = min(width, _rescale(height, src_width, src_height))
    ch = min(height, _rescale(width, src_height, src_width))
    cw, ch = cw - cw % 2, ch - ch % 2
    ox, oy = (width - cw) // 2 // 2 * 2, (height - ch) // 2 // 2 * 2
    if sw == jw and (cw, ch) == (width, height):
        return None
    h = ANNOTATION_HEIGHT

    def place(x: float, y: float) -> tuple[float, float]:
        return (ox + x / sw * cw) * jw / width, (oy + y / h * ch) * h / height

    return place


def _span(a: Annotation) -> tuple[int, int]:
    """The frames an annotation covers: a tag's span, else its frame."""
    g = a.geometry or {}
    start = g.get("frame_start", a.frame_number)
    end = g.get("frame_end", start)
    if not isinstance(start, int) or not isinstance(end, int):
        return a.frame_number, a.frame_number
    return min(start, end), max(start, end)


def _key(a: Annotation, frame: int, geometry: dict[str, Any]) -> str:
    """What makes two annotations the same, once copied: who made it, its
    label, kind, frame, shape, and whether it is in the final set."""
    return json.dumps(
        [
            str(a.created_by_id),
            str(a.label_id),
            str(a.annotation_type),
            frame,
            geometry,
            bool(a.is_final),
            a.source,
            a.attributes or {},
            a.confidence,
        ],
        sort_keys=True,
        default=str,
    )


def _row_span(row: dict[str, Any]) -> tuple[int, int]:
    g = row["geometry"]
    start = g.get("frame_start", row["frame_number"])
    return start, g.get("frame_end", start)


def _over_their_frames(
    made: list[dict[str, Any]],
    events: Iterable[list[uuid.UUID]],
    copied: dict[uuid.UUID, uuid.UUID],
) -> list[dict[str, Any]]:
    """``made`` with the tags of each event (their ids, in ``events``) on
    frames in a row joined into one tag over those frames. ``copied`` (the
    new id of each annotation copied) then gives the tag kept."""
    rows = {r["id"]: r for r in made}
    gone: dict[uuid.UUID, uuid.UUID] = {}
    for ids in events:
        tags = sorted((rows[i] for i in ids), key=_row_span)
        kept = tags[0]
        for tag in tags[1:]:
            start, end = _row_span(tag)
            first, last = _row_span(kept)
            if start > last + 1:
                kept = tag
                continue
            kept["geometry"] = {
                **kept["geometry"],
                "frame_start": first,
                "frame_end": max(last, end),
            }
            gone[tag["id"]] = kept["id"]
    for old, new in copied.items():
        copied[old] = gone.get(new, new)
    return [r for r in made if r["id"] not in gone]


async def copy_annotations(db: AsyncSession, target: Sample, pieces: Sequence[Piece]) -> int:
    """Copies into ``target`` the annotations of each piece's samples that lie
    in its frames; returns how many were made. A tag is cut to the piece's
    frames, so one that spans two clips becomes one in each. A reviewer's
    correction keeps its link when what it corrects is copied with it.

    A piece with a ``step`` takes the frames a sample at a reduced frame rate
    has, which follow one another in the new sample. There an event is one
    tag on each frame it is seen on (each stands for the video up to the next
    frame): the tags of one event on frames in a row become one tag over
    them, as an event is tagged in a sample of every frame.

    When a final set is copied, the new sample's final set is built, by the
    rule the copied ones were built by, and nobody has it: a reviewer takes
    it over in the Final tab."""
    from src.services import final_set_service

    rows: list[dict[str, Any]] = []
    numbers: dict[tuple[str, uuid.UUID], int] = defaultdict(int)
    final_from: set[uuid.UUID] = set()
    for piece in pieces:
        if not piece.sample_ids:
            continue
        found = (
            (
                await db.execute(
                    select(Annotation)
                    .where(
                        Annotation.sample_id.in_(piece.sample_ids),
                        Annotation.frame_number <= piece.last,
                        or_(
                            Annotation.frame_number >= piece.first,
                            Annotation.annotation_type == AnnotationType.tag,
                        ),
                    )
                    .order_by(Annotation.frame_number, Annotation.created_at, Annotation.id)
                )
            )
            .scalars()
            .all()
        )
        # Each piece's objects are numbered after the ones before it, label by
        # label, so no object runs from one clip into the next.
        base = dict(numbers)
        step = max(1, piece.step)

        def placed(
            frame: int, at: int = piece.at, first: int = piece.first, every: int = step
        ) -> int:
            return at + (frame - first) // every

        tracks: dict[uuid.UUID, uuid.UUID] = {}
        copied: dict[uuid.UUID, uuid.UUID] = {}
        seen: dict[str, uuid.UUID] = {}
        made: list[dict[str, Any]] = []
        events: dict[tuple[Any, ...], list[uuid.UUID]] = defaultdict(list)
        for a in found:
            lo, hi = _span(a)
            lo, hi = max(lo, piece.first), min(hi, piece.last)
            # The first frame taken at or after lo.
            lo += -(lo - piece.first) % step
            if lo > hi:
                continue

            geometry = dict(a.geometry or {})
            if "frame_start" in geometry or "frame_end" in geometry:
                geometry["frame_start"], geometry["frame_end"] = placed(lo), placed(hi)
            if piece.place is not None and geometry.get("points"):
                geometry["points"] = [list(piece.place(p[0], p[1])) for p in geometry["points"]]
            frame = placed(min(max(a.frame_number, lo), hi))
            # A sample of clips holds copies of another sample's annotations,
            # and both can be among the samples copied from: the same
            # annotation is copied once. Object and track numbers are left out,
            # since a copy numbers its objects anew.
            same = _key(a, frame, geometry)
            if same in seen:
                copied[a.id] = seen[same]
                continue
            new_id = uuid.uuid4()
            seen[same] = new_id
            copied[a.id] = new_id
            group = instance = None
            if a.group_id is not None:
                group = a.group_id + base.get(("group", a.label_id), 0)
                numbers[("group", a.label_id)] = max(numbers[("group", a.label_id)], group)
            if a.instance_id is not None:
                instance = a.instance_id + base.get(("instance", a.label_id), 0)
                numbers[("instance", a.label_id)] = max(numbers[("instance", a.label_id)], instance)
            track = None
            if a.track_id is not None:
                track = tracks.setdefault(a.track_id, uuid.uuid4())
            if step > 1 and a.annotation_type == AnnotationType.tag:
                # Joined below with the tags of the same event on the frames next to it.
                events[
                    (a.created_by_id, a.label_id, a.is_final, a.group_id, a.instance_id)
                    if a.adjudicates_id is None
                    else (a.id,)
                ].append(new_id)
            made.append(
                {
                    "id": new_id,
                    "sample_id": target.id,
                    "label_id": a.label_id,
                    "created_by_id": a.created_by_id,
                    "frame_number": frame,
                    "annotation_type": a.annotation_type,
                    "geometry": geometry,
                    "track_id": track,
                    "confidence": a.confidence,
                    "source": a.source,
                    "attributes": a.attributes or {},
                    "group_id": group,
                    "instance_id": instance,
                    "adjudicates_id": a.adjudicates_id,
                    "is_final": a.is_final,
                }
            )
            if a.is_final:
                final_from.add(a.sample_id)
        if events:
            made = _over_their_frames(made, events.values(), copied)
        # A correction keeps its link when what it corrects is in the same clip.
        for row in made:
            if row["adjudicates_id"] is not None:
                row["adjudicates_id"] = copied.get(row["adjudicates_id"])
        rows.extend(made)
    # Corrections after what they correct: the link is a foreign key.
    rows.sort(key=lambda r: r["adjudicates_id"] is not None)
    for i in range(0, len(rows), 2000):
        await db.execute(insert(Annotation), rows[i : i + 2000])
    if final_from:
        built = (
            await db.execute(
                select(Sample.final_built_at, Sample.final_source).where(Sample.id.in_(final_from))
            )
        ).all()
        rules = {final_set_service.rule_built_by(at, source) for at, source in built}
        rule = rules.pop() if len(rules) == 1 else None
        await final_set_service.mark_copied(db, target, rule)
    return len(rows)


def same_frames(sample_ids: Sequence[uuid.UUID], clips: Sequence[Sequence[int]]) -> list[Piece]:
    """The pieces of a sample of clips of the same video: each clip, on the
    frames it has there."""
    ids = tuple(sample_ids)
    return [Piece(ids, int(a), int(b), int(a)) for a, b in clips]
