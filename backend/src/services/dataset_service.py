"""Dataset CRUD plus hard-delete and on-disk video-file purging."""

import logging
import os
import shutil
import uuid
from typing import Any

from sqlalchemy import Select, func, or_, select
from sqlalchemy import delete as sql_delete
from sqlalchemy.ext.asyncio import AsyncSession

from src.config import settings
from src.models.annotation import Annotation
from src.models.dataset import Dataset
from src.models.review import Review
from src.models.sample import Sample
from src.models.tracking import TrackedObject
from src.models.workspace import Workspace
from src.services import stored_upload

logger = logging.getLogger(__name__)


def changes_frame_rate(
    fps: float | None, source_fps: float | None, target_fps: float | None
) -> bool:
    """Whether processing with ``target_fps`` produces a stream at a different
    rate from the current one (``fps``). The rate produced is the target when
    it is below the source's rate, otherwise the source's own rate. Unknown
    rates count as a change, which is the safe answer for the callers (they
    refuse the change)."""
    source = source_fps or fps
    if fps is None or source is None:
        return True
    produced = target_fps if (target_fps and 0 < target_fps < source) else source
    return abs(produced - fps) > 0.01


def pinned_reviews_of(dataset_id: uuid.UUID) -> Select[Any]:
    """The dataset's issues pinned to a frame or a region of its video: like
    annotations, they are keyed to that video's frames."""
    return (
        select(Review.id)
        .join(Sample, Review.sample_id == Sample.id)
        .where(
            Sample.dataset_id == dataset_id,
            # "No region" is stored as JSON null, not SQL NULL (the column is
            # plain JSONB), so an IS NULL test alone would count every issue.
            or_(Review.frame_number.is_not(None), func.jsonb_typeof(Review.region) == "object"),
        )
    )


async def pinned_review_count_for_dataset(db: AsyncSession, dataset_id: uuid.UUID) -> int:
    subquery = pinned_reviews_of(dataset_id).subquery()
    return (await db.execute(select(func.count()).select_from(subquery))).scalar() or 0


async def annotation_count_for_dataset(db: AsyncSession, dataset_id: uuid.UUID) -> int:
    """How many annotations exist across all of a dataset's samples, counting
    each tracked object as one: a tracking run's results are keyed by frame
    number too, and can outlive the shapes they were tracked from.

    Used to refuse changes that would invalidate existing work: re-timing the
    video moves every annotation onto a different frame.
    """
    annotations = (
        select(func.count())
        .select_from(Annotation)
        .join(Sample, Annotation.sample_id == Sample.id)
        .where(Sample.dataset_id == dataset_id)
    )
    tracked = (
        select(func.count())
        .select_from(TrackedObject)
        .join(Sample, TrackedObject.sample_id == Sample.id)
        .where(Sample.dataset_id == dataset_id)
    )
    counted = await db.execute(select(annotations.scalar_subquery(), tracked.scalar_subquery()))
    return sum(counted.one())


async def list_datasets(
    db: AsyncSession,
    workspace_id: uuid.UUID,
    *,
    skip: int = 0,
    limit: int | None = None,
) -> list[Dataset]:
    # The id breaks ties, so pages of the list neither repeat nor skip a
    # dataset (the browser reads a workspace with many datasets page by page).
    stmt = (
        select(Dataset)
        .where(Dataset.workspace_id == workspace_id)
        .order_by(Dataset.created_at.desc(), Dataset.id)
    )
    if skip:
        stmt = stmt.offset(skip)
    if limit is not None:
        stmt = stmt.limit(limit)
    result = await db.execute(stmt)
    return list(result.scalars().all())


async def get_dataset(db: AsyncSession, dataset_id: uuid.UUID) -> Dataset | None:
    result = await db.execute(select(Dataset).where(Dataset.id == dataset_id))
    return result.scalar_one_or_none()


