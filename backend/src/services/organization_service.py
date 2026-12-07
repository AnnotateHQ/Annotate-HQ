"""Organizations and membership: create/lookup orgs and manage member roles."""

import uuid

from sqlalchemy import delete, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from src.config import settings
from src.models.dataset import Dataset
from src.models.organization import MANAGE_ROLES, MemberRole, Organization, OrganizationMember
from src.models.sample import Sample, SampleStatus
from src.models.sample_assignment import SampleAssignment
from src.models.user import User
from src.models.workspace import Workspace


async def list_user_organizations(
    db: AsyncSession, user_id: uuid.UUID
) -> list[tuple[Organization, MemberRole]]:
    stmt = (
        select(Organization, OrganizationMember.role)
        .join(OrganizationMember)
        .where(OrganizationMember.user_id == user_id)
        .order_by(Organization.created_at.desc())
    )
    result = await db.execute(stmt)
    return [(row[0], row[1]) for row in result.all()]


async def get_organization_by_slug(db: AsyncSession, slug: str) -> Organization | None:
    stmt = (
        select(Organization)
        .options(selectinload(Organization.members).selectinload(OrganizationMember.user))
        .where(Organization.slug == slug)
    )
    result = await db.execute(stmt)
    return result.scalar_one_or_none()


async def create_organization(
    db: AsyncSession, owner_id: uuid.UUID, name: str, slug: str, description: str | None = None
) -> Organization:
    existing = await db.execute(select(Organization).where(Organization.slug == slug))
    if existing.scalar_one_or_none() is not None:
        raise ValueError("An organization with this slug already exists")

    org = Organization(name=name, slug=slug, description=description)
    # A savepoint: if the slug was taken in the meantime, only this insert is
    # undone, not the caller's other work in the transaction.
    try:
        async with db.begin_nested():
            db.add(org)
    except IntegrityError as exc:
        raise ValueError("An organization with this slug already exists") from exc

    membership = OrganizationMember(organization_id=org.id, user_id=owner_id, role=MemberRole.owner)
    db.add(membership)
    await db.flush()
    return org


async def update_organization(db: AsyncSession, org: Organization, **fields) -> Organization:
    for key, value in fields.items():
        setattr(org, key, value)
    await db.flush()
    return org


async def get_member_role(
    db: AsyncSession, org_id: uuid.UUID, user_id: uuid.UUID
) -> MemberRole | None:
    stmt = select(OrganizationMember.role).where(
        OrganizationMember.organization_id == org_id,
        OrganizationMember.user_id == user_id,
    )
    result = await db.execute(stmt)
    return result.scalar_one_or_none()


_ROLE_RANK = {
    MemberRole.owner: 4,
    MemberRole.admin: 3,
    MemberRole.manager: 2,
    MemberRole.annotator: 1,
}


def grants_management(new_role: MemberRole, old_role: MemberRole | None = None) -> bool:
    """Whether giving ``new_role`` to someone who had ``old_role`` (or no role)
    gives them more management power in the organization: a managing role
    above the one they had. Such grants require the granter's password."""
    return new_role in MANAGE_ROLES and (
        old_role is None or _ROLE_RANK[new_role] > _ROLE_RANK[old_role]
    )


async def _lock_org(db: AsyncSession, org_id: uuid.UUID) -> None:
    """Lock the organization's row for the rest of the transaction.

    Every removal of a member, change of role and transfer of ownership takes
    this lock first (an addition does not: the unique constraint settles two
    at once), and so does assigning people to samples
    (sample_service.set_sample_assignments, which takes it in shared mode). Without it, two transfers sent at once could
    each find the caller still owner and leave two owners, and a member
    removed while a manager was assigning them could stay assigned as a rater
    who will never draw."""
    await db.execute(select(Organization.id).where(Organization.id == org_id).with_for_update())


async def add_member(
    db: AsyncSession,
    org_id: uuid.UUID,
    user_email: str,
    role: MemberRole,
    *,
    caller_role: MemberRole,
) -> OrganizationMember:
    if role == MemberRole.owner:
        raise ValueError("Cannot assign owner role via invitation. Use ownership transfer instead.")
    if _ROLE_RANK[role] >= _ROLE_RANK[caller_role]:
        raise ValueError("Cannot assign a role equal to or higher than your own.")

    user_email = user_email.strip().lower()
    user_result = await db.execute(select(User).where(User.email == user_email))
    user = user_result.scalar_one_or_none()
    if user is None:
        # The message says what to do next, since members are added by their
        # existing account and a bare "No user found" would leave the inviter
        # guessing whether they mistyped. Where nobody can register (the
        # server's default), only a platform administrator can create the
        # account.
        if settings.allow_registration:
            raise ValueError(
                "No account uses this email yet. Ask them to register at Annotate HQ first, "
                "then add them."
            )
        raise ValueError(
            "No account uses this email yet. A platform administrator can create it "
            "(Admin Panel > Create user), then you can add them."
        )

    existing = await db.execute(
        select(OrganizationMember).where(
            OrganizationMember.organization_id == org_id,
            OrganizationMember.user_id == user.id,
        )
    )
    if existing.scalar_one_or_none() is not None:
        raise ValueError("User is already a member")

    member = OrganizationMember(organization_id=org_id, user_id=user.id, role=role)
    try:
        async with db.begin_nested():
            db.add(member)
    except IntegrityError as exc:
        # Two concurrent invites for the same user both pass the pre-check,
        # and the unique constraint decides. The second gets the same clean
        # answer as a sequential duplicate instead of a 500.
        raise ValueError("User is already a member") from exc
    return member


