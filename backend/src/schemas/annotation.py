import json
import uuid
from datetime import datetime

from pydantic import AwareDatetime, BaseModel, Field, field_validator, model_validator

from src.models.annotation import AnnotationSource, AnnotationType
from src.schemas.common import MAX_INT32, CleanStr, Coordinate, RejectNulls

# Vertex budget per annotation. The UI produces at most a few hundred vertices
# and SAM2 masks are subsampled far below this; the cap only exists so a
# malicious client cannot exhaust memory or storage.
MAX_GEOMETRY_POINTS = 6000
#: What can be written on a frame: a paragraph, not a document.
MAX_TEXT_LENGTH = 4000
#: The most ids one save may list as known: the most rows a person may have
#: on a sample (annotation_service.MAX_OWN_PER_SAMPLE), so one save can
#: delete them all.
MAX_KNOWN_IDS = 200_000

_MAX_ATTRIBUTES_KEYS = 100
# The editor stores a handful of short flags here. Geometry is capped by point
# count, and this field needs a size cap of its own, or a client could store
# megabytes per annotation.
_MAX_ATTRIBUTES_BYTES = 16_384


def _validate_attributes(value):
    if value is None:
        return value
    if not isinstance(value, dict):
        raise ValueError("attributes must be an object")
    if len(value) > _MAX_ATTRIBUTES_KEYS:
        raise ValueError(f"attributes has too many keys (max {_MAX_ATTRIBUTES_KEYS})")
    try:
        # NaN and Infinity are refused: JSONB cannot store them.
        size = len(json.dumps(value, default=str, allow_nan=False))
    except ValueError:
        raise ValueError("attributes cannot contain NaN or Infinity") from None
    if size > _MAX_ATTRIBUTES_BYTES:
        raise ValueError(f"attributes is too large (max {_MAX_ATTRIBUTES_BYTES} bytes)")
    return value


class GeometryPayload(BaseModel):
    """The one geometry shape the platform stores: an ordered [x, y] point list.

    Empty for frame-level tags, one entry for point annotations, four corners
    for bounding boxes, up to MAX_GEOMETRY_POINTS vertices for polygons. Typing
    this (rather than accepting a raw dict) is the whole defence: no arbitrary
    keys reach the database, coordinates must be finite numbers, and the size
    cap is a declarative constraint instead of a hand-rolled structure walker.
    """

    points: list[tuple[Coordinate, Coordinate]] = Field(max_length=MAX_GEOMETRY_POINTS)
    #: The frame span of an event tag stored as ONE row (set by the editor's
    #: "Frame Range" fields). They must be declared here: an undeclared field
    #: is dropped on save, and a tag covering thousands of frames would come
    #: back covering one.
    frame_start: int | None = Field(None, ge=0, le=MAX_INT32)
    frame_end: int | None = Field(None, ge=0, le=MAX_INT32)
    #: The text written on a text annotation (None when the label is enough),
    #: or on a shape, such as "left hand".
    text: CleanStr | None = Field(None, max_length=MAX_TEXT_LENGTH)

    @model_validator(mode="after")
    def _span_in_order(self) -> "GeometryPayload":
        # A span typed end-first is still the same span. Put it in order here
        # rather than refuse it: a refusal would fail the person's whole save
        # over one field, and the editor builds its own ranges the same way.
        if (
            self.frame_start is not None
            and self.frame_end is not None
            and self.frame_start > self.frame_end
        ):
            self.frame_start, self.frame_end = self.frame_end, self.frame_start
        # Text that is empty after cleaning is stored as None, not as "".
        self.text = self.text or None
        return self

    def stored(self) -> dict:
        """Return the JSON stored in the column. A shape with no span is stored
        as ``{"points": [...]}`` alone, since unset fields are left out."""
        return self.model_dump(mode="json", exclude_none=True)


