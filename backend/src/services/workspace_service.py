"""Workspace CRUD plus hard-delete (cascading to its datasets and samples)."""

import uuid

from sqlalchemy import delete as sql_delete
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from src.models.dataset import Dataset, MediaKind
from src.models.workspace import Workspace
from src.services import _locks


async def list_workspaces(db: AsyncSession, org_id: uuid.UUID) -> list[Workspace]:
    stmt = (
        select(Workspace)
        .where(Workspace.organization_id == org_id)
        .order_by(Workspace.created_at.desc())
    )
    result = await db.execute(stmt)
    return list(result.scalars().all())


async def kind_counts(
    db: AsyncSession, org_ids: list[uuid.UUID]
) -> dict[uuid.UUID, dict[str, int]]:
    """How many workspaces of each kind each organization has."""
    if not org_ids:
        return {}
    rows = await db.execute(
        select(Workspace.organization_id, Workspace.kind, func.count())
        .where(Workspace.organization_id.in_(org_ids))
        .group_by(Workspace.organization_id, Workspace.kind)
    )
    out: dict[uuid.UUID, dict[str, int]] = {}
    for org_id, kind, count in rows.all():
        out.setdefault(org_id, {})[MediaKind(kind).value] = count
    return out


async def get_workspace(db: AsyncSession, workspace_id: uuid.UUID) -> Workspace | None:
    result = await db.execute(select(Workspace).where(Workspace.id == workspace_id))
    return result.scalar_one_or_none()


async def create_workspace(
    db: AsyncSession,
    org_id: uuid.UUID,
    name: str,
    slug: str,
    description: str | None = None,
    color: str | None = None,
    kind: MediaKind = MediaKind.video,
    default_base_model: str = "large",
) -> Workspace:
    ws = Workspace(
        organization_id=org_id,
        name=name,
        slug=slug,
        description=description,
        color=color,
        kind=kind,
        default_base_model=default_base_model,
    )
    # A savepoint: if the slug is taken, only this insert is undone, not the
    # caller's other work in the transaction.
    try:
        async with db.begin_nested():
            db.add(ws)
    except IntegrityError as exc:
        # The organization deleted meanwhile is not a slug clash (main.py
        # answers 404).
        if _locks.missing_reference(exc):
            raise
        raise ValueError("A workspace with this slug already exists in this organization") from exc
    return ws


class KindLocked(ValueError):
    """A workspace's kind can change only while it has no datasets, because
    its datasets contain files of its kind, and its tools and models are those
    of its kind."""


async def update_workspace(db: AsyncSession, ws: Workspace, **fields) -> Workspace:
    kind = fields.get("kind")
    if kind is not None and kind != ws.kind:
        count = await db.scalar(
            select(func.count()).select_from(Dataset).where(Dataset.workspace_id == ws.id)
        )
        if count:
            raise KindLocked(
                "This workspace has datasets, so it stays "
                f"{'a CT scans' if ws.kind == MediaKind.ct else 'a video'} workspace. "
                "Create a new workspace for the other kind."
            )
    for key, value in fields.items():
        setattr(ws, key, value)
    await db.flush()
    return ws


async def workspace_ids_for_org(db: AsyncSession, org_id) -> list[str]:
    """Ids of every workspace in an organization (for purge hooks on delete)."""
    rows = await db.execute(select(Workspace.id).where(Workspace.organization_id == org_id))
    return [str(w) for w in rows.scalars().all()]


async def delete_workspace(db: AsyncSession, ws: Workspace) -> None:
    """Permanently delete a workspace and everything under it (datasets, samples,
    annotations, labels, ...) through the database cascade, whatever stage its
    samples are at, as for an organization or a dataset. The protection
    against a misclick is the route's owner-or-admin rule and the password
    check. The caller removes the datasets' video files from disk after the
    commit."""
    await db.execute(sql_delete(Workspace).where(Workspace.id == ws.id))
    await db.flush()
