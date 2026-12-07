"""Admin-only routes. Every endpoint requires a superuser."""

import asyncio
import uuid
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Body, Depends, HTTPException, Query, status
from sqlalchemy import func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from src import error_codes
from src.audit import audit
from src.db.session import get_db
from src.dependencies import confirm_deletion, get_current_superuser
from src.models.organization import MemberRole, Organization, OrganizationMember
from src.models.user import User
from src.models.workspace import Workspace
from src.schemas.admin import (
    AdminAddMemberRequest,
    AdminCreateUserRequest,
    AdminDeleteOrgRequest,
    AdminDeleteUserRequest,
    AdminOrganizationRow,
    AdminTransferOwnershipRequest,
    AdminUpdateMemberRoleRequest,
    AdminUpdateUserRequest,
    PaginatedOrganizations,
    PaginatedUsers,
    RoleUpdatedResponse,
)
from src.schemas.common import MAX_INT32, DetailResponse
from src.schemas.organization import OrganizationDetailResponse, TransferOwnershipResponse
from src.schemas.user import UserResponse
from src.services import dataset_service as ds_svc
from src.services import organization_service as org_svc
from src.services import owed_purges, sam2_gateway, user_service
from src.services import workspace_service as ws_svc
from src.services.auth_service import (
    EmailTaken,
    WeakPassword,
    hash_password_async,
    register_user,
    validate_password_strength,
)
from src.services.errors import Refusal
from src.services.reauth import confirm_password

router = APIRouter(prefix="/admin", tags=["admin"])


async def _require_reauth(current_admin: User, admin_password: str | None, action: str) -> None:
    if not await confirm_password(current_admin, admin_password):
        # A wrong password and a missing one get different messages, so the
        # admin knows which mistake they made.
        if not admin_password:
            raise Refusal(
                403,
                f"{action} requires your password. Confirmation refused.",
                error_codes.PASSWORD_REQUIRED,
            )
        raise HTTPException(status_code=403, detail=f"Incorrect password. {action} was refused.")


# ── Users ────────────────────────────────────────────────────────────────────


def _contains(q: str) -> str:
    """Return an ILIKE pattern that matches ``q`` anywhere in the text.

    The ILIKE wildcards % and _ (and the escape character) in ``q`` are
    escaped, so they match themselves: searching "a_b" does not find "axb"."""
    escaped = q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


# What the admin panel's search box sends. Its length limit is that of the
# longest field it searches (an email is at most 320 characters).
SearchQuery = Annotated[str | None, Query(max_length=320)]


