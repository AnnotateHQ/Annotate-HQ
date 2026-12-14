import uuid
from datetime import UTC, datetime
from typing import Annotated

from pydantic import BaseModel, BeforeValidator, Field, computed_field

from src.models.dataset import MediaKind, VideoStatus
from src.schemas.common import (
    Description,
    NameStr,
    Password,
    RejectNulls,
    clean_name,
)


class DatasetCreateRequest(BaseModel):
    name: NameStr = Field(min_length=1, max_length=300)
    # Matches the column width (String(2000)) so oversized input is a 422.
    description: Description | None = None


class DatasetUpdateRequest(RejectNulls):
    _required_fields = ("name",)

    name: (
        Annotated[str, Field(min_length=1, max_length=300), BeforeValidator(clean_name)] | None
    ) = None
    description: Description | None = None


class DeleteDatasetRequest(BaseModel):
    # The caller's own password. Deleting a dataset destroys its video and
    # every annotation on it, often weeks of several people's work; the "type
    # the name" prompt exists in the interface only, and a borrowed session
    # could otherwise erase datasets one by one.
    password: Password


class DatasetResponse(BaseModel):
    id: uuid.UUID
    workspace_id: uuid.UUID
    name: str
    description: str | None
    video_filename: str | None
    duration_seconds: float | None
    fps: float | None
    frame_count: int | None
    width: int | None
    height: int | None
    video_status: VideoStatus
    video_error: str | None
    #: False when reading the file again cannot fix video_error (a scan with
    #: too many slices, a skewed grid, a file that is not a scan), so the
    #: page offers no Reprocess.
    video_error_retryable: bool = True
    video_warning: str | None
    #: 0..1 while the transcode runs, so the page can show how far along it is.
    processing_progress: float | None = None
    # Streaming ceiling chosen at upload: 720p (default), 1080p, or 2160p.
    stream_quality: str
    # Frame rate: `fps` is what the stream runs at (and what annotations are
    # keyed to); `source_fps` is the uploaded file's own rate. They differ only
    # when the dataset was re-timed to a lower rate.
    source_fps: float | None = None
    target_fps: float | None = None
    #: A video, or a CT scan whose axial slices are its frames.
    media_kind: MediaKind = MediaKind.video
    #: A scan's description (size, spacing in mm, Hounsfield or not, default
    #: window and presets): what the viewer needs besides the voxels.
    scan_meta: dict | None = None
    #: For a video made of clips of other videos (clip_join): the event, the
    #: frame rate and size, and each clip ("parts"): its video, its first and
    #: last frame there, and its first frame and number of frames here.
    made_from: dict | None = None
    #: Whether the video has a sound file beside its streams, which the editor
    #: plays in step with the pictures (GET /media/{id}/sound).
    has_sound: bool = False
    #: Whether the sound was to be kept, as chosen at upload; False for a scan
    #: and for videos uploaded before sound was kept.
    keep_sound: bool = False
    #: Identifies the uploaded file (the token in its stored name). Set only in
    #: the single-dataset response. It stays the same for a quality change and
    #: is new for every upload. An open editor compares it before saving,
    #: because a file uploaded again with the same name, size and frame count
    #: cannot otherwise be told apart, and shapes drawn on the old pictures
    #: would be saved onto the new ones.
    video_version: str | None = None
    # Where the streams are on the server: read for has_stream, never sent.
    hls_path: str | None = Field(default=None, exclude=True)
    created_at: datetime
    # When the row last changed. While a video processes, the run touches it
    # at least every 15 seconds (progress, or its heartbeat), so its age is
    # how long the run has been silent. Used only for that, and not sent.
    updated_at: datetime | None = Field(default=None, exclude=True)

    model_config = {"from_attributes": True}

    @computed_field  # type: ignore[prop-decorator]
    @property
    def has_stream(self) -> bool:
        """Whether there is a stream to play right now, whatever the status.

        `uploading` and `processing` mean a run is waiting or working, not that
        the picture is gone: a reprocess keeps the current stream until its
        new one is swapped in, while a new upload clears it at once. An open
        editor tells the two apart by this, as saves do (assert_video_settled).
        """
        return self.hls_path is not None

    @computed_field  # type: ignore[prop-decorator]
    @property
    def processing_idle_seconds(self) -> int | None:
        """Seconds since the video's run last updated the row, while it waits
        (`uploading`) or processes; None otherwise. Counted here, on the server's
        clock, so a browser whose clock is off cannot misread it.

        A processing run touches the row at least every 15 seconds; minutes of
        silence mean it stopped (the worker restarted or died), and nothing will
        pick it up again, so the page reports this and offers Reset."""
        if self.video_status not in (VideoStatus.uploading, VideoStatus.processing):
            return None
        if self.updated_at is None:
            return None
        return max(0, int((datetime.now(UTC) - self.updated_at).total_seconds()))
