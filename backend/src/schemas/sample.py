import uuid
from datetime import datetime
from typing import Annotated, Literal

from pydantic import AliasChoices, BaseModel, BeforeValidator, Field, model_validator

from src.models.sample import SampleStatus, SampleType
from src.schemas.common import (
    MAX_INT32,
    NameStr,
    OneLineStr,
    OverlapRule,
    Password,
    RejectNulls,
    clean_name,
)
from src.schemas.dataset import DatasetResponse


class SampleCreateRequest(BaseModel):
    name: NameStr = Field(min_length=1, max_length=300)
    sample_type: SampleType = SampleType.full_video
    start_frame: int = Field(0, ge=0, le=MAX_INT32)
    end_frame: int | None = Field(None, ge=0, le=MAX_INT32)
    # Optional frame sampling: when set, the sample is a keyframes sample.
    # "random"/"even" take a `sampling_percent`% subset of the frames; "fps"
    # samples at a real temporal rate (`sampling_fps` frames per second of
    # video, e.g. 2 fps of a 30 fps video keeps every ~15th frame).
    # start_frame/end_frame bound the pool when given.
    sampling_mode: Literal["random", "even", "fps"] | None = None
    sampling_percent: float | None = Field(None, gt=0, le=100)
    sampling_fps: float | None = Field(None, gt=0, le=240)
    # A sample made of clips: the first and last frame of each, both included,
    # and the event they were tagged with.
    clips: list[tuple[int, int]] | None = Field(None, min_length=1, max_length=10_000)
    event: OneLineStr | None = Field(None, max_length=300)
    #: For a sample of clips: the sample of the same video whose annotations
    #: inside the clips it starts with (annotation_copy).
    copy_from: uuid.UUID | None = None

    @model_validator(mode="after")
    def validate_frame_range(self):
        if self.end_frame is not None and self.end_frame < self.start_frame:
            raise ValueError("end_frame must be >= start_frame")
        if (self.sample_type == SampleType.clips) != (self.clips is not None):
            raise ValueError("A sample of clips, and only that, is given clips")
        if self.copy_from is not None and self.clips is None:
            raise ValueError("Only a sample of clips is given annotations to start with")
        if self.sample_type == SampleType.reduced_fps and self.sampling_mode != "fps":
            raise ValueError("A sample at a reduced frame rate is given sampling_fps")
        if self.sampling_mode == "fps":
            if self.sampling_fps is None:
                raise ValueError("sampling_fps is required when sampling_mode is 'fps'")
        elif self.sampling_mode is not None and self.sampling_percent is None:
            raise ValueError("sampling_percent is required when sampling_mode is set")
        return self


class SampleUpdateRequest(RejectNulls):
    _required_fields = ("name", "start_frame")

    name: (
        Annotated[str, Field(min_length=1, max_length=300), BeforeValidator(clean_name)] | None
    ) = None
    start_frame: int | None = Field(None, ge=0, le=MAX_INT32)
    end_frame: int | None = Field(None, ge=0, le=MAX_INT32)
    # This sample's own rule for building its final set; null follows the
    # workspace's.
    overlap_rule: OverlapRule | None = None

    @model_validator(mode="after")
    def validate_frame_range(self):
        if (
            self.end_frame is not None
            and self.start_frame is not None
            and self.end_frame < self.start_frame
        ):
            raise ValueError("end_frame must be >= start_frame")
        return self


class SampleRoster(BaseModel):
    """A sample's annotators and reviewers, as a page showed them."""

    annotator_ids: list[uuid.UUID] = Field(max_length=100)
    reviewer_ids: list[uuid.UUID] = Field(max_length=100)


class SampleAssignmentsRequest(BaseModel):
    """Set a sample's annotators, its reviewers, or both.

    A list left out (or null) leaves that role's people as they are.
    ``based_on`` is the roster the page showed when the change was made: when
    the stored one differs, the change is refused with a 409 rather than
    undoing a colleague's change (sample_service.set_sample_assignments)."""

    annotator_ids: list[uuid.UUID] | None = Field(None, max_length=100)
    reviewer_ids: list[uuid.UUID] | None = Field(None, max_length=100)
    based_on: SampleRoster | None = None

    @model_validator(mode="after")
    def validate_disjoint(self):
        if self.annotator_ids is None and self.reviewer_ids is None:
            raise ValueError("Send annotator_ids, reviewer_ids or both")
        overlap = set(self.annotator_ids or ()) & set(self.reviewer_ids or ())
        if overlap:
            raise ValueError("A user cannot be both annotator and reviewer on the same sample")
        return self


class SampleStatusRequest(BaseModel):
    status: SampleStatus


class SampleTimeRequest(BaseModel):
    time_spent_seconds: int = Field(ge=0, le=3600)  # max 1 hour per request
    last_frame: int | None = Field(None, ge=0, le=MAX_INT32)


