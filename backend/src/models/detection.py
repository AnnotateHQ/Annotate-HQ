"""Detection runs: a fine-tuned object detector run on a sample's frames, on the
server.

A run belongs to one person on one sample. Unlike tracking, what it finds goes
straight into that person's annotations, as boxes under the labels chosen
(source ``detected``, the detector's confidence kept), because each box is an
annotation like any other: it can be corrected, deleted, tracked from or
reviewed. So the limit on annotations per person and sample applies: a run
that reaches it stops there and reports why.
"""

import uuid
from datetime import UTC, datetime

from sqlalchemy import Boolean, DateTime, Float, ForeignKey, Index, Integer, String, false, text
from sqlalchemy import Enum as SAEnum
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from src.models import Base, IdMixin, TimestampMixin
from src.models.tracking import ACTIVE, TrackingStatus


class DetectionRun(Base, IdMixin, TimestampMixin):
    __tablename__ = "detection_runs"
    # One run under way per person per sample: two would replace each other's boxes.
    __table_args__ = (
        Index(
            "uq_detection_runs_active",
            "sample_id",
            "created_by_id",
            unique=True,
            postgresql_where=text("status IN ('queued', 'running')"),
        ),
    )

    sample_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("samples.id", ondelete="CASCADE"), nullable=False, index=True
    )
    # The person whose annotations receive the boxes. SET NULL: a run whose
    # owner's account is deleted stops.
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), index=True
    )
    status: Mapped[TrackingStatus] = mapped_column(
        SAEnum(TrackingStatus, name="tracking_status", create_type=False),
        default=TrackingStatus.queued,
        nullable=False,
        index=True,
    )
    # The detector's id in the AI service (the first one when the run uses
    # several), and the detectors' names when the run began.
    model_id: Mapped[str] = mapped_column(String(64), nullable=False)
    model_name: Mapped[str] = mapped_column(String(100), nullable=False)
    # The detectors' classes to keep, each with the label its boxes go under:
    # [{"model_id": "...", "class": 0, "label_id": "..."}]. An entry without
    # "model_id" (a run with a single detector) uses the run's model_id.
    classes: Mapped[list] = mapped_column(JSONB, nullable=False)
    # The frame range to process, both ends included, and the step between
    # processed frames.
    start_frame: Mapped[int] = mapped_column(Integer, nullable=False)
    end_frame: Mapped[int] = mapped_column(Integer, nullable=False)
    step: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    # For a CT: the window the detector sees the slices through (see TrackingRun).
    scan_window: Mapped[dict | None] = mapped_column(JSONB)
    # Boxes scoring below this are left out.
    confidence: Mapped[float] = mapped_column(Float, nullable=False)
    # The last frame finished (start_frame - 1: none yet).
    frontier: Mapped[int] = mapped_column(Integer, nullable=False)
    frames_total: Mapped[int] = mapped_column(Integer, nullable=False)
    frames_done: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    boxes: Mapped[int] = mapped_column(Integer, default=0, server_default="0", nullable=False)
    seconds_detecting: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    stop_requested: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    error: Mapped[str | None] = mapped_column(String(500))
    waiting_for: Mapped[str | None] = mapped_column(String(200))
    lease_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_chunk_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))

    @property
    def seconds_left(self) -> float | None:
        """Estimated seconds until the run ends, from its pace so far.

        The pace is the time since it began (including time spent waiting for
        other runs' turns) divided by the frames done. None while no frame is
        done, during its first 10 seconds, or once it has ended."""
        if self.status not in ACTIVE:
            return None
        if self.started_at is None or self.frames_done <= 0:
            return None
        seconds = (datetime.now(UTC) - self.started_at).total_seconds()
        if seconds < 10:
            return None
        left = max(0, self.frames_total - self.frames_done)
        return round(seconds * left / self.frames_done)
