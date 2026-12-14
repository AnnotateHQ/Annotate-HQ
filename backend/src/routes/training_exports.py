"""Training exports: a workspace's annotations as a dataset to train a model on
(services/training_export_service). Managers only, as training is: an export
reads every annotator's layer and the final set."""

import asyncio
import os
import re
import time
import uuid
from datetime import datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from src.content_disposition import attachment
from src.db.session import get_db
from src.dependencies import authorize_workspace, get_current_user
from src.models.training_export import ACTIVE_STATUSES, TrainingExport
from src.models.user import User
from src.models.workspace import Workspace
from src.services import training_export_service as svc
from src.services import training_marks

router = APIRouter(prefix="/training-exports", tags=["training-exports"])


class TrainingExportCreate(BaseModel):
    workspace_id: uuid.UUID
    label_ids: list[uuid.UUID] = Field(min_length=1, max_length=500)
    # None: every video of the workspace.
    dataset_ids: list[uuid.UUID] | None = Field(None, max_length=10_000)
    # None: every sample of those videos.
    sample_ids: list[uuid.UUID] | None = Field(None, max_length=10_000)
    source: Literal["auto", "final", "all", "mine"] = "auto"
    # What the text label files contain.
    text_shapes: Literal["boxes", "outlines"] = "boxes"
    val_share: float = 0.2
    # One frame in N of each video's frames with shapes (1: all of them), or N
    # of them at random (None: not at random).
    frame_step: int = Field(1, ge=1, le=svc.MAX_FRAME_STEP)
    random_frames: int | None = Field(None, ge=1, le=svc.MAX_FRAMES)


class TrainingExportResponse(BaseModel):
    id: uuid.UUID
    status: str
    created_at: datetime
    created_by_name: str | None
    label_ids: list[str]
    dataset_ids: list[str] | None
    sample_ids: list[str] | None
    source: str
    text_shapes: str
    val_share: float
    frame_step: int
    random_frames: int | None
    frames_total: int
    frames_done: int
    videos: int
    objects: int
    notes: list[dict]
    file_size: int | None
    error: str | None
    finished_at: datetime | None


async def _response(db: AsyncSession, rows: list[TrainingExport]) -> list[TrainingExportResponse]:
    ids = {r.created_by_id for r in rows if r.created_by_id}
    names: dict[uuid.UUID, str] = {}
    if ids:
        rows_ = (await db.execute(select(User.id, User.full_name).where(User.id.in_(ids)))).all()
        names = {uid: name for uid, name in rows_}
    return [
        TrainingExportResponse(
            id=r.id,
            status=r.status,
            created_at=r.created_at,
            created_by_name=names.get(r.created_by_id) if r.created_by_id else None,
            label_ids=r.label_ids,
            dataset_ids=r.dataset_ids,
            sample_ids=r.sample_ids,
            source=r.source,
            text_shapes=r.text_shapes,
            val_share=r.val_share,
            frame_step=r.frame_step,
            random_frames=r.random_frames,
            frames_total=r.frames_total,
            frames_done=r.frames_done,
            videos=r.videos,
            objects=r.objects,
            notes=r.notes or [],
            file_size=r.file_size,
            error=r.error,
            finished_at=r.finished_at,
        )
        for r in rows
    ]


async def _owned(db: AsyncSession, export_id: uuid.UUID, user: User) -> TrainingExport:
    export = await db.get(TrainingExport, export_id)
    if export is None:
        raise HTTPException(status_code=404, detail="Export not found")
    await authorize_workspace(db, export.workspace_id, user, require_manage=True)
    return export


