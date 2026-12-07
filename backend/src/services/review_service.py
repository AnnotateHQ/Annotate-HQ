"""Review issues and their comment threads on samples."""

import uuid

from sqlalchemy import Select, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from src.models.review import Review, ReviewComment

_review_load_options = (
    selectinload(Review.comments).selectinload(ReviewComment.user),
    selectinload(Review.created_by),
    selectinload(Review.resolved_by),
)


async def list_reviews(
    db: AsyncSession, sample_id: uuid.UUID, resolved: bool | None = None
) -> list[Review]:
    stmt = (
        select(Review)
        .where(Review.sample_id == sample_id)
        .options(*_review_load_options)
        .order_by(Review.created_at.desc())
    )
    if resolved is not None:
        stmt = stmt.where(Review.resolved == resolved)
    result = await db.execute(stmt)
    return list(result.scalars().all())


def _one_review(review_id: uuid.UUID) -> Select[tuple[Review]]:
    return select(Review).where(Review.id == review_id).options(*_review_load_options)


async def get_review(db: AsyncSession, review_id: uuid.UUID) -> Review | None:
    return (await db.execute(_one_review(review_id))).scalar_one_or_none()


async def _reloaded(db: AsyncSession, review_id: uuid.UUID) -> Review:
    """Reload a review just written, with everything the response shows loaded."""
    return (await db.execute(_one_review(review_id))).scalar_one()


async def create_review(
    db: AsyncSession,
    sample_id: uuid.UUID,
    created_by_id: uuid.UUID,
    text: str,
    frame_number: int | None = None,
    region: dict | None = None,
) -> Review:
    review = Review(
        sample_id=sample_id,
        created_by_id=created_by_id,
        frame_number=frame_number,
        region=region,
    )
    db.add(review)
    await db.flush()
    comment = ReviewComment(
        review_id=review.id,
        user_id=created_by_id,
        text=text,
    )
    db.add(comment)
    await db.flush()
    return await _reloaded(db, review.id)


async def resolve_review(
    db: AsyncSession, review: Review, resolved_by_id: uuid.UUID, resolved: bool
) -> Review:
    review.resolved = resolved
    review.resolved_by_id = resolved_by_id if resolved else None
    await db.flush()
    return await _reloaded(db, review.id)


async def add_comment(
    db: AsyncSession, review_id: uuid.UUID, user_id: uuid.UUID, text: str
) -> ReviewComment:
    comment = ReviewComment(
        review_id=review_id,
        user_id=user_id,
        text=text,
    )
    db.add(comment)
    await db.flush()
    return comment


async def delete_review(db: AsyncSession, review: Review) -> None:
    await db.delete(review)
    await db.flush()
