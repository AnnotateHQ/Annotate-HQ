"""Code shared by the tracking worker's modules and by the detection and
segment workers that run in the same process: the lease and retry timings,
the exceptions that end a pass, and reading a run's frames."""

import uuid
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import datetime

from sqlalchemy import ScalarSelect, Select, func, select
from sqlalchemy.orm import aliased

from src.models.annotation import AnnotationType
from src.models.dataset import Dataset, MediaKind
from src.models.detection import DetectionRun
from src.models.sample import Sample
from src.models.tracking import TrackedObject, TrackingRun
from src.services import media_words, stream_frames
from src.services.stream_frames import StreamInfo
from src.services.tracking_ai import StoppedEarly

#: Seconds a run's lease lasts if its worker does not renew it.
LEASE_SECONDS = 45
#: Seconds between checks of the queue when nothing is waiting.
IDLE_SECONDS = 2.0
#: Seconds before trying again while the AI service is unavailable or out of
#: memory.
WAIT_SECONDS = 15.0
#: Seconds before trying again while the sample is busy with another change.
BUSY_SECONDS = 2.0
#: Attempts at one chunk that failed for a reason a retry might fix.
MAX_ATTEMPTS = 3
#: How many times in a row a chunk refused by only a few frames is retried at
#: about the same size before the chunk size is halved.
MAX_NEAR_MISSES = 3
#: Maximum number of an object's earlier hand-drawn frames kept in the model's
#: memory from chunk to chunk, so the model keeps seeing how the person drew
#: the object and not only the previous chunk's result. The most recent ones
#: are kept, within the room a chunk has besides its own frames.
ANCHORS_PER_OBJECT = 16
#: Annotation types that can be a keyframe.
SEED_TYPES = (AnnotationType.polygon, AnnotationType.bounding_box, AnnotationType.point)


class RunGone(Exception):
    """The run was deleted (for example with its sample), or its sample or
    dataset no longer exists."""


class RunMovedOn(RunGone):
    """The chunk may not be written: the run was stopped or ended meanwhile,
    or another worker claimed it after this one's lease ran out and has
    already written this chunk."""


class StopAsked(StoppedEarly):
    """The person asked this run to stop.

    When raised while the AI service tracks a chunk, it comes with the frames
    tracked before the stop (``results``), and the chunk keeps them
    (``partial``: what was found by object and frame, each object's last mask,
    and how many of the chunk's frames were tracked)."""

    def __init__(self, *args: object) -> None:
        super().__init__(*args)
        self.partial: tuple[dict[str, dict[int, list]], dict[str, dict], int] | None = None


class VideoBusy(Exception):
    """The video is being processed; its stream is available again when
    processing ends. The message names what the run waits for, using the
    dataset's wording (video or scan)."""

    def __init__(self, words: media_words.Words = media_words.VIDEO) -> None:
        super().__init__(f"Waiting for the {words.video} to finish processing…")


class CannotGoOn(Exception):
    """The run may no longer write: the person who started it left the sample
    or the organisation, their account was deactivated, or the sample went to
    review (detection_service.why_it_cannot_go_on). The message gives the
    reason."""


@dataclass
class Tracked:
    """An object being tracked in this chunk."""

    id: str
    label_id: str
    #: Its slot number in the AI session, valid for this chunk only.
    seat: int
    end_frame: int | None = None
    is_new: bool = False
    #: The frame where it starts in this run, when this chunk is the one that
    #: starts it.
    starts_at: int | None = None
    #: Frames it was found on, whether outlined or too small for an outline.
    present: set[int] = field(default_factory=set)


def last_turn_of_owner(
    model: type[TrackingRun] | type[DetectionRun],
) -> ScalarSelect[datetime | None]:
    """When the owner of a run last had a chunk processed, across all their
    runs. Runs take turns person by person, then run by run, so someone with
    ten runs gets no more turns than someone with one."""
    other = aliased(model)
    return (
        select(func.max(other.last_chunk_at))
        .where(other.created_by_id == model.created_by_id)
        .scalar_subquery()
    )


def kind_of_run(
    model: type[TrackingRun] | type[DetectionRun], run_id: uuid.UUID
) -> Select[tuple[MediaKind]]:
    """The media kind of the dataset a run is on, so the message a stopped run
    shows names frames of a video or slices of a scan (media_words)."""
    return (
        select(Dataset.media_kind)
        .join(Sample, Sample.dataset_id == Dataset.id)
        .join(model, model.sample_id == Sample.id)
        .where(model.id == run_id)
    )


def of_run(run: TrackingRun) -> tuple:
    """Query conditions that select the objects a run works on: the person's
    objects on the sample in the run's layer (their own annotations, or the
    final set), of the labels the run tracks (every label when it names
    none). A run of a single object selects only its own objects
    (`object_ids`), so no other object is followed, replaced or checked."""
    labels = (
        (TrackedObject.label_id.in_([uuid.UUID(str(i)) for i in run.label_ids]),)
        if run.label_ids
        else ()
    )
    only = (
        (TrackedObject.id.in_([uuid.UUID(str(i)) for i in run.object_ids]),)
        if run.object_ids is not None
        else ()
    )
    return (
        TrackedObject.sample_id == run.sample_id,
        TrackedObject.owner_id == run.created_by_id,
        TrackedObject.is_final.is_(run.is_final),
        *labels,
        *only,
    )


def ended(obj: TrackedObject, frame: int) -> bool:
    return obj.end_frame is not None and obj.end_frame <= frame


def uniform_runs(frames: Sequence[int], step: int) -> list[tuple[int, int, int]]:
    """Group sorted frames into (first, count, step) stretches for reading the
    stream. Consecutive frames spaced by ``step`` are read together; any other
    frame is read alone, because it can be far away (an hour into the video)
    and a stretch decodes every frame in it."""
    out: list[tuple[int, int, int]] = []
    i = 0
    while i < len(frames):
        j = i
        while j + 1 < len(frames) and frames[j + 1] - frames[j] == step:
            j += 1
        out.append((frames[i], j - i + 1, step))
        i = j + 1
    return out


async def read_pictures(info: StreamInfo, frames: Sequence[int], beat: int) -> dict[int, bytes]:
    wanted = sorted(set(frames))
    out: dict[int, bytes] = {}
    for first, count, step in uniform_runs(wanted, beat):
        got = await stream_frames.read_frames(info, first, count, step)
        for i, picture in enumerate(got):
            out[first + i * step] = picture
    return out
