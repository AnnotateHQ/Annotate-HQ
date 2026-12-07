"""Annotation persistence: create, fetch, replace, and delete a sample's annotations."""

import uuid
from collections.abc import Iterable
from datetime import datetime, timedelta

from sqlalchemy import (
    ColumnElement,
    SQLColumnExpression,
    Text,
    any_,
    case,
    cast,
    delete,
    func,
    literal,
    select,
)
from sqlalchemy.dialects.postgresql import ARRAY
from sqlalchemy.dialects.postgresql import UUID as PG_UUID
from sqlalchemy.ext.asyncio import AsyncSession

from src import error_codes
from src.models.annotation import Annotation, AnnotationSource, AnnotationType
from src.models.dataset import Dataset
from src.models.label import Label, LabelType
from src.models.sample import Sample, SampleType
from src.schemas.annotation import (
    AnnotationCreate,
    AnnotationResponse,
    AnnotationUpdate,
    GeometryPayload,
)

# The implementation is in services/_locks.py, shared with sample_service.
from src.services import media_words, sample_clips
from src.services._locks import acquire_sample_lock as _acquire_sample_lock
from src.services.errors import ServiceRefused


class LabelRefused(ServiceRefused, ValueError):
    """Annotations refused because of their labels: one is no longer in the
    workspace, or its type has changed. Its code tells the editor to fetch the
    labels again. It is also a ValueError, like the service's other refusals."""


def _gone_label_message(labels: int, tags: list[bool]) -> str:
    """The message for someone whose annotations use a label that is not (or no
    longer) in the workspace: how many annotations are affected, and what to
    do. ``tags``: for each of them, whether it is an event tag."""
    if all(tags):
        one, many = "event tag", "event tags"
    elif not any(tags):
        one, many = "shape", "shapes"
    else:
        one, many = "annotation", "annotations"
    which = (
        "a label that is not in this workspace (it may have been deleted)"
        if labels == 1
        else "labels that are not in this workspace (they may have been deleted)"
    )
    if len(tags) == 1:
        return (
            f"One of your {many} uses {which}. Delete that {one} or give it another label, "
            "then save."
        )
    return (
        f"{len(tags)} of your {many} use {which}. Delete those {many} or give them another "
        "label, then save."
    )


def _among(column: SQLColumnExpression[uuid.UUID], ids: Iterable[uuid.UUID]) -> ColumnElement[bool]:
    """``column = ANY(:ids)``: one query argument however many ids. An IN list
    takes one argument per id, and asyncpg refuses more than 32,767, so a save
    deleting 40,000 boxes would fail."""
    return column == any_(literal(list(ids), ARRAY(PG_UUID(as_uuid=True))))


async def _validate_label_ownership(
    db: AsyncSession,
    sample_id: uuid.UUID,
    label_ids: set[uuid.UUID],
    *,
    uses: list[tuple[uuid.UUID, bool]] | None = None,
    kinds: list[tuple[uuid.UUID, AnnotationType]] | None = None,
) -> dict[uuid.UUID, LabelType]:
    """Ensure all labels belong to the same workspace as the sample's dataset.

    ``uses``: (label, is an event tag) for each annotation of the request, to
    count those using a label that no longer exists (a manager deleted it
    while they were unsaved in someone's editor). ``kinds``: (label,
    annotation type), to check that texts are under text labels and nothing
    else is, even when a page loaded before a label's type changed still has
    the old type. Returns each label's type."""
    if not label_ids:
        return {}
    sample = await db.get(Sample, sample_id)
    if sample is None:
        raise ValueError("Sample not found")
    dataset = await db.get(Dataset, sample.dataset_id)
    if dataset is None:
        raise ValueError("Dataset not found")

    # FOR KEY SHARE: the labels cannot be deleted until this transaction ends,
    # and a delete already in progress is waited for, after which its label
    # is no longer found here. Without it the check could pass on a label that
    # was deleted by the time the annotation was written.
    result = await db.execute(
        select(Label.id, Label.label_type)
        .where(
            Label.id.in_(label_ids),
            Label.workspace_id == dataset.workspace_id,
        )
        .with_for_update(read=True, key_share=True)
    )
    types = {lid: label_type for lid, label_type in result.all()}
    invalid = label_ids - set(types)
    if invalid:
        tags = [is_tag for lid, is_tag in uses or [] if lid in invalid] or [False]
        raise LabelRefused(_gone_label_message(len(invalid), tags), 400, error_codes.LABEL_GONE)
    _assert_kinds(types, kinds or ())
    return types


