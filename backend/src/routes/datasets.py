import asyncio
import uuid
from typing import Annotated

from fastapi import APIRouter, Body, Depends, Query, status
from sqlalchemy.ext.asyncio import AsyncSession

from src.audit import audit
from src.db.session import get_db
from src.dependencies import (
    authorize_dataset,
    authorize_workspace,
    confirm_deletion,
    get_current_user,
)
from src.models.user import User
from src.schemas.common import MAX_INT32
from src.schemas.dataset import (
    DatasetCreateRequest,
    DatasetResponse,
    DatasetUpdateRequest,
    DeleteDatasetRequest,
)
from src.services import dataset_service as ds_svc
from src.services import stored_upload

router = APIRouter(prefix="/datasets", tags=["datasets"])


@router.get("", response_model=list[DatasetResponse])
async def list_datasets(
    workspace_id: uuid.UUID,
    skip: int = Query(0, ge=0, le=MAX_INT32),
    limit: int = Query(200, ge=1, le=1000),
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    await authorize_workspace(db, workspace_id, current_user)
    return await ds_svc.list_datasets(db, workspace_id, skip=skip, limit=limit)


@router.post("", response_model=DatasetResponse, status_code=status.HTTP_201_CREATED)
async def create_dataset(
    workspace_id: uuid.UUID,
    body: DatasetCreateRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    await authorize_workspace(db, workspace_id, current_user, require_manage=True)
    ds = await ds_svc.create_dataset(db, workspace_id, body.name, body.description)
    return ds


@router.get("/{dataset_id}", response_model=DatasetResponse)
async def get_dataset(
    dataset_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    ds = await authorize_dataset(db, dataset_id, current_user)
    version = await asyncio.to_thread(stored_upload.video_version, str(ds.id))
    return DatasetResponse.model_validate(ds).model_copy(update={"video_version": version})


@router.patch("/{dataset_id}", response_model=DatasetResponse)
async def update_dataset(
    dataset_id: uuid.UUID,
    body: DatasetUpdateRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    ds = await authorize_dataset(db, dataset_id, current_user, require_manage=True)
    return await ds_svc.update_dataset(db, ds, **body.model_dump(exclude_unset=True))


@router.delete("/{dataset_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_dataset(
    dataset_id: uuid.UUID,
    body: Annotated[DeleteDatasetRequest | None, Body()] = None,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    ds = await authorize_dataset(db, dataset_id, current_user, require_manage=True)
    # Requires the caller's own password (see DeleteDatasetRequest), superusers
    # included.
    await confirm_deletion(current_user, body.password if body else None)
    await ds_svc.delete_dataset(db, ds)
    # Commit the row removal BEFORE touching disk: if the commit fails we must
    # not have deleted the video files. The on-disk purge is best-effort.
    await db.commit()
    audit("delete_dataset", dataset=dataset_id, workspace=ds.workspace_id)
    await asyncio.to_thread(ds_svc.purge_dataset_files, str(dataset_id))
