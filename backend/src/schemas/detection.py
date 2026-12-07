import uuid
from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from src.models.tracking import TrackingStatus
from src.schemas.ai import ModelDescription
from src.schemas.common import (
    MAX_INT32,
    MODEL_ID_PATTERN,
    FiniteFloat,
    FrameB64,
    NameStr,
    OneLineStr,
)
from src.schemas.tracking import ScanWindowIn

#: Detectors one run may use, each looking at the same frames.
MAX_DETECTORS = 10

DetectorId = Annotated[str, Field(min_length=1, max_length=64, pattern=MODEL_ID_PATTERN)]


class DetectorPair(BaseModel):
    """A label, and the detector that looks for it."""

    model_id: DetectorId
    label_id: uuid.UUID


class DetectionRunRequest(BaseModel):
    sample_id: uuid.UUID
    workspace_id: uuid.UUID
    # The detectors (from this workspace) to run over the frames, or
    # ``model_id`` for a single one. Several can run together so that one run
    # finds every kind of object.
    model_ids: list[DetectorId] | None = Field(None, min_length=1, max_length=MAX_DETECTORS)
    model_id: DetectorId | None = None
    # Which of their labels to look for: all of them when not given.
    label_ids: list[uuid.UUID] | None = Field(None, max_length=50)
    # In place of the above: each label with the detector that looks for it
    # (the workspace's detector for each label).
    pairs: list[DetectorPair] | None = Field(None, min_length=1, max_length=50)
    # The stretch, both ends included. Not given: the whole sample.
    start_frame: int | None = Field(None, ge=0, le=MAX_INT32)
    end_frame: int | None = Field(None, ge=0, le=MAX_INT32)
    step: int = Field(1, ge=1, le=120)
    # Boxes scoring less are left out.
    confidence: float = Field(0.7, ge=0.05, le=1.0)
    # For a CT: the display window on screen; the detector sees the slices
    # through the same window.
    scan_window: ScanWindowIn | None = None

    @model_validator(mode="after")
    def _in_order(self) -> "DetectionRunRequest":
        if (
            self.start_frame is not None
            and self.end_frame is not None
            and self.end_frame < self.start_frame
        ):
            raise ValueError("end_frame must not be before start_frame")
        if sum(x is not None for x in (self.model_ids, self.model_id, self.pairs)) != 1:
            raise ValueError("Give model_ids, model_id or pairs")
        if self.model_ids is not None and len(set(self.model_ids)) != len(self.model_ids):
            raise ValueError("A detector is listed twice")
        if self.pairs is not None:
            if self.label_ids is not None:
                raise ValueError("Give label_ids or pairs")
            if len({p.label_id for p in self.pairs}) != len(self.pairs):
                raise ValueError("A label is listed twice")
            if len(self.detector_ids) > MAX_DETECTORS:
                raise ValueError(f"At most {MAX_DETECTORS} detectors")
        return self

    @property
    def detector_ids(self) -> list[str]:
        if self.pairs is not None:
            return list(dict.fromkeys(p.model_id for p in self.pairs))
        return self.model_ids if self.model_ids is not None else [self.model_id or ""]


class DetectorChoiceRequest(BaseModel):
    """The detector Detect uses for a label of the workspace, or none."""

    workspace_id: uuid.UUID
    label_id: uuid.UUID
    model_id: DetectorId | None = None


class DetectionRunResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    sample_id: uuid.UUID
    created_by_id: uuid.UUID | None
    status: TrackingStatus
    model_id: str
    model_name: str
    classes: list[dict]
    start_frame: int
    end_frame: int
    step: int
    confidence: float
    frontier: int
    frames_total: int
    frames_done: int
    boxes: int
    seconds_detecting: float
    #: While running: estimated seconds left at its pace so far (None when not known).
    seconds_left: float | None = None
    stop_requested: bool
    error: str | None
    waiting_for: str | None
    created_at: datetime
    started_at: datetime | None
    finished_at: datetime | None


class DetectorObject(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    # The label's place in label_ids.
    cls: int = Field(alias="class", ge=0, lt=50)
    # Its outline (every part) or a box's corners, in the frame's pixels.
    points: list[tuple[FiniteFloat, FiniteFloat]] = Field(min_length=2, max_length=6000)


class DetectorFrame(BaseModel):
    image: FrameB64
    objects: list[DetectorObject] = Field(default_factory=list, max_length=500)


class DetectorStartRequest(BaseModel):
    """A request to train a detector on frames and the objects drawn on them."""

    frames: list[DetectorFrame] = Field(..., min_length=2, max_length=600)
    # The labels it learns to find, in class order.
    label_ids: list[uuid.UUID] = Field(..., min_length=1, max_length=50)
    name: NameStr = Field(..., min_length=1, max_length=100)
    workspace_id: uuid.UUID
    samples: list[OneLineStr] = Field(default_factory=list, max_length=600)
    size: Literal["tiny", "s", "m", "l", "x"] = "s"
    epochs: int | None = Field(None, ge=1, le=300)


class DetectorUploadFinish(BaseModel):
    workspace_id: uuid.UUID
    name: NameStr = Field("", max_length=200)
    description: ModelDescription = ""
    # For each class of the file, in order: the label it is, or null to leave
    # it out (it is then never detected).
    classes: list[uuid.UUID | None] = Field(..., min_length=1, max_length=1000)


class DetectorUploadCancel(BaseModel):
    workspace_id: uuid.UUID