def _assert_kinds(
    types: dict[uuid.UUID, LabelType], kinds: Iterable[tuple[uuid.UUID, AnnotationType]]
) -> None:
    """Check that texts are under text labels, and nothing else is under them."""
    wrong = sum(
        1
        for lid, kind in kinds
        if (kind == AnnotationType.text) != (types.get(lid) == LabelType.text)
    )
    if wrong:
        raise LabelRefused(
            f"{wrong} annotation(s) are not of the kind their label takes: a text goes under "
            "a label of type Text, and nothing else does. A label's type may have changed "
            "since this page was loaded.",
            400,
            error_codes.LABEL_KIND_CHANGED,
        )


async def _validate_adjudicates(
    db: AsyncSession, sample_id: uuid.UUID, targets: set[uuid.UUID]
) -> set[uuid.UUID]:
    """Ensure no correction link points at an annotation of another sample.

    ``adjudicates_id`` is accepted on create and in a save, so a correction
    drawn in the editor keeps its link. That makes this a second way to set the
    field besides the adjudication endpoint, so the constraint is enforced here,
    where the column is written, rather than only in the caller that usually
    sets it.

    Returns the targets that no longer exist at all: their original has been
    deleted since the client loaded it. The caller decides what that means.
    """
    if not targets:
        return set()
    rows = (
        await db.execute(
            select(Annotation.id, Annotation.sample_id).where(Annotation.id.in_(targets))
        )
    ).all()
    elsewhere = {r.id for r in rows if r.sample_id != sample_id}
    if elsewhere:
        raise ValueError(_CORRECTED_ELSEWHERE)
    return targets - {r.id for r in rows}


# A correction names the annotation it corrects, which must be on the same
# sample and still exist. The message does not list the ids, which would
# mean nothing to the person.
_CORRECTED_ELSEWHERE = (
    "A correction refers to an annotation that is not on this sample (it may have been "
    "deleted). Reload the sample and correct it again."
)


class FinalSetFrozen(ValueError):
    """A change to the final set of an approved sample (409)."""


async def _assert_holds_final_set(
    db: AsyncSession, sample_id: uuid.UUID, user_id: uuid.UUID
) -> None:
    """Only the owner of a built final set may add to it. Two reviewers each
    adding their own rows would split it in two, and the export would then
    contain some objects twice. Another reviewer must take it over first
    (final_set_service.claim)."""
    built, holder = (
        await db.execute(
            select(Sample.final_built_at, Sample.final_holder_id).where(Sample.id == sample_id)
        )
    ).one()
    if built is None:
        raise PermissionError("Build this sample's final set in the Final tab first.")
    if holder != user_id:
        raise PermissionError(
            "Another reviewer is editing this sample's final set. Take it over in the Final tab first."
            if holder is not None
            else "Nobody is editing this sample's final set. Take it over in the Final tab first."
        )


# What a listed annotation returns: the fields of AnnotationResponse.
def _iso(column: ColumnElement[datetime]) -> ColumnElement[str]:
    """A timestamp written as the API writes it everywhere else (pydantic):
    UTC, ``Z``, microseconds only when there are some."""
    utc = func.timezone("UTC", column)
    micro = func.to_char(utc, "US")
    return (
        func.to_char(utc, 'YYYY-MM-DD"T"HH24:MI:SS')
        + case((micro == "000000", ""), else_="." + micro)
        + "Z"
    )


# Each listed annotation as the JSON of AnnotationResponse, produced by the
# database: a layer may have 200,000 annotations, and building, validating and
# encoding each one in Python would block the worker for seconds.
_AS_JSON = cast(
    func.json_build_object(
        *(
            part
            for name, field in AnnotationResponse.model_fields.items()
            for part in (
                literal(name),
                _iso(getattr(Annotation, name))
                if field.annotation is datetime
                else getattr(Annotation, name),
            )
        )
    ),
    Text,
)


async def list_annotations_json(
    db: AsyncSession,
    sample_id: uuid.UUID,
    frame_number: int | None = None,
    *,
    user_id: uuid.UUID | None = None,
    include_all: bool = False,
) -> list[str]:
    """List annotations, each as its JSON. If include_all=False and user_id is
    set, returns only that user's annotations (blind annotation mode).
    Reviewers/managers get all."""
    stmt = select(_AS_JSON).where(Annotation.sample_id == sample_id)
    if frame_number is not None:
        stmt = stmt.where(Annotation.frame_number == frame_number)
    if not include_all and user_id is not None:
        # Never the final set, which belongs to the reviewers, not even rows
        # this person owns: someone working blind (a manager assigned as an
        # annotator, or a reviewer later moved to annotating) would otherwise
        # see the others' work through it. Filtering by owner alone would
        # also let an unowned final row through.
        stmt = stmt.where(
            ((Annotation.created_by_id == user_id) | Annotation.created_by_id.is_(None))
            & Annotation.is_final.is_(False)
        )
    stmt = stmt.order_by(Annotation.frame_number, Annotation.created_at, Annotation.id)
    return list((await db.execute(stmt)).scalars())


