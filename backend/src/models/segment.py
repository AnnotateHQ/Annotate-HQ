"""Segment runs: TotalSegmentator run on a CT sample's scan, on the server.

A run belongs to one person on one sample, as a detection run does, and what
it finds goes straight into that person's annotations: each piece of each
requested structure, on each slice of the sample, becomes an outline under the
label chosen for it (source ``segmented``). A new run for the same labels
replaces the outlines the previous run added for them; outlines the person drew,
or that SAM2 found, stay.
"""

import uuid
from datetime import UTC, datetime

from sqlalchemy import Boolean, DateTime, Float, ForeignKey, Index, Integer, String, false, text
from sqlalchemy import Enum as SAEnum
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from src.models import Base, IdMixin, TimestampMixin
from src.models.tracking import ACTIVE, TrackingStatus


class SegmentRun(Base, IdMixin, TimestampMixin):
    __tablename__ = "segment_runs"
    # One run under way per person per sample: two would replace each other's outlines.
    __table_args__ = (
        Index(
            "uq_segment_runs_active",
            "sample_id",
            "created_by_id",
            unique=True,
            postgresql_where=text("status IN ('queued', 'running')"),
        ),
    )

    sample_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("samples.id", ondelete="CASCADE"), nullable=False, index=True
    )
    # The person whose annotations receive the outlines. SET NULL: a run whose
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
    # Each requested structure and the label its outlines go under:
    # [{"structure": "kidney_left", "label_id": "..."}]. Several structures
    # may share a label (both kidneys under "Kidney").
    structures: Mapped[list] = mapped_column(JSONB, nullable=False)
    # True: TotalSegmentator's 3 mm model (about a minute on a CPU). False: its
    # 1.5 mm model (finer, much slower without a GPU).
    fast: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    # The slices the outlines are kept on: the sample's frame range.
    start_frame: Mapped[int] = mapped_column(Integer, nullable=False)
    end_frame: Mapped[int] = mapped_column(Integer, nullable=False)
    # The job's id in the TotalSegmentator service while the service works on it.
    job_id: Mapped[str | None] = mapped_column(String(64))
    # The service's description of its current step ("Finding the organs").
    stage: Mapped[str | None] = mapped_column(String(200))
    # Progress from 0 to 1, from the service's count of nnU-Net's steps. The
    # progress bar over the editor shows it, as for the other AI runs.
    progress: Mapped[float | None] = mapped_column(Float)
    shapes: Mapped[int] = mapped_column(Integer, default=0, server_default="0", nullable=False)
    seconds: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    stop_requested: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    error: Mapped[str | None] = mapped_column(String(500))
    waiting_for: Mapped[str | None] = mapped_column(String(200))
    lease_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))

    @property
    def seconds_left(self) -> float | None:
        """Estimated seconds until the run ends, from its pace so far.

        The pace is the time since it began divided by the share done. None
        until 5% is done, during its first 10 seconds, or once it has ended."""
        if self.status not in ACTIVE:
            return None
        if self.started_at is None or self.progress is None or self.progress < 0.05:
            return None
        seconds = (datetime.now(UTC) - self.started_at).total_seconds()
        if seconds < 10:
            return None
        return round(seconds * max(0.0, 1.0 - self.progress) / self.progress)
