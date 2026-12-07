"""Tracking runs: objects followed through a whole video on the server.

A run belongs to one person on one sample, and works from the shapes they drew
(their keyframes, in the annotations table) with no browser open. A run in the
final set (``is_final``) is started by the final set's owner and works from the
final set's shapes instead: its objects belong to the final set, and the shapes
accepted from them are final-set rows. The two kinds never mix. What it finds
is kept here and not in the annotations table: a 20-minute video at 30 fps with
three objects is 108,000 shapes, which the editor could not load and save as a
person's layer. The editor reads these one window of frames at a time, so they
do not count against the limit on annotations, and they stay out of agreement
and the final set until someone accepts them.
"""

import enum
import uuid
from datetime import datetime

from sqlalchemy import Boolean, DateTime, Float, ForeignKey, Index, Integer, String, false, text
from sqlalchemy import Enum as SAEnum
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from src.models import Base, IdMixin, TimestampMixin


class TrackingStatus(str, enum.Enum):
    queued = "queued"
    running = "running"
    stopped = "stopped"
    done = "done"
    failed = "failed"


#: The statuses of a run that has not ended: waiting for its turn or under way.
ACTIVE = (TrackingStatus.queued, TrackingStatus.running)


class TrackingPhase(str, enum.Enum):
    """The stage a run is in: ``forward`` tracks from each object's first
    keyframe, then ``tidying`` checks the result."""

    forward = "forward"
    tidying = "tidying"


class TrackingRun(Base, IdMixin, TimestampMixin):
    __tablename__ = "tracking_runs"
    # One run under way per person per sample: two would write over each other.
    __table_args__ = (
        Index(
            "uq_tracking_runs_active",
            "sample_id",
            "created_by_id",
            unique=True,
            postgresql_where=text("status IN ('queued', 'running')"),
        ),
    )

    sample_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("samples.id", ondelete="CASCADE"), nullable=False, index=True
    )
    # The person whose keyframes the run follows and whose tracked shapes it
    # writes. SET NULL: the results stay when the account is deleted, and a
    # run without an owner stops.
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), index=True
    )
    # A run in the sample's final set, started by the final set's owner: it
    # follows the final set's shapes and its objects belong to the final set.
    is_final: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    status: Mapped[TrackingStatus] = mapped_column(
        SAEnum(TrackingStatus, name="tracking_status"),
        default=TrackingStatus.queued,
        nullable=False,
        index=True,
    )
    # The frame range to track, both ends included, and the step between
    # tracked frames.
    start_frame: Mapped[int] = mapped_column(Integer, nullable=False)
    end_frame: Mapped[int] = mapped_column(Integer, nullable=False)
    step: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    # For a CT: the window SAM2 sees the slices through, the one on screen
    # when the run was started (None: the scan's default window,
    # scan_service.default_window).
    scan_window: Mapped[dict | None] = mapped_column(JSONB)
    # On a sample at a reduced frame rate (step is its stride): when True, SAM2
    # also reads the video frames between the sample's frames, but shapes are
    # kept on the sample's frames only. This allows comparing results with and
    # without the frames in between.
    every_frame: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    # The ids of the labels the run tracks; None means every label.
    label_ids: Mapped[list | None] = mapped_column(JSONB)
    # The fine-tuned model used for each label that has one, keyed by label id
    # ({"id": ..., "name": ...}). Recorded at the run's first chunk and kept
    # until it ends, including after Resume. A label not listed is tracked
    # with the base model. None: not recorded yet (before the first chunk).
    label_models: Mapped[dict | None] = mapped_column(JSONB)
    # For a run of a single object (a Propagate longer than 600 frames, which
    # the editor sends to the server as a run): `seed_ids` are the ids of the
    # person's shapes it starts from, which are its only keyframes, and it
    # follows, replaces and checks only the objects in `object_ids` (the
    # existing object the seed shapes correct, or the new object created from
    # them, added once it exists). None: every object of the run's labels,
    # from every shape the person drew.
    seed_ids: Mapped[list | None] = mapped_column(JSONB)
    object_ids: Mapped[list | None] = mapped_column(JSONB)
    phase: Mapped[str] = mapped_column(
        String(10),
        default=TrackingPhase.forward.value,
        server_default=TrackingPhase.forward.value,
        nullable=False,
    )
    # The last frame finished (start_frame - 1: none yet), and what the next
    # chunk needs to continue from it: the objects being tracked and their
    # last masks.
    frontier: Mapped[int] = mapped_column(Integer, nullable=False)
    checkpoint: Mapped[dict] = mapped_column(JSONB, default=dict, nullable=False)
    # The current maximum number of frames per chunk. It is halved when the AI
    # service runs out of memory, so a run adapts to the machine and continues.
    chunk_frames: Mapped[int] = mapped_column(Integer, nullable=False)
    frames_total: Mapped[int] = mapped_column(Integer, nullable=False)
    frames_done: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    # Frames of the current chunk tracked so far, as reported by the AI
    # service, so progress moves during a chunk and not only when it is stored.
    chunk_done: Mapped[int] = mapped_column(Integer, default=0, server_default="0", nullable=False)
    # When the current chunk began (None between chunks). With chunk_done, it
    # lets the time-left estimate move during a chunk, not only when it is stored.
    chunk_started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # For the current chunk: how many models still have to track it after the
    # one tracking now, and its last frame. A Stop before the last model
    # finishes keeps nothing of the chunk, so the Track panel asks for
    # confirmation first. 0 and None between chunks.
    chunk_models_left: Mapped[int] = mapped_column(
        Integer, default=0, server_default="0", nullable=False
    )
    chunk_last_frame: Mapped[int | None] = mapped_column(Integer)
    # Propagations ahead of this chunk in the AI service's queue, shown the
    # same way as for a propagation in the editor ("Waiting: 1 ahead of you").
    ai_ahead: Mapped[int] = mapped_column(Integer, default=0, server_default="0", nullable=False)
    # Time spent on chunks, used to estimate the time left.
    seconds_tracking: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    # A stop was requested; the worker acts on it within a few seconds,
    # keeping what the chunk under way has tracked.
    stop_requested: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    error: Mapped[str | None] = mapped_column(String(500))
    # Why the run is waiting (for example, the AI service is restarting),
    # shown to the person watching while the run waits to continue by itself.
    waiting_for: Mapped[str | None] = mapped_column(String(200))
    # The time until which a worker has claimed the run. If that worker dies,
    # the lease expires and another worker takes the run over.
    lease_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # When the run last processed a chunk. Runs take turns, so one long video
    # does not keep other people's runs waiting for hours.
    last_chunk_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # The quality report of runs made before runs stopped making one. Not
    # written or read any more.
    quality: Mapped[dict | None] = mapped_column(JSONB)
    # Not stored: how many other runs take turns with this one while it runs,
    # for the editor to show (tracking_service.runs_of_sample).
    turns_with = 0
    # Not stored: estimated seconds until the run ends and, while it waits for
    # its first chunk, until that chunk starts. Computed from every run's pace
    # and the order in which runs take turns (tracking_eta). None when unknown.
    seconds_left = None  # type: float | None
    starts_in = None  # type: float | None


