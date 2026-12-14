"""A sample's final set: building it from the annotators' work, and which
reviewer owns it.

The final set is a set of annotations flagged ``is_final``, owned by one person
(the reviewer or manager who built it, or who took it over since: the sample's
``final_holder_id``), so the editor treats them as that person's own: they can
reshape, delete and add to them like anything they drew. Annotators never see
them, and agreement never counts them (agreement_service.get_annotations_by_user).

It is built from the work of the sample's assigned annotators (_rater_ids). An
annotator who has drawn nothing yet still counts, as an annotator who saw
nothing there. Shapes and events are combined by the sample's rule
(consensus.plan): what more than half the annotators covered (majority), what
all of them covered (intersection), or what any of them covered (union).
Approving a sample whose final set has been built requires the annotators'
work to be unchanged since the build (approval_blocker, from sample_service).

Its owner can also track objects in it (tracking_service, with ``is_final``):
those objects and their runs belong to the final set, so building it again
removes them, and taking it over gives them to the new owner.
"""

import asyncio
import hashlib
import json
import uuid
from collections import Counter, defaultdict
from datetime import UTC, datetime

from sqlalchemy import delete, extract, func, literal_column, select, update
from sqlalchemy.dialects.postgresql import aggregate_order_by
from sqlalchemy.ext.asyncio import AsyncSession

from src.config import settings
from src.models.annotation import Annotation, AnnotationSource, AnnotationType
from src.models.dataset import Dataset
from src.models.label import Label
from src.models.sample import Sample, SampleStatus
from src.models.sample_assignment import SampleAssignment
from src.models.tracking import ACTIVE, TrackedObject, TrackingRun, TrackingStatus
from src.models.user import User
from src.models.workspace import Workspace
from src.services import agreement_service, consensus, detection_service, runs
from src.services._locks import acquire_live_sample_lock
from src.services.agreement_math import AgreementTooLarge, WorkBudget
from src.services.annotation_service import MAX_OWN_PER_SAMPLE


def build_budget() -> WorkBudget:
    """The comparison work a final set build may do, also used by Insights
    and by training on one sample (settings.final_set_work_limit, read when
    called). Beyond it the build is refused with a reason."""
    return WorkBudget(settings.final_set_work_limit, settings.shape_pairs_limit)


class FinalSetError(ValueError):
    """A request the final set cannot satisfy, with a reason to show."""


class FinalSetOpen(ValueError):
    """Approval refused: the final set is out of date."""


async def workspace_rule(db: AsyncSession, sample: Sample) -> str:
    """The rule of the sample's workspace."""
    rule = (
        await db.execute(
            select(Workspace.overlap_rule)
            .join(Dataset, Dataset.workspace_id == Workspace.id)
            .where(Dataset.id == sample.dataset_id)
        )
    ).scalar_one_or_none()
    return rule or "majority"


async def rule_of_workspace(db: AsyncSession, workspace_id: uuid.UUID) -> str:
    """The rule of a workspace, as workspace_rule gives it for a sample."""
    rule = (
        await db.execute(select(Workspace.overlap_rule).where(Workspace.id == workspace_id))
    ).scalar_one_or_none()
    return rule or "majority"


async def effective_rule(db: AsyncSession, sample: Sample) -> str:
    """The rule this sample's final set is built by: its own, else its
    workspace's."""
    return sample.overlap_rule or await workspace_rule(db, sample)


def _words_of_shapes(texts: list[str | None]) -> str | None:
    """The text for a final shape, from the shapes it is made from ("left
    hand"): the text most of them have, or the first one in a tie."""
    counted = Counter(t for t in texts if t)
    return counted.most_common(1)[0][0] if counted else None


#: The order a tie between the sources of a final shape's shapes is decided
#: in, when none of the tied sources is manual.
_TIE_ORDER = (
    AnnotationSource.sam2,
    AnnotationSource.propagated,
    AnnotationSource.detected,
    AnnotationSource.segmented,
)


