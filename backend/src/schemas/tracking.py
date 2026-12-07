import uuid
from datetime import datetime
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, model_serializer, model_validator

from src.models.tracking import TrackingStatus
from src.schemas.common import MAX_INT32

#: The most frames one response of shapes covers: the editor asks for a
#: window around the frame on screen, never for a whole video.
MAX_SHAPE_WINDOW = 600


class ScanWindowIn(BaseModel):
    """A CT's window: the values shown, from black to white (centre and width)."""

    center: float = Field(ge=-32768, le=32767)
    width: float = Field(gt=0, le=65536)


class TrackingRunRequest(BaseModel):
    sample_id: uuid.UUID
    # The range to track, both ends included. Not given: the whole sample. A
    # start after an object's first frame continues from what was tracked up
    # to there ("re-run from here").
    start_frame: int | None = Field(None, ge=0, le=MAX_INT32)
    end_frame: int | None = Field(None, ge=0, le=MAX_INT32)
    # Track every Nth frame; a shape on every frame takes N times as long.
    step: int = Field(1, ge=1, le=120)
    # On a sample at a reduced frame rate: SAM2 looks at every frame of the
    # video, and shapes are kept on the sample's frames. Ignored elsewhere.
    every_frame: bool = False
    # For a CT: the display window on screen; SAM2 sees the slices through the
    # same window.
    scan_window: ScanWindowIn | None = None
    # The labels to track: all of them when not given.
    label_ids: list[uuid.UUID] | None = Field(None, max_length=200)
    # Track one object only, seeded from these shapes of the caller's on one
    # frame (used by a Propagate longer than 600 frames). Tracking starts on
    # their frame and no other shape or object is followed; ``label_ids`` and
    # ``start_frame`` then come from the shapes.
    seed_ids: list[uuid.UUID] | None = Field(None, min_length=1, max_length=200)
    # Track in the sample's final set, which the caller must own: the run
    # starts from the final set's shapes (``seed_ids`` included) and its
    # objects belong to the final set.
    is_final: bool = False

    @model_validator(mode="after")
    def _in_order(self) -> "TrackingRunRequest":
        if (
            self.start_frame is not None
            and self.end_frame is not None
            and self.end_frame < self.start_frame
        ):
            raise ValueError("end_frame must not be before start_frame")
        return self


class RunModel(BaseModel):
    """The model a run tracks a label with: a fine-tuned model (``id`` and
    ``name``), or plain SAM2 at a size of the label's own (``base``)."""

    id: str | None = None
    name: str | None = None
    base: str | None = None

    @model_serializer
    def _given_only(self) -> dict[str, str]:
        """Only the fields that apply: id and name, or base."""
        fields = {"id": self.id, "name": self.name, "base": self.base}
        return {k: v for k, v in fields.items() if v is not None}


class TrackingRunResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    sample_id: uuid.UUID
    created_by_id: uuid.UUID | None
    #: A run in the sample's final set.
    is_final: bool = False
    status: TrackingStatus
    start_frame: int
    end_frame: int
    step: int
    every_frame: bool = False
    # For a CT: the window SAM2 saw the slices through (None: the scan's
    # default window).
    scan_window: ScanWindowIn | None = None
    label_ids: list[uuid.UUID] | None = None
    #: The model of each label tracked with a fine-tuned model or with plain
    #: SAM2 at a size of its own, by label id; a label not in it is tracked
    #: with the base model at the workspace's size. None for a run not
    #: started yet, or one that recorded no models.
    label_models: dict[str, RunModel] | None = None
    phase: str
    frontier: int
    frames_total: int
    frames_done: int
    #: In the chunk under way, the frames already tracked.
    chunk_done: int = 0
    #: In the chunk under way: how many models still have to track it after
    #: the current one (stopping before the last one keeps nothing of the
    #: chunk), and the chunk's last frame. 0 and None between chunks.
    chunk_models_left: int = 0
    chunk_last_frame: int | None = None
    #: While the run waits in the AI service's queue, the number of
    #: propagations ahead of it.
    ai_ahead: int = 0
    #: While the run is going, the number of other runs taking turns with it,
    #: chunk by chunk.
    turns_with: int = 0
    #: ``seconds_left``: while it runs, estimated seconds until it ends,
    #: including its turns with the other runs. ``starts_in``: while it waits
    #: to start or continue, seconds until its next turn. None when not known
    #: (see tracking_eta).
    seconds_left: float | None = None
    starts_in: float | None = None
    seconds_tracking: float
    chunk_frames: int
    stop_requested: bool
    error: str | None
    waiting_for: str | None
    created_at: datetime
    started_at: datetime | None
    finished_at: datetime | None


class TrackedObjectResponse(BaseModel):
    id: uuid.UUID
    label_id: uuid.UUID
    owner_id: uuid.UUID | None
    #: An object of the sample's final set (its owner is the final set's owner).
    is_final: bool = False
    number: int
    start_frame: int
    end_frame: int | None
    step: int
    #: How many frames it has a shape on, and the first and last of them.
    tracked_frames: int
    first_frame: int | None
    last_frame: int | None


class SampleTrackingResponse(BaseModel):
    #: Runs under way on the sample, then the caller's latest.
    runs: list[TrackingRunResponse]
    objects: list[TrackedObjectResponse]


class TrackedShapeResponse(BaseModel):
    object_id: uuid.UUID
    frame: int
    rings: list[list[list[float]]]
    #: When the object started from a box on a frame, that box's annotation id.
    box_id: uuid.UUID | None = None
    #: Text on the object ("left hand"), taken from the shapes it was tracked from.
    text: str | None = None


class TrackedShapesResponse(BaseModel):
    start: int
    end: int
    shapes: list[TrackedShapeResponse]


class TrackedFramesResponse(BaseModel):
    #: Each object's frames with a tracked shape, as [first, last, step] runs.
    frames: dict[uuid.UUID, list[list[int]]]


class EndObjectRequest(BaseModel):
    # The last frame the object appears on; its tracked shapes after that frame
    # are removed. None means no end, so a later run continues past the point
    # where it was ended.
    frame: int | None = Field(None, ge=0, le=MAX_INT32)


class DeleteShapesRequest(BaseModel):
    # The frames on which the object's tracked shape is removed: the person
    # deleted the shape they had accepted there, so it must not be accepted
    # again.
    frames: list[Annotated[int, Field(ge=0, le=MAX_INT32)]] = Field(
        min_length=1, max_length=100_000
    )


class AcceptRequest(BaseModel):
    object_ids: list[uuid.UUID] = Field(min_length=1, max_length=200)
    # The range to accept, both ends included. Not given: all of it.
    start_frame: int | None = Field(None, ge=0, le=MAX_INT32)
    end_frame: int | None = Field(None, ge=0, le=MAX_INT32)
    # The objects are the final set's, and their shapes go into the final set.
    is_final: bool = False


class AcceptResponse(BaseModel):
    accepted: int
