"""What the three kinds of AI run on a sample (Track, Detect and
TotalSegmentator) have in common in the API: stopping a run, and the
caller's latest run on a sample."""

import uuid
from datetime import UTC, datetime
from typing import TypeVar

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from src.models.detection import DetectionRun
from src.models.segment import SegmentRun
from src.models.tracking import ACTIVE, TrackingRun, TrackingStatus

Run = TypeVar("Run", TrackingRun, DetectionRun, SegmentRun)


async def stop_run(db: AsyncSession, run: TrackingRun | DetectionRun | SegmentRun) -> None:
    """Stop a run. A run no worker is processing stops now; one a worker has
    leased, or a TotalSegmentator run with a job in its service, is asked to
    stop, and its worker ends it. The run is read again
    under a row lock: otherwise a worker that claimed the run after it was
    read would continue with a run marked stopped."""
    await db.refresh(run, with_for_update=True)
    if run.status not in ACTIVE:
        return
    leased = run.lease_until is not None and run.lease_until > datetime.now(UTC)
    # A TotalSegmentator run that has started a job in its service is ended
    # by its worker, which cancels the job; stopped here, the job would go on.
    if leased or (isinstance(run, SegmentRun) and run.job_id is not None):
        run.stop_requested = True
    else:
        run.status = TrackingStatus.stopped
        run.finished_at = datetime.now(UTC)
        run.waiting_for = None


async def latest_on_sample(
    db: AsyncSession, model: type[Run], sample_id: uuid.UUID, user_id: uuid.UUID
) -> Run | None:
    """The person's latest run of this kind on the sample."""
    return (
        await db.execute(
            select(model)
            .where(model.sample_id == sample_id, model.created_by_id == user_id)
            .order_by(model.created_at.desc())
            .limit(1)
        )
    ).scalar_one_or_none()
