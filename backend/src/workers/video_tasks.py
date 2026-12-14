import asyncio
import logging
import os
import uuid

from sqlalchemy import select, text

from src.config import settings
from src.models.dataset import Dataset, VideoStatus
from src.services import clip_join, media_words, stored_upload
from src.services.scan_service import scan_kind_of
from src.services.video_pipeline import generate_thumbnail, process_video
from src.workers.celery_app import celery_app

logger = logging.getLogger(__name__)

#: The error a dataset shows when its processing could not even start. The
#: reason goes only to the log, because it can name server files and settings.
NOT_STARTED = "Processing could not start. Use Reprocess to try again."


@celery_app.task(name="annotatehq.process_video")
def process_video_task(
    dataset_id: str,
    upload_path: str,
    *,
    reuse_rungs: bool = False,
    run_id: str | None = None,
    reprocess: bool = False,
) -> None:
    """Celery task wrapper for the video processing pipeline.

    The database URL comes from this worker's own settings, never from the
    message, because task arguments are stored on the broker in plain text.

    ``run_id`` is the run id the route set on the dataset; every write checks
    that the dataset still has it (see video_pipeline.process_video).

    The pipeline records its own failures on the dataset, so nothing is
    retried here. An exception that reaches this function (the pipeline
    failing to start at all) marks the dataset failed, so the page does not
    show ``processing`` forever.
    """
    if not os.path.exists(upload_path):
        if stored_upload.has_upload(dataset_id):
            # A later upload replaced this file and queued its own task, so
            # this message is out of date. Marking the dataset failed would
            # show an error over the newer run.
            logger.info("Skipping superseded processing task for dataset %s", dataset_id)
            return
        logger.error(
            "Source upload missing for dataset %s at %s; aborting", dataset_id, upload_path
        )
        # The wording (video or scan) comes from the stored file's name, the
        # only information available here: a scan keeps its .zip, .dcm or
        # .nii(.gz) extension.
        w = media_words.SCAN if scan_kind_of(upload_path) else media_words.VIDEO
        _mark_dataset_failed(dataset_id, f"Source {w.video} file missing", run_id)
        return

    try:
        asyncio.run(_run_pipeline(dataset_id, upload_path, reuse_rungs, run_id, reprocess))
    except Exception:
        logger.exception("process_video_task failed for dataset %s", dataset_id)
        _mark_dataset_failed(dataset_id, NOT_STARTED, run_id)


@celery_app.task(name="annotatehq.join_clips")
def join_clips_task(dataset_id: str, run_id: str) -> None:
    """Joins the clips of a dataset made from clips of other videos, then
    processes the video made (clip_join.run_join)."""
    try:
        asyncio.run(_run_join(dataset_id, run_id))
    except Exception:
        logger.exception("join_clips_task failed for dataset %s", dataset_id)
        _mark_dataset_failed(dataset_id, NOT_STARTED, run_id)


async def _run_join(dataset_id: str, run_id: str) -> None:
    """clip_join.run_join in this task's event loop, the engine disposed of
    after it, as in _run_pipeline."""
    from src.db.engine import engine

    try:
        await clip_join.run_join(dataset_id, run_id)
    finally:
        await engine.dispose()


@celery_app.task(name="annotatehq.make_thumbnail")
def make_thumbnail_task(dataset_id: str) -> None:
    """Make a ready dataset's missing thumbnail. Requested by the API, which
    does not decode uploaded files itself (see media.get_thumbnail)."""
    try:
        asyncio.run(_make_thumbnail(dataset_id))
    except Exception:
        logger.exception("Thumbnail for dataset %s failed", dataset_id)


async def _make_thumbnail(dataset_id: str) -> None:
    from src.db.engine import async_session_factory, engine

    try:
        async with async_session_factory() as db:
            row = (
                await db.execute(
                    select(
                        Dataset.video_status, Dataset.duration_seconds, Dataset.processing_run
                    ).where(Dataset.id == uuid.UUID(dataset_id))
                )
            ).first()
        if row is None or row[0] != VideoStatus.ready:
            return
        source = await asyncio.to_thread(stored_upload.newest_upload, dataset_id)
        if source is None:
            return
        made = await generate_thumbnail(dataset_id, source, row[1] or 0)
        # Check again once the thumbnail is made. If the dataset was deleted,
        # or given a new video (a new run, even under the same file name) in
        # the meantime, the thumbnail of the previous video is removed.
        async with async_session_factory() as db:
            still = (
                await db.execute(
                    select(
                        Dataset.video_status, Dataset.video_filename, Dataset.processing_run
                    ).where(Dataset.id == uuid.UUID(dataset_id))
                )
            ).first()
        if made and (
            still is None
            or still[0] != VideoStatus.ready
            or still[2] != row[2]
            or not source.endswith(f"_{still[1]}")
        ):
            thumb = os.path.join(settings.hls_dir, dataset_id, "thumbnail.jpg")
            await asyncio.to_thread(stored_upload.remove_quietly, thumb)
    finally:
        await engine.dispose()


async def _run_pipeline(
    dataset_id: str,
    upload_path: str,
    reuse_rungs: bool,
    run_id: str | None,
    reprocess: bool = False,
) -> None:
    """Run the shared processing pipeline inside this task's event loop, then
    close the engine's pooled connections before the loop ends.

    Each Celery task gets a fresh loop from ``asyncio.run``, but the module
    global engine keeps pooled asyncpg connections bound to whichever loop
    created them, so without the dispose the second task in a worker process
    would pick up a dead-loop connection and fail with "attached to a
    different loop". The API's in-process fallback never runs this wrapper,
    so its long-lived engine is untouched.
    """
    from src.db.engine import engine

    try:
        await process_video(
            dataset_id,
            upload_path,
            reuse_rungs=reuse_rungs,
            run_id=run_id,
            reprocess=reprocess,
        )
    finally:
        await engine.dispose()


def _mark_dataset_failed(dataset_id: str, message: str, run_id: str | None = None) -> None:
    """Best-effort database update that sets a dataset to error status.

    Uses the same asyncpg driver as the rest of the codebase (a sync engine
    would need psycopg2, which the image deliberately does not ship) inside a
    private event loop, since this runs in a Celery prefork worker with no loop.
    """
    try:
        asyncio.run(_mark_dataset_failed_async(dataset_id, message, run_id))
    except Exception:
        logger.exception("Failed to mark dataset %s as failed", dataset_id)


async def _mark_dataset_failed_async(
    dataset_id: str, message: str, run_id: str | None = None
) -> None:
    # The shared engine, disposed of before this task's event loop ends, as in
    # _run_pipeline.
    from src.db.engine import engine

    # Only the run that owns the dataset may mark it failed. A message without
    # a run id may only mark a dataset that no run owns.
    fence = "processing_run = :run" if run_id is not None else "processing_run IS NULL"
    try:
        async with engine.begin() as conn:
            await conn.execute(
                # Only a dataset still waiting on a run is marked. One that is
                # ready, or was reset in the meantime, is left alone.
                text(
                    "UPDATE datasets "
                    "SET video_status = 'error', video_error = :msg, "
                    "video_error_retryable = true, hls_path = NULL "
                    "WHERE id = :id AND video_status IN ('uploading', 'processing') "
                    f"AND {fence}"
                ),
                {
                    "msg": message,
                    "id": uuid.UUID(dataset_id),
                    **({"run": uuid.UUID(run_id)} if run_id is not None else {}),
                },
            )
    finally:
        await engine.dispose()
