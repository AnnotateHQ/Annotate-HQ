"""Training exports: a workspace's annotations turned into a dataset a model can
be trained on, as a ZIP of the frames themselves (JPEG pictures) with their
labels, as text files (one per picture) and in the COCO format, split into
training and validation by video (see services/training_export_service).

An export is made by the tracking worker, in the background, and kept as one
file until someone deletes it.
"""

import uuid
from datetime import datetime

from sqlalchemy import (
    BigInteger,
    Boolean,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    false,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from src.models import Base, IdMixin, TimestampMixin

#: Waiting for the worker, being made, made, ended by an error, stopped by someone.
STATUSES = ("queued", "running", "ready", "failed", "stopped")
ACTIVE_STATUSES = ("queued", "running")


class TrainingExport(Base, IdMixin, TimestampMixin):
    __tablename__ = "training_exports"
    # One export under way per workspace: each reads many frames from the videos.
    __table_args__ = (
        Index(
            "uq_training_exports_active",
            "workspace_id",
            unique=True,
            postgresql_where=text("status IN ('queued', 'running')"),
        ),
    )

    workspace_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("workspaces.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    # Who asked for it. SET NULL: the export stays when their account is deleted.
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), index=True
    )
    status: Mapped[str] = mapped_column(String(16), default="queued", nullable=False)
    # What was asked: the labels (ids, in class order), the videos (dataset ids)
    # and the samples (sample ids), each null for all of the workspace's, the
    # layer each sample's shapes come from (as for a fine-tune:
    # training_service.SOURCES, without "person"), what the text label files
    # contain ("boxes" or "outlines"), and the share of videos kept for
    # validation.
    label_ids: Mapped[list] = mapped_column(JSONB, nullable=False)
    dataset_ids: Mapped[list | None] = mapped_column(JSONB)
    sample_ids: Mapped[list | None] = mapped_column(JSONB)
    source: Mapped[str] = mapped_column(String(16), nullable=False)
    text_shapes: Mapped[str] = mapped_column(String(16), nullable=False)
    val_share: Mapped[float] = mapped_column(Float, nullable=False)
    # Which of the frames with shapes are taken: one in ``frame_step`` of each
    # video's (1: all of them), for shapes propagated over thousands of frames,
    # nearly alike one to the next; or ``random_frames`` of them, chosen at
    # random among all the videos' (null: not at random).
    frame_step: Mapped[int] = mapped_column(Integer, default=1, server_default="1", nullable=False)
    random_frames: Mapped[int | None] = mapped_column(Integer)
    # Progress: frames to write and written, and what is in the file.
    frames_total: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    frames_done: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    videos: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    objects: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    # Samples left out or worth knowing about, each with the reason:
    # [{"sample": "name", "note": "..."}].
    notes: Mapped[list] = mapped_column(JSONB, default=list, nullable=False)
    file_size: Mapped[int | None] = mapped_column(BigInteger)
    stop_requested: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    error: Mapped[str | None] = mapped_column(String(500))
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