async def get_annotation(db: AsyncSession, annotation_id: uuid.UUID) -> Annotation | None:
    return await db.get(Annotation, annotation_id)


def _annotation_from_payload(
    payload: AnnotationCreate, *, sample_id: uuid.UUID, user_id: uuid.UUID
) -> Annotation:
    """Build one Annotation row from a create payload: the single place where
    the payload-to-column mapping is defined. ``sample_id`` is explicit
    because save-all uses the URL's sample rather than trusting each
    payload's."""
    return Annotation(
        sample_id=sample_id,
        label_id=payload.label_id,
        frame_number=payload.frame_number,
        annotation_type=AnnotationType(payload.annotation_type),
        geometry=payload.geometry.stored(),
        track_id=payload.track_id,
        confidence=payload.confidence,
        source=AnnotationSource(payload.source),
        attributes=payload.attributes,
        group_id=payload.group_id,
        instance_id=payload.instance_id,
        created_by_id=user_id,
        adjudicates_id=payload.adjudicates_id,
        is_final=payload.is_final,
    )


async def _validate_new_corrections(
    db: AsyncSession,
    targets: set[uuid.UUID],
    *,
    user_id: uuid.UUID,
    may_adjudicate: bool,
) -> None:
    """Who may mark an annotation as the correction of another.

    A correction link is a reviewer's statement about someone else's work, and
    exports present it as the standing correction of the original. Only a
    reviewer or a manager may create one, and never against their own
    annotation, which is the same rule the adjudication endpoint applies; an
    annotator cannot attach one to a colleague's annotation or to their own.

    Only new links are checked. A link already stored on the caller's row comes
    back in every save and must keep working if their role has since changed.
    """
    if not targets:
        return
    if not may_adjudicate:
        raise PermissionError("Only a reviewer or a manager can record a correction")
    final = (
        await db.execute(
            select(Annotation.id)
            .where(Annotation.id.in_(targets), Annotation.is_final.is_(True))
            .limit(1)
        )
    ).first()
    if final is not None:
        raise ValueError(
            "Final-set annotations can't be corrected; whoever has the final set edits them."
        )
    own = (
        await db.execute(
            select(Annotation.id)
            .where(Annotation.id.in_(targets), Annotation.created_by_id == user_id)
            .limit(1)
        )
    ).first()
    if own is not None:
        raise ValueError("A correction cannot target your own annotation")


# How many annotations one person may have on one sample: a safeguard against
# a runaway script, not a limit on work. The editor sends only what changed
# (``changes_only``), so an object detector run on every frame of a long video
# fits. Everything that reads a sample (the editor, agreement, exports) still
# loads all of it.
MAX_OWN_PER_SAMPLE = 200_000
# How many shapes one save request may contain, which keeps a request's body
# within its size budget (5,000 detailed polygons, about 40 MB). The editor
# sends more in several requests.
MAX_SAVE_ENTRIES = 5000
# And how many entries in total, event tags included (they have no geometry).
MAX_SAVE_REQUEST_ENTRIES = 10_000


def save_too_large(payloads: list[AnnotationCreate]) -> str | None:
    """Why one save request contains too much, or None. The editor sends what
    changed, in as many requests as needed; only a request that sends a whole
    layer at once can reach this limit with a person's work."""
    shapes = sum(
        1 for p in payloads if p.annotation_type not in (AnnotationType.tag, AnnotationType.text)
    )
    if shapes > MAX_SAVE_ENTRIES:
        return (
            f"At most {MAX_SAVE_ENTRIES:,} shapes in one save request, and this one has "
            f"{shapes:,}. Send them in several."
        )
    if len(payloads) > MAX_SAVE_REQUEST_ENTRIES:
        return (
            f"At most {MAX_SAVE_REQUEST_ENTRIES:,} annotations in one save request, event tags "
            f"included, and this one has {len(payloads):,}. Send them in several."
        )
    return None


async def _frame_window(db: AsyncSession, sample: Sample) -> tuple[Dataset | None, int, int | None]:
    """The sample's dataset and the first and last frame it covers within its
    video (None: to the end of a video of unknown length)."""
    dataset = await db.get(Dataset, sample.dataset_id)
    last = dataset.frame_count - 1 if dataset is not None and dataset.frame_count else None
    lo = sample.start_frame or 0
    hi = sample.end_frame if sample.end_frame is not None else last
    if hi is not None and last is not None:
        hi = min(hi, last)
    return dataset, lo, hi


