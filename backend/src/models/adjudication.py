import enum
import uuid

from sqlalchemy import Enum as SAEnum
from sqlalchemy import ForeignKey, Text, UniqueConstraint
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column, relationship

from src.models import Base, IdMixin, TimestampMixin


class AdjudicationVerdict(str, enum.Enum):
    """What a reviewer decided about one annotator's annotation."""

    accepted = "accepted"
    corrected = "corrected"
    rejected = "rejected"


class Adjudication(Base, IdMixin, TimestampMixin):
    """A reviewer's recorded decision about someone else's annotation.

    Adjudication never changes the annotator's annotation: it stays exactly as
    they drew it, so inter-rater agreement compares what the annotators produced
    and the audit trail still shows who produced it.

    Only decisions that have no other representation are stored here. Leaving an
    annotation alone accepts it. A correction is the reviewer's own annotation
    with ``Annotation.adjudicates_id`` pointing back to the original, so a
    correction exists exactly when such an annotation does and the two cannot
    disagree. In practice that leaves rejection.

    Keeping the correction link on the annotation means the current
    correction is whichever annotation points back at the original, also when
    its author deletes it and draws another.
    """

    __tablename__ = "adjudications"
    __table_args__ = (
        # One standing decision per reviewer per annotation. Re-deciding updates
        # the existing row rather than stacking contradictory verdicts.
        UniqueConstraint(
            "annotation_id", "reviewer_id", name="uq_adjudication_annotation_reviewer"
        ),
    )

    annotation_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("annotations.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    reviewer_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), index=True
    )
    verdict: Mapped[AdjudicationVerdict] = mapped_column(
        SAEnum(AdjudicationVerdict, name="adjudication_verdict"), nullable=False
    )
    note: Mapped[str | None] = mapped_column(Text)

    annotation = relationship("Annotation", foreign_keys=[annotation_id])
    reviewer = relationship("User", foreign_keys=[reviewer_id])
