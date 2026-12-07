"""Export for training, made in the tracking worker's process.

An export reads the annotations of a whole workspace and frames from the
playable streams, the same reads Track and Detect make, so it runs here, with
the app's database account. The video worker's account sees only the videos
being processed (db/worker_role.py), so an export made there would be refused.

Each pass makes the export that has waited longest, from start to end
(services/training_export_service.build). The export records its own progress
and outcome; an export left running by a restart is marked failed by
training_export_service.mark_stale.
"""

import asyncio
import logging
import uuid

from sqlalchemy import select

from src.db.engine import async_session_factory
from src.models.training_export import TrainingExport
from src.services import training_export_service
from src.workers.tracker_common import IDLE_SECONDS, WAIT_SECONDS

logger = logging.getLogger(__name__)


async def next_queued() -> uuid.UUID | None:
    """The export that has waited longest, if any."""
    async with async_session_factory() as db:
        return (
            await db.execute(
                select(TrainingExport.id)
                .where(TrainingExport.status == "queued")
                .order_by(TrainingExport.created_at, TrainingExport.id)
                .limit(1)
            )
        ).scalar_one_or_none()


class ExportWorker:
    def __init__(self, stopping: asyncio.Event) -> None:
        self.stopping = stopping

    async def one_pass(self) -> float:
        """Makes the export that has waited longest. Returns how long to wait
        before the next pass."""
        export_id = await next_queued()
        if export_id is None:
            return IDLE_SECONDS
        await training_export_service.build(export_id)
        return 0.0

    async def run_forever(self) -> None:
        logger.info("export worker started")
        while not self.stopping.is_set():
            try:
                pause = await self.one_pass()
            except Exception:
                # Most likely the database is unreachable. An export that was
                # being made is marked failed later (mark_stale).
                logger.exception("export worker pass failed")
                pause = WAIT_SECONDS
            if pause:
                try:
                    await asyncio.wait_for(self.stopping.wait(), pause)
                except TimeoutError:
                    pass