def source_of_shapes(sources: list[AnnotationSource]) -> AnnotationSource:
    """The source of a final shape, from the annotators' shapes it is made
    from, so an export says whether it came from SAM2, tracking or a detector:
    the source they all have; when they differ, the most common; on a tie,
    manual if it is one of the tied sources, else the first of sam2,
    propagated, detected and segmented."""
    counted = Counter(sources)
    if not counted:
        return AnnotationSource.manual
    most = max(counted.values())
    tied = {source for source, n in counted.items() if n == most}
    if len(tied) == 1:
        return tied.pop()
    if AnnotationSource.manual in tied:
        return AnnotationSource.manual
    return next(source for source in _TIE_ORDER if source in tied)


def _points(a: Annotation) -> tuple[tuple[float, float], ...]:
    pts = a.geometry.get("points", []) if isinstance(a.geometry, dict) else []
    return tuple((float(p[0]), float(p[1])) for p in pts if len(p) >= 2)


async def _frame_bounds(db: AsyncSession, sample: Sample) -> tuple[int, int | None]:
    lo = sample.start_frame or 0
    hi = sample.end_frame
    if hi is None:
        dataset = await db.get(Dataset, sample.dataset_id)
        if dataset is not None and dataset.frame_count:
            hi = dataset.frame_count - 1
    return lo, hi


async def _assert_open_for_review(db: AsyncSession, sample: Sample) -> None:
    """Refuse changes to an approved sample's final set, since changing it
    would change what the approval vouched for. The review must be reopened
    first (approved -> review)."""
    await db.refresh(sample, attribute_names=["status"])
    if sample.status == SampleStatus.approved:
        raise FinalSetError("This sample is approved. Re-open its review to change the final set.")


async def assert_owner(db: AsyncSession, sample: Sample, user_id: uuid.UUID) -> None:
    """Refuse unless ``user_id`` owns the sample's final set and may change it:
    it is built, not approved, and not someone else's."""
    await _assert_open_for_review(db, sample)
    await db.refresh(sample, attribute_names=["final_built_at", "final_holder_id"])
    if sample.final_built_at is None:
        raise FinalSetError("The final set has not been built yet.")
    owner = sample.final_holder_id
    if owner != user_id:
        who = (await _names(db, {owner})).get(owner) if owner else None
        raise FinalSetError(
            f"{who or 'Nobody'} has the final set. Take it over in the Final tab first."
        )


def _final_runs(sample_id: uuid.UUID) -> tuple:
    """Query conditions selecting the runs in the sample's final set that have
    not ended."""
    return (
        TrackingRun.sample_id == sample_id,
        TrackingRun.is_final.is_(True),
        TrackingRun.status.in_(ACTIVE),
    )


async def _assert_not_tracking(db: AsyncSession, sample_id: uuid.UUID) -> None:
    """Refuse while Track runs in the final set: building it again removes
    the objects that run writes to."""
    going = (await db.execute(select(TrackingRun.id).where(*_final_runs(sample_id)))).first()
    if going is not None:
        raise FinalSetError(
            "Track is running in the final set. Stop it in the Track panel, then build again."
        )


async def _rater_ids(db: AsyncSession, sample: Sample) -> list[uuid.UUID]:
    """The users whose work the final set is built from: the sample's assigned
    annotators (not its reviewers), in a fixed order. Someone who drew on the
    sample without being assigned to annotate it (a manager trying a tool, an
    annotator who was later unassigned) is not included. For a sample with no
    annotator assigned, whoever annotated it is used."""
    reviewers = await agreement_service.get_reviewer_ids_for_sample(db, sample.id)
    assigned = set(
        (
            await db.execute(
                select(SampleAssignment.user_id).where(
                    SampleAssignment.sample_id == sample.id,
                    SampleAssignment.role == "annotator",
                )
            )
        ).scalars()
    )
    if sample.assigned_to_id is not None:
        assigned.add(sample.assigned_to_id)
    if not assigned:
        assigned = {
            uid
            for uid in (
                await db.execute(
                    select(Annotation.created_by_id).where(*_work_of(sample.id)).distinct()
                )
            ).scalars()
            if uid is not None
        }
    return sorted(assigned - reviewers, key=str)