async def assert_issue_frame_inside(db: AsyncSession, sample: Sample, frame: int) -> None:
    """Check that an issue is on one of the sample's frames, within its video
    and in one of its clips, as for an annotation: an issue on frame 5000 of a
    90-frame video could never be reached in the editor. Raises ValueError
    naming the frames the sample has."""
    dataset, lo, hi = await _frame_window(db, sample)
    w = media_words.words(dataset)
    if frame < lo or (hi is not None and frame > hi):
        span = (
            f"{w.frames} {w.show(lo)} to {w.show(hi)}"
            if hi is not None
            else f"{w.frames} from {w.show(lo)}"
        )
        raise ValueError(f"{w.Frame} {w.show(frame)} is not part of this sample ({span}).")
    clips = sample_clips.clips_of(sample)
    if clips is not None and sample_clips.clip_holding(clips, frame) is None:
        raise ValueError(f"{w.Frame} {w.show(frame)} is not in a {w.clip} of this sample.")


async def _assert_frames_inside(
    db: AsyncSession, sample_id: uuid.UUID, placed: list[tuple[int, GeometryPayload | None]]
) -> None:
    """Refuse annotations on frames the sample does not cover (its own range,
    within the video). Such annotations would be stored, counted and exported
    but could never be reached in the editor, so never seen, edited or
    deleted. Only what a save adds or changes is checked, so an existing row
    can still be saved unchanged. ``placed``: each one's frame and geometry."""
    if not placed:
        return
    sample = await db.get(Sample, sample_id)
    if sample is None:
        return
    dataset, lo, hi = await _frame_window(db, sample)
    clips = sample_clips.clips_of(sample)
    outside: set[int] = set()
    # Frames in a clip other than the one where the annotation starts: inside
    # the sample, but a span over them would cover the frames between clips.
    crossing: set[int] = set()
    # A sample at a reduced frame rate has only its own frames: an annotation
    # on a frame between them could not be reached in the editor, whose frame
    # navigation skips it. A span may cover frames between them, as it covers
    # its frames.
    kept = (
        {int(f) for f in (sample.keyframes or {}).get("frames", [])}
        if sample.sample_type == SampleType.reduced_fps
        else None
    )
    between: set[int] = set()
    for frame, geometry in placed:
        frames = [frame]
        if geometry is not None:
            frames += [f for f in (geometry.frame_start, geometry.frame_end) if f is not None]
        outside.update(f for f in frames if f < lo or (hi is not None and f > hi))
        if kept and frame not in kept:
            between.add(frame)
        if clips is not None:
            for f in sample_clips.outside_clip(clips, frames):
                in_another = f not in outside and sample_clips.clip_holding(clips, f) is not None
                (crossing if in_another else outside).add(f)
    w = media_words.words(dataset)
    if crossing and not outside:
        shown = ", ".join(str(w.show(f)) for f in sorted(crossing)[:10])
        more = " and more" if len(crossing) > 10 else ""
        raise ValueError(
            f"An annotation cannot run from one {w.clip} into another, over the {w.frames} "
            f"between them: it reaches {w.frame if len(crossing) == 1 else w.frames} "
            f"{shown}{more}, in another {w.clip}. Make one in each {w.clip}."
        )
    outside |= crossing
    if outside:
        shown = ", ".join(str(w.show(f)) for f in sorted(outside)[:10])
        more = " and more" if len(outside) > 10 else ""
        span = f"{w.show(lo)} to {w.show(hi)}" if hi is not None else f"{w.show(lo)} on"
        where = f"its {w.clips}" if clips is not None else f"{w.frames} {span}"
        raise ValueError(f"Annotations on {w.frames} outside this sample ({where}): {shown}{more}.")
    if between:
        shown = ", ".join(str(w.show(f)) for f in sorted(between)[:10])
        more = " and more" if len(between) > 10 else ""
        stride = (sample.keyframes or {}).get("stride")
        keeps = f" (it keeps 1 {w.frame} in {stride})" if stride else ""
        raise ValueError(
            f"Annotations on {w.frames} this sample does not keep{keeps}: {shown}{more}."
        )


async def _assert_own_count_within_cap(
    db: AsyncSession, sample_id: uuid.UUID, user_id: uuid.UUID
) -> None:
    count = (
        await db.execute(
            select(func.count())
            .select_from(Annotation)
            .where(Annotation.sample_id == sample_id, Annotation.created_by_id == user_id)
        )
    ).scalar_one()
    if count > MAX_OWN_PER_SAMPLE:
        raise ValueError(
            f"At most {MAX_OWN_PER_SAMPLE:,} annotations per person on one sample; "
            "delete some before adding more"
        )


