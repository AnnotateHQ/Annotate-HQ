"""Request bodies of the media routes (upload, reprocess, series choice)."""

from typing import Annotated

from pydantic import AfterValidator, BaseModel, Field

from src.services.annotation_space import ANNOTATION_RUNG
from src.services.media_service import MAX_TARGET_FPS, MIN_TARGET_FPS, STREAM_QUALITIES

_QUALITY_ORDER = sorted(STREAM_QUALITIES, key=lambda q: int(q.rstrip("p")))


def _known_quality(value: str) -> str:
    if value not in STREAM_QUALITIES:
        raise ValueError(
            "The stream quality must be "
            + ", ".join(_QUALITY_ORDER[:-1])
            + f" or {_QUALITY_ORDER[-1]}"
        )
    return value


#: A maximum streaming quality (see media_service.STREAM_QUALITIES).
StreamQuality = Annotated[str, Field(max_length=10), AfterValidator(_known_quality)]
#: A frame rate to re-time the stream to; null keeps the source's rate.
TargetFps = Annotated[float, Field(allow_inf_nan=False, ge=MIN_TARGET_FPS, le=MAX_TARGET_FPS)]


class UploadFields(BaseModel):
    """The form fields sent with an uploaded file. ``target_fps`` is capped to
    the source's rate during processing, so a rate above it keeps the source's."""

    stream_quality: StreamQuality = ANNOTATION_RUNG
    target_fps: TargetFps | None = None
    #: Keep the video's sound, played by the editor in step with the pictures.
    #: Kept at a lower frame rate too; a scan has none.
    keep_sound: bool = True


class ReprocessRequest(BaseModel):
    """Optional body for /reprocess. ``stream_quality`` switches the dataset's
    streaming ceiling without a re-upload: the stored source file is
    transcoded again through the same ladder rules as a fresh upload.
    ``target_fps`` re-times the stream (null keeps the source rate); it is
    refused once annotations exist, since they are keyed by frame number."""

    stream_quality: StreamQuality | None = None
    target_fps: TargetFps | None = None


class SeriesChoice(BaseModel):
    """Which series of a DICOM zip to read: one (``series_uid``), or every
    one, each in a dataset of its own (``each``)."""

    series_uid: str | None = Field(None, max_length=128)
    each: bool = False
