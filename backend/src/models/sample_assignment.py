import uuid
from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, String, UniqueConstraint, func
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column, relationship

from src.models import Base, IdMixin


class SampleAssignment(Base, IdMixin):
    """Many-to-many: multiple annotators/reviewers per sample."""

    __tablename__ = "sample_assignments"
    __table_args__ = (UniqueConstraint("sample_id", "user_id", "role", name="uq_sample_user_role"),)

    sample_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("samples.id", ondelete="CASCADE"), nullable=False, index=True
    )
    user_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    role: Mapped[str] = mapped_column(String(20), default="annotator", nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    # When this annotator marked their own work complete (None: not yet, or
    # sent back since). The sample is completed once every annotator has done so.
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))

    sample = relationship("Sample", back_populates="assignments")
    user = relationship("User")
