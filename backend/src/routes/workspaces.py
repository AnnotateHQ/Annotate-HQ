import asyncio
import uuid
from typing import Annotated

from fastapi import APIRouter, Body, Depends, HTTPException, status
from sqlalchemy.ext.asyncio import AsyncSession

from src import error_codes
from src.audit import audit
from src.db.session import get_db
from src.dependencies import (
    authorize_organization,
    authorize_workspace,
    confirm_deletion,
    get_current_user,
    release_transaction,
)
from src.models.organization import MemberRole
from src.models.user import User
from src.schemas.workspace import (
    DeleteWorkspaceRequest,
    WorkspaceCreateRequest,
    WorkspaceResponse,
    WorkspaceUpdateRequest,
)
from src.services import dataset_service as ds_svc
from src.services import organization_service as org_svc
from src.services import owed_purges, sam2_gateway, training_export_service
from src.services import workspace_service as ws_svc
from src.services.errors import Refusal

router = APIRouter(prefix="/workspaces", tags=["workspaces"])


@router.get("", response_model=list[WorkspaceResponse])
async def list_workspaces(
    organization_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    # A superuser can read every organization's workspaces, as they can read
    # each workspace (authorize_workspace); the organization's page lists them
    # from here.
    if not current_user.is_superuser:
        role = await org_svc.get_member_role(db, organization_id, current_user.id)
        if role is None:
            raise Refusal(403, "Not a member of this organization", error_codes.NOT_MEMBER)
    return await ws_svc.list_workspaces(db, organization_id)


@router.post("", response_model=WorkspaceResponse, status_code=status.HTTP_201_CREATED)
async def create_workspace(
    organization_id: uuid.UUID,
    body: WorkspaceCreateRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    await authorize_organization(db, organization_id, current_user, require_manage=True)
    # The AI service may take ten seconds to answer, so the database
    # connection is released first. On a computer with no GPU, SAM2's Large
    # model takes four times as long as Small for much the same outlines, so a
    # new workspace starts on Small there, and on Large where there is a GPU or
    # where the AI service does not report its device.
    await release_transaction(db)
    device = (await sam2_gateway.get_status()).get("device")
    try:
        ws = await ws_svc.create_workspace(
            db,
            organization_id,
            body.name,
            body.slug,
            body.description,
            body.color,
            body.kind,
            default_base_model="small" if device == "cpu" else "large",
        )
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    return ws


@router.get("/{workspace_id}", response_model=WorkspaceResponse)
async def get_workspace(
    workspace_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    return await authorize_workspace(db, workspace_id, current_user)


@router.patch("/{workspace_id}", response_model=WorkspaceResponse)
async def update_workspace(
    workspace_id: uuid.UUID,
    body: WorkspaceUpdateRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    ws = await authorize_workspace(db, workspace_id, current_user, require_manage=True)
    try:
        return await ws_svc.update_workspace(db, ws, **body.model_dump(exclude_unset=True))
    except ws_svc.KindLocked as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc


@router.delete("/{workspace_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_workspace(
    workspace_id: uuid.UUID,
    body: Annotated[DeleteWorkspaceRequest | None, Body()] = None,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    ws = await authorize_workspace(db, workspace_id, current_user, require_manage=True)
    # Stricter than the usual manager check. Deleting a workspace destroys every
    # dataset, sample and annotation in it, which is a different kind of act
    # from running the work inside it: a manager runs the work every day but is
    # not necessarily the person who decides to end the project.
    if not current_user.is_superuser:
        role = await org_svc.get_member_role(db, ws.organization_id, current_user.id)
        if role not in (MemberRole.owner, MemberRole.admin):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Only the organization's owner or an admin can delete a workspace",
            )
    # Superusers too: the password protects against a borrowed session
    # deleting a whole project.
    await confirm_deletion(current_user, body.password if body else None)
    # Capture the dataset ids before the delete cascades them away, so we can
    # purge their video files once the DB delete is committed.
    dataset_ids = await ds_svc.dataset_ids_for_workspace(db, ws.id)
    export_ids = await training_export_service.export_ids_for_workspace(db, ws.id)
    await ws_svc.delete_workspace(db, ws)
    await owed_purges.record(db, [workspace_id])
    await db.commit()
    audit("delete_workspace", workspace=workspace_id, organization=ws.organization_id)
    await asyncio.to_thread(ds_svc.purge_files_for_datasets, dataset_ids)
    await training_export_service.remove_files(export_ids)
    # Remove the workspace's fine-tuned models from the SAM2 store, so their
    # .torch checkpoints are not left on the model volume; tried again later
    # if the AI service does not answer. Last, as in the organization's
    # delete: it waits on the AI service.
    await owed_purges.purge([workspace_id])
