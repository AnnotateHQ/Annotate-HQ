"""Insights: what a workspace's annotations say about its videos
(services/insights_service). Managers only: the page reads final sets and
annotators' layers, which annotators working blind are not shown."""

import uuid

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from src.db.session import get_db
from src.dependencies import authorize_workspace, get_current_user
from src.models.user import User
from src.services import insights_service

router = APIRouter(prefix="/insights", tags=["insights"])


@router.get("")
async def workspace_insights(
    workspace_id: uuid.UUID,
    dataset_id: uuid.UUID | None = None,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
) -> dict:
    """Each sample's events and how many objects were drawn during each event:
    of the whole workspace, or of one of its datasets."""
    await authorize_workspace(db, workspace_id, user, require_manage=True)
    data = await insights_service.workspace_insights(
        db, workspace_id, [dataset_id] if dataset_id else None
    )
    await db.commit()
    return data
