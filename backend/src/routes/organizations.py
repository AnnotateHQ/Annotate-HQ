import asyncio
import uuid
from typing import Annotated

from fastapi import APIRouter, Body, Depends, HTTPException, status
from sqlalchemy.ext.asyncio import AsyncSession

from src import error_codes
from src.audit import audit
from src.db.session import get_db
from src.dependencies import confirm_deletion, get_current_user
from src.models.organization import (
    MANAGE_ROLES,
    MemberRole,
    Organization,
    OrganizationMember,
)
from src.models.user import User
from src.schemas.organization import (
    AddMemberRequest,
    DeleteOrganizationRequest,
    OrganizationCreateRequest,
    OrganizationDetailResponse,
    OrganizationMemberResponse,
    OrganizationResponse,
    OrganizationUpdateRequest,
    OrganizationWithRoleResponse,
    TransferOwnershipRequest,
    TransferOwnershipResponse,
    UpdateMemberRoleRequest,
)
from src.services import dataset_service as ds_svc
from src.services import organization_service as org_svc
from src.services import owed_purges, training_export_service
from src.services import workspace_service as ws_svc
from src.services.errors import Refusal
from src.services.reauth import confirm_password

router = APIRouter(prefix="/organizations", tags=["organizations"])


async def _org_and_role(
    db: AsyncSession,
    org_slug: str,
    user: User,
    *,
    allowed: tuple[MemberRole, ...],
    forbidden_detail: str = "Insufficient permissions",
    forbidden_code: str = error_codes.INSUFFICIENT_ROLE,
) -> tuple[Organization, MemberRole]:
    """Resolve an org by slug and require the caller to have one of the
    ``allowed`` roles in it.

    Raises 404 for a missing org, and 403 (with ``forbidden_detail`` and
    ``forbidden_code``) for a missing or insufficient membership. Every org
    route starts with this."""
    org = await org_svc.get_organization_by_slug(db, org_slug)
    if org is None:
        raise Refusal(404, "Organization not found", error_codes.ORGANIZATION_NOT_FOUND)
    role = await org_svc.get_member_role(db, org.id, user.id)
    if role is None or role not in allowed:
        raise Refusal(403, forbidden_detail, forbidden_code)
    return org, role


async def _confirm_grant(
    user: User, password: str | None, new_role: MemberRole, old_role: MemberRole | None = None
) -> None:
    """Refuse a grant of management without the caller's own password."""
    if org_svc.grants_management(new_role, old_role) and not await confirm_password(user, password):
        # The page asks for the password when the reply says it is required
        # (its code); a wrong password gets its own message. No old role means a
        # new member (add_member).
        if not password:
            raise Refusal(
                status.HTTP_403_FORBIDDEN,
                f"Giving someone the {new_role.value} role requires your password. "
                "Confirmation refused.",
                error_codes.PASSWORD_REQUIRED,
            )
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=(
                "Incorrect password. The member was not added."
                if old_role is None
                else "Incorrect password. The role was not changed."
            ),
        )


