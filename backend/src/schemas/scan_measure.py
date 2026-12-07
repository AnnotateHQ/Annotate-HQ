import uuid
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from src.schemas.common import MAX_INT32, Coordinate

#: The most measurements one person keeps on one sample.
MAX_MEASURES = 500

#: How many points each kind of measurement has.
POINTS_OF = {"length": 2, "angle": 3, "ellipse": 2}


class ScanMeasureIn(BaseModel):
    """A length, an angle or an ellipse, on the axial view (``plane`` null) or
    on a side view. ``z`` is the axial slice, or the side view's row (coronal)
    or column (sagittal), from 0. Points are in voxels of that view, column
    then row: a length's two ends, an angle's end, corner and other end, the
    corners of the box around an ellipse."""

    kind: Literal["length", "angle", "ellipse"]
    plane: Literal["coronal", "sagittal"] | None = None
    z: int = Field(ge=0, le=MAX_INT32)
    points: list[tuple[Coordinate, Coordinate]] = Field(min_length=2, max_length=3)

    @model_validator(mode="after")
    def _points_fit_the_kind(self) -> "ScanMeasureIn":
        if len(self.points) != POINTS_OF[self.kind]:
            raise ValueError(f"A {self.kind} has {POINTS_OF[self.kind]} points")
        return self


class ScanMeasureSaveRequest(BaseModel):
    """Every measurement of the caller's on the sample, in the order they were made."""

    measures: list[ScanMeasureIn] = Field(max_length=MAX_MEASURES)


class ScanMeasureResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    kind: str
    plane: str | None
    z: int
    points: list[list[float]]
    created_by_id: uuid.UUID | None