async def create_dataset(
    db: AsyncSession,
    workspace_id: uuid.UUID,
    name: str,
    description: str | None = None,
) -> Dataset:
    ds = Dataset(workspace_id=workspace_id, name=name, description=description)
    db.add(ds)
    await db.flush()
    return ds


async def update_dataset(db: AsyncSession, ds: Dataset, **fields) -> Dataset:
    for key, value in fields.items():
        setattr(ds, key, value)
    await db.flush()
    # Reload the server-set updated_at, which the flush left expired: the
    # response reads it (processing_idle_seconds), and a lazy load during
    # Pydantic's synchronous validation raises MissingGreenlet.
    await db.refresh(ds)
    return ds


async def delete_dataset(db: AsyncSession, ds: Dataset) -> None:
    """Permanently (hard) delete a dataset and everything beneath it.

    One ``DELETE FROM datasets`` lets the database cascade to the dataset's
    samples and, through them, their annotations, assignments, time/status logs
    and reviews (every one of those FKs is ``ON DELETE CASCADE``). The on-disk
    video files are removed separately by the caller via :func:`purge_dataset_files`
    after the transaction commits, so a failed commit never orphans the rows.
    """
    await db.execute(sql_delete(Dataset).where(Dataset.id == ds.id))
    await db.flush()


def purge_dataset_files(dataset_id: str) -> None:
    """Best-effort permanent removal of a dataset's video files from disk: the
    original upload(s) (``upload_dir/<id>_*``) and the HLS renditions + thumbnail
    (``hls_dir/<id>/``).

    Never raises: a filesystem hiccup must not fail the delete (the DB row is
    already gone). A failure leaves an orphan file, which is logged. Synchronous;
    call via ``asyncio.to_thread`` from async code so slow filesystems (EFS/NFS)
    don't block the event loop.
    """
    stored_upload.delete_uploads(dataset_id)
    # The parts of a join of clips (clip_join) that a stopped worker left.
    shutil.rmtree(os.path.join(settings.upload_dir, ".joining", dataset_id), ignore_errors=True)
    # HLS renditions and the thumbnail are in a per-dataset directory. Also
    # remove the side directories a rebuild uses until it swaps them in
    # (video_pipeline), in case a crash left one behind.
    shutil.rmtree(os.path.join(settings.hls_dir, dataset_id), ignore_errors=True)
    shutil.rmtree(os.path.join(settings.hls_dir, dataset_id + ".old"), ignore_errors=True)
    try:
        names = os.listdir(settings.hls_dir) if os.path.isdir(settings.hls_dir) else []
    except OSError:
        names = []
    for name in names:
        # Each rebuild's own side directory is "<id>.rebuild-<run>" (an
        # upload's set-aside streams "<id>.rebuild-replaced-<run>"), and each
        # scan run's "<id>.scan-<run>".
        if name.startswith((f"{dataset_id}.rebuild", f"{dataset_id}.scan-")):
            shutil.rmtree(os.path.join(settings.hls_dir, name), ignore_errors=True)


def purge_files_for_datasets(dataset_ids: list[str]) -> None:
    """Best-effort purge of every dataset's files (used when deleting a whole
    workspace or organization). Synchronous; call via ``asyncio.to_thread``."""
    for dataset_id in dataset_ids:
        purge_dataset_files(dataset_id)


async def dataset_ids_for_workspace(db: AsyncSession, workspace_id: uuid.UUID) -> list[str]:
    """The ids of every dataset under a workspace (for purging files on delete)."""
    rows = await db.execute(select(Dataset.id).where(Dataset.workspace_id == workspace_id))
    return [str(d) for d in rows.scalars().all()]


async def dataset_ids_for_org(db: AsyncSession, org_id: uuid.UUID) -> list[str]:
    """The ids of every dataset under an organization (for purging files on delete)."""
    rows = await db.execute(
        select(Dataset.id)
        .join(Workspace, Dataset.workspace_id == Workspace.id)
        .where(Workspace.organization_id == org_id)
    )
    return [str(d) for d in rows.scalars().all()]
