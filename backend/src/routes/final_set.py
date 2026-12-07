"""Routes for a sample's final set, the annotations review agrees on (see final_set_service)."""

import uuid

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from src.db.session import get_db
from src.dependencies import assert_video_settled, authorize_all_layers, get_current_user
from src.models.sample import Sample
from src.models.user import User
from src.schemas.sample import FinalSetBuildRequest
from src.services import final_set_service

router = APIRouter(tags=["final set"])


async def _reviewing(db: AsyncSession, sample_id: uuid.UUID, user: User) -> Sample:
    """Return the sample if the caller reviews or manages it and does not annotate it.

    The final set is built from everyone's work, so an annotator must not see it."""
    # Someone assigned to annotate the sample works blind, whatever their role
    # in the organization.
    return await authorize_all_layers(
        db,
        sample_id,
        user,
        "Only this sample's reviewers, and managers who are not annotating it, "
        "can work on its final set.",
    )


@router.get("/samples/{sample_id}/final")
async def get_final_set(
    sample_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Return how the final set is built, whether it has been built, and who is editing it."""
    sample = await _reviewing(db, sample_id, user)
    return await final_set_service.summary(db, sample)


@router.post("/samples/{sample_id}/final/build")
async def build_final_set(
    sample_id: uuid.UUID,
    body: FinalSetBuildRequest | None = None,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Build the final set from the annotators' work, by the sample's rule.
    Building it again replaces the current final set, edits to it included."""
    sample = await _reviewing(db, sample_id, user)
    await assert_video_settled(db, sample)
    try:
        built = await final_set_service.build(
            db, sample, user.id, rebuild=bool(body and body.rebuild)
        )
    except final_set_service.FinalSetError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return {**await final_set_service.summary(db, sample), "result": built}


@router.post("/samples/{sample_id}/final/claim")
async def claim_final_set(
    sample_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Take over editing of the final set from the reviewer who has it now."""
    sample = await _reviewing(db, sample_id, user)
    try:
        await final_set_service.claim(db, sample, user.id)
    except final_set_service.FinalSetError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    return await final_set_service.summary(db, sample)
