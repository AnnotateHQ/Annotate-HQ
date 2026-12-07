"""TotalSegmentator on CT samples (segment runs, models/segment.py).

GET  /segment/structures            what it finds, and whether it is running
POST /segment/samples/{sample_id}   start a run for the caller
GET  /segment/samples/{sample_id}   the caller's latest run there
POST /segment/runs/{run_id}/stop
"""

import uuid

from fastapi import APIRouter, Depends, status
from sqlalchemy.ext.asyncio import AsyncSession

from src.audit import audit
from src.db.session import get_db
from src.dependencies import assert_may_track, authorize_sample, get_current_user, run_to_stop
from src.models.segment import SegmentRun
from src.models.user import User
from src.schemas.segment import SegmentRunResponse, SegmentStartRequest, SegmentStructures
from src.services import segment_service

router = APIRouter(prefix="/segment", tags=["segment"])


@router.get("/structures", response_model=SegmentStructures)
async def structures(_: User = Depends(get_current_user)):
    names = await segment_service.structures()
    return SegmentStructures(available=names is not None, structures=names or [])


@router.post(
    "/samples/{sample_id}", response_model=SegmentRunResponse, status_code=status.HTTP_201_CREATED
)
async def start(
    sample_id: uuid.UUID,
    body: SegmentStartRequest,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    # As for Track and Detect: the caller must be working on the sample,
    # an annotator cannot run it on a sample under review, nor anyone on an
    # approved one.
    sample = await authorize_sample(db, sample_id, user, require_assigned=True)
    await assert_may_track(db, sample, user)
    await db.commit()
    known = await segment_service.structures()
    run = await segment_service.start_run(
        db,
        sample,
        user,
        [(p.structure, p.label_id) for p in body.structures],
        body.fast,
        known,
    )
    audit("start_segment", sample=sample.id, run=run.id, structures=len(body.structures))
    return run


@router.get("/samples/{sample_id}", response_model=SegmentRunResponse | None)
async def latest(
    sample_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Return the caller's latest run on the sample, for the editor's panel."""
    await authorize_sample(db, sample_id, user)
    return await segment_service.latest_on_sample(db, sample_id, user.id)


@router.post("/runs/{run_id}/stop", response_model=SegmentRunResponse)
async def stop(
    run_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Stop a run: the caller's own, or any run on a sample where the caller
    sees every layer (its reviewers and managers), as for detection runs."""
    run = await run_to_stop(db, SegmentRun, run_id, user, missing="Run not found")
    await segment_service.stop_run(db, run)
    return run