def _work_of(sample_id: uuid.UUID) -> tuple:
    """The rows that are annotators' work: neither the final set nor a
    reviewer's correction of someone's annotation."""
    return (
        Annotation.sample_id == sample_id,
        Annotation.is_final.is_(False),
        Annotation.adjudicates_id.is_(None),
    )


async def _source(
    db: AsyncSession, sample_id: uuid.UUID, raters: list[uuid.UUID], rule: str
) -> str:
    """A short fingerprint of what a final set is built from: the rule, the
    number of rows of the annotators' work, and a digest of each row's id and
    last change, and of whose rows they are. Any drawing added, changed or
    deleted, any annotator assigned or unassigned, or a change of rule changes
    it.

    It digests every row instead of using only the latest change, because
    ``updated_at`` is the time the row's transaction began: an edit committed
    after a newer save could leave both the latest change time and the count
    unchanged."""
    stamp = func.concat(Annotation.id, "@", extract("epoch", Annotation.updated_at))
    count, digest = (
        await db.execute(
            select(
                func.count(),
                func.md5(
                    func.coalesce(
                        func.string_agg(
                            stamp, aggregate_order_by(literal_column("','"), Annotation.id)
                        ),
                        "",
                    )
                ),
            ).where(*_work_of(sample_id), Annotation.created_by_id.in_(raters))
        )
    ).one()
    who = hashlib.sha256("|".join(str(r) for r in raters).encode()).hexdigest()[:16]
    return f"{rule}|{count}:{digest}:{who}"


def built_rule(sample: Sample) -> str | None:
    """The rule the sample's final set was built by; None when it was not
    built, or when no rule was recorded for its build."""
    return rule_built_by(sample.final_built_at, sample.final_source)


def rule_built_by(built_at: datetime | None, source: str | None) -> str | None:
    """built_rule, from a sample's final_built_at and final_source."""
    if built_at is None or not source:
        return None
    rule = source.split("|", 1)[0]
    return rule if rule in consensus.RULES else None


async def mark_copied(db: AsyncSession, sample: Sample, rule: str | None) -> None:
    """A new sample given a copy of a final set and of the work it was built
    from (annotation_copy): its final set is built, by ``rule`` (None: the
    sample's), nobody has it, and it is up to date with the copied work."""
    await db.flush()
    rule = rule or await effective_rule(db, sample)
    sample.final_built_at = datetime.now(UTC)
    sample.final_holder_id = None
    sample.final_source = await _source(db, sample.id, await _rater_ids(db, sample), rule)


async def _names(db: AsyncSession, ids: set[uuid.UUID]) -> dict[uuid.UUID, str]:
    if not ids:
        return {}
    rows = (await db.execute(select(User.id, User.full_name).where(User.id.in_(ids)))).all()
    return {uid: name or "Unknown" for uid, name in rows}


