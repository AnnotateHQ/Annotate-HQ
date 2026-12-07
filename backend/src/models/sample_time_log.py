import uuid
from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, Integer, UniqueConstraint, func
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column

from src.models import Base, IdMixin


class SampleTimeLog(Base, IdMixin):
    """Accumulated active time a *specific user* has spent on a *specific sample*.

    One row per (sample, user). Time is attributed to the user, never to a role:
    a user keeps their accrued time even if their role on the sample changes.
    The per-sample aggregate still lives on ``Sample.time_spent_seconds``.
    """

    __tablename__ = "sample_time_logs"
    __table_args__ = (UniqueConstraint("sample_id", "user_id", name="uq_sample_user_time"),)

    sample_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("samples.id", ondelete="CASCADE"), nullable=False, index=True
    )
    user_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    seconds: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    last_frame: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    #: How far the counting has got: a report adds at most the time since
    #: then (sample_time.record_user_time).
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False
    )
