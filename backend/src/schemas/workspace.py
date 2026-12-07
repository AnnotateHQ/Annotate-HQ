import uuid
from datetime import datetime
from typing import Annotated

from pydantic import BaseModel, BeforeValidator, Field

from src.models.dataset import MediaKind
from src.schemas.common import (
    Description,
    NameStr,
    OverlapRule,
    Password,
    RejectNulls,
    clean_name,
)


class WorkspaceCreateRequest(BaseModel):
    name: NameStr = Field(min_length=1, max_length=200)
    slug: str = Field(min_length=1, max_length=200, pattern=r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
    # Capped at the column width, so oversized input is a 422 naming the field
    # rather than a database error surfacing as a 500.
    description: Description | None = None
    color: str | None = Field(None, pattern=r"^#[0-9a-fA-F]{6}$")
    # Video ("video", the default) or CT scans ("ct").
    kind: MediaKind = MediaKind.video


class WorkspaceUpdateRequest(RejectNulls):
    _required_fields = ("name", "default_base_model", "overlap_rule", "kind")

    name: (
        Annotated[str, Field(min_length=1, max_length=200), BeforeValidator(clean_name)] | None
    ) = None
    description: Description | None = None
    color: str | None = Field(None, pattern=r"^#[0-9a-fA-F]{6}$")
    default_base_model: str | None = Field(None, pattern=r"^(large|small|surgisam2)$")
    # How review builds a sample's final set (see consensus.py).
    overlap_rule: OverlapRule | None = None
    # Can only change while the workspace has no datasets (workspace_service).
    kind: MediaKind | None = None


class WorkspaceResponse(BaseModel):
    id: uuid.UUID
    organization_id: uuid.UUID
    name: str
    slug: str
    description: str | None
    color: str | None
    default_base_model: str
    overlap_rule: str = "majority"
    kind: MediaKind = MediaKind.video
    created_at: datetime

    model_config = {"from_attributes": True}


class DeleteWorkspaceRequest(BaseModel):
    # The caller's own password. Deleting a workspace destroys every dataset,
    # video, annotation and fine-tuned model in it. If only the "type the name"
    # prompt protected it (it exists in the interface, not the API), the
    # password the organization delete asks for could be bypassed by deleting
    # its workspaces one by one. (Deleting a dataset asks for it too.)
    password: Password