async def remove_member(
    db: AsyncSession,
    org_id: uuid.UUID,
    member_id: uuid.UUID,
    *,
    caller_role: MemberRole | None = None,
    caller_user_id: uuid.UUID | None = None,
    acting_user_id: uuid.UUID | None = None,
) -> None:
    """Remove a member, and their assignments in this organization with them.

    ``caller_role`` applies the same rank rule as a role change: you can only
    remove someone you outrank. Without it an admin, who cannot demote a fellow
    admin, could remove every one of them outright. An owner or admin may
    remove themselves (the route admits only those two roles, so a manager or
    annotator cannot leave through it). Platform administrators pass no
    caller role.

    The person's sample assignments in the organization are removed too, so
    their old samples no longer appear in their own listings with the names
    of the people still working on them. Each sample they annotated then has
    its status follow who is left, as unassigning them would
    (sample_service.settle_status_to_roster): if they were the last annotator
    who had not finished, the sample is completed, so its reviewer can start
    the review. The status log names ``acting_user_id``, or else the caller.
    """
    from src.services import sample_service
    from src.services._locks import acquire_sample_lock

    await _lock_org(db, org_id)
    stmt = (
        select(OrganizationMember)
        .where(
            OrganizationMember.organization_id == org_id,
            OrganizationMember.id == member_id,
        )
        .options(selectinload(OrganizationMember.user))
        .execution_options(populate_existing=True)
    )
    result = await db.execute(stmt)
    member = result.scalar_one_or_none()
    if member is None:
        raise ValueError("Member not found")
    if member.role == MemberRole.owner:
        raise ValueError("Cannot remove the owner")
    if (
        caller_role is not None
        and member.user_id != caller_user_id
        and _ROLE_RANK[member.role] >= _ROLE_RANK[caller_role]
    ):
        raise ValueError("Cannot remove a member with a role equal to or higher than your own.")

    org_samples = (
        select(Sample.id)
        .join(Dataset, Sample.dataset_id == Dataset.id)
        .join(Workspace, Dataset.workspace_id == Workspace.id)
        .where(Workspace.organization_id == org_id)
    )
    # Lock the samples they annotate here, in a fixed order, before their
    # rows are deleted. An annotator marking their part complete at the same
    # moment is then either seen as done when the status is settled below, or
    # finds the removed person gone and completes the sample themselves.
    annotated = sorted(
        set(
            (
                await db.execute(
                    select(SampleAssignment.sample_id).where(
                        SampleAssignment.user_id == member.user_id,
                        SampleAssignment.role == "annotator",
                        SampleAssignment.sample_id.in_(org_samples),
                    )
                )
            ).scalars()
        ),
        key=str,
    )
    for sample_id in annotated:
        await acquire_sample_lock(db, sample_id)
    # On samples under review or approved, their assignment stays: the
    # review is of the work the annotators had when it started. Removing them
    # would stop their work from counting, so the final set would report that
    # the annotators' work changed, and its rebuild and the agreement would
    # differ although nobody's work changed. The kept assignment gives them
    # no access (every sample route checks membership first, and their own
    # listings are joined to it). A sample sent back for changes drops them
    # (sample_service, when it moves back).
    frozen = set(
        (
            await db.execute(
                select(Sample.id).where(
                    Sample.id.in_(annotated),
                    Sample.status.in_((SampleStatus.review, SampleStatus.approved)),
                )
            )
        ).scalars()
    )
    await db.execute(
        delete(SampleAssignment)
        .where(
            SampleAssignment.user_id == member.user_id,
            SampleAssignment.sample_id.in_(org_samples),
            (SampleAssignment.role != "annotator") | SampleAssignment.sample_id.not_in(frozen),
        )
        .execution_options(synchronize_session=False)
    )
    await db.execute(
        update(Sample)
        .where(
            Sample.id.in_(org_samples),
            Sample.assigned_to_id == member.user_id,
            Sample.id.not_in(frozen),
        )
        .values(assigned_to_id=None)
        .execution_options(synchronize_session=False)
    )
    await db.execute(
        update(Sample)
        .where(Sample.id.in_(org_samples), Sample.reviewer_id == member.user_id)
        .values(reviewer_id=None)
        .execution_options(synchronize_session=False)
    )
    await db.delete(member)
    await db.flush()
    for sample_id in annotated:
        if sample_id in frozen:
            continue
        await sample_service.settle_status_to_roster(
            db, sample_id, changed_by=acting_user_id or caller_user_id
        )


