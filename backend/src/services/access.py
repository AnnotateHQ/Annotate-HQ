"""Shared sample-level role resolution.

A user can act on a sample as one or more of:
- ``annotator``: legacy ``assigned_to_id`` or a SampleAssignment(role=annotator)
- ``reviewer``: legacy ``reviewer_id`` or a SampleAssignment(role=reviewer)
- ``manager``: org-level owner/admin/manager of the owning organization

Centralised here so routes/services don't each re-implement the
legacy-field + multi-rater + org-role combination.
"""

import uuid
from collections import defaultdict
from typing import Any

from sqlalchemy import event, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import ORMExecuteState, Session

from src.models.dataset import Dataset
from src.models.organization import MANAGE_ROLES, MemberRole
from src.models.sample import Sample
from src.models.sample_assignment import SampleAssignment
from src.models.user import User
from src.models.workspace import Workspace
from src.services import auth_service
from src.services import organization_service as org_svc

# What one request has already looked up (organization roles, the
# organization a dataset belongs to, sample roles), kept on its session so a
# route that checks several times asks the database once. Any write, commit or
# rollback on the session empties it, so an answer never outlives the data it
# was read from.
_MEMO = "access.memo"


def _memo(db: AsyncSession) -> dict[tuple[Any, ...], Any]:
    return db.info.setdefault(_MEMO, {})


def _forget(session: Session, *_: object) -> None:
    session.info.pop(_MEMO, None)


def forget(db: AsyncSession) -> None:
    """Drop what this request has looked up, for a check that must read the
    database again: after waiting for a lock, say, behind a change of roles."""
    db.info.pop(_MEMO, None)


for _event in ("after_flush", "after_commit", "after_rollback", "after_soft_rollback"):
    event.listen(Session, _event, _forget)


@event.listens_for(Session, "do_orm_execute")
def _forget_on_write(state: ORMExecuteState) -> None:
    # Bulk statements (update(), delete(), insert()) skip the flush.
    if state.is_insert or state.is_update or state.is_delete:
        _forget(state.session)


async def member_role(db: AsyncSession, org_id: uuid.UUID, user_id: uuid.UUID) -> MemberRole | None:
    """The user's role in the organization (None: not a member)."""
    key = ("member", org_id, user_id)
    memo = _memo(db)
    if key not in memo:
        memo[key] = await org_svc.get_member_role(db, org_id, user_id)
    return memo[key]


def remember_organization(db: AsyncSession, dataset_id: uuid.UUID, org_id: uuid.UUID) -> None:
    """Record the organization a dataset belongs to, read with something else."""
    _memo(db)[("org", dataset_id)] = org_id


async def organization_of_dataset(db: AsyncSession, dataset_id: uuid.UUID) -> uuid.UUID | None:
    """The organization that owns a dataset (through its workspace)."""
    key = ("org", dataset_id)
    memo = _memo(db)
    if key not in memo:
        memo[key] = (
            await db.execute(
                select(Workspace.organization_id)
                .join(Dataset, Dataset.workspace_id == Workspace.id)
                .where(Dataset.id == dataset_id)
            )
        ).scalar_one_or_none()
    return memo[key]


async def get_sample_roles(db: AsyncSession, sample: Sample, user_id: uuid.UUID) -> set[str]:
    """Return the set of roles the user has for this sample."""
    key = ("roles", sample.id, user_id)
    known = _memo(db).get(key)
    if known is not None:
        return set(known)
    roles: set[str] = set()
    if sample.assigned_to_id == user_id:
        roles.add("annotator")
    if sample.reviewer_id == user_id:
        roles.add("reviewer")

    rows = (
        (
            await db.execute(
                select(SampleAssignment.role).where(
                    SampleAssignment.sample_id == sample.id,
                    SampleAssignment.user_id == user_id,
                )
            )
        )
        .scalars()
        .all()
    )
    roles.update(rows)

    org_id = await organization_of_dataset(db, sample.dataset_id)
    if org_id is not None and await member_role(db, org_id, user_id) in MANAGE_ROLES:
        roles.add("manager")
    _memo(db)[key] = frozenset(roles)
    return roles


async def sees_all_layers(db: AsyncSession, sample_id: uuid.UUID, user: User) -> bool:
    """True if the user sees every annotator's work on this sample: its
    reviewers, and managers and superusers who are not annotating it
    (roles_can_see_all_layers). Everything that shows other people's work on
    one sample asks this: its annotations, agreement, time, export and final
    set. A manager or superuser assigned to annotate it works blind there."""
    sample = await db.get(Sample, sample_id)
    if sample is None:
        return False
    roles = await get_sample_roles(db, sample, user.id)
    return roles_can_see_all_layers(roles, is_superuser=user.is_superuser)


# ── Status-transition permissions by sample role ──
# Managers/superusers may perform any transition the state machine allows;
# these tables constrain what annotators and reviewers may do.
# Annotators may not move in_progress back to pending: on a sample several
# people annotate, that would clear everyone's Mark Complete. A manager may.
ANNOTATOR_STATUS_TRANSITIONS: set[tuple[str, str]] = {
    ("pending", "in_progress"),
    ("in_progress", "completed"),
    ("completed", "in_progress"),
}
REVIEWER_STATUS_TRANSITIONS: set[tuple[str, str]] = {
    ("completed", "review"),
    ("review", "approved"),
    ("review", "in_progress"),  # send back to the annotator
    ("approved", "review"),
}


