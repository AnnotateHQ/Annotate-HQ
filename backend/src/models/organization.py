import enum
import uuid

from sqlalchemy import Enum as SAEnum
from sqlalchemy import ForeignKey, String, UniqueConstraint
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column, relationship

from src.models import Base, IdMixin, TimestampMixin


class MemberRole(str, enum.Enum):
    owner = "owner"
    admin = "admin"
    manager = "manager"
    annotator = "annotator"


#: Roles that may manage the work: create and delete datasets and samples, edit
#: labels, assign people, fine-tune. Annotator is the only role outside this
#: set. It is defined beside the enum so that adding a role changes one place.
MANAGE_ROLES = frozenset({MemberRole.owner, MemberRole.admin, MemberRole.manager})


class Organization(Base, IdMixin, TimestampMixin):
    __tablename__ = "organizations"

    name: Mapped[str] = mapped_column(String(200), nullable=False)
    slug: Mapped[str] = mapped_column(String(200), unique=True, index=True, nullable=False)
    description: Mapped[str | None] = mapped_column(String(2000))
    logo_url: Mapped[str | None] = mapped_column(String(500))

    # passive_deletes: these children have ON DELETE CASCADE, so Postgres
    # deletes them with the organization. Without it the ORM would first set
    # the children's organization_id to NULL, which violates NOT NULL and makes
    # deleting any organization with members fail.
    members = relationship(
        "OrganizationMember",
        back_populates="organization",
        lazy="select",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )
    workspaces = relationship(
        "Workspace",
        back_populates="organization",
        lazy="select",
        cascade="all, delete-orphan",
        passive_deletes=True,
    )


class OrganizationMember(Base, IdMixin, TimestampMixin):
    __tablename__ = "organization_members"
    __table_args__ = (UniqueConstraint("organization_id", "user_id", name="uq_org_user"),)

    organization_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("organizations.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    user_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    role: Mapped[MemberRole] = mapped_column(
        SAEnum(MemberRole, name="member_role"), default=MemberRole.annotator, nullable=False
    )

    organization = relationship("Organization", back_populates="members")
    user = relationship("User", back_populates="memberships")
