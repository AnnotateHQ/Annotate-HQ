import enum
import uuid
from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, Integer, String
from sqlalchemy import Enum as SAEnum
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column, relationship

from src.models import Base, IdMixin, TimestampMixin


class SampleStatus(str, enum.Enum):
    pending = "pending"
    in_progress = "in_progress"
    completed = "completed"
    review = "review"
    approved = "approved"


class SampleType(str, enum.Enum):
    full_video = "full_video"
    frame_range = "frame_range"
    keyframes = "keyframes"
    clips = "clips"
    #: Every Nth frame of the video and nothing in between, like a video at a
    #: lower frame rate. Its frames are listed in ``keyframes``, as for a
    #: keyframes sample.
    reduced_fps = "reduced_fps"


class Sample(Base, IdMixin, TimestampMixin):
    __tablename__ = "samples"

    # Instance caches attached by sample_metrics (NOT columns): batch queries
    # precompute these so the annotation_counts / issue_count properties never
    # lazy-load. __allow_unmapped__ tells the mapper to leave plain (non-Mapped)
    # annotations alone.
    __allow_unmapped__ = True
    _annotation_counts: dict[str, int] | None = None
    _issue_count: int | None = None
    # (seconds, last_frame) for the person the response is for, set by
    # sample_metrics.apply_blind_view when that person annotates this sample
    # blind. The columns below have the totals across everyone; a blind
    # annotator is shown their own figures instead.
    _viewer_time: tuple[int, int] | None = None
    # {"at", "by_name"} when the sample was sent back for changes and is being
    # worked on again, set by sample_metrics.attach_sent_back.
    _sent_back: dict | None = None

    dataset_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("datasets.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    name: Mapped[str] = mapped_column(String(300), nullable=False)
    sample_type: Mapped[SampleType] = mapped_column(
        SAEnum(SampleType, name="sample_type"), default=SampleType.full_video, nullable=False
    )
    start_frame: Mapped[int] = mapped_column(Integer, default=0)
    end_frame: Mapped[int | None] = mapped_column(Integer)
    # The frames of a keyframes sample, or the stretches of a sample of clips
    # (services/sample_clips.py).
    keyframes: Mapped[dict | None] = mapped_column(JSONB)
    status: Mapped[SampleStatus] = mapped_column(
        SAEnum(SampleStatus, name="sample_status"), default=SampleStatus.pending, nullable=False
    )
    assigned_to_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), index=True
    )
    reviewer_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), index=True
    )
    time_spent_seconds: Mapped[int] = mapped_column(Integer, default=0)
    last_frame: Mapped[int] = mapped_column(Integer, default=0)
    # This sample's own rule for building its final set (majority,
    # intersection or union); None follows the workspace's.
    overlap_rule: Mapped[str | None] = mapped_column(String(20))
    # The final set (final_set_service): when it was last built (None: never),
    # which reviewer owns it (None: nobody, for example after the owner's
    # account is deleted), and a fingerprint of the annotators' work when it
    # was built, used to tell whether that work has changed since.
    final_built_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    final_holder_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL")
    )
    final_source: Mapped[str | None] = mapped_column(String(100))

    dataset = relationship("Dataset", back_populates="samples")
    assigned_to = relationship("User", foreign_keys=[assigned_to_id])
    reviewer = relationship("User", foreign_keys=[reviewer_id])
    annotations = relationship("Annotation", back_populates="sample", lazy="select")
    reviews = relationship("Review", back_populates="sample", lazy="select")
    assignments = relationship(
        "SampleAssignment", back_populates="sample", lazy="select", cascade="all, delete-orphan"
    )

    @property
    def annotation_counts(self) -> dict[str, int]:
        """Count annotations grouped by type.

        Services attach a precomputed ``_annotation_counts`` (single GROUP BY
        query) so listing samples never has to load full annotation rows.
        Falls back to counting the loaded relationship; returns {} rather than
        triggering a lazy load in async context.
        """
        if self._annotation_counts is not None:
            return self._annotation_counts
        from sqlalchemy import inspect as sa_inspect

        if "annotations" in sa_inspect(self).unloaded:
            return {}
        counts: dict[str, int] = {}
        for ann in self.annotations:
            t = (
                ann.annotation_type.value
                if hasattr(ann.annotation_type, "value")
                else str(ann.annotation_type)
            )
            counts[t] = counts.get(t, 0) + 1
        return counts

    @property
    def viewer_time_spent_seconds(self) -> int:
        """Time to show the caller: their own when they annotate this sample
        blind, the total across everyone otherwise."""
        if self._viewer_time is not None:
            return self._viewer_time[0]
        return self.time_spent_seconds

    @property
    def viewer_last_frame(self) -> int:
        """Frame to show the caller, by the same rule.

        The ``last_frame`` column has the position of whoever reported time
        last, so without this a blind annotator's editor would reopen at a
        colleague's position."""
        if self._viewer_time is not None:
            return self._viewer_time[1]
        return self.last_frame

    @property
    def issue_count(self) -> int:
        """Number of OPEN (unresolved) review issues. Services attach a
        precomputed ``_issue_count``; defaults to 0 when not provided."""
        return self._issue_count or 0

    @property
    def sent_back(self) -> dict | None:
        """When and by whom the sample was sent back for changes, while it is
        in progress again after that; None otherwise, or when not attached."""
        return self._sent_back

    @property
    def assignment_list(self) -> list[dict]:
        """Multi-rater assignments as plain dicts; [] when not eagerly loaded."""
        from sqlalchemy import inspect as sa_inspect

        if "assignments" in sa_inspect(self).unloaded:
            return []
        return [
            {"user_id": a.user_id, "role": a.role, "completed_at": a.completed_at}
            for a in self.assignments
        ]