async def build(
    db: AsyncSession, sample: Sample, user_id: uuid.UUID, *, rebuild: bool = False
) -> dict:
    """Build the sample's final set from the annotators' work, by its rule.

    Replaces the final set, including any edits to it. A first build
    (``rebuild`` False) is refused when someone has built the set in the
    meantime, and a rebuild is refused while someone else owns the set (they
    would lose their work without knowing; take it over first). Returns what
    was done.

    The comparison runs before the sample's lock is taken, because it can take
    seconds and the lock blocks every save of the sample. The result is
    written only if the annotators' work is still what it was compared from.
    """
    await _assert_may_build(db, sample, user_id, rebuild)
    await _assert_not_tracking(db, sample.id)
    rule = await effective_rule(db, sample)
    raters = await _rater_ids(db, sample)
    if not raters:
        raise FinalSetError("Nobody is assigned to annotate this sample yet.")
    source = await _source(db, sample.id, raters, rule)
    rows = (
        (
            await db.execute(
                select(Annotation)
                .where(*_work_of(sample.id), Annotation.created_by_id.in_(raters))
                .order_by(Annotation.frame_number, Annotation.created_at)
            )
        )
        .scalars()
        .all()
    )
    index = {uid: i for i, uid in enumerate(raters)}
    lo, hi = await _frame_bounds(db, sample)

    shapes: list[consensus.Piece] = []
    tags: list[consensus.Tag] = []
    texts: list[Annotation] = []
    for a in rows:
        if a.created_by_id is None:
            continue  # does not happen: only the raters' work is read
        idx = index[a.created_by_id]
        kind = a.annotation_type.value
        if kind == "text":
            texts.append(a)
            continue
        if kind == "tag":
            span = agreement_service._tag_span(a, lo, hi)
            if span is not None:
                tags.append(consensus.Tag(str(a.id), idx, str(a.label_id), span[0], span[1]))
            continue
        points = _points(a)
        if not points:
            continue
        shapes.append(
            consensus.Piece(
                str(a.id),
                idx,
                a.frame_number,
                str(a.label_id),
                kind,
                points,
                str(a.track_id) if a.track_id else None,
                a.group_id,
            )
        )

    # Unlike agreement's, the transaction stays open during the comparison:
    # it keeps a shared lock on the dataset row (assert_video_settled), so a
    # new upload or re-timing cannot start under a build that would then
    # write onto frames of the video being replaced.
    try:
        result = await asyncio.to_thread(
            consensus.plan, shapes, tags, len(raters), rule, build_budget()
        )
    except AgreementTooLarge as exc:
        raise FinalSetError(
            "This sample has too many shapes to build its final set in one go."
        ) from exc

    await acquire_live_sample_lock(db, sample.id)
    await db.refresh(
        sample,
        attribute_names=[
            "status",
            "overlap_rule",
            "assigned_to_id",
            "final_built_at",
            "final_holder_id",
        ],
    )
    await _assert_may_build(db, sample, user_id, rebuild)
    await _assert_not_tracking(db, sample.id)
    if (
        await effective_rule(db, sample) != rule
        or await _rater_ids(db, sample) != raters
        or await _source(db, sample.id, raters, rule) != source
    ):
        raise FinalSetError(
            "The annotators' work changed while the final set was being built. Build it again."
        )

    # The owner's editor saves the whole final set (and their own other
    # annotations) at once, so a set too large to save could be built but
    # never changed again.
    written = _distinct_texts(texts)
    size = (
        len(result.shapes)
        + len(result.tags)
        + len(written)
        + await _own_work(db, sample.id, user_id)
    )
    if size > MAX_OWN_PER_SAMPLE:
        raise FinalSetError(
            f"The final set and your own annotations would come to {size:,}, more than one "
            f"person may have on a sample ({MAX_OWN_PER_SAMPLE:,})."
        )

    await db.execute(
        delete(Annotation)
        .where(Annotation.sample_id == sample.id, Annotation.is_final.is_(True))
        .execution_options(synchronize_session=False)
    )
    # The objects tracked in the set go with it, their shapes too (by the
    # database's cascade), and so do the runs that made them.
    await db.execute(
        delete(TrackedObject)
        .where(TrackedObject.sample_id == sample.id, TrackedObject.is_final.is_(True))
        .execution_options(synchronize_session=False)
    )
    await db.execute(
        delete(TrackingRun)
        .where(TrackingRun.sample_id == sample.id, TrackingRun.is_final.is_(True))
        .execution_options(synchronize_session=False)
    )

    numbers = _Numbers()
    words_of = {str(a.id): (a.geometry or {}).get("text") for a in rows}
    source_of = {str(a.id): a.source for a in rows}
    for f in result.shapes:
        group, instance = numbers.of(f.object_key, f.label)
        words = _words_of_shapes([words_of.get(i) for i in f.sources])
        db.add(
            Annotation(
                sample_id=sample.id,
                label_id=uuid.UUID(f.label),
                frame_number=f.frame,
                annotation_type=AnnotationType(f.kind),
                geometry={"points": f.points, **({"text": words} if words else {})},
                track_id=uuid.UUID(f.track) if f.track else None,
                source=source_of_shapes([source_of[i] for i in f.sources if i in source_of]),
                attributes={"final": {"rule": f.rule, "from": f.sources}},
                group_id=group,
                instance_id=instance,
                created_by_id=user_id,
                is_final=True,
            )
        )
    for t in result.tags:
        db.add(_final_tag(sample.id, uuid.UUID(t.label), t.first, t.last, user_id, t.sources, rule))
    for model, sources in written:
        db.add(
            Annotation(
                sample_id=sample.id,
                label_id=model.label_id,
                frame_number=model.frame_number,
                annotation_type=AnnotationType.text,
                geometry=model.geometry,
                source=model.source,
                attributes={"final": {"rule": rule, "from": sources}},
                created_by_id=user_id,
                is_final=True,
            )
        )
    sample.final_built_at = datetime.now(UTC)
    sample.final_source = source
    await _hold(db, sample, user_id)
    await db.flush()
    return {
        "rule": rule,
        "annotators": len(raters),
        "shapes": len(result.shapes),
        "events": len(result.tags),
    }


