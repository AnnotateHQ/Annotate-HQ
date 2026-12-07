import uuid

from sqlalchemy import Boolean, ForeignKey, Integer, Text
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column, relationship

from src.models import Base, IdMixin, TimestampMixin


class Review(Base, IdMixin, TimestampMixin):
    __tablename__ = "reviews"

    sample_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("samples.id", ondelete="CASCADE"), nullable=False, index=True
    )
    frame_number: Mapped[int | None] = mapped_column(Integer)
    region: Mapped[dict | None] = mapped_column(JSONB)  # spatial reference
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True
    )
    resolved: Mapped[bool] = mapped_column(Boolean, default=False)
    resolved_by_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL")
    )

    sample = relationship("Sample", back_populates="reviews")
    created_by = relationship("User", foreign_keys=[created_by_id])
    resolved_by = relationship("User", foreign_keys=[resolved_by_id])
    # delete-orphan + passive_deletes: rely on the database's ON DELETE
    # CASCADE, so deleting a review removes its comments instead of setting
    # their review_id to NULL (which violates NOT NULL and fails the request).
    # Comments are ordered by creation time because the first one is the
    # issue's own text (ReviewPanel shows comments[0] as such). Without an
    # ORDER BY, Postgres may return them in any order.
    comments = relationship(
        "ReviewComment",
        back_populates="review",
        lazy="selectin",
        order_by="(ReviewComment.created_at, ReviewComment.id)",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )


class ReviewComment(Base, IdMixin, TimestampMixin):
    __tablename__ = "review_comments"

    review_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("reviews.id", ondelete="CASCADE"), nullable=False, index=True
    )
    user_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True, index=True
    )
    text: Mapped[str] = mapped_column(Text, nullable=False)

    review = relationship("Review", back_populates="comments")
    user = relationship("User")