async def update_member_role(
    db: AsyncSession,
    org_id: uuid.UUID,
    member_id: uuid.UUID,
    new_role: MemberRole,
    *,
    caller_role: MemberRole,
) -> OrganizationMember:
    await _lock_org(db, org_id)
    stmt = (
        select(OrganizationMember)
        .where(
            OrganizationMember.organization_id == org_id,
            OrganizationMember.id == member_id,
        )
        .options(selectinload(OrganizationMember.user))
        .execution_options(populate_existing=True)
    )
    result = await db.execute(stmt)
    member = result.scalar_one_or_none()
    if member is None:
        raise ValueError("Member not found")
    if member.role == MemberRole.owner:
        raise ValueError("Cannot change the owner's role")
    if new_role == MemberRole.owner:
        raise ValueError("Cannot assign owner role via this endpoint")
    # Caller must outrank both the member's current role and the proposed new role.
    if _ROLE_RANK[member.role] >= _ROLE_RANK[caller_role]:
        raise ValueError("Cannot modify a member with a role equal to or higher than your own.")
    if _ROLE_RANK[new_role] >= _ROLE_RANK[caller_role]:
        raise ValueError("Cannot assign a role equal to or higher than your own.")
    member.role = new_role
    await db.flush()
    return member


async def transfer_ownership(
    db: AsyncSession,
    org_id: uuid.UUID,
    current_owner_user_id: uuid.UUID,
    new_owner_member_id: uuid.UUID,
) -> OrganizationMember:
    """Hand the organization to another member: they become owner, and the
    previous owner becomes an admin. Preserves the one-owner-per-organization
    invariant: the roles are read under the organization's lock, so a second
    transfer sent at the same moment finds the caller no longer owner."""
    await _lock_org(db, org_id)
    result = await db.execute(
        select(OrganizationMember)
        .where(
            OrganizationMember.organization_id == org_id,
            OrganizationMember.user_id == current_owner_user_id,
        )
        .options(selectinload(OrganizationMember.user))
        .execution_options(populate_existing=True)
    )
    old_owner = result.scalar_one_or_none()
    if old_owner is None or old_owner.role != MemberRole.owner:
        raise ValueError("Only the owner can transfer ownership")

    result = await db.execute(
        select(OrganizationMember)
        .where(
            OrganizationMember.organization_id == org_id,
            OrganizationMember.id == new_owner_member_id,
        )
        .options(selectinload(OrganizationMember.user))
        .execution_options(populate_existing=True)
    )
    new_owner = result.scalar_one_or_none()
    if new_owner is None:
        raise ValueError("Member not found")
    if new_owner.id == old_owner.id:
        raise ValueError("You already own this organization")

    new_owner.role = MemberRole.owner
    old_owner.role = MemberRole.admin
    await db.flush()
    return new_owner


async def admin_transfer_ownership(
    db: AsyncSession, org_id: uuid.UUID, new_owner_user_id: uuid.UUID
) -> tuple[OrganizationMember, list[uuid.UUID]]:
    """A platform administrator hands an organization to one of its members.

    Without this, an organization whose owner left (deactivated or deleted)
    could never get a new owner, since only the owner may transfer it. The
    previous owner, if still a member, becomes an admin. Returns the new
    owner's membership and the users who stepped down. Runs under the
    organization's lock, as a transfer by the owner does."""
    await _lock_org(db, org_id)
    members = list(
        (
            await db.execute(
                select(OrganizationMember)
                .where(OrganizationMember.organization_id == org_id)
                .execution_options(populate_existing=True)
            )
        )
        .scalars()
        .all()
    )
    new_owner = next((m for m in members if m.user_id == new_owner_user_id), None)
    if new_owner is None:
        raise ValueError("This person is not a member of the organization. Add them first.")
    if new_owner.role == MemberRole.owner:
        raise ValueError("This person already owns the organization.")
    previous = []
    for m in members:
        if m.role == MemberRole.owner:
            m.role = MemberRole.admin
            previous.append(m.user_id)
    new_owner.role = MemberRole.owner
    await db.flush()
    return new_owner, previous
