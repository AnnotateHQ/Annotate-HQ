import enum
import uuid

from sqlalchemy import Boolean, Float, ForeignKey, Integer, String, false, true
from sqlalchemy import Enum as SAEnum
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column, relationship

from src.models import Base, IdMixin, TimestampMixin
from src.services.annotation_space import ANNOTATION_RUNG


class VideoStatus(str, enum.Enum):
    pending = "pending"
    uploading = "uploading"
    processing = "processing"
    ready = "ready"
    error = "error"


class MediaKind(str, enum.Enum):
    """What a dataset contains: a video, or a CT scan whose axial slices are
    its frames (services/scan_service.py)."""

    video = "video"
    ct = "ct"


class Dataset(Base, IdMixin, TimestampMixin):
    __tablename__ = "datasets"

    workspace_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("workspaces.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    name: Mapped[str] = mapped_column(String(300), nullable=False)
    description: Mapped[str | None] = mapped_column(String(2000))
    video_filename: Mapped[str | None] = mapped_column(String(500))
    hls_path: Mapped[str | None] = mapped_column(String(500))
    duration_seconds: Mapped[float | None] = mapped_column(Float)
    fps: Mapped[float | None] = mapped_column(Float)
    frame_count: Mapped[int | None] = mapped_column(Integer)
    width: Mapped[int | None] = mapped_column(Integer)
    height: Mapped[int | None] = mapped_column(Integer)
    video_status: Mapped[VideoStatus] = mapped_column(
        SAEnum(VideoStatus, name="video_status"), default=VideoStatus.pending, nullable=False
    )
    video_error: Mapped[str | None] = mapped_column(String(2000))
    # Whether processing the file again (Reprocess) can fix video_error.
    # False for a scan that can never be read (too many slices, a skewed
    # grid, not a scan), since every Reprocess would fail the same way.
    video_error_retryable: Mapped[bool] = mapped_column(
        Boolean, default=True, server_default=true(), nullable=False
    )
    # How far the transcode has got, 0..1, while video_status is `processing`.
    # The worker writes it as ffmpeg reports its position, so the dataset page
    # can show a progress bar and a time estimate instead of a spinner.
    processing_progress: Mapped[float | None] = mapped_column(Float)
    # The processing run that owns this dataset. Each upload and reprocess
    # sets a new id and passes it to its job, which writes to the row only
    # while this column still has that id (video_pipeline.process_video). A
    # reset clears it, so a run still going after a reset writes nothing more.
    processing_run: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    # Non-fatal anomalies found during processing (e.g. VFR, low fps). The video is
    # still usable; this is surfaced to the user as a warning, distinct from a hard
    # video_error that fails processing.
    video_warning: Mapped[str | None] = mapped_column(String(2000))
    # Opt-in streaming ceiling chosen at upload: the annotation rung ("720p",
    # the default), "1080p", or "2160p". Adds a view-only high rung to the HLS
    # ladder; the annotation coordinate space stays 720p regardless (see
    # annotation_space).
    stream_quality: Mapped[str] = mapped_column(
        String(10), default=ANNOTATION_RUNG, server_default=ANNOTATION_RUNG, nullable=False
    )
    # Frame rate the user asked to stream at, chosen at upload. NULL means
    # "keep the source rate". `fps` above is the rate the stream actually runs
    # at (this value capped by the source), because that is the frame space
    # annotations live in; `source_fps` keeps the original for display and for
    # working out which reductions are still on offer.
    target_fps: Mapped[float | None] = mapped_column(Float)
    source_fps: Mapped[float | None] = mapped_column(Float)
    # A video, or a CT scan. Set by each upload, from the file sent.
    media_kind: Mapped[MediaKind] = mapped_column(
        SAEnum(MediaKind, name="media_kind", native_enum=False, length=16),
        default=MediaKind.video,
        server_default="video",
        nullable=False,
    )
    # A scan's description (scan_service.write_volume): its size, voxel
    # spacing in mm, whether its values are Hounsfield units, its default
    # window and presets, and the file's own grid. NULL for a video.
    scan_meta: Mapped[dict | None] = mapped_column(JSONB)
    # A video made of clips of other videos of the workspace (clip_join):
    # each clip, where it comes from and where it is in this video. NULL for
    # an uploaded video.
    made_from: Mapped[dict | None] = mapped_column(JSONB)
    # Whether the sound of the uploaded video is to be kept, as chosen at
    # upload. False for a scan and for videos uploaded before sound was kept.
    keep_sound: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    # Whether the streams have a sound file beside them (video_pipeline,
    # media_service.SOUND_FILE), which the editor plays in step with the
    # pictures. Set by each processing run.
    has_sound: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )

    workspace = relationship("Workspace", back_populates="datasets")
    samples = relationship("Sample", back_populates="dataset", lazy="select")
