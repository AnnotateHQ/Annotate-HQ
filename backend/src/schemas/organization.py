import uuid
from datetime import datetime
from typing import TYPE_CHECKING, Annotated

from pydantic import BaseModel, BeforeValidator, EmailStr, Field

from src.models.organization import MemberRole
from src.schemas.common import (
    Description,
    NameStr,
    OptionalPassword,
    Password,
    RejectNulls,
    clean_name,
)

if TYPE_CHECKING:
    from src.models.organization import Organization, OrganizationMember


class OrganizationCreateRequest(BaseModel):
    name: NameStr = Field(min_length=1, max_length=200)
    slug: str = Field(min_length=1, max_length=200, pattern=r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
    # Caps match the column widths, so oversized input fails as a 422 naming
    # the field rather than a database error surfacing as a 500.
    description: Description | None = None


class OrganizationUpdateRequest(RejectNulls):
    _required_fields = ("name",)

    name: (
        Annotated[str, Field(min_length=1, max_length=200), BeforeValidator(clean_name)] | None
    ) = None
    description: Description | None = None


class OrganizationMemberResponse(BaseModel):
    id: uuid.UUID
    user_id: uuid.UUID
    role: MemberRole
    full_name: str | None = None
    email: str | None = None

    model_config = {"from_attributes": True}

    @classmethod
    def from_member(
        cls, m: "OrganizationMember", *, include_email: bool = True
    ) -> "OrganizationMemberResponse":
        """Serialize a membership row (with its eager-loaded user).

        ``include_email`` gates member PII: viewers without member-management
        rights get names but not addresses.
        """
        return cls(
            id=m.id,
            user_id=m.user_id,
            role=m.role,
            full_name=m.user.full_name if m.user else None,
            email=m.user.email if (m.user and include_email) else None,
        )


_ROLE_ORDER = {role: i for i, role in enumerate(MemberRole)}


def _member_order(m: "OrganizationMember") -> tuple:
    """Owner, admins, managers, annotators; each by name, then email."""
    name = (m.user.full_name or "") if m.user else ""
    email = (m.user.email or "") if m.user else ""
    return (_ROLE_ORDER.get(m.role, len(_ROLE_ORDER)), name.casefold(), email.casefold())


class OrganizationResponse(BaseModel):
    id: uuid.UUID
    name: str
    slug: str
    description: str | None
    logo_url: str | None
    created_at: datetime

    model_config = {"from_attributes": True}


class OrganizationWithRoleResponse(OrganizationResponse):
    my_role: MemberRole
    # How many of its workspaces are of each kind ("video", "ct"): the page
    # after sign-in offers the kinds a person has, and lists organizations
    # under the kind chosen.
    workspace_kinds: dict[str, int] = {}


class OrganizationDetailResponse(OrganizationResponse):
    members: list[OrganizationMemberResponse] = []
    # None for a superuser reading an organization they are not a member of.
    my_role: MemberRole | None

    @classmethod
    def from_org(
        cls,
        org: "Organization",
        my_role: MemberRole | None,
        *,
        include_emails: bool = True,
    ) -> "OrganizationDetailResponse":
        """Detail response with the org's members serialized inline
        (``org.members`` and each member's user must be eager-loaded)."""
        return cls(
            id=org.id,
            name=org.name,
            slug=org.slug,
            description=org.description,
            logo_url=org.logo_url,
            created_at=org.created_at,
            # Sorted by role, then by name, so that a long member list is
            # easy to follow.
            members=[
                OrganizationMemberResponse.from_member(m, include_email=include_emails)
                for m in sorted(org.members, key=_member_order)
            ],
            my_role=my_role,
        )


class AddMemberRequest(BaseModel):
    email: EmailStr
    role: MemberRole = MemberRole.annotator
    # The caller's own password, required when the role manages the
    # organization (manager or admin): see organizations.add_member.
    password: OptionalPassword = None


class UpdateMemberRoleRequest(BaseModel):
    role: MemberRole
    # Required for a promotion to a role that manages (see update_member_role).
    password: OptionalPassword = None


class DeleteOrganizationRequest(BaseModel):
    # The owner's own password. Deleting the organization destroys every
    # workspace, video and annotation beneath it, which is more than a
    # transfer does, and a transfer already asks for this.
    password: Password


class TransferOwnershipRequest(BaseModel):
    new_owner_member_id: uuid.UUID
    # The owner's own password: handing over the organization is the one
    # action its owner cannot undo, so it requires re-authentication.
    password: Password


class TransferOwnershipResponse(BaseModel):
    detail: str
    #: The membership that now owns the organization.
    new_owner_member_id: uuid.UUID
