"""Platform accounts: what deleting an account would affect, and the
deletion itself (used by the admin panel)."""

import uuid

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from src.models.adjudication import Adjudication
from src.models.annotation import Annotation
from src.models.organization import MemberRole, Organization, OrganizationMember
from src.models.review import Review, ReviewComment
from src.models.sample import Sample, SampleStatus
from src.models.sample_assignment import SampleAssignment
from src.models.sample_time_log import SampleTimeLog
from src.models.status_log import SampleStatusLog
from src.models.tracking import TrackedObject
from src.models.user import User
from src.services import _locks, sample_service


async def attributed_work(db: AsyncSession, user_id: uuid.UUID) -> list[str]:
    """Return the work attributed to the account, each item as "<count> <what>".

    Deleting the account would leave that work with no owner."""
    work: list[str] = []
    for column, what in (
        (Annotation.created_by_id, "annotation(s)"),
        (Adjudication.reviewer_id, "review verdict(s)"),
        (Review.created_by_id, "issue(s)"),
        (ReviewComment.user_id, "issue comment(s)"),
        (Review.resolved_by_id, "resolved issue(s)"),
        (SampleStatusLog.user_id, "status change(s)"),
        (SampleTimeLog.user_id, "sample(s) with logged time"),
        # Tracked shapes not added yet are seen only by their object's owner,
        # so an object with no owner would have no one to add them.
        (TrackedObject.owner_id, "tracked object(s)"),
    ):
        n = (await db.execute(select(func.count()).where(column == user_id))).scalar_one()
        if n:
            work.append(f"{n} {what}")
    # Being an annotator of a sample under review or approved counts as work
    # too, whether or not anything was drawn: the review counts each annotator
    # (one who drew nothing is saying "nothing there"), and removing their
    # assignment with the account would change the review's result.
    reviewed = (
        await db.execute(
            select(func.count())
            .select_from(SampleAssignment)
            .join(Sample, Sample.id == SampleAssignment.sample_id)
            .where(
                SampleAssignment.user_id == user_id,
                SampleAssignment.role == "annotator",
                Sample.status.in_((SampleStatus.review, SampleStatus.approved)),
            )
        )
    ).scalar_one()
    if reviewed:
        work.append(f"{reviewed} sample(s) under review or approved")
    return work


async def lock_organizations(db: AsyncSession, user_id: uuid.UUID) -> None:
    """Lock the rows of the organizations the account belongs to, in a fixed
    order, as organization_service._lock_org does for one. A transfer of
    ownership takes the same lock, so one to this account either finishes
    before the account's owned organizations are counted, or finds the
    account gone."""
    await db.execute(
        select(Organization.id)
        .where(
            Organization.id.in_(
                select(OrganizationMember.organization_id).where(
                    OrganizationMember.user_id == user_id
                )
            )
        )
        .order_by(Organization.id)
        .with_for_update()
    )


async def owned_organizations(db: AsyncSession, user_id: uuid.UUID) -> int:
    """How many organizations the account owns."""
    return (
        await db.execute(
            select(func.count()).where(
                OrganizationMember.user_id == user_id,
                OrganizationMember.role == MemberRole.owner,
            )
        )
    ).scalar_one()


async def delete_user(db: AsyncSession, user: User, *, acting_user_id: uuid.UUID) -> None:
    """Delete the account (flushed, not committed). Its memberships and
    assignments go with it, by the database's cascades, and each sample it
    annotated then has its status recomputed from the remaining annotators, as
    unassigning them would: otherwise a sample whose last unfinished annotator
    was deleted would stay in progress with everyone remaining done. The
    samples are locked first, in a fixed order, as
    organization_service.remove_member does."""
    annotated = sorted(
        set(
            (
                await db.execute(
                    select(SampleAssignment.sample_id).where(
                        SampleAssignment.user_id == user.id,
                        SampleAssignment.role == "annotator",
                    )
                )
            ).scalars()
        ),
        key=str,
    )
    for sample_id in annotated:
        await _locks.acquire_sample_lock(db, sample_id)
    await db.delete(user)
    await db.flush()
    for sample_id in annotated:
        await sample_service.settle_status_to_roster(db, sample_id, changed_by=acting_user_id)