@router.post("", response_model=TrainingExportResponse, status_code=status.HTTP_201_CREATED)
async def create_training_export(
    body: TrainingExportCreate,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Starts an export of the workspace's annotations of the chosen labels.
    The tracking worker makes it (workers/exporter.py)."""
    ws = await authorize_workspace(db, body.workspace_id, user, require_manage=True)
    try:
        export = await svc.create(
            db,
            ws,
            user,
            label_ids=list(dict.fromkeys(body.label_ids)),
            dataset_ids=list(dict.fromkeys(body.dataset_ids))
            if body.dataset_ids is not None
            else None,
            sample_ids=list(dict.fromkeys(body.sample_ids))
            if body.sample_ids is not None
            else None,
            source=body.source,
            text_shapes=body.text_shapes,
            val_share=body.val_share,
            frame_step=body.frame_step,
            random_frames=body.random_frames,
        )
    except svc.ExportRefused as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    await db.commit()
    await db.refresh(export)
    return (await _response(db, [export]))[0]


@router.get("", response_model=list[TrainingExportResponse])
async def list_training_exports(
    workspace_id: uuid.UUID,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """The workspace's exports, newest first (the last 20)."""
    await authorize_workspace(db, workspace_id, user, require_manage=True)
    await svc.mark_stale(db, workspace_id)
    await db.commit()
    rows = list(
        (
            await db.execute(
                select(TrainingExport)
                .where(TrainingExport.workspace_id == workspace_id)
                .order_by(TrainingExport.created_at.desc())
                .limit(20)
            )
        ).scalars()
    )
    return await _response(db, rows)


class MarkedSampleResponse(BaseModel):
    sample_id: uuid.UUID
    sample_name: str
    dataset_id: uuid.UUID
    dataset_name: str
    # The layer used, and for a final set built by the sample's rule, which
    # rule and how many annotators it combined.
    source: str
    layers: int | None
    rule: str | None
    events: int
    texts: int
    # The frames it gives (training_marks.SampleMarks.runs), as runs of
    # evenly spaced frames: [first, last (inclusive), step].
    runs: list[tuple[int, int, int]]
    note: str | None
    # For a video joined from clips, the videos its clips come from: id, name.
    clips_from: list[dict[str, str]] = []


@router.get("/marks", response_model=list[MarkedSampleResponse])
async def list_marked_samples(
    workspace_id: uuid.UUID,
    label_ids: Annotated[list[uuid.UUID], Query(min_length=1, max_length=500)],
    source: Literal["auto", "final", "all", "mine"] = "auto",
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """The samples with events or texts of the labels (those of type event or
    text), as an export would take them, for the export form's list."""
    await authorize_workspace(db, workspace_id, user, require_manage=True)
    found = await training_marks.marks(
        db, workspace_id, list(dict.fromkeys(label_ids)), source, user
    )
    await db.commit()
    return [
        MarkedSampleResponse(
            sample_id=sm.sample_id,
            sample_name=sm.sample_name,
            dataset_id=sm.dataset_id,
            dataset_name=sm.dataset_name,
            source=sm.source,
            layers=sm.layers,
            rule=sm.rule,
            events=len(sm.events),
            texts=len(sm.texts),
            runs=[(r.start, r[-1], r.step) for r in sm.runs if r],
            note=sm.note,
            clips_from=sm.clips_from,
        )
        for sm in found
    ]


async def _file_response(db: AsyncSession, export: TrainingExport) -> FileResponse:
    path = svc.export_path(export.id)
    if export.status != "ready" or not await asyncio.to_thread(os.path.exists, path):
        raise HTTPException(status_code=404, detail="This export has no file.")
    ws = await db.get(Workspace, export.workspace_id)
    safe = re.sub(r"[^A-Za-z0-9]+", "-", ws.name if ws else "workspace").strip("-") or "workspace"
    name = f"training-data-{safe}-{export.created_at:%Y%m%d-%H%M}.zip"
    await db.commit()
    return FileResponse(
        path,
        media_type="application/zip",
        headers={"Content-Disposition": attachment(name), "Cache-Control": "no-store"},
    )


@router.get("/{export_id}/download")
async def download_training_export(
    export_id: uuid.UUID,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """The export's ZIP, for a client that signs in with the header."""
    return await _file_response(db, await _owned(db, export_id, user))


class DownloadLink(BaseModel):
    url: str


@router.post("/{export_id}/link", response_model=DownloadLink)
async def training_export_link(
    export_id: uuid.UUID,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """A link the browser downloads the ZIP from by itself (svc.sign_link)."""
    export = await _owned(db, export_id, user)
    if export.status != "ready":
        raise HTTPException(status_code=404, detail="This export has no file.")
    expires, sig = svc.sign_link(export.id, user.id, time.time())
    await db.commit()
    return DownloadLink(
        url=f"/api/training-exports/{export.id}/file?user={user.id}&expires={expires}&sig={sig}"
    )


@router.get("/{export_id}/file")
async def training_export_file(
    export_id: uuid.UUID,
    user: uuid.UUID,
    expires: int,
    sig: Annotated[str, Query(max_length=128)],
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """The ZIP, from a link made by /link. The person it names must still be
    allowed to download it."""
    if not svc.link_valid(export_id, user, expires, sig, time.time()):
        raise HTTPException(status_code=403, detail="This download link has expired.")
    person = await db.get(User, user)
    if person is None or not person.is_active:
        raise HTTPException(status_code=403, detail="This download link has expired.")
    return await _file_response(db, await _owned(db, export_id, person))


@router.post("/{export_id}/stop", response_model=TrainingExportResponse)
async def stop_training_export(
    export_id: uuid.UUID,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Stops an export being made. One still waiting for the worker ends at once."""
    export = await _owned(db, export_id, user)
    if export.status not in ACTIVE_STATUSES:
        raise HTTPException(status_code=409, detail="This export has already ended.")
    export.stop_requested = True
    if export.status == "queued":
        export.status = "stopped"
        export.finished_at = datetime.now(export.created_at.tzinfo)
    await db.commit()
    await db.refresh(export)
    return (await _response(db, [export]))[0]


@router.delete("/{export_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_training_export(
    export_id: uuid.UUID,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Deletes an export and its file. One being made is stopped first."""
    export = await _owned(db, export_id, user)
    if export.status in ACTIVE_STATUSES:
        raise HTTPException(status_code=409, detail="Stop the export before deleting it.")
    await db.delete(export)
    await db.commit()
    await svc.remove_file(export_id)
