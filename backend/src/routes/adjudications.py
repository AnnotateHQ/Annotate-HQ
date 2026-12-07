import uuid

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from src.db.session import get_db
from src.dependencies import authorize_all_layers, get_current_user
from src.models.adjudication import Adjudication
from src.models.annotation import Annotation
from src.models.user import User
from src.schemas.adjudication import AdjudicationCreate, AdjudicationResponse
from src.services import adjudication_service as adj_svc
from src.services import annotation_service

router = APIRouter(prefix="/adjudications", tags=["adjudications"])


async def _require_reviewer(db: AsyncSession, sample_id: uuid.UUID, user: User) -> None:
    """Allow only the sample's reviewers and the managers not annotating it."""
    await authorize_all_layers(
        db,
        sample_id,
        user,
        "Only the sample's reviewers, and managers who are not annotating it, "
        "can adjudicate annotations.",
    )


def _to_response(adj: Adjudication, correction_id: uuid.UUID | None) -> AdjudicationResponse:
    return AdjudicationResponse(
        id=adj.id,
        annotation_id=adj.annotation_id,
        reviewer_id=adj.reviewer_id,
        reviewer_name=getattr(adj.reviewer, "full_name", None),
        verdict=adj.verdict,
        note=adj.note,
        correction_id=correction_id,
        created_at=adj.created_at,
    )


@router.get("", response_model=list[AdjudicationResponse])
async def list_adjudications(
    sample_id: uuid.UUID = Query(...),
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Every verdict recorded on this sample.

    Reviewers and managers only, like every route that shows one annotator's
    work to someone else. Annotators work blind, and seeing how a colleague's
    work was judged would reveal both that the colleague exists and what the
    reviewer thought of their work.
    """
    await _require_reviewer(db, sample_id, user)
    adjudications = await adj_svc.list_for_sample(db, sample_id)
    replacements = await adj_svc.replacements_for_sample(db, sample_id)
    return [_to_response(a, replacements.get(a.annotation_id)) for a in adjudications]


@router.post("", response_model=AdjudicationResponse, status_code=201)
async def create_adjudication(
    payload: AdjudicationCreate,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Record a verdict on an annotator's annotation.

    Nothing belonging to the annotator is written. Corrections are not recorded
    here at all: a reviewer corrects by drawing their own annotation pointing at
    the original, so the link is a property of that annotation rather than of a
    verdict, and the two can never disagree about whether a correction exists.
    """
    original = await annotation_service.get_annotation(db, payload.annotation_id)
    if original is None:
        raise HTTPException(status_code=404, detail="Annotation not found")
    await _require_reviewer(db, original.sample_id, user)

    if original.created_by_id == user.id:
        raise HTTPException(
            status_code=400,
            detail="This is your own annotation. Edit it directly rather than adjudicating it",
        )
    # As for a correction: the final set is not an annotator's work to judge.
    if original.is_final:
        raise HTTPException(
            status_code=400,
            detail="Final-set annotations can't be adjudicated; whoever has the final set edits them.",
        )

    # The annotation is locked until the verdict is committed, so it cannot
    # be deleted in between; one deleted already is a 404.
    still_there = await db.execute(
        select(Annotation.id).where(Annotation.id == original.id).with_for_update(key_share=True)
    )
    if still_there.first() is None:
        raise HTTPException(status_code=404, detail="Annotation not found")
    adj = await adj_svc.record_verdict(
        db,
        annotation_id=original.id,
        reviewer_id=user.id,
        verdict=payload.verdict,
        note=payload.note,
    )
    await db.refresh(adj)
    replacements = await adj_svc.replacements_for_sample(db, original.sample_id)
    response = _to_response(adj, replacements.get(original.id))
    await db.commit()
    return response


@router.delete("/{adjudication_id}", status_code=204)
async def delete_adjudication(
    adjudication_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Withdraw your own verdict. A correction the reviewer drew stays, as their annotation."""
    adj = await adj_svc.get_adjudication(db, adjudication_id)
    if adj is None:
        raise HTTPException(status_code=404, detail="Adjudication not found")
    await _require_reviewer(db, adj.annotation.sample_id, user)
    if adj.reviewer_id != user.id and not user.is_superuser:
        raise HTTPException(
            status_code=403, detail="Only the reviewer who recorded it can withdraw it"
        )
    await adj_svc.delete_adjudication(db, adj)
    await db.commit()