@router.get("/users", response_model=PaginatedUsers)
async def list_users(
    offset: int = Query(0, ge=0, le=MAX_INT32),
    limit: int = Query(100, ge=1, le=500),
    q: SearchQuery = None,
    _: User = Depends(get_current_superuser),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Return one page of the platform's users and the total count.

    The total lets the admin panel show pages instead of silently cutting the
    list at the server's limit. ``q``, when given, keeps only the users whose
    email or full name contains it (case-insensitive), and the total then
    counts only those users."""
    stmt = select(User)
    count = select(func.count(User.id))
    if q and q.strip():
        pattern = _contains(q.strip())
        found = or_(
            User.email.ilike(pattern, escape="\\"), User.full_name.ilike(pattern, escape="\\")
        )
        stmt = stmt.where(found)
        count = count.where(found)
    total = (await db.execute(count)).scalar_one()
    result = await db.execute(
        stmt.order_by(User.created_at.desc(), User.id).offset(offset).limit(limit)
    )
    return PaginatedUsers(
        items=[UserResponse.model_validate(u) for u in result.scalars().all()], total=total
    )


@router.post("/users", response_model=UserResponse, status_code=status.HTTP_201_CREATED)
async def create_user(
    body: AdminCreateUserRequest,
    current_admin: User = Depends(get_current_superuser),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    # The new password's strength is checked before the admin's own password,
    # as in update_user. A wrong admin password uses up one of five allowed
    # attempts (services/reauth.py), and a weak new password should not.
    try:
        validate_password_strength(body.password)
    except WeakPassword as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    await _require_reauth(
        current_admin,
        body.admin_password,
        "Creating a superuser" if body.is_superuser else "Creating an account",
    )
    try:
        user = await register_user(
            db, body.email, body.password, body.full_name, is_superuser=body.is_superuser
        )
    except EmailTaken as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    await db.commit()
    await db.refresh(user)
    audit("admin_create_user", target=user.id, superuser=user.is_superuser)
    return user


@router.patch("/users/{user_id}", response_model=UserResponse)
async def update_user(
    user_id: uuid.UUID,
    body: AdminUpdateUserRequest,
    current_admin: User = Depends(get_current_superuser),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    user = (await db.execute(select(User).where(User.id == user_id))).scalar_one_or_none()
    if user is None:
        raise HTTPException(status_code=404, detail="User not found")

    # Set when this change must end the user's existing sessions, which is done
    # by moving password_changed_at: tokens issued before it are rejected. An
    # administrator resets a password when an account is compromised, and the
    # reset is useless if the old refresh cookie keeps working. An email change
    # and a deactivation move it too, so reactivating an account later does not
    # bring back the sessions it had before.
    ends_sessions = False

    if body.full_name is not None:
        user.full_name = body.full_name

    # Admins change their own email and password from the account page, which
    # asks for the current password. Allowing it here would let someone using a
    # borrowed superuser session take that account over for good (new email,
    # new password, and the owner's sessions ended). These refusals for your own
    # account come first, before any password is asked for.
    if user.id == current_admin.id:
        changing_email = body.email is not None and body.email.strip().lower() != user.email
        if changing_email or body.new_password is not None:
            raise HTTPException(
                status_code=400,
                detail=(
                    "Change your own email or password from your account page, "
                    "which asks for your current password."
                ),
            )
        if body.is_active is False:
            raise HTTPException(status_code=400, detail="You cannot deactivate your own account")
        if body.is_superuser is False:
            raise HTTPException(
                status_code=400, detail="You cannot remove your own superuser status"
            )

    # Every change that decides who can use an account requires the acting
    # admin's own password: a new password or email (which gives the account to
    # whoever chose them), deactivation or reactivation, and granting or
    # removing superuser. Without this, a few minutes at an admin's unlocked
    # browser would be enough to take over any account or to lock the other
    # admins out. Reactivating counts because it gives sign-in back to anyone
    # who knows that account's password, including someone who has left.
    # Renaming does not require the password.
    changing_email = body.email is not None and body.email.strip().lower() != user.email
    changes = [
        name
        for name, changed in (
            ("email", changing_email),
            ("password", body.new_password is not None),
            ("active", body.is_active is not None and body.is_active != user.is_active),
            (
                "superuser",
                body.is_superuser is not None and body.is_superuser != user.is_superuser,
            ),
        )
        if changed
    ]
    # The new password's strength is checked before the admin's password, as in
    # create_user, so a weak new password is reported as such and does not use
    # up one of the five admin password attempts.
    if body.new_password is not None:
        try:
            validate_password_strength(body.new_password)
        except WeakPassword as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
    if (
        body.new_password is not None
        or changing_email
        or (body.is_active is not None and body.is_active != user.is_active)
        or (body.is_superuser is not None and body.is_superuser != user.is_superuser)
    ):
        await _require_reauth(current_admin, body.admin_password, "This change")

    if body.email is not None:
        new_email = body.email.strip().lower()
        if new_email != user.email:
            conflict = (
                await db.execute(select(User).where(User.email == new_email))
            ).scalar_one_or_none()
            if conflict:
                raise HTTPException(status_code=409, detail="Email already in use")
            user.email = new_email
            ends_sessions = True

    if body.is_active is not None:
        if user.is_active and not body.is_active:
            ends_sessions = True
        user.is_active = body.is_active

    if body.is_superuser is not None:
        user.is_superuser = body.is_superuser

    if body.new_password is not None:
        user.hashed_password = await hash_password_async(body.new_password)
        ends_sessions = True

    if ends_sessions:
        user.password_changed_at = datetime.now(UTC)

    if changing_email:
        try:
            # A savepoint: two edits giving one address to two accounts at once
            # can both pass the check above; the second is then refused.
            async with db.begin_nested():
                await db.flush()
        except IntegrityError as exc:
            raise HTTPException(status_code=409, detail="Email already in use") from exc
    await db.commit()
    await db.refresh(user)
    if changes:
        audit(
            "admin_update_user",
            target=user.id,
            changed=",".join(changes),
            active=user.is_active,
            superuser=user.is_superuser,
        )
    return user


@router.delete("/users/{user_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_user(
    user_id: uuid.UUID,
    body: Annotated[AdminDeleteUserRequest, Body()],
    current_admin: User = Depends(get_current_superuser),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Permanently delete a user account. Requires the superuser's own password to confirm.
    All organization memberships are removed automatically via DB cascade.

    Refused for an account that has any attributed work: deactivate it instead.
    Deleting the account leaves its annotations with no owner, and unowned
    annotations are shown to every annotator on the sample and replaced by the
    next one who saves, so a departure would both break blind annotation and
    lose the departed person's work. A reviewer's work goes the same way less
    visibly: verdicts lose their reviewer (and only a superuser can withdraw
    them after that), issues and comments lose their author, and logged time
    is deleted outright while the sample totals keep counting it. A
    deactivated account cannot sign in, and everything it produced stays
    attributed to it. An account with none of this (a mistaken invitation,
    say) can still be deleted.
    """
    if user_id == current_admin.id:
        raise HTTPException(status_code=400, detail="You cannot delete your own account")

    await confirm_deletion(current_admin, body.admin_password)

    user = (await db.execute(select(User).where(User.id == user_id))).scalar_one_or_none()
    if user is None:
        raise HTTPException(status_code=404, detail="User not found")

    await user_service.lock_organizations(db, user_id)
    owned = await user_service.owned_organizations(db, user_id)
    if owned:
        # Deleting this user would leave the organization with no owner, and then
        # only a platform administrator could transfer or delete it.
        raise HTTPException(
            status_code=409,
            detail=(f"This account owns {owned} organization(s). Transfer or delete them first."),
        )
    work = await user_service.attributed_work(db, user_id)
    if work:
        raise HTTPException(
            status_code=409,
            detail=(
                f"This account has work attributed to it ({', '.join(work)}) and cannot be "
                "deleted. Deactivate it instead: it can no longer sign in, and its work stays "
                "attributed to it."
            ),
        )
    await user_service.delete_user(db, user, acting_user_id=current_admin.id)
    await db.commit()
    audit("admin_delete_user", target=user_id)


@router.delete("/organizations/{org_slug}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_organization(
    org_slug: str,
    body: Annotated[AdminDeleteOrgRequest, Body()],
    current_admin: User = Depends(get_current_superuser),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Permanently delete an organization and all its workspaces, datasets, and memberships.
    Requires the superuser's own password to confirm."""
    await confirm_deletion(current_admin, body.admin_password)

    org = await org_svc.get_organization_by_slug(db, org_slug)
    if org is None:
        raise Refusal(404, "Organization not found", error_codes.ORGANIZATION_NOT_FOUND)

    # As in the owner's delete route, the video files and the workspaces'
    # fine-tuned models are removed afterwards so nothing is left on disk.
    dataset_ids = await ds_svc.dataset_ids_for_org(db, org.id)
    workspace_ids = await ws_svc.workspace_ids_for_org(db, org.id)
    await db.delete(org)
    await owed_purges.record(db, workspace_ids)
    await db.commit()
    audit("admin_delete_organization", organization=org.id)
    await asyncio.to_thread(ds_svc.purge_files_for_datasets, dataset_ids)
    await owed_purges.purge(workspace_ids)


# ── Fine-tuned models (platform-wide) ────────────────────────────────────────


@router.get("/finetune-models")
async def list_all_finetune_models(
    _: User = Depends(get_current_superuser),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Every fine-tuned model on the platform, enriched with workspace and
    organization names so the admin panel can show where each one lives."""
    models = sam2_gateway.parse_models(await sam2_gateway.forward_get("/finetune/models"))

    ws_ids = set()
    for m in models:
        try:
            ws_ids.add(uuid.UUID(m.get("workspace_id") or ""))
        except ValueError:
            continue
    ws_info: dict[str, dict] = {}
    if ws_ids:
        rows = (
            await db.execute(
                select(Workspace)
                .options(selectinload(Workspace.organization))
                .where(Workspace.id.in_(ws_ids))
            )
        ).scalars()
        for ws in rows:
            ws_info[str(ws.id)] = {
                "workspace_name": ws.name,
                "organization_name": ws.organization.name if ws.organization else None,
                "organization_slug": ws.organization.slug if ws.organization else None,
            }
    empty = {"workspace_name": None, "organization_name": None, "organization_slug": None}
    for m in models:
        m.update(ws_info.get(m.get("workspace_id") or "", empty))
    return {"models": models}


# ── Organizations ─────────────────────────────────────────────────────────────


@router.get("/organizations", response_model=PaginatedOrganizations)
async def list_all_organizations(
    offset: int = Query(0, ge=0, le=MAX_INT32),
    limit: int = Query(100, ge=1, le=500),
    q: SearchQuery = None,
    member_id: uuid.UUID | None = None,
    user: User = Depends(get_current_superuser),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Return one page of the platform's organizations and the total count.

    ``q``, when given, keeps only the organizations whose name or slug
    contains it (case-insensitive); the Assign dialog searches with it.
    ``member_id``, when given, keeps only the organizations that user belongs
    to, and each row gives the user's role in ``member_role``. The total
    counts only the organizations kept."""
    stmt = select(Organization).options(
        selectinload(Organization.members).selectinload(OrganizationMember.user)
    )
    count = select(func.count(Organization.id))
    if q and q.strip():
        pattern = _contains(q.strip())
        found = or_(
            Organization.name.ilike(pattern, escape="\\"),
            Organization.slug.ilike(pattern, escape="\\"),
        )
        stmt = stmt.where(found)
        count = count.where(found)
    if member_id is not None:
        theirs = Organization.id.in_(
            select(OrganizationMember.organization_id).where(
                OrganizationMember.user_id == member_id
            )
        )
        stmt = stmt.where(theirs)
        count = count.where(theirs)
    total = (await db.execute(count)).scalar_one()
    orgs = (
        (
            await db.execute(
                stmt.order_by(Organization.created_at.desc(), Organization.id)
                .offset(offset)
                .limit(limit)
            )
        )
        .scalars()
        .all()
    )
    out = []
    for org in orgs:
        row = OrganizationDetailResponse.from_org(
            org,
            MemberRole.owner,  # shown as to an owner; the admin UI relies on is_superuser
        )
        role = next((m.role for m in org.members if m.user_id == member_id), None)
        out.append(AdminOrganizationRow.model_validate({**row.model_dump(), "member_role": role}))
    return PaginatedOrganizations(items=out, total=total)


@router.post(
    "/organizations/{org_slug}/members",
    response_model=DetailResponse,
    status_code=status.HTTP_201_CREATED,
)
async def admin_add_member(
    org_slug: str,
    body: AdminAddMemberRequest,
    current_admin: User = Depends(get_current_superuser),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Add any user to an organization by user_id (no email lookup required)."""
    await _require_reauth(current_admin, body.admin_password, "Adding someone to an organization")
    org = await org_svc.get_organization_by_slug(db, org_slug)
    if org is None:
        raise Refusal(404, "Organization not found", error_codes.ORGANIZATION_NOT_FOUND)

    user = (await db.execute(select(User).where(User.id == body.user_id))).scalar_one_or_none()
    if user is None:
        raise HTTPException(status_code=404, detail="User not found")

    if body.role == MemberRole.owner:
        raise HTTPException(status_code=400, detail="Cannot assign owner role directly")

    existing = (
        await db.execute(
            select(OrganizationMember).where(
                OrganizationMember.organization_id == org.id,
                OrganizationMember.user_id == body.user_id,
            )
        )
    ).scalar_one_or_none()
    if existing:
        raise HTTPException(status_code=409, detail="User is already a member")

    member = OrganizationMember(organization_id=org.id, user_id=body.user_id, role=body.role)
    db.add(member)
    # Two simultaneous adds of the same person can both pass the check above.
    # The database's unique constraint then rejects the second, which gets a
    # 409 like any duplicate, as in org_svc.add_member.
    try:
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        raise HTTPException(status_code=409, detail="User is already a member") from exc
    audit("admin_add_member", organization=org.id, target=body.user_id, role=body.role.value)
    return {"detail": "Member added"}


@router.post(
    "/organizations/{org_slug}/transfer-ownership", response_model=TransferOwnershipResponse
)
async def admin_transfer_ownership(
    org_slug: str,
    body: AdminTransferOwnershipRequest,
    current_admin: User = Depends(get_current_superuser),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Make a member the organization's owner (superuser only).

    Elsewhere only the owner can transfer ownership, so this route is how an
    organization whose owner has left gets a new one. The previous owner, if
    still a member, becomes an admin."""
    await _require_reauth(current_admin, body.admin_password, "Transferring ownership")
    org = await org_svc.get_organization_by_slug(db, org_slug)
    if org is None:
        raise Refusal(404, "Organization not found", error_codes.ORGANIZATION_NOT_FOUND)
    try:
        member, previous = await org_svc.admin_transfer_ownership(db, org.id, body.new_owner_id)
        await db.commit()
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    audit(
        "admin_transfer_ownership",
        organization=org.id,
        target=body.new_owner_id,
        previous=",".join(str(u) for u in previous) or "none",
    )
    return {"detail": "Ownership transferred", "new_owner_member_id": str(member.id)}


@router.delete(
    "/organizations/{org_slug}/members/{member_id}", status_code=status.HTTP_204_NO_CONTENT
)
async def admin_remove_member(
    org_slug: str,
    member_id: uuid.UUID,
    current_admin: User = Depends(get_current_superuser),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Remove a user from an organization (superuser only)."""
    org = await org_svc.get_organization_by_slug(db, org_slug)
    if org is None:
        raise Refusal(404, "Organization not found", error_codes.ORGANIZATION_NOT_FOUND)
    try:
        # Removing a member can complete samples that waited only on them; the
        # admin is recorded as the actor in those samples' status logs.
        await org_svc.remove_member(db, org.id, member_id, acting_user_id=current_admin.id)
        await db.commit()
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    audit("admin_remove_member", organization=org.id, member=member_id)


@router.patch("/organizations/{org_slug}/members/{member_id}", response_model=RoleUpdatedResponse)
async def admin_update_member_role(
    org_slug: str,
    member_id: uuid.UUID,
    body: AdminUpdateMemberRoleRequest,
    current_admin: User = Depends(get_current_superuser),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Change a member's role in an organization (superuser only)."""
    await _require_reauth(current_admin, body.admin_password, "Changing a role")
    org = await org_svc.get_organization_by_slug(db, org_slug)
    if org is None:
        raise Refusal(404, "Organization not found", error_codes.ORGANIZATION_NOT_FOUND)
    try:
        # Superusers act with platform-level authority; bypass the org-rank guard
        # by impersonating an owner.
        member = await org_svc.update_member_role(
            db, org.id, member_id, body.role, caller_role=MemberRole.owner
        )
        await db.commit()
        audit("admin_member_role", organization=org.id, member=member_id, role=member.role.value)
        return {"detail": "Role updated", "role": member.role.value}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