async def create_annotation(
    db: AsyncSession,
    payload: AnnotationCreate,
    *,
    user_id: uuid.UUID,
    may_adjudicate: bool,
    may_finalize: bool = False,
    final_frozen: bool = False,
) -> Annotation:
    await _validate_label_ownership(
        db,
        payload.sample_id,
        {payload.label_id},
        uses=[(payload.label_id, payload.annotation_type == AnnotationType.tag)],
        kinds=[(payload.label_id, AnnotationType(payload.annotation_type))],
    )
    await _assert_frames_inside(db, payload.sample_id, [(payload.frame_number, payload.geometry)])
    if payload.adjudicates_id is not None:
        gone = await _validate_adjudicates(db, payload.sample_id, {payload.adjudicates_id})
        if gone:
            raise ValueError(_CORRECTED_ELSEWHERE)
        await _validate_new_corrections(
            db, {payload.adjudicates_id}, user_id=user_id, may_adjudicate=may_adjudicate
        )
    if payload.is_final:
        if not may_finalize:
            raise PermissionError("Only a reviewer or a manager can add to the final set")
        if final_frozen:
            raise FinalSetFrozen(FINAL_SET_FROZEN)
        await _assert_holds_final_set(db, payload.sample_id, user_id)
    ann = _annotation_from_payload(payload, sample_id=payload.sample_id, user_id=user_id)
    db.add(ann)
    await db.flush()
    await _assert_own_count_within_cap(db, payload.sample_id, user_id)
    await db.refresh(ann)
    return ann


async def update_annotation(
    db: AsyncSession,
    annotation_id: uuid.UUID,
    payload: AnnotationUpdate,
) -> Annotation | None:
    ann = await db.get(Annotation, annotation_id)
    if not ann:
        return None
    update_data = payload.model_dump(exclude_unset=True)
    if payload.geometry is not None:
        update_data["geometry"] = payload.geometry.stored()
    if "annotation_type" in update_data:
        update_data["annotation_type"] = AnnotationType(update_data["annotation_type"])
    kind = update_data.get("annotation_type", ann.annotation_type)
    # Validate the label if it, or the kind of annotation, is being changed
    if update_data.get("label_id") is not None or "annotation_type" in update_data:
        label_id = update_data.get("label_id") or ann.label_id
        await _validate_label_ownership(
            db,
            ann.sample_id,
            {label_id},
            uses=[(label_id, kind == AnnotationType.tag)],
            kinds=[(label_id, kind)],
        )
    if kind == AnnotationType.tag and update_data.get("geometry", ann.geometry).get("text"):
        raise ValueError("An event has no text")
    if "frame_number" in update_data or payload.geometry is not None:
        await _assert_frames_inside(
            db,
            ann.sample_id,
            [(update_data.get("frame_number", ann.frame_number), payload.geometry)],
        )
    if "source" in update_data:
        update_data["source"] = AnnotationSource(update_data["source"])
    for k, v in update_data.items():
        setattr(ann, k, v)
    await db.flush()
    await db.refresh(ann)
    return ann


async def delete_annotation(db: AsyncSession, annotation_id: uuid.UUID) -> bool:
    ann = await db.get(Annotation, annotation_id)
    if not ann:
        return False
    await db.delete(ann)
    await db.flush()
    return True


def _row_matches(row: Annotation, p: AnnotationCreate) -> bool:
    """Whether the stored row already has exactly the content of this entry."""
    return (
        row.label_id == p.label_id
        and row.frame_number == p.frame_number
        and row.annotation_type == AnnotationType(p.annotation_type)
        and row.geometry == p.geometry.stored()
        and row.track_id == p.track_id
        and row.confidence == p.confidence
        and row.source == AnnotationSource(p.source)
        and row.group_id == p.group_id
        and row.instance_id == p.instance_id
        and row.adjudicates_id == p.adjudicates_id
        and ("attributes" not in p.model_fields_set or row.attributes == p.attributes)
        and ("is_final" not in p.model_fields_set or row.is_final == p.is_final)
    )


#: Kinds of annotation that are only their label, frames and words: two alike
#: are one (see _same_tag).
_TWINNED = (AnnotationType.tag, AnnotationType.text)


def _same_tag(row: Annotation, p: AnnotationCreate) -> bool:
    """Whether a stored event tag, or text, is the one this entry describes:
    the same kind, label, frames, text and layer. Group and instance numbers
    are ignored, because each tab counts them on its own, so two tabs tagging
    the same frame give different numbers for the same tag."""
    return (
        row.annotation_type in _TWINNED
        and row.annotation_type == p.annotation_type
        and row.label_id == p.label_id
        and row.frame_number == p.frame_number
        and row.geometry == p.geometry.stored()
        and row.adjudicates_id == p.adjudicates_id
        and ("is_final" not in p.model_fields_set or row.is_final == p.is_final)
    )


