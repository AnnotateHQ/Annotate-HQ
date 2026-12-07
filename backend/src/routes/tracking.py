"""Tracking runs: every object of a sample is followed through its video on
the server, with no browser open (workers/tracker.py does the work).

A run reads and writes one person's layer, so the rules are those of their
annotations: anyone with a role on the sample tracks their own shapes, sees
their own results, and only those who see every layer (reviewers, and managers
not annotating it) see other people's. The final set's owner can also track in
the final set (``is_final``); its runs and objects are seen only by those who
see every layer, and changed only by its owner.
"""

import uuid
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession

from src.audit import audit
from src.content_disposition import attachment
from src.db.engine import async_session_factory
from src.db.session import get_db
from src.dependencies import (
    assert_may_track,
    assert_writable,
    authorize_all_layers,
    authorize_sample,
    get_current_user,
    run_to_stop,
)
from src.models.sample import Sample
from src.models.tracking import TrackedObject, TrackingRun
from src.models.user import User
from src.schemas.common import MAX_INT32
from src.schemas.tracking import (
    MAX_SHAPE_WINDOW,
    AcceptRequest,
    AcceptResponse,
    DeleteShapesRequest,
    EndObjectRequest,
    SampleTrackingResponse,
    TrackedFramesResponse,
    TrackedShapesResponse,
    TrackingRunRequest,
    TrackingRunResponse,
)
from src.services import access, final_set_service, tracking_service

router = APIRouter(prefix="/tracking", tags=["tracking"])


async def _sees_all(db: AsyncSession, sample_id: uuid.UUID, user: User) -> bool:
    """Return whether the caller, who must have a role on the sample, sees
    every annotator's runs and shapes there or only their own."""
    sample = await authorize_sample(db, sample_id, user, require_assigned=True)
    return await access.sees_all_layers(db, sample.id, user)


async def _own_run(db: AsyncSession, run_id: uuid.UUID, user: User) -> tuple[TrackingRun, Sample]:
    """Return a run the caller may act on, and its sample.

    That is the caller's own run, or any run for a superuser. Anyone else's
    run is reported as not found."""
    run = await db.get(TrackingRun, run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="Tracking run not found")
    sample = await authorize_sample(db, run.sample_id, user)
    if run.created_by_id != user.id and not user.is_superuser:
        raise HTTPException(status_code=404, detail="Tracking run not found")
    return run, sample


async def _final_owner(db: AsyncSession, sample: Sample, user: User) -> None:
    """Refuse (409, with the reason) unless the caller owns the sample's final
    set and may change it."""
    try:
        await final_set_service.assert_owner(db, sample, user.id)
    except final_set_service.FinalSetError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


async def _own_object(db: AsyncSession, object_id: uuid.UUID, user: User) -> TrackedObject:
    obj = await db.get(TrackedObject, object_id)
    if obj is None:
        raise HTTPException(status_code=404, detail="Tracked object not found")
    sample = await authorize_sample(db, obj.sample_id, user)
    await assert_may_track(db, sample, user)
    if obj.owner_id != user.id and not user.is_superuser:
        raise HTTPException(status_code=404, detail="Tracked object not found")
    if obj.is_final and not user.is_superuser:
        await _final_owner(db, sample, user)
    return obj