def allowed_status_transitions(
    roles: set[str], *, is_superuser: bool
) -> set[tuple[str, str]] | None:
    """Return the (from, to) status transitions a user with ``roles`` may make.

    ``None`` means no role-based restriction: managers and superusers may make
    any transition the state machine itself permits.
    """
    # Assigned to annotate it (and not to review it), a manager or
    # superuser works blind there, as for everything else, and acts as an
    # annotator for its status too: otherwise they could approve a final
    # set they cannot see, built partly from their own work.
    if "annotator" in roles and "reviewer" not in roles:
        return set(ANNOTATOR_STATUS_TRANSITIONS)
    if is_superuser or "manager" in roles:
        return None
    allowed: set[tuple[str, str]] = set()
    if "annotator" in roles:
        allowed |= ANNOTATOR_STATUS_TRANSITIONS
    if "reviewer" in roles:
        allowed |= REVIEWER_STATUS_TRANSITIONS
    return allowed


async def manages_dataset(db: AsyncSession, dataset: Dataset, user: User) -> bool:
    """True if the user manages the organization that owns this dataset.

    The dataset-wide counterpart to the per-sample roles above: it answers
    "should this person see the whole dataset, or only their own share of it?"
    """
    if user.is_superuser:
        return True
    org_id = await organization_of_dataset(db, dataset.id)
    return org_id is not None and await manages_organization(db, org_id, user)


async def manages_organization(db: AsyncSession, org_id: uuid.UUID, user: User) -> bool:
    """True for a superuser and for the organization's owners, admins and
    managers."""
    return user.is_superuser or await member_role(db, org_id, user.id) in MANAGE_ROLES


async def resolve_org_id(db: AsyncSession, sample: Sample) -> uuid.UUID | None:
    """Resolve the organization that owns a sample (through its dataset and workspace)."""
    return await organization_of_dataset(db, sample.dataset_id)


async def validate_users_in_org(
    db: AsyncSession, org_id: uuid.UUID, user_ids: set[uuid.UUID]
) -> None:
    """Raise ValueError if any user is missing, inactive, or not an org member.

    The message names them, so a manager knows whom to take out of the list."""
    for uid in user_ids:
        u = await auth_service.get_user_by_id(db, str(uid))
        if u is None:
            raise ValueError("One of these accounts no longer exists. Reload the page.")
        who = u.full_name or u.email
        if not u.is_active:
            raise ValueError(f"{who}'s account is deactivated, so they cannot be assigned.")
        if await org_svc.get_member_role(db, org_id, uid) is None:
            raise ValueError(f"{who} is not a member of this organization.")


def roles_can_see_all_layers(roles: set[str], *, is_superuser: bool) -> bool:
    """Decide whether a user with these sample ``roles`` sees every annotator's
    layer or only their own.

    An explicit annotator assignment means "work blind" and takes precedence over
    org-manager or superuser privilege; otherwise an owner testing as an annotator
    would still see everyone's annotations. A reviewer/manager (or an unassigned
    superuser) sees all layers. A pure function, so callers that already resolved
    ``roles`` (e.g. for an assignment check) do not query them again.
    """
    if "annotator" in roles and "reviewer" not in roles:
        return False  # acting as an annotator, so blind
    return is_superuser or "reviewer" in roles or "manager" in roles


async def samples_seen_whole(
    db: AsyncSession, sample_ids: list[uuid.UUID], user: User
) -> list[uuid.UUID]:
    """Return the samples of ``sample_ids`` on which the user sees every layer,
    by the rule of sees_all_layers, worked out for all of them at once: one query
    for the samples and their organizations, one for the user's assignments,
    and the organization roles once each. Samples of an organization the
    user is not a member of are left out, except for a superuser."""
    rows = (
        await db.execute(
            select(Sample.id, Sample.assigned_to_id, Sample.reviewer_id, Workspace.organization_id)
            .join(Dataset, Sample.dataset_id == Dataset.id)
            .join(Workspace, Dataset.workspace_id == Workspace.id)
            .where(Sample.id.in_(sample_ids))
        )
    ).all()
    assigned: dict[uuid.UUID, set[str]] = defaultdict(set)
    for sid, role in (
        await db.execute(
            select(SampleAssignment.sample_id, SampleAssignment.role).where(
                SampleAssignment.sample_id.in_([r.id for r in rows]),
                SampleAssignment.user_id == user.id,
            )
        )
    ).all():
        assigned[sid].add(role)
    seen: list[uuid.UUID] = []
    for sid, annotator_id, reviewer_id, org_id in rows:
        org_role = await member_role(db, org_id, user.id)
        if org_role is None and not user.is_superuser:
            continue
        roles = set(assigned.get(sid, ()))
        if annotator_id == user.id:
            roles.add("annotator")
        if reviewer_id == user.id:
            roles.add("reviewer")
        if org_role in MANAGE_ROLES:
            roles.add("manager")
        if roles_can_see_all_layers(roles, is_superuser=user.is_superuser):
            seen.append(sid)
    return seen
