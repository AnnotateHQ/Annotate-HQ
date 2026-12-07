import uuid
from datetime import datetime
from typing import Annotated

from pydantic import BaseModel, BeforeValidator, Field

from src.models.label import LabelType
from src.schemas.common import MAX_INT32, NameStr, RejectNulls, clean_name, clean_text


class LabelCreate(BaseModel):
    workspace_id: uuid.UUID
    name: NameStr = Field(min_length=1, max_length=100)
    color: str = Field(min_length=4, max_length=7, pattern=r"^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$")
    label_type: LabelType = LabelType.shape
    description: Annotated[str, Field(max_length=500), BeforeValidator(clean_text)] | None = None
    # Left out: the label goes after the workspace's other labels.
    sort_order: int | None = Field(None, ge=0, le=MAX_INT32)


class LabelUpdate(RejectNulls):
    _required_fields = ("name", "color", "label_type", "sort_order")

    name: (
        Annotated[str, Field(min_length=1, max_length=100), BeforeValidator(clean_name)] | None
    ) = None
    color: str | None = Field(
        None, min_length=4, max_length=7, pattern=r"^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$"
    )
    label_type: LabelType | None = None
    description: Annotated[str, Field(max_length=500), BeforeValidator(clean_text)] | None = None
    sort_order: int | None = Field(None, ge=0, le=MAX_INT32)


class LabelResponse(BaseModel):
    id: uuid.UUID
    workspace_id: uuid.UUID
    name: str
    color: str
    label_type: str
    description: str | None = None
    sort_order: int
    free_text: bool = False
    #: The label's number in COCO files (category_id). Importing a file
    #: exported from this workspace finds a renamed label by this number.
    category_id: int
    created_at: datetime
    updated_at: datetime

    model_config = {"from_attributes": True}


class LabelUsageSample(BaseModel):
    sample_id: uuid.UUID
    sample_name: str
    dataset_name: str
    annotation_count: int


class LabelUsage(BaseModel):
    """Where a label is used: the counts, and the samples that use it most."""

    annotation_count: int
    sample_count: int
    samples: list[LabelUsageSample]