async def _assert_may_build(
    db: AsyncSession, sample: Sample, user_id: uuid.UUID, rebuild: bool
) -> None:
    await _assert_open_for_review(db, sample)
    if sample.final_built_at is None:
        return
    holder = sample.final_holder_id
    who = (await _names(db, {holder})).get(holder, "another reviewer") if holder else None
    if not rebuild:
        raise FinalSetError(
            f"Someone built the final set in the meantime{f' ({who} has it)' if who else ''}. "
            "Reload the page to see it."
        )
    if holder is not None and holder != user_id:
        raise FinalSetError(f"{who} has the final set. Take it over first to rebuild it.")


async def _own_work(db: AsyncSession, sample_id: uuid.UUID, user_id: uuid.UUID) -> int:
    """How many of the caller's own rows on the sample are not final."""
    return (
        await db.execute(
            select(func.count())
            .select_from(Annotation)
            .where(
                Annotation.sample_id == sample_id,
                Annotation.created_by_id == user_id,
                Annotation.is_final.is_(False),
            )
        )
    ).scalar_one()


def _distinct_texts(rows: list[Annotation]) -> list[tuple[Annotation, list[str]]]:
    """Each distinct text written, once, with the rows that contain it. Text
    cannot be decided by a vote, so all of it goes into the final set, for
    the reviewer to keep, change or delete."""
    seen: dict[tuple, tuple[Annotation, list[str]]] = {}
    for row in rows:
        key = (row.label_id, row.frame_number, json.dumps(row.geometry, sort_keys=True))
        seen.setdefault(key, (row, []))[1].append(str(row.id))
    return list(seen.values())


def _final_tag(
    sample_id: uuid.UUID,
    label_id: uuid.UUID,
    first: int,
    last: int,
    user_id: uuid.UUID,
    sources: list[str],
    rule: str,
) -> Annotation:
    geometry: dict = {"points": []}
    if last > first:
        geometry |= {"frame_start": first, "frame_end": last}
    return Annotation(
        sample_id=sample_id,
        label_id=label_id,
        frame_number=first,
        annotation_type=AnnotationType.tag,
        geometry=geometry,
        source=AnnotationSource.manual,
        attributes={"final": {"rule": rule, "from": sources}},
        created_by_id=user_id,
        is_final=True,
    )


class _Numbers:
    """Group and instance numbers for the final set's objects: one pair per
    object (the same across the frames of a track), instances counted per
    label, as the editor numbers them."""

    def __init__(self) -> None:
        self.pairs: dict[str, tuple[int, int]] = {}
        self.group = 0
        self.instance: dict[str, int] = defaultdict(int)

    def of(self, key: str, label: str) -> tuple[int, int]:
        if key not in self.pairs:
            self.group += 1
            self.instance[label] += 1
            self.pairs[key] = (self.group, self.instance[label])
        return self.pairs[key]


