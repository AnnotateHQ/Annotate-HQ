import enum
import uuid

from sqlalchemy import Boolean, Float, ForeignKey, Integer, false
from sqlalchemy import Enum as SAEnum
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column, relationship

from src.models import Base, IdMixin, TimestampMixin


class AnnotationType(str, enum.Enum):
    polygon = "polygon"
    bounding_box = "bounding_box"
    point = "point"
    polyline = "polyline"
    mask = "mask"
    tag = "tag"
    text = "text"


class AnnotationSource(str, enum.Enum):
    manual = "manual"
    sam2 = "sam2"
    propagated = "propagated"
    #: A box an object detector found (detection runs).
    detected = "detected"
    #: An outline TotalSegmentator found on a CT scan (segment runs).
    segmented = "segmented"


class Annotation(Base, IdMixin, TimestampMixin):
    __tablename__ = "annotations"

    sample_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("samples.id", ondelete="CASCADE"), nullable=False, index=True
    )
    # CASCADE, not RESTRICT: deleting a workspace deletes both its labels and
    # its datasets, so the annotations that point at those labels must go too.
    # With RESTRICT the whole workspace delete would fail. Deleting a single
    # label that is still in use is refused earlier, with a 409, by
    # label_service.delete_label, so this cascade never removes annotations
    # when one label is deleted.
    label_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("labels.id", ondelete="CASCADE"), nullable=False, index=True
    )
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), index=True
    )
    frame_number: Mapped[int] = mapped_column(Integer, nullable=False, index=True)
    annotation_type: Mapped[AnnotationType] = mapped_column(
        SAEnum(AnnotationType, name="annotation_type"), nullable=False
    )
    geometry: Mapped[dict] = mapped_column(JSONB, nullable=False)
    track_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True))
    frame_start: Mapped[int | None] = mapped_column(Integer)
    frame_end: Mapped[int | None] = mapped_column(Integer)
    confidence: Mapped[float | None] = mapped_column(Float)
    source: Mapped[AnnotationSource] = mapped_column(
        SAEnum(AnnotationSource, name="annotation_source"),
        default=AnnotationSource.manual,
        nullable=False,
    )
    attributes: Mapped[dict | None] = mapped_column(JSONB, default=dict)
    group_id: Mapped[int | None] = mapped_column(Integer)
    instance_id: Mapped[int | None] = mapped_column(Integer)
    # Set on a reviewer's annotation to mark it as their corrected version of
    # an annotator's annotation. The original is never changed. SET NULL, not
    # CASCADE: if the original is removed, the correction is still real work
    # and stays as a plain annotation.
    adjudicates_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("annotations.id", ondelete="SET NULL"), index=True
    )
    # Part of the sample's final set: the result review settles on, built from
    # the annotators' work (final_set_service) and edited by the reviewer who
    # owns it (Sample.final_holder_id). Never shown to annotators and never
    # counted in agreement.
    is_final: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=false()
    )

    sample = relationship("Sample", back_populates="annotations")
    label = relationship("Label", back_populates="annotations")
    created_by = relationship("User", foreign_keys=[created_by_id])
