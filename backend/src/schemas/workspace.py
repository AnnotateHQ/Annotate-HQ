import uuid
from datetime import datetime
from typing import Annotated, Literal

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


class EventVideoClips(BaseModel):
    """An event's clips in one video of a workspace, counted."""

    dataset_id: uuid.UUID
    dataset_name: str
    clips: int
    frames: int
    #: More clips than one sample takes: Create leaves this video out.
    too_many: bool


class EventSampleClips(BaseModel):
    """An event's clips in one sample, from the layer chosen for it."""

    sample_id: uuid.UUID
    sample_name: str
    dataset_id: uuid.UUID
    dataset_name: str
    #: The clips, first and last frame of each, inclusive.
    clips: list[tuple[int, int]]
    frames: int
    #: The layer used: final | rule | all | mine | person.
    layer: str
    #: How many annotators a "rule" layer combined, and by which rule.
    layers: int | None = None
    rule: str | None = None
    note: str | None = None
    #: The rate it was annotated at: "30 fps" (every frame of a video at that
    #: rate), "1 fps", "10% at random"; of a scan, "every slice".
    #: Clips come from samples at one rate (clip_rules).
    rate: str = "every frame"
    #: On sampled frames (a reduced rate, or a share of the frames).
    sampled: bool = False
    #: Why it has no clips in this layer, for a sample with tags of the event.
    no_clips: str | None = None


class EventTagger(BaseModel):
    """Someone who tagged an event, with how many of their own tags it has."""

    id: uuid.UUID
    name: str
    tags: int


class EventClipsResponse(BaseModel):
    """An event tagged in a workspace, its clips in each sample from the chosen
    layer, and who tagged it."""

    label_id: uuid.UUID
    name: str
    samples: list[EventSampleClips]
    people: list[EventTagger]


#: The layers clips can come from, as for a fine-tune (training_service).
ClipsSource = Literal["auto", "final", "all", "mine", "person"]


class EventClipsCreateRequest(BaseModel):
    label_id: uuid.UUID
    name: NameStr = Field(min_length=1, max_length=300)
    source: ClipsSource = "auto"
    #: Whose layer, for ``person``.
    person_id: uuid.UUID | None = None
    #: The samples to take clips from; every sample when left out.
    sample_ids: list[uuid.UUID] | None = Field(None, max_length=20_000)


class CreatedClipsSample(EventVideoClips):
    sample_id: uuid.UUID


class EventClipsCreated(BaseModel):
    samples: list[CreatedClipsSample]
    #: Videos with more clips than one sample takes.
    left_out: list[EventVideoClips]


class JoinedClipsCreated(BaseModel):
    """A new dataset whose video is an event's clips joined (clip_join)."""

    dataset_id: uuid.UUID
    name: str
    videos: int
    clips: int
    #: Frames of the video made, at its rate.
    frames: int
    fps: float
