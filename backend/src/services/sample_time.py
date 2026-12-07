"""Per-(sample, user) active-time tracking, attributed to the user not a role."""

import math
import uuid
from datetime import timedelta

from sqlalchemy import bindparam, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from src.models.sample import Sample

#: The most one report adds (the editor reports every 60 s, and when the page
#: is left).
MAX_REPORT_SECONDS = 3600
#: Time not yet reported that a report may still add, beyond the time since
#: the last one: it covers the delay between the editor counting a minute and
#: the server receiving it, and two reports sent close together.
GRACE_SECONDS = 120


async def update_time_spent(
    db: AsyncSession, sample: Sample, seconds: int, last_frame: int | None = None
) -> Sample:
    """Add ``seconds`` (already checked by record_user_time) to the sample's
    total. An atomic SQL increment avoids the read-modify-write race when
    two tabs report time for the same sample at once."""
    values: dict = {"time_spent_seconds": Sample.time_spent_seconds + bindparam("s")}
    params: dict = {"s": int(seconds)}
    if last_frame is not None:
        values["last_frame"] = bindparam("lf")
        params["lf"] = int(last_frame)
    await db.execute(
        update(Sample).where(Sample.id == sample.id).values(**values),
        params,
    )
    await db.refresh(sample, attribute_names=["time_spent_seconds", "last_frame"])
    return sample


async def record_user_time(
    db: AsyncSession,
    sample: Sample,
    user_id: uuid.UUID,
    seconds: int,
    last_frame: int | None = None,
) -> int:
    """Accumulate active time for (sample, user) and return that user's new total.

    Time is keyed by user, not role, so it stays with the user across role
    changes. The per-sample total (``Sample.time_spent_seconds``) is updated
    too, for the dashboard and statistics.

    A report adds at most an hour, and at most the time since the person's
    last report plus GRACE_SECONDS, so no client can record more time than
    has passed. The row's ``updated_at`` is how far the counting has got: it
    moves on by the seconds added, and never lags the clock by more than
    GRACE_SECONDS.
    """
    from sqlalchemy.dialects.postgresql import insert as pg_insert

    from src.models.sample_time_log import SampleTimeLog

    seconds = max(0, min(int(seconds or 0), MAX_REPORT_SECONDS))
    lf = int(last_frame) if last_frame is not None else 0
    grace = timedelta(seconds=GRACE_SECONDS)
    # A report without a position keeps the position already saved, instead
    # of resetting it to 0 and reopening the sample at its start.
    position = {"last_frame": lf} if last_frame is not None else {}
    locked = (
        select(SampleTimeLog.id, func.extract("epoch", func.now() - SampleTimeLog.updated_at))
        .where(SampleTimeLog.sample_id == sample.id, SampleTimeLog.user_id == user_id)
        .with_for_update()
    )
    row = (await db.execute(locked)).first()
    if row is None:
        # The first report. Of two sent at once, the one that comes second
        # finds the row and is limited like any later report.
        stmt = (
            pg_insert(SampleTimeLog)
            .values(
                sample_id=sample.id,
                user_id=user_id,
                seconds=seconds,
                last_frame=lf,
                updated_at=func.now() - grace,
            )
            .on_conflict_do_nothing(constraint="uq_sample_user_time")
            .returning(SampleTimeLog.seconds)
        )
        inserted = (await db.execute(stmt)).scalar_one_or_none()
        if inserted is not None:
            await update_time_spent(db, sample, seconds, last_frame)
            return inserted
        row = (await db.execute(locked)).one()
    log_id, since = row
    seconds = min(seconds, max(0, math.floor(since)))
    my_total = (
        await db.execute(
            update(SampleTimeLog)
            .where(SampleTimeLog.id == log_id)
            .values(
                seconds=SampleTimeLog.seconds + seconds,
                updated_at=func.greatest(
                    SampleTimeLog.updated_at + timedelta(seconds=seconds), func.now() - grace
                ),
                **position,
            )
            .returning(SampleTimeLog.seconds)
        )
    ).scalar_one()
    # Keep the per-sample aggregate in sync (statistics/dashboard read it).
    await update_time_spent(db, sample, seconds, last_frame)
    return my_total


async def get_user_time(db: AsyncSession, sample_id: uuid.UUID, user_id: uuid.UUID) -> dict:
    """Return the current user's accumulated time + last position on a sample."""
    from src.models.sample_time_log import SampleTimeLog

    row = (
        await db.execute(
            select(SampleTimeLog.seconds, SampleTimeLog.last_frame).where(
                SampleTimeLog.sample_id == sample_id,
                SampleTimeLog.user_id == user_id,
            )
        )
    ).first()
    if row is None:
        return {"seconds": 0, "last_frame": 0}
    return {"seconds": row[0], "last_frame": row[1]}


async def list_time_logs(db: AsyncSession, sample_id: uuid.UUID) -> list[dict]:
    """Per-user time breakdown for a sample (for reviewers/managers/stats)."""
    from src.models.sample_time_log import SampleTimeLog
    from src.models.user import User

    rows = (
        await db.execute(
            select(
                SampleTimeLog.user_id,
                SampleTimeLog.seconds,
                SampleTimeLog.last_frame,
                User.full_name,
            )
            .join(User, User.id == SampleTimeLog.user_id, isouter=True)
            .where(SampleTimeLog.sample_id == sample_id)
            .order_by(SampleTimeLog.seconds.desc())
        )
    ).all()
    return [
        {"user_id": str(uid), "full_name": name or "Unknown", "seconds": secs, "last_frame": lf}
        for uid, secs, lf, name in rows
    ]
