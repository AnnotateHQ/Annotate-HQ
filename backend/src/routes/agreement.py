import uuid

from fastapi import APIRouter, Body, Depends, Query
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from src.db.session import get_db
from src.dependencies import authorize_all_layers, authorize_sample, get_current_user
from src.models.sample_assignment import SampleAssignment
from src.models.user import User
from src.schemas.common import MAX_INT32
from src.schemas.sample import AnnotatorName, AssignmentRow
from src.services import access, agreement_bulk, agreement_service

router = APIRouter(prefix="/agreement", tags=["agreement"])


@router.get("/{sample_id}")
async def get_agreement(
    sample_id: uuid.UUID,
    frame_number: int | None = Query(None, ge=0, le=MAX_INT32),
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Get inter-rater agreement metrics for a sample. Only available to reviewers/managers."""
    await authorize_all_layers(
        db,
        sample_id,
        user,
        "Inter-rater agreement is shown to the sample's reviewers, and to "
        "managers who are not annotating it.",
    )
    figures = await agreement_service.compute_agreement(
        db, sample_id, frame_number, release=db.commit
    )
    # The per-frame breakdown of tags and shapes is left out of this response.
    # Only the statistics export reads it (the editor's panel uses the shape
    # scores), and on a long, fully tagged video it can reach a hundred
    # thousand entries, which the editor would download after every save.
    figures["per_frame_agreement"] = {}
    return figures


@router.get("/{sample_id}/annotators", response_model=list[AnnotatorName])
async def get_annotators(
    sample_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """List everyone who has a layer of their own on this sample: who has
    authored annotations on it, final-set rows left out.

    Membership follows the annotations themselves, not the current assignment
    list, so reassigning or unassigning someone never orphans the work they
    already did. The editor uses this to name the author of another user's
    annotation, and to list the layers that can be shown or hidden.
    """
    await authorize_all_layers(
        db, sample_id, user, "Only reviewers/managers can see annotator list"
    )
    ids = await agreement_service.get_contributor_ids_for_sample(db, sample_id)
    if not ids:
        return []
    users = (await db.execute(select(User).where(User.id.in_(ids)))).scalars().all()
    # Preserve the caller-visible ordering of ``ids`` rather than the DB's
    # arbitrary return order so the UI annotator picker is stable across calls.
    by_id = {u.id: u for u in users}
    # Names only: reviewers need to tell annotators apart, not contact them,
    # and email addresses stay between the user and org managers.
    return [{"id": str(uid), "full_name": by_id[uid].full_name} for uid in ids if uid in by_id]


@router.get("/{sample_id}/assignments", response_model=list[AssignmentRow])
async def list_assignments(
    sample_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """List sample assignments (annotators + reviewers).

    Those who see every layer (the sample's reviewers, and managers and
    superusers not annotating it) see every assignment; anyone else sees only
    their own, so blind annotation does not reveal co-annotators.
    """
    await authorize_sample(db, sample_id, user)
    is_privileged = await access.sees_all_layers(db, sample_id, user)
    stmt = (
        select(SampleAssignment)
        .where(SampleAssignment.sample_id == sample_id)
        .options(selectinload(SampleAssignment.user))
        .order_by(SampleAssignment.created_at)
    )
    if not is_privileged:
        stmt = stmt.where(SampleAssignment.user_id == user.id)
    result = await db.execute(stmt)
    assignments = result.scalars().all()
    out = []
    for a in assignments:
        u = a.user
        out.append(
            {
                "id": str(a.id),
                "sample_id": str(a.sample_id),
                "user_id": str(a.user_id),
                "user_name": u.full_name if u else "Unknown",
                "role": a.role,
                "created_at": a.created_at.isoformat(),
            }
        )
    return out


@router.post("/bulk")
async def get_bulk_agreement(
    sample_ids: list[uuid.UUID] = Body(..., max_length=100),
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Get agreement summaries for multiple samples at once (for statistics page).

    The result covers only the samples on which the caller sees every
    annotation layer (checked for all samples at once), and of those only the
    ones with two or more raters.
    """
    if not sample_ids:
        return {}
    seen = await access.samples_seen_whole(db, sample_ids, user)
    if not seen:
        return {}
    return await agreement_bulk.bulk_agreement(db, seen, release=db.commit)