def _apply_payload(row: Annotation, payload: AnnotationCreate, *, user_id: uuid.UUID) -> None:
    """Bring an existing row up to date with its payload, keeping its id."""
    row.label_id = payload.label_id
    row.frame_number = payload.frame_number
    row.annotation_type = AnnotationType(payload.annotation_type)
    row.geometry = payload.geometry.stored()
    row.track_id = payload.track_id
    row.confidence = payload.confidence
    row.source = AnnotationSource(payload.source)
    # Kept when the payload does not mention them: the editor never loads or
    # sends attributes, so its save must not wipe any that a script wrote.
    if "attributes" in payload.model_fields_set:
        row.attributes = payload.attributes
    row.group_id = payload.group_id
    row.instance_id = payload.instance_id
    row.adjudicates_id = payload.adjudicates_id
    # Kept when the entry does not include it, like attributes: a client that
    # does not know about the final set must not take a row out of it by
    # saving.
    if "is_final" in payload.model_fields_set:
        row.is_final = payload.is_final
    # An unowned row (data from before ownership existed) becomes the
    # saver's.
    row.created_by_id = user_id


class StaleSave(Exception):
    """The editor's copy is older than the server's: some of the rows it sends
    were changed, or deleted, since it loaded them."""

    def __init__(self, changed: int, deleted: int) -> None:
        super().__init__(f"{changed} changed, {deleted} deleted since loaded")
        self.changed = changed
        self.deleted = deleted


FINAL_SET_FROZEN = (
    "This sample is approved, so its final set is fixed. Re-open its review to change it."
)