@router.get("", response_model=list[OrganizationWithRoleResponse])
async def list_organizations(
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    rows = await org_svc.list_user_organizations(db, current_user.id)
    kinds = await ws_svc.kind_counts(db, [org.id for org, _ in rows])
    return [
        OrganizationWithRoleResponse(
            id=org.id,
            name=org.name,
            slug=org.slug,
            description=org.description,
            logo_url=org.logo_url,
            created_at=org.created_at,
            my_role=role,
            workspace_kinds=kinds.get(org.id, {}),
        )
        for org, role in rows
    ]


@router.post("", response_model=OrganizationResponse, status_code=status.HTTP_201_CREATED)
async def create_organization(
    body: OrganizationCreateRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    try:
        org = await org_svc.create_organization(
            db, current_user.id, body.name, body.slug, body.description
        )
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    return org


@router.get("/{org_slug}", response_model=OrganizationDetailResponse)
async def get_organization(
    org_slug: str,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    org = await org_svc.get_organization_by_slug(db, org_slug)
    if org is None:
        raise Refusal(404, "Organization not found", error_codes.ORGANIZATION_NOT_FOUND)
    role = await org_svc.get_member_role(db, org.id, current_user.id)
    # A superuser can read every organization, as the workspace, dataset and
    # sample routes also allow (04-auth-and-authorization.md, level 2).
    # Otherwise the organization, dataset, settings and statistics pages would
    # tell a superuser who can open any of its samples that the organization
    # does not exist. my_role stays None because they have no role in it, and
    # changing it still goes through the admin routes.
    if role is None and not current_user.is_superuser:
        raise Refusal(403, "Not a member of this organization", error_codes.NOT_MEMBER)

    # Member emails are for the people who manage the roster; annotators and
    # reviewers see display names only.
    sees_emails = current_user.is_superuser or role in MANAGE_ROLES
    return OrganizationDetailResponse.from_org(org, role, include_emails=sees_emails)


@router.patch("/{org_slug}", response_model=OrganizationResponse)
async def update_organization(
    org_slug: str,
    body: OrganizationUpdateRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    org, _ = await _org_and_role(
        db, org_slug, current_user, allowed=(MemberRole.owner, MemberRole.admin)
    )
    updated = await org_svc.update_organization(db, org, **body.model_dump(exclude_unset=True))
    return updated


@router.delete("/{org_slug}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_organization(
    org_slug: str,
    body: Annotated[DeleteOrganizationRequest | None, Body()] = None,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Permanently delete an organization and all its workspaces, datasets, and
    memberships. Owner-only, and re-authenticated with the owner's password.

    The password protects against a borrowed session: without it, anyone at
    an owner's unattended browser, or with their fifteen-minute access token,
    could erase the organization with one request. The "type the name" prompt
    exists only in the interface and is not checked here.
    """
    org, _ = await _org_and_role(
        db,
        org_slug,
        current_user,
        allowed=(MemberRole.owner,),
        forbidden_detail="Only the owner can delete the organization",
        forbidden_code=error_codes.OWNER_ONLY,
    )
    await confirm_deletion(current_user, body.password if body else None)
    # Capture dataset, workspace and export ids before the cascade removes
    # them, to purge video files, fine-tuned models and export files after the
    # commit.
    dataset_ids = await ds_svc.dataset_ids_for_org(db, org.id)
    workspace_ids = await ws_svc.workspace_ids_for_org(db, org.id)
    export_ids = await training_export_service.export_ids_for_org(db, org.id)
    await db.delete(org)
    await owed_purges.record(db, workspace_ids)
    await db.commit()
    audit("delete_organization", organization=org.id)
    await asyncio.to_thread(ds_svc.purge_files_for_datasets, dataset_ids)
    await training_export_service.remove_files(export_ids)
    # Last: it waits on the AI service.
    await owed_purges.purge(workspace_ids)


@router.post("/{org_slug}/transfer-ownership", response_model=TransferOwnershipResponse)
async def transfer_ownership(
    org_slug: str,
    body: TransferOwnershipRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Hand the organization to another member (they become owner, the caller
    becomes admin). Owner-only, re-authenticated with the caller's password."""
    org, _ = await _org_and_role(
        db,
        org_slug,
        current_user,
        allowed=(MemberRole.owner,),
        forbidden_detail="Only the owner can transfer ownership",
        forbidden_code=error_codes.OWNER_ONLY,
    )
    if not await confirm_password(current_user, body.password):
        raise HTTPException(status_code=403, detail="Incorrect password, transfer refused")
    try:
        new_owner = await org_svc.transfer_ownership(
            db, org.id, current_user.id, body.new_owner_member_id
        )
        await db.commit()
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    audit("transfer_ownership", organization=org.id, member=new_owner.id)
    return {"detail": "Ownership transferred", "new_owner_member_id": str(new_owner.id)}


@router.post("/{org_slug}/members", status_code=status.HTTP_201_CREATED)
async def add_member(
    org_slug: str,
    body: AddMemberRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    org, role = await _org_and_role(
        db,
        org_slug,
        current_user,
        allowed=tuple(MANAGE_ROLES),
    )
    try:
        member = await org_svc.add_member(db, org.id, body.email, body.role, caller_role=role)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    # Giving someone a management role requires the caller's password, as the
    # other access-granting actions do: otherwise someone with a borrowed
    # session could add an account of their own as admin and keep access after
    # the session ends. Adding annotators, the everyday case, does not ask. The
    # password is checked after the grant itself is known to be allowed, so a
    # refused grant reports its real reason; a wrong password rolls the new
    # membership back (get_db).
    await _confirm_grant(current_user, body.password, body.role)
    # Committed first, so the audit line records only what was saved.
    await db.commit()
    audit("add_member", organization=org.id, target=member.user_id, role=member.role.value)
    return {"detail": "Member added"}


@router.delete("/{org_slug}/members/{member_id}", status_code=status.HTTP_204_NO_CONTENT)
async def remove_member(
    org_slug: str,
    member_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    org, role = await _org_and_role(
        db, org_slug, current_user, allowed=(MemberRole.owner, MemberRole.admin)
    )
    try:
        await org_svc.remove_member(
            db, org.id, member_id, caller_role=role, caller_user_id=current_user.id
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    await db.commit()
    audit("remove_member", organization=org.id, member=member_id)


@router.patch("/{org_slug}/members/{member_id}", response_model=OrganizationMemberResponse)
async def update_member_role(
    org_slug: str,
    member_id: uuid.UUID,
    body: UpdateMemberRoleRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    org, role = await _org_and_role(
        db, org_slug, current_user, allowed=(MemberRole.owner, MemberRole.admin)
    )
    # A promotion into management requires the password (see add_member); a
    # demotion, which takes access away, does not. The member's role before
    # the change decides which this is.
    current = await db.get(OrganizationMember, member_id)
    old_role = current.role if current is not None else None
    try:
        member = await org_svc.update_member_role(
            db, org.id, member_id, body.role, caller_role=role
        )
        await _confirm_grant(current_user, body.password, body.role, old_role)
        await db.commit()
        audit("member_role", organization=org.id, member=member_id, role=member.role.value)
        return OrganizationMemberResponse.from_member(member)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
