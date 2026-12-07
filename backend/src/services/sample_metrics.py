"""Batch-computed sample metrics (annotation type counts, open-issue counts),
and the restriction of those figures to the caller's own for someone
annotating blind."""

import uuid

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from src.models.annotation import Annotation
from src.models.sample import Sample


async def attach_annotation_counts(db: AsyncSession, samples: list[Sample]) -> None:
    """Precompute per-type annotation counts for a batch of samples.

    One GROUP BY query instead of loading every annotation row (the geometry
    JSONB makes the rows large); results are cached on each instance so the
    ``annotation_counts`` property never lazy-loads.
    """
    counts: dict[uuid.UUID, dict[str, int]] = {s.id: {} for s in samples}
    if counts:
        rows = await db.execute(
            select(
                Annotation.sample_id,
                Annotation.annotation_type,
                func.count(Annotation.id),
            )
            .where(
                Annotation.sample_id.in_(list(counts.keys())),
                # Count only the annotators' work, not the final set.
                Annotation.is_final.is_(False),
            )
            .group_by(Annotation.sample_id, Annotation.annotation_type)
        )
        for sample_id, ann_type, count in rows.all():
            t = ann_type.value if hasattr(ann_type, "value") else str(ann_type)
            counts[sample_id][t] = count
    for s in samples:
        s._annotation_counts = counts.get(s.id, {})


def is_blind_on(sample: Sample, user_id: uuid.UUID) -> bool:
    """True when this person annotates the sample without reviewing it.

    The same rule as access.roles_can_see_all_layers, read from the sample
    itself (its ``assignments`` must be loaded): an annotator assignment means
    working blind, whatever the person's role in the organization, unless the
    person also has a reviewer assignment.
    """
    roles = {
        str(getattr(a.role, "value", a.role)) for a in sample.assignments if a.user_id == user_id
    }
    annotator = sample.assigned_to_id == user_id or "annotator" in roles
    reviewer = sample.reviewer_id == user_id or "reviewer" in roles
    return annotator and not reviewer


def hidden_authors(sample: Sample, user_id: uuid.UUID) -> set[uuid.UUID]:
    """The users whose issues and comments this person does not see on the
    sample. For someone annotating it blind, these are the other annotators
    (issues are kept separate, as annotations are). Reviewers' and managers'
    issues stay visible, because they are addressed to the annotators. Empty
    for anyone else. The sample's ``assignments`` must be loaded."""
    from src.services.raters import rater_ids

    if not is_blind_on(sample, user_id):
        return set()
    annotators, reviewers = rater_ids(sample)
    return annotators - reviewers - {user_id}


async def apply_blind_view(db: AsyncSession, samples: list[Sample], user_id: uuid.UUID) -> None:
    """Restrict each sample's figures to the caller's own where they annotate blind.

    Blind annotation hides colleagues' annotations, but the sample's own
    figures would still reveal their totals: the number of shapes of each
    type across every annotator, the total time everyone spent, and the frame
    whoever worked last was on. An annotator who has drawn eight polygons and
    reads "polygon: 20" learns what blind annotation is meant to hide. For
    those samples the counts, the time and the position become the caller's
    own, and the open issues are those they can see (hidden_authors). Who
    else is assigned stays visible, since names do not bias the work. Must
    run after attach_issue_counts, whose figure it restricts.
    """
    from src.models.review import Review
    from src.models.sample_time_log import SampleTimeLog

    blind = [s for s in samples if is_blind_on(s, user_id)]
    if not blind:
        return
    ids = [s.id for s in blind]

    counts: dict[uuid.UUID, dict[str, int]] = {sid: {} for sid in ids}
    rows = await db.execute(
        select(Annotation.sample_id, Annotation.annotation_type, func.count(Annotation.id))
        .where(
            Annotation.sample_id.in_(ids),
            # The same ownership filter as the annotation list itself.
            (Annotation.created_by_id == user_id) | (Annotation.created_by_id.is_(None)),
            Annotation.is_final.is_(False),
        )
        .group_by(Annotation.sample_id, Annotation.annotation_type)
    )
    for sample_id, ann_type, count in rows.all():
        t = ann_type.value if hasattr(ann_type, "value") else str(ann_type)
        counts[sample_id][t] = count

    times: dict[uuid.UUID, tuple[int, int]] = {}
    for sample_id, seconds, last_frame in (
        await db.execute(
            select(SampleTimeLog.sample_id, SampleTimeLog.seconds, SampleTimeLog.last_frame).where(
                SampleTimeLog.sample_id.in_(ids), SampleTimeLog.user_id == user_id
            )
        )
    ).all():
        times[sample_id] = (int(seconds or 0), int(last_frame or 0))

    for s in blind:
        s._annotation_counts = counts[s.id]
        s._viewer_time = times.get(s.id, (0, 0))
        hidden = hidden_authors(s, user_id)
        stmt = select(func.count(Review.id)).where(
            Review.sample_id == s.id, Review.resolved.is_(False)
        )
        if hidden:
            stmt = stmt.where(Review.created_by_id.is_(None) | Review.created_by_id.not_in(hidden))
        s._issue_count = (await db.execute(stmt)).scalar_one()


async def attach_issue_counts(db: AsyncSession, samples: list[Sample]) -> None:
    """Precompute the number of OPEN (unresolved) review issues per sample,
    in one GROUP BY query, cached on each instance."""
    from src.models.review import Review

    ids = [s.id for s in samples]
    counts: dict[uuid.UUID, int] = {}
    if ids:
        rows = await db.execute(
            select(Review.sample_id, func.count(Review.id))
            .where(Review.sample_id.in_(ids), Review.resolved.is_(False))
            .group_by(Review.sample_id)
        )
        counts = {sid: c for sid, c in rows.all()}
    for s in samples:
        s._issue_count = counts.get(s.id, 0)


async def attach_sent_back(db: AsyncSession, samples: list[Sample]) -> None:
    """Mark each sample that is in progress because it was sent back for
    changes: its latest status change was review to in_progress. Cached on
    each instance as {"at", "by_name"} (the ``sent_back`` property), so its
    annotators can be shown it. One query for the whole list; samples in any
    other status are not looked up."""
    from src.models.sample import SampleStatus
    from src.models.status_log import SampleStatusLog
    from src.models.user import User

    working = [s for s in samples if s.status == SampleStatus.in_progress]
    found: dict[uuid.UUID, dict] = {}
    if working:
        rows = await db.execute(
            select(
                SampleStatusLog.sample_id,
                SampleStatusLog.from_status,
                SampleStatusLog.to_status,
                SampleStatusLog.created_at,
                User.full_name,
            )
            .outerjoin(User, User.id == SampleStatusLog.user_id)
            .where(SampleStatusLog.sample_id.in_([s.id for s in working]))
            .order_by(SampleStatusLog.sample_id, SampleStatusLog.created_at.desc())
            .distinct(SampleStatusLog.sample_id)
        )
        for sample_id, from_status, to_status, at, name in rows.all():
            if (from_status, to_status) == (
                SampleStatus.review.value,
                SampleStatus.in_progress.value,
            ):
                found[sample_id] = {"at": at, "by_name": name}
    for s in samples:
        s._sent_back = found.get(s.id)
