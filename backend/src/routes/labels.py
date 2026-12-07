import uuid

from fastapi import APIRouter, Body, Depends, HTTPException, Query
from sqlalchemy.ext.asyncio import AsyncSession

from src.db.session import get_db
from src.dependencies import authorize_workspace, get_current_user
from src.models.user import User
from src.schemas.label import LabelCreate, LabelResponse, LabelUpdate, LabelUsage
from src.services import label_service

router = APIRouter(prefix="/labels", tags=["labels"])


@router.get("", response_model=list[LabelResponse])
async def list_labels(
    workspace_id: uuid.UUID = Query(...),
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    await authorize_workspace(db, workspace_id, user)
    return await label_service.list_labels(db, workspace_id)


@router.post("", response_model=LabelResponse, status_code=201)
async def create_label(
    payload: LabelCreate,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    await authorize_workspace(db, payload.workspace_id, user, require_manage=True)
    try:
        return await label_service.create_label(db, payload)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post("/free-text", response_model=LabelResponse)
async def free_text_label(
    workspace_id: uuid.UUID = Query(...),
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Return the workspace's free-text label, creating it if needed.

    Open to anyone who can open the workspace, not only its managers, so an
    annotator can write text on a frame without any label set up first."""
    await authorize_workspace(db, workspace_id, user)
    return await label_service.free_text_label(db, workspace_id)


@router.get("/{label_id}", response_model=LabelResponse)
async def get_label(
    label_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    label = await label_service.get_label(db, label_id)
    if not label:
        raise HTTPException(status_code=404, detail="Label not found")
    await authorize_workspace(db, label.workspace_id, user)
    return label


@router.get("/{label_id}/usage", response_model=LabelUsage)
async def get_label_usage(
    label_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Return what deleting this label would affect (managers only).

    The sample names and counts cover every annotator's work, which blind
    annotation hides from annotators."""
    label = await label_service.get_label(db, label_id)
    if not label:
        raise HTTPException(status_code=404, detail="Label not found")
    await authorize_workspace(db, label.workspace_id, user, require_manage=True)
    return await label_service.label_usage(db, label_id)


@router.patch("/{label_id}", response_model=LabelResponse)
async def update_label(
    label_id: uuid.UUID,
    payload: LabelUpdate,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    label = await label_service.get_label(db, label_id)
    if not label:
        raise HTTPException(status_code=404, detail="Label not found")
    await authorize_workspace(db, label.workspace_id, user, require_manage=True)
    try:
        return await label_service.update_label(db, label_id, payload)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.delete("/{label_id}", status_code=204)
async def delete_label(
    label_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    label = await label_service.get_label(db, label_id)
    if not label:
        raise HTTPException(status_code=404, detail="Label not found")
    await authorize_workspace(db, label.workspace_id, user, require_manage=True)
    try:
        await label_service.delete_label(db, label_id)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.put("/reorder", response_model=list[LabelResponse])
async def reorder_labels(
    workspace_id: uuid.UUID = Query(...),
    label_ids: list[uuid.UUID] = Body(..., max_length=500),
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    await authorize_workspace(db, workspace_id, user, require_manage=True)
    return await label_service.reorder_labels(db, workspace_id, label_ids)