async def _hold(db: AsyncSession, sample: Sample, user_id: uuid.UUID) -> None:
    """Make ``user_id`` the owner of the whole final set, the objects tracked
    in it included. One person owns it at a time, so their editor can treat
    all of it as theirs to edit."""
    sample.final_holder_id = user_id
    await db.execute(
        update(Annotation)
        .where(
            Annotation.sample_id == sample.id,
            Annotation.is_final.is_(True),
            (Annotation.created_by_id != user_id) | Annotation.created_by_id.is_(None),
        )
        .values(created_by_id=user_id, updated_at=func.now())
        .execution_options(synchronize_session=False)
    )
    await db.execute(
        update(TrackedObject)
        .where(TrackedObject.sample_id == sample.id, TrackedObject.is_final.is_(True))
        .values(owner_id=user_id)
        .execution_options(synchronize_session=False)
    )


async def _assert_within_cap(db: AsyncSession, sample_id: uuid.UUID, user_id: uuid.UUID) -> None:
    """The final set counts as its owner's rows on the sample, against the
    limit on how many annotations one person may have there."""
    count = (
        await db.execute(
            select(func.count())
            .select_from(Annotation)
            .where(Annotation.sample_id == sample_id, Annotation.created_by_id == user_id)
        )
    ).scalar_one()
    if count > MAX_OWN_PER_SAMPLE:
        raise FinalSetError(
            f"The final set and your own annotations would come to {count:,} on this sample, "
            f"more than one person may have there ({MAX_OWN_PER_SAMPLE:,})."
        )


async def claim(db: AsyncSession, sample: Sample, user_id: uuid.UUID) -> int:
    """Take over the final set. Returns how many annotations it contains.

    A Track run going in the final set is stopped: it belongs to the previous
    owner, and its objects now belong to the new one (the worker also refuses
    to write for a run whose owner no longer has the final set)."""
    await acquire_live_sample_lock(db, sample.id)
    await _assert_open_for_review(db, sample)
    await db.refresh(sample, attribute_names=["final_built_at", "final_holder_id"])
    if sample.final_built_at is None:
        raise FinalSetError("The final set has not been built yet.")
    going: list[TrackingRun] = []
    if sample.final_holder_id != user_id:
        going = list(
            (await db.execute(select(TrackingRun).where(*_final_runs(sample.id)))).scalars()
        )
        for run in going:
            await runs.stop_run(db, run)
    await _hold(db, sample, user_id)
    await db.flush()
    # A run no worker was busy with stops at once, so it gets its reason here;
    # a worker writes it for a run it was tracking.
    for run in going:
        if run.status == TrackingStatus.stopped and not run.error:
            run.error = await detection_service.why_it_cannot_go_on(db, run)
    await _assert_within_cap(db, sample.id, user_id)
    return (
        await db.execute(
            select(func.count())
            .select_from(Annotation)
            .where(Annotation.sample_id == sample.id, Annotation.is_final.is_(True))
        )
    ).scalar_one()


async def _stale(db: AsyncSession, sample: Sample, raters: list[uuid.UUID], rule: str) -> bool:
    """Whether the annotators' work (or who they are) has changed since the
    final set was built.

    It is measured against the rule the set was built by, not the current
    rule: a set keeps the rule it was built with and reports it (built_rule),
    so changing a rule, in particular the workspace's, does not mark every
    final set out of date and block approval until each is built again.

    An approved sample's set is never out of date: it is the set that was
    approved, and its annotators cannot change their work once it is
    approved. Only who they are can still change, when someone leaves the
    organization or their account is deleted, and that must not mark the
    approved set out of date."""
    if sample.status == SampleStatus.approved:
        return False
    built_by = built_rule(sample) or rule
    return sample.final_source != await _source(db, sample.id, raters, built_by)


async def approval_blocker(db: AsyncSession, sample: Sample) -> str | None:
    """Why the sample cannot be approved yet, or None. It cannot when its
    final set was built from work the annotators have changed since:
    approving it would vouch for work nobody reviewed. A sample whose final
    set was never built can be approved, and so can one built by a rule other
    than the current one (the summary reports which rule)."""
    await db.refresh(sample, attribute_names=["final_built_at", "final_source", "overlap_rule"])
    if sample.final_built_at is None:
        return None
    rule = await effective_rule(db, sample)
    if await _stale(db, sample, await _rater_ids(db, sample), rule):
        return (
            "The annotators' work changed after the final set was built. "
            "Build it again, then approve."
        )
    return None