class SampleAssignmentEntry(BaseModel):
    user_id: uuid.UUID
    role: str
    # An annotator's own "done" (see sample_service.update_sample_status).
    completed_at: datetime | None = None

    model_config = {"from_attributes": True}


class SentBack(BaseModel):
    """When and by whom a sample in progress was sent back for changes (its
    latest status change was In Review to In Progress). ``by_name`` is empty
    once that account is deleted."""

    at: datetime
    by_name: str | None = None


class SampleResponse(BaseModel):
    id: uuid.UUID
    dataset_id: uuid.UUID
    name: str
    sample_type: SampleType
    start_frame: int
    end_frame: int | None
    keyframes: dict | None
    status: SampleStatus
    assigned_to_id: uuid.UUID | None
    reviewer_id: uuid.UUID | None
    # Read through the model's viewer_* properties: for someone annotating the
    # sample blind these are their own time and position, not the totals that
    # would reveal how far a colleague has got (sample_metrics.apply_blind_view).
    time_spent_seconds: int = Field(
        validation_alias=AliasChoices("viewer_time_spent_seconds", "time_spent_seconds")
    )
    last_frame: int = Field(validation_alias=AliasChoices("viewer_last_frame", "last_frame"))
    overlap_rule: str | None = None
    annotation_counts: dict[str, int] = {}
    issue_count: int = 0
    # Set while the sample is in progress after being sent back for changes,
    # so its annotators are told (sample_metrics.attach_sent_back).
    sent_back: SentBack | None = None
    # Reads the model's lazy-safe ``assignment_list`` property; serialised
    # to clients as ``assignments``.
    assignments: list[SampleAssignmentEntry] = Field(
        default_factory=list,
        validation_alias=AliasChoices("assignment_list", "assignments"),
    )
    created_at: datetime

    model_config = {"from_attributes": True}


class SampleParticipant(BaseModel):
    user_id: uuid.UUID
    full_name: str
    role: str


class EnrichedSampleResponse(SampleResponse):
    """Sample with workspace/dataset/org context for assignment views."""

    dataset_name: str
    workspace_id: uuid.UUID | None = None
    workspace_name: str
    # "video" or "ct": My Assignments lists the kind chosen after sign-in.
    workspace_kind: str = "video"
    organization_id: uuid.UUID | None = None
    organization_slug: str
    # Everyone assigned to this sample (annotators and reviewers) with names,
    # plus the current user's roles on it: read-only context for "My Assignments".
    participants: list[SampleParticipant] = Field(default_factory=list)
    my_roles: list[str] = Field(default_factory=list)


class DeleteSampleRequest(BaseModel):
    # The caller's own password. Deleting a sample deletes its annotations,
    # verdicts, issues and logged time; without the password, a borrowed
    # manager session could empty a dataset sample by sample and so get around
    # the password the dataset delete asks for.
    password: Password


class StatusDurations(BaseModel):
    """How long a dataset's samples have spent in each status."""

    sample_count: int
    #: Average hours per sample, by status.
    avg_hours: dict[str, float]


class TimeLogRow(BaseModel):
    """One person's active time on one sample, the frame they were last on,
    and when they last worked on it."""

    sample_id: str
    user_id: str
    seconds: int
    last_frame: int = 0
    last_at: datetime | None = None


class WorkRow(BaseModel):
    """One person's annotations on one sample, and when they last added or
    changed one."""

    sample_id: str
    user_id: str
    annotations: int
    last_at: datetime | None = None


class SampleTimeLogRow(BaseModel):
    """One person's time on a sample, and where they are in it."""

    user_id: str
    full_name: str
    seconds: int
    last_frame: int


class SampleTimeResponse(BaseModel):
    my_seconds: int
    #: The total across everyone, or the caller's own while they annotate blind.
    total_seconds: int


class MyTimeResponse(BaseModel):
    seconds: int
    last_frame: int


class OrganizationStatisticsResponse(BaseModel):
    datasets: list[DatasetResponse]
    samples: list[SampleResponse]
    #: By dataset id: what /status-durations gives for that dataset.
    status_durations: dict[str, StatusDurations]
    time_logs: list[TimeLogRow]
    #: By sample id: when the sample last changed status (absent: never).
    status_since: dict[str, datetime] = {}
    work: list[WorkRow] = []


class FinalSetBuildRequest(BaseModel):
    #: True to build it again, replacing the current final set. A first build
    #: (False) is refused if someone else built it in the meantime.
    rebuild: bool = False


class AnnotatorName(BaseModel):
    """Someone who has annotated a sample, by name only."""

    id: str
    full_name: str | None


class AssignmentRow(BaseModel):
    """One assignment of a sample, with the assignee's name."""

    id: str
    sample_id: str
    user_id: str
    user_name: str | None
    role: str
    created_at: str