class TrackedObject(Base, IdMixin, TimestampMixin):
    """One thing followed through a video, by one person's run, or by a run in
    the final set (``is_final``)."""

    __tablename__ = "tracked_objects"

    sample_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("samples.id", ondelete="CASCADE"), nullable=False, index=True
    )
    # For an object of the final set: the final set's owner, who changes when
    # someone takes the final set over (final_set_service.claim).
    owner_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), index=True
    )
    # Part of the sample's final set, not of its owner's own annotations:
    # never shown to annotators, and its accepted shapes are final-set rows.
    is_final: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    label_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("labels.id", ondelete="CASCADE"), nullable=False, index=True
    )
    # Its number among the person's objects of this label on this sample (for
    # an object of the final set: among the final set's objects).
    number: Mapped[int] = mapped_column(Integer, nullable=False)
    # start_frame is its first keyframe, where runs start tracking it.
    # end_frame is where the person ended it, if they did (for example, tissue
    # that becomes charred is no longer the same object); later runs stop there.
    start_frame: Mapped[int] = mapped_column(Integer, nullable=False)
    end_frame: Mapped[int | None] = mapped_column(Integer)
    # The largest gap between frames that have a shape. The editor keeps
    # showing a shape on the frames in between.
    step: Mapped[int] = mapped_column(Integer, default=1, server_default="1", nullable=False)


class TrackedShape(Base):
    """Where an object is on one frame. Frames it cannot be seen on have none."""

    __tablename__ = "tracked_shapes"

    object_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("tracked_objects.id", ondelete="CASCADE"),
        primary_key=True,
    )
    frame_number: Mapped[int] = mapped_column(Integer, primary_key=True)
    # The object's outlines, in the annotation coordinate space: {"rings": [[[x, y], ...], ...]}.
    geometry: Mapped[dict] = mapped_column(JSONB, nullable=False)
