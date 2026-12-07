import uuid
from datetime import datetime
from typing import Annotated

from pydantic import BaseModel, Field

from src.schemas.common import MAX_INT32, CleanStr, Coordinate

# A region's width or height: bounded like a coordinate, and never negative.
# Spelled out in full because combining Coordinate with Field(ge=0) keeps
# Coordinate's own lower bound, which lets a negative size through.
_Extent = Annotated[float, Field(allow_inf_nan=False, ge=0, le=1_000_000)]


class ReviewRegion(BaseModel):
    """Typed region for review annotations on the canvas, in the annotation
    space and bounded like annotation coordinates (Coordinate), so absurd
    values such as 1e200 are refused."""

    x: Coordinate
    y: Coordinate
    width: _Extent
    height: _Extent


class ReviewCreateRequest(BaseModel):
    sample_id: uuid.UUID
    frame_number: int | None = Field(None, ge=0, le=MAX_INT32)
    region: ReviewRegion | None = None
    text: CleanStr = Field(min_length=1, max_length=2000)


class ReviewResolveRequest(BaseModel):
    resolved: bool


class CommentCreateRequest(BaseModel):
    text: CleanStr = Field(min_length=1, max_length=2000)


class CommentResponse(BaseModel):
    id: uuid.UUID
    review_id: uuid.UUID
    # None once the author's account has been deleted: the comment stays, and
    # the database clears the link (ON DELETE SET NULL). It must be optional
    # here, or listing an issue with such a comment would fail.
    user_id: uuid.UUID | None
    user_name: str | None = None
    text: str
    created_at: datetime

    model_config = {"from_attributes": True}


class ReviewResponse(BaseModel):
    id: uuid.UUID
    sample_id: uuid.UUID
    frame_number: int | None
    region: dict | None
    # Empty once the author's account has been deleted (see CommentResponse).
    created_by_id: uuid.UUID | None
    created_by_name: str | None = None
    resolved: bool
    resolved_by_id: uuid.UUID | None
    comments: list[CommentResponse] = []
    created_at: datetime

    model_config = {"from_attributes": True}
