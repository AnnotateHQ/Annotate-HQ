"""Request and response schemas for the platform administrators' routes (routes/admin.py)."""

import uuid

from pydantic import BaseModel, EmailStr, Field

from src.models.organization import MemberRole
from src.schemas.common import NameStr, NewPassword, OptionalPassword, Password
from src.schemas.organization import OrganizationDetailResponse
from src.schemas.user import UserResponse


class AdminCreateUserRequest(BaseModel):
    email: EmailStr
    full_name: NameStr = Field(min_length=1, max_length=200)
    password: NewPassword
    is_superuser: bool = False
    # The acting admin's own password, always required: a new account is a new
    # way in (whoever chose its password can sign in), so someone with a
    # borrowed session could otherwise create an account of their own and keep
    # access after the session ends.
    admin_password: OptionalPassword = None


class AdminUpdateUserRequest(BaseModel):
    full_name: NameStr | None = Field(None, min_length=1, max_length=200)
    email: EmailStr | None = None
    is_active: bool | None = None
    is_superuser: bool | None = None
    new_password: NewPassword | None = None
    # The acting admin's own password. Required for every change that affects
    # someone's access: a new password, a new email, deactivation, granting or
    # removing superuser (see update_user).
    admin_password: OptionalPassword = None


class AdminAddMemberRequest(BaseModel):
    user_id: uuid.UUID
    role: MemberRole = MemberRole.annotator
    # The acting admin's own password: adding someone to an organization gives
    # them access to its data.
    admin_password: OptionalPassword = None


class AdminUpdateMemberRoleRequest(BaseModel):
    role: MemberRole
    # The acting admin's own password (see AdminAddMemberRequest).
    admin_password: OptionalPassword = None


class AdminTransferOwnershipRequest(BaseModel):
    # The user (not the membership) who becomes owner; they must already be a
    # member.
    new_owner_id: uuid.UUID
    # The acting admin's own password (see AdminAddMemberRequest).
    admin_password: OptionalPassword = None


class AdminDeleteUserRequest(BaseModel):
    admin_password: Password


class AdminDeleteOrgRequest(BaseModel):
    admin_password: Password


class PaginatedUsers(BaseModel):
    items: list[UserResponse]
    total: int


class AdminOrganizationRow(OrganizationDetailResponse):
    # The role of the user named by member_id in this organization; None
    # when the list was not filtered by member_id.
    member_role: MemberRole | None = None


class PaginatedOrganizations(BaseModel):
    items: list[AdminOrganizationRow]
    total: int


class RoleUpdatedResponse(BaseModel):
    detail: str
    role: MemberRole