async def summary(db: AsyncSession, sample: Sample) -> dict:
    """The final set's state, for the editor and the dataset page."""
    # Imported here: tracking_service imports export_service, which imports
    # this module.
    from src.services import tracking_service

    ws_rule = await workspace_rule(db, sample)
    counts = {
        kind: n
        for kind, n in (
            await db.execute(
                select(Annotation.annotation_type, func.count())
                .where(Annotation.sample_id == sample.id, Annotation.is_final.is_(True))
                .group_by(Annotation.annotation_type)
            )
        ).all()
    }
    events = counts.pop(AnnotationType.tag, 0)
    texts = counts.pop(AnnotationType.text, 0)
    raters = await _rater_ids(db, sample)
    drawn = {
        uid: n
        for uid, n in (
            await db.execute(
                select(Annotation.created_by_id, func.count())
                .where(*_work_of(sample.id), Annotation.created_by_id.in_(raters))
                .group_by(Annotation.created_by_id)
            )
        ).all()
    }
    holder = sample.final_holder_id
    names = await _names(db, {*raters, *([holder] if holder else [])})
    built = sample.final_built_at is not None
    rule = sample.overlap_rule or ws_rule
    return {
        # The rule it is built by: the sample's own, else the workspace's.
        "rule": rule,
        "sample_rule": sample.overlap_rule,
        "workspace_rule": ws_rule,
        "built": built,
        "built_at": sample.final_built_at.isoformat() if sample.final_built_at else None,
        # The rule the existing set was built by (it keeps it when the rule
        # changes; building again uses the new one).
        "built_rule": built_rule(sample),
        # The annotators' work has changed since it was built.
        "stale": built and await _stale(db, sample, raters, rule),
        "final_shapes": sum(counts.values()),
        "final_events": events,
        "final_texts": texts,
        # Frames with tracked shapes of the final set not in it yet, asked
        # about before an approval.
        "tracked_left": await tracking_service.final_shapes_left(db, sample.id) if built else 0,
        "holder_id": str(holder) if holder else None,
        "holder_name": names.get(holder) if holder else None,
        "annotators": [
            {"id": str(r), "full_name": names.get(r, "Unknown"), "annotations": drawn.get(r, 0)}
            for r in raters
        ],
        # The labels the rule keeps nothing of, for want of annotators.
        "short_labels": await _short_labels(db, sample.id, raters, rule, names),
    }


async def _short_labels(
    db: AsyncSession,
    sample_id: uuid.UUID,
    raters: list[uuid.UUID],
    rule: str,
    names: dict[uuid.UUID, str],
) -> list[dict]:
    """The labels drawn by fewer annotators than the rule needs, so that the
    final set has none of them: each with how many annotators drew it and the
    names of those who drew none. A label nobody drew is left out, and so are
    texts, which the rule does not combine. Labels come in the order of the
    Labels list."""
    need = consensus.needed(rule, len(raters))
    if need <= 1:
        return []
    rows = (
        await db.execute(
            select(Annotation.label_id, Annotation.created_by_id)
            .where(
                *_work_of(sample_id),
                Annotation.created_by_id.in_(raters),
                Annotation.annotation_type != AnnotationType.text,
            )
            .distinct()
        )
    ).all()
    drew: dict[uuid.UUID, set[uuid.UUID]] = defaultdict(set)
    for label_id, uid in rows:
        drew[label_id].add(uid)
    few = {label_id: who for label_id, who in drew.items() if len(who) < need}
    if not few:
        return []
    labels = (
        await db.execute(
            select(Label.id, Label.name)
            .where(Label.id.in_(list(few)))
            .order_by(Label.sort_order, Label.name)
        )
    ).all()
    return [
        {
            "label": name,
            "drawn_by": len(few[label_id]),
            "missing": sorted(names.get(r, "Unknown") for r in raters if r not in few[label_id]),
        }
        for label_id, name in labels
    ]