async def save_all_annotations(
    db: AsyncSession,
    sample_id: uuid.UUID,
    payloads: list[AnnotationCreate],
    *,
    user_id: uuid.UUID,
    may_adjudicate: bool,
    may_finalize: bool = False,
    final_frozen: bool = False,
    known_ids: set[uuid.UUID] | None = None,
    force: bool = False,
    known_versions: dict[uuid.UUID, datetime] | None = None,
    changes_only: bool = False,
) -> list[Annotation]:
    """Make the caller's annotations on this sample equal to ``payloads``.

    With ``changes_only`` (the editor's save), ``payloads`` has only what was
    added or changed, ``known_ids`` the rows to delete and the changed rows the
    editor had from the server, and every other row is left as it is without
    being read: a save of one box on a layer of 100,000 reads a handful of
    rows. The rules are the same, because each of them looks only at the rows
    a save names, deletes or could match as a duplicate.

    With ``known_ids`` (the editor's save), only the caller's annotations the
    client knew about can be deleted: an annotation saved in the meantime from
    another tab or device is left alone. Without it, every one of the caller's
    annotations missing from ``payloads`` is deleted.

    Only the caller's own rows are touched (plus unowned legacy rows). The
    caller is a required argument, because without one the save would apply to
    every annotator's rows on the sample.

    A payload entry that has the id of one of those rows updates it in place.
    Everything else is inserted, and the caller's rows that no entry names are
    deleted. Rows are updated rather than deleted and reinserted under new ids
    because a reviewer's verdicts and corrections are attached to row ids:
    verdicts cascade when their annotation is deleted, and a correction's link
    is set to NULL. Keeping the id keeps the review.

    An id the caller does not own here is not an error and not a way in: the
    entry is stored as a new row, under that id if no annotation anywhere has
    it (so a repeated save finds its own rows), otherwise under an id the
    database chooses.
    """
    # Serialize concurrent saves against the same sample, so two of them
    # cannot interleave their updates and deletes.
    await _acquire_sample_lock(db, sample_id)
    if payloads:
        label_ids = {p.label_id for p in payloads}
        label_types = await _validate_label_ownership(
            db,
            sample_id,
            label_ids,
            uses=[(p.label_id, p.annotation_type == AnnotationType.tag) for p in payloads],
        )
        gone = await _validate_adjudicates(
            db, sample_id, {p.adjudicates_id for p in payloads if p.adjudicates_id is not None}
        )
        # A correction whose original was deleted since the editor loaded it
        # (its annotator removed it) no longer corrects anything, which is
        # also what the database's ON DELETE SET NULL does to a stored link.
        # The link is dropped instead of refusing the reviewer's whole save
        # (and the status change that saves first).
        for p in payloads:
            if p.adjudicates_id in gone:
                p.adjudicates_id = None

    # Unowned rows are claimed by whoever saves (data from before ownership),
    # except final ones: an annotator must not take over, or delete, the
    # final set because the reviewer who owned it was removed. Those are
    # taken over with final_set_service.claim.
    own_stmt = select(Annotation).where(
        Annotation.sample_id == sample_id,
        (Annotation.created_by_id == user_id)
        | ((Annotation.created_by_id.is_(None)) & Annotation.is_final.is_(False)),
    )
    if changes_only:
        # The rows named, those to delete, and those a new tag or text could
        # duplicate (same frame, same kind: see the twins below).
        named_ids = {p.id for p in payloads if p.id is not None} | (known_ids or set())
        twin_frames = {p.frame_number for p in payloads if p.annotation_type in _TWINNED}
        own_stmt = own_stmt.where(
            _among(Annotation.id, named_ids)
            | (Annotation.annotation_type.in_(_TWINNED) & Annotation.frame_number.in_(twin_frames))
        )
    existing = {a.id: a for a in (await db.execute(own_stmt)).scalars().all()}
    # What this save adds or changes. A row already stored exactly as sent is
    # not checked again, so a row stored before a check existed does not
    # block every later save. Only the first entry with an id counts: a
    # second entry under the same id is a new row.
    seen: set[uuid.UUID] = set()
    stored: dict[int, Annotation] = {}
    for i, p in enumerate(payloads):
        if p.id is not None and p.id in existing and p.id not in seen:
            seen.add(p.id)
            stored[i] = existing[p.id]
    if payloads:
        _assert_kinds(
            label_types,
            [
                (p.label_id, AnnotationType(p.annotation_type))
                for i, p in enumerate(payloads)
                if not (
                    i in stored
                    and stored[i].label_id == p.label_id
                    and stored[i].annotation_type == p.annotation_type
                )
            ],
        )
    await _assert_frames_inside(
        db,
        sample_id,
        [
            (p.frame_number, p.geometry)
            for i, p in enumerate(payloads)
            if not (i in stored and _row_matches(stored[i], p))
        ],
    )

    # Refuse an out-of-date copy. known_ids only stops a stale tab from
    # deleting what it never saw; without this check it would still put back
    # what it did see, reverting another tab's edits and undoing its
    # deletions under the same ids. A row the editor sends with the version
    # it last saw is checked against the stored version, and a row it knew
    # that is gone was deleted elsewhere.
    if not force:
        # A row whose stored content already matches this entry is not a
        # conflict, whatever its version: it is a save repeated after its
        # response was lost.
        changed = sum(
            1
            for p in payloads
            if p.id in existing
            and p.base_updated_at is not None
            and existing[p.id].updated_at != p.base_updated_at
            and not _row_matches(existing[p.id], p)
        )
        named = {p.id for p in payloads}
        # A known row this save would delete, changed elsewhere since.
        changed += sum(
            1
            for aid, seen in (known_versions or {}).items()
            if aid in existing
            and aid not in named
            and known_ids is not None
            and aid in known_ids
            and existing[aid].updated_at != seen
        )
        deleted = (
            sum(1 for p in payloads if p.id in known_ids and p.id not in existing)
            if known_ids is not None
            else 0
        )
        if changed or deleted:
            raise StaleSave(changed, deleted)

    # A final row this page had from the server that is gone now means the
    # final set was built again. Forced or not, the old set is not put back
    # beside the new one.
    if any(p.is_final and p.base_updated_at is not None and p.id not in existing for p in payloads):
        raise PermissionError(
            "The final set has changed since this page loaded it (built again, or taken "
            "over). Load the newer version to see it."
        )
    # The final set belongs to a reviewer or a manager. A row already in it
    # stays theirs to keep saving if their role has changed since (as for a
    # correction link); a new final entry needs the role now. This is judged
    # the way the loop below applies the payload: only the first entry naming
    # a row updates it, and a repeat of its id is inserted as a new row, so a
    # repeated final row counts as an addition. Otherwise a copy could be
    # added to the set past every check here, even on an approved sample.
    adds_final = False
    first_of: set[uuid.UUID] = set()
    for p in payloads:
        row = existing.get(p.id) if p.id is not None else None
        if row is not None and row.id not in first_of:
            first_of.add(row.id)
            adds_final = adds_final or (p.is_final and not row.is_final)
        else:
            adds_final = adds_final or p.is_final
    if adds_final and not may_finalize:
        raise PermissionError("Only a reviewer or a manager can add to the final set")
    # An approved sample's final set stays as approved: nothing added to it,
    # changed in it, taken out of it or deleted.
    if final_frozen:
        named = {p.id for p in payloads}
        touched = adds_final or any(
            p.id in existing and existing[p.id].is_final and not _row_matches(existing[p.id], p)
            for p in payloads
            if p.id is not None
        )
        dropped = any(
            row.is_final and aid not in named and (known_ids is None or aid in known_ids)
            for aid, row in existing.items()
        )
        if touched or dropped:
            raise FinalSetFrozen(FINAL_SET_FROZEN)
    if adds_final:
        await _assert_holds_final_set(db, sample_id, user_id)

    # Which correction links are new, judged exactly the way the loop below
    # applies the payload: only the first entry naming one of the caller's
    # rows updates it and keeps its stored link. A repeat of that id is
    # inserted as a new row, so its link is new too. Otherwise one kept
    # correction could be copied any number of times by someone who may no
    # longer record corrections at all.
    new_links: set[uuid.UUID] = set()
    updating: set[uuid.UUID] = set()
    for p in payloads:
        row = existing.get(p.id) if p.id is not None else None
        if row is not None and row.id not in updating:
            updating.add(row.id)
            is_new = p.adjudicates_id != row.adjudicates_id
        else:
            is_new = True
        if p.adjudicates_id is not None and is_new:
            new_links.add(p.adjudicates_id)
    await _validate_new_corrections(db, new_links, user_id=user_id, may_adjudicate=may_adjudicate)
    # Every row in ``existing`` that this save names becomes the caller's: an
    # unowned legacy row is theirs once named (and one not named is deleted,
    # or left untouched when the editor did not know it). A new link to one of
    # them would be a correction of their own work, and the check above, which
    # looks at current ownership, does not catch the unowned ones.
    if new_links & existing.keys():
        raise ValueError("A correction cannot target your own annotation")

    # A new entry keeps the id the editor gave it, when no annotation anywhere
    # has that id. That makes a save safe to repeat: if the response to a save
    # is lost, the editor never learns the ids of the rows it created, and its
    # next save (which only deletes the ids it knows) would otherwise insert
    # every new annotation a second time. Under its own id, the repeat finds
    # the row and updates it instead. An id another row already uses is never
    # reused, so this cannot reach anyone else's row.
    fresh = {p.id for p in payloads if p.id is not None and p.id not in existing}
    taken: set[uuid.UUID] = set()
    if fresh:
        taken = set(
            (await db.execute(select(Annotation.id).where(_among(Annotation.id, fresh)))).scalars()
        )

    # Event tags and texts this person saved from another tab, which this page
    # never saw (so this save leaves them alone). A new entry identical to one
    # of them is treated as that one, not stored a second time; otherwise the
    # same frame tagged in two tabs would be stored twice, and pressing the key
    # again would remove only one, leaving the frame tagged. The entry is
    # answered with the stored row, which the editor then adopts.
    named = {p.id for p in payloads}
    twins = [
        row
        for aid, row in existing.items()
        if row.annotation_type in _TWINNED
        and aid not in named
        and known_ids is not None
        and aid not in known_ids
    ]

    kept: set[uuid.UUID] = set()
    annotations: list[Annotation] = []
    # New rows get creation times in the order the save lists them (the order
    # they were drawn), a microsecond apart. With one shared time, which shape
    # was drawn last (the one that wins in a 3D mask where two overlap) would
    # depend on their random ids.
    drawn_at: datetime | None = None
    drawn = 0
    for payload in payloads:
        row = existing.get(payload.id) if payload.id is not None else None
        twin = (
            next((t for t in twins if _same_tag(t, payload)), None)
            if row is None and payload.annotation_type in _TWINNED
            else None
        )
        if twin is not None:
            twins.remove(twin)
            kept.add(twin.id)
            annotations.append(twin)
            continue
        if row is not None and row.id not in kept:
            _apply_payload(row, payload, user_id=user_id)
            kept.add(row.id)
        else:
            row = _annotation_from_payload(payload, sample_id=sample_id, user_id=user_id)
            if payload.id is not None and payload.id in fresh and payload.id not in taken:
                row.id = payload.id
                taken.add(payload.id)  # a repeat of it in this payload gets a new id
            if drawn_at is None:
                drawn_at = (await db.execute(select(func.now()))).scalar_one()
            row.created_at = drawn_at + timedelta(microseconds=drawn)
            drawn += 1
            db.add(row)
        annotations.append(row)

    stale = [aid for aid in existing if aid not in kept and (known_ids is None or aid in known_ids)]
    if stale:
        await db.execute(
            delete(Annotation)
            .where(_among(Annotation.id, stale))
            .execution_options(synchronize_session=False)
        )
    await db.flush()
    # Checked after the changes, inside the transaction: if it is refused,
    # nothing of this save is kept.
    await _assert_own_count_within_cap(db, sample_id, user_id)
    # Batch re-fetch instead of N individual refreshes.
    ann_ids = [ann.id for ann in annotations]
    if ann_ids:
        stmt = (
            select(Annotation)
            .where(_among(Annotation.id, ann_ids))
            .execution_options(populate_existing=True)
        )
        result = await db.execute(stmt)
        by_id = {a.id: a for a in result.scalars().all()}
        return [by_id[aid] for aid in ann_ids if aid in by_id]
    return []