class AnnotationCreate(BaseModel):
    #: On a save: the id of the caller's existing annotation this entry is. The
    #: row is then updated in place and keeps its identity, which is what the
    #: reviewer's verdicts and corrections are attached to. Any other id makes a
    #: new row: under this id when no annotation anywhere has it (the editor's
    #: own fresh ids, so a repeated save is harmless), otherwise under a new
    #: one. A client can never reach someone else's row through it.
    id: uuid.UUID | None = None
    sample_id: uuid.UUID
    label_id: uuid.UUID
    frame_number: int = Field(ge=0, le=MAX_INT32)
    annotation_type: AnnotationType
    geometry: GeometryPayload
    track_id: uuid.UUID | None = None
    confidence: float | None = Field(None, ge=0.0, le=1.0)
    source: AnnotationSource = AnnotationSource.manual
    attributes: dict | None = None
    group_id: int | None = Field(None, ge=0, le=MAX_INT32)
    instance_id: int | None = Field(None, ge=0, le=MAX_INT32)
    #: Set on a reviewer's own annotation to mark it as their correction of the
    #: given original. Accepted on create and in a save, so a correction drawn
    #: in the editor keeps its link.
    adjudicates_id: uuid.UUID | None = None
    #: Part of the sample's final set (a reviewer's or a manager's only). On a
    #: save, a row keeps its current value when the entry does not set it.
    is_final: bool = False
    #: On a save: the ``updated_at`` of the row as the editor last saw it. When
    #: the row has changed since (saved from another tab or device), the save
    #: is refused unless forced, rather than putting the older version back.
    base_updated_at: AwareDatetime | None = None

    _v_attrs = field_validator("attributes")(_validate_attributes)

    @model_validator(mode="after")
    def _no_text_on_events(self) -> "AnnotationCreate":
        if self.geometry.text and self.annotation_type == AnnotationType.tag:
            raise ValueError("An event has no text")
        return self

    @model_validator(mode="after")
    def _span_on_its_first_frame(self) -> "AnnotationCreate":
        # A row with a span is stored on the span's first frame: the exports
        # place it on the picture of that frame and the editor's previous and
        # next event keys go there, so a start moved without the frame number
        # would leave the event on its old frame.
        if self.geometry.frame_start is not None:
            self.frame_number = self.geometry.frame_start
        return self


class AnnotationSaveRequest(BaseModel):
    """A save from the editor: the caller's annotations, plus the ids of the
    annotations the editor knew to be on the server.

    Only an annotation in ``known_ids`` and missing from ``annotations`` is
    deleted, so a second tab or device saving after the first has added work
    cannot delete that work, which it never saw.

    With ``changes_only``, ``annotations`` contains only what was added or
    changed, and every row not named stays as it is. The editor saves this
    way rather than sending a person's whole layer (see save_all_annotations).
    """

    annotations: list[AnnotationCreate]
    known_ids: list[uuid.UUID] = Field(default_factory=list, max_length=MAX_KNOWN_IDS)
    #: The version last seen (``updated_at``) of known ids this save may
    #: delete: a row changed elsewhere since is not deleted unless forced.
    known_versions: dict[uuid.UUID, AwareDatetime] = Field(
        default_factory=dict, max_length=MAX_KNOWN_IDS
    )
    #: Save even over newer changes (the person chose to, after a 409).
    force: bool = False
    #: Only what changed is sent; nothing else is read or touched.
    changes_only: bool = False


class AnnotationUpdate(RejectNulls):
    _required_fields = ("label_id", "frame_number", "annotation_type", "geometry", "source")

    label_id: uuid.UUID | None = None
    frame_number: int | None = Field(None, ge=0, le=MAX_INT32)
    annotation_type: AnnotationType | None = None
    geometry: GeometryPayload | None = None
    track_id: uuid.UUID | None = None
    confidence: float | None = Field(None, ge=0.0, le=1.0)
    source: AnnotationSource | None = None
    attributes: dict | None = None
    group_id: int | None = Field(None, ge=0, le=MAX_INT32)
    instance_id: int | None = Field(None, ge=0, le=MAX_INT32)

    _v_attrs = field_validator("attributes")(_validate_attributes)

    @model_validator(mode="after")
    def _span_on_its_first_frame(self) -> "AnnotationUpdate":
        # On the span's first frame, as on a save (AnnotationCreate).
        if self.geometry is not None and self.geometry.frame_start is not None:
            self.frame_number = self.geometry.frame_start
        return self


class AnnotationResponse(BaseModel):
    id: uuid.UUID
    sample_id: uuid.UUID
    label_id: uuid.UUID
    created_by_id: uuid.UUID | None = None
    frame_number: int
    annotation_type: str
    geometry: dict
    track_id: uuid.UUID | None = None
    confidence: float | None = None
    source: str
    attributes: dict | None = None
    group_id: int | None = None
    instance_id: int | None = None
    adjudicates_id: uuid.UUID | None = None
    is_final: bool = False
    created_at: datetime
    updated_at: datetime

    model_config = {"from_attributes": True}
