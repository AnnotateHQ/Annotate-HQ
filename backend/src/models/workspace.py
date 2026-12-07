import uuid

from sqlalchemy import Enum as SAEnum
from sqlalchemy import ForeignKey, String, UniqueConstraint
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column, relationship

from src.models import Base, IdMixin, TimestampMixin
from src.models.dataset import MediaKind


class Workspace(Base, IdMixin, TimestampMixin):
    __tablename__ = "workspaces"
    __table_args__ = (UniqueConstraint("organization_id", "slug", name="uq_org_workspace_slug"),)

    organization_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False
    )
    name: Mapped[str] = mapped_column(String(200), nullable=False)
    slug: Mapped[str] = mapped_column(String(200), index=True, nullable=False)
    description: Mapped[str | None] = mapped_column(String(2000))
    color: Mapped[str | None] = mapped_column(String(7))  # hex color
    # Base SAM2 checkpoint used for this workspace's AI segmentation/propagation
    # when a label has no fine-tuned model: "large" (most accurate) or "small"
    # (faster, friendlier on CPU-only deployments). A new workspace gets
    # "small" where the AI service has no GPU (routes/workspaces.py).
    default_base_model: Mapped[str] = mapped_column(
        String(10), nullable=False, default="large", server_default="large"
    )
    # How a sample's final set is built at review (consensus.py): the
    # annotators' shapes and events combined, keeping what more than half of
    # them covered ("majority"), all of them ("intersection") or any of them
    # ("union"). A sample can override it (Sample.overlap_rule).
    overlap_rule: Mapped[str] = mapped_column(
        String(20), nullable=False, default="majority", server_default="majority"
    )

    # What the workspace is for: video or CT scans. Its datasets take
    # only that kind of file, and the interface shows that kind's tools,
    # wording and models. Set at creation; it can change only while the
    # workspace is empty.
    kind: Mapped[MediaKind] = mapped_column(
        SAEnum(MediaKind, name="media_kind", native_enum=False, length=16),
        default=MediaKind.video,
        server_default="video",
        nullable=False,
    )

    # The last COCO category number given to one of its labels
    # (Label.category_id). It only increases, so a deleted label's number is
    # never given to another label.
    last_category_id: Mapped[int] = mapped_column(default=0, server_default="0")

    organization = relationship("Organization", back_populates="workspaces")
    # lazy="raise": labels and datasets are never loaded with the workspace,
    # which is read on almost every request; code queries them directly where
    # it needs them. The database deletes them with the workspace (ON DELETE
    # CASCADE).
    labels = relationship("Label", back_populates="workspace", lazy="raise", passive_deletes=True)
    datasets = relationship(
        "Dataset", back_populates="workspace", lazy="raise", passive_deletes=True
    )
