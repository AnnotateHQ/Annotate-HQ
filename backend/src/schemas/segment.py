import uuid
from datetime import datetime

from pydantic import BaseModel, Field


class SegmentPair(BaseModel):
    """A structure TotalSegmentator finds, and the label its outlines go under."""

    structure: str = Field(min_length=1, max_length=64, pattern=r"^[a-z0-9_]+$")
    label_id: uuid.UUID


class SegmentStartRequest(BaseModel):
    structures: list[SegmentPair] = Field(min_length=1, max_length=117)
    # The 3 mm model (about a minute on a CPU), or the 1.5 mm one (finer,
    # much slower without a GPU).
    fast: bool = True


class SegmentRunResponse(BaseModel):
    id: uuid.UUID
    sample_id: uuid.UUID
    created_by_id: uuid.UUID | None
    status: str
    structures: list[dict]
    fast: bool
    start_frame: int
    end_frame: int
    stage: str | None
    progress: float | None = None
    #: While running: estimated seconds left at its pace so far (None when not known).
    seconds_left: float | None = None
    shapes: int
    seconds: float
    stop_requested: bool
    error: str | None
    waiting_for: str | None
    created_at: datetime
    started_at: datetime | None
    finished_at: datetime | None

    model_config = {"from_attributes": True}


class SegmentStructures(BaseModel):
    """What TotalSegmentator finds; ``available`` is false when its service
    does not answer (the list is then empty)."""

    available: bool
    structures: list[str]
