"""Reviewer adjudication: recording decisions about annotators' work.

The rule this module enforces: an annotation is only ever modified by the
person who drew it. A reviewer who disagrees records a verdict, and if they want
to show what it should have looked like they draw their own version, linked back
to the original. Nothing an annotator produced is edited or deleted on their
behalf, so inter-rater agreement stays a comparison of what annotators actually
did, and both versions remain available for comparison.
"""

import uuid

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from src.models.adjudication import Adjudication, AdjudicationVerdict
from src.models.annotation import Annotation


async def get_adjudication(db: AsyncSession, adjudication_id: uuid.UUID) -> Adjudication | None:
    return (
        await db.execute(
            select(Adjudication)
            .where(Adjudication.id == adjudication_id)
            .options(selectinload(Adjudication.annotation))
        )
    ).scalar_one_or_none()


async def list_for_sample(db: AsyncSession, sample_id: uuid.UUID) -> list[Adjudication]:
    """Every verdict recorded against this sample's annotations."""
    return list(
        (
            await db.execute(
                select(Adjudication)
                .join(Annotation, Adjudication.annotation_id == Annotation.id)
                .where(Annotation.sample_id == sample_id)
                .options(selectinload(Adjudication.reviewer))
                .order_by(Adjudication.created_at)
            )
        )
        .scalars()
        .all()
    )


async def replacements_for_sample(
    db: AsyncSession, sample_id: uuid.UUID
) -> dict[uuid.UUID, uuid.UUID]:
    """Map original annotation id -> the annotation currently correcting it.

    Resolved by query rather than stored on the verdict: the link is stored
    on the annotation, so the current correction is whichever row points back
    at the original, also after its author deletes it and draws another.
    """
    rows = (
        await db.execute(
            select(Annotation.adjudicates_id, Annotation.id).where(
                Annotation.sample_id == sample_id,
                Annotation.adjudicates_id.is_not(None),
            )
        )
    ).all()
    return {original: replacement for original, replacement in rows if original is not None}


async def record_verdict(
    db: AsyncSession,
    *,
    annotation_id: uuid.UUID,
    reviewer_id: uuid.UUID,
    verdict: AdjudicationVerdict,
    note: str | None = None,
) -> Adjudication:
    """Create or update this reviewer's standing verdict on one annotation.

    Deciding twice replaces the earlier decision rather than stacking a second,
    contradictory one, which is what the (annotation, reviewer) uniqueness in the
    table is for.
    """
    existing = (
        await db.execute(
            select(Adjudication).where(
                Adjudication.annotation_id == annotation_id,
                Adjudication.reviewer_id == reviewer_id,
            )
        )
    ).scalar_one_or_none()

    if existing is not None:
        existing.verdict = verdict
        existing.note = note
        await db.flush()
        return existing

    adj = Adjudication(
        annotation_id=annotation_id,
        reviewer_id=reviewer_id,
        verdict=verdict,
        note=note,
    )
    try:
        async with db.begin_nested():
            db.add(adj)
    except IntegrityError as exc:
        # The same verdict sent twice at once (a double click, two tabs): the
        # other request stored it first, and this one updates it.
        if "uq_adjudication_annotation_reviewer" not in str(exc.orig):
            raise
        return await record_verdict(
            db, annotation_id=annotation_id, reviewer_id=reviewer_id, verdict=verdict, note=note
        )
    return adj


async def delete_adjudication(db: AsyncSession, adj: Adjudication) -> None:
    """Withdraw a verdict.

    Only the verdict is removed. A correction is the reviewer's own annotation
    and is undone by deleting that annotation like any other of theirs, so
    nothing here changes anybody's drawing.
    """
    await db.delete(adj)
    await db.flush()