@router.post("/runs", response_model=TrackingRunResponse, status_code=status.HTTP_201_CREATED)
async def start_run(
    body: TrackingRunRequest,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    sample = await authorize_sample(db, body.sample_id, user, require_assigned=True)
    await assert_may_track(db, sample, user)
    if body.is_final:
        await authorize_all_layers(
            db, sample.id, user, "Only the sample's reviewers can track in its final set."
        )
        await _final_owner(db, sample, user)
    run = await tracking_service.start_run(
        db,
        sample,
        user,
        body.start_frame,
        body.end_frame,
        body.step,
        sorted(set(body.label_ids)) if body.label_ids else None,
        sorted(set(body.seed_ids)) if body.seed_ids else None,
        body.every_frame,
        body.scan_window.model_dump() if body.scan_window else None,
        body.is_final,
    )
    audit("start_tracking", sample=sample.id, run=run.id, final=body.is_final)
    return run


@router.post("/runs/{run_id}/stop", response_model=TrackingRunResponse)
async def stop_run(
    run_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    run = await run_to_stop(db, TrackingRun, run_id, user, missing="Tracking run not found")
    await tracking_service.stop_run(db, run)
    return run


@router.post("/runs/{run_id}/resume", response_model=TrackingRunResponse)
async def resume_run(
    run_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    run, sample = await _own_run(db, run_id, user)
    # As for starting a run: the caller must still be working on the sample,
    # and it must not be under review.
    await assert_may_track(db, sample, user)
    if run.is_final:
        await _final_owner(db, sample, user)
    await tracking_service.resume_run(db, run)
    return run


@router.get("/samples/{sample_id}", response_model=SampleTrackingResponse)
async def sample_tracking(
    sample_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    sees_all = await _sees_all(db, sample_id, user)
    return {
        "runs": await tracking_service.runs_of_sample(db, sample_id, user.id, sees_all),
        "objects": await tracking_service.objects_of_sample(db, sample_id, user.id, sees_all),
    }


@router.get("/samples/{sample_id}/shapes", response_model=TrackedShapesResponse)
async def tracked_shapes(
    sample_id: uuid.UUID,
    start: int = Query(..., ge=0, le=MAX_INT32),
    end: int = Query(..., ge=0, le=MAX_INT32),
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Return the tracked shapes on a window of frames.

    A whole video's shapes are too many for one response, or for the editor."""
    if end < start or end - start >= MAX_SHAPE_WINDOW:
        raise HTTPException(
            status_code=400, detail=f"Ask for at most {MAX_SHAPE_WINDOW} frames at a time."
        )
    sees_all = await _sees_all(db, sample_id, user)
    return {
        "start": start,
        "end": end,
        "shapes": await tracking_service.shapes_in_window(
            db, sample_id, user.id, sees_all, start, end
        ),
    }


@router.get("/samples/{sample_id}/frames", response_model=TrackedFramesResponse)
async def tracked_frames(
    sample_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    sees_all = await _sees_all(db, sample_id, user)
    return {"frames": await tracking_service.tracked_frames(db, sample_id, user.id, sees_all)}


@router.get("/samples/{sample_id}/export")
async def export_tracked(
    sample_id: uuid.UUID,
    format: Literal["coco", "cvat"] = "coco",
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Return the tracked shapes as COCO or CVAT XML, one file however long the video.

    The file has what the caller may see: their own shapes, or everyone's for
    those who see every layer."""
    sees_all = await _sees_all(db, sample_id, user)
    if format == "cvat":
        return StreamingResponse(
            tracking_service.tracked_cvat(async_session_factory, sample_id, user.id, sees_all),
            media_type="application/xml",
            headers={
                "Content-Disposition": attachment(f"tracked_{sample_id}.xml"),
                "Cache-Control": "no-store",
            },
        )
    return StreamingResponse(
        tracking_service.tracked_coco(async_session_factory, sample_id, user.id, sees_all),
        media_type="application/json",
        headers={
            "Content-Disposition": attachment(f"tracked_{sample_id}.json"),
            "Cache-Control": "no-store",
        },
    )


@router.post("/samples/{sample_id}/accept", response_model=AcceptResponse)
async def accept_shapes(
    sample_id: uuid.UUID,
    body: AcceptRequest,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    sample = await authorize_sample(db, sample_id, user, require_assigned=True)
    # Checked as for a save, since it writes the caller's layer: under the
    # sample's lock, and against the status read under that lock.
    await assert_writable(db, sample, user)
    if body.is_final:
        await _final_owner(db, sample, user)
    accepted = await tracking_service.accept_shapes(
        db, sample, user, body.object_ids, body.start_frame, body.end_frame, body.is_final
    )
    return {"accepted": accepted}


@router.post("/objects/{object_id}/end", status_code=status.HTTP_204_NO_CONTENT)
async def end_object(
    object_id: uuid.UUID,
    body: EndObjectRequest,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    obj = await _own_object(db, object_id, user)
    await tracking_service.end_object(db, obj, body.frame)


@router.post("/objects/{object_id}/shapes/delete", status_code=status.HTTP_204_NO_CONTENT)
async def delete_shapes(
    object_id: uuid.UUID,
    body: DeleteShapesRequest,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    obj = await _own_object(db, object_id, user)
    await tracking_service.delete_shapes(db, obj, body.frames)


@router.delete("/objects/{object_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_object(
    object_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    obj = await _own_object(db, object_id, user)
    await tracking_service.delete_objects(db, [obj.id])
