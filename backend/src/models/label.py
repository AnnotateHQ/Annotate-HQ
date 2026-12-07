import enum
import uuid

from sqlalchemy import Boolean, ForeignKey, Index, Integer, String, UniqueConstraint, false, text
from sqlalchemy import Enum as SAEnum
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column, relationship

from src.models import Base, IdMixin, TimestampMixin


class LabelType(str, enum.Enum):
    shape = "shape"
    event = "event"
    text = "text"


class Label(Base, IdMixin, TimestampMixin):
    __tablename__ = "labels"
    __table_args__ = (
        Index(
            "uq_labels_free_text_per_workspace",
            "workspace_id",
            unique=True,
            postgresql_where=text("free_text"),
        ),
        UniqueConstraint("workspace_id", "category_id", name="uq_labels_workspace_category_id"),
    )

    workspace_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("workspaces.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    name: Mapped[str] = mapped_column(String(100), nullable=False)
    color: Mapped[str] = mapped_column(String(7), nullable=False)  # hex
    label_type: Mapped[LabelType] = mapped_column(
        SAEnum(LabelType, name="label_type"), default=LabelType.shape, nullable=False
    )
    description: Mapped[str | None] = mapped_column(String(500))
    sort_order: Mapped[int] = mapped_column(default=0)
    #: The workspace's free-text label, for writing any text on a frame. Each
    #: workspace has exactly one, found by this flag rather than by its name,
    #: which can change.
    free_text: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())
    #: The label's number in COCO files (their category_id). Unique within its
    #: workspace and never reused for another label, so a label has the same
    #: number in every export (see Workspace.last_category_id).
    category_id: Mapped[int] = mapped_column(Integer, nullable=False)

    workspace = relationship("Workspace", back_populates="labels")
    annotations = relationship("Annotation", back_populates="label")
