"""Shared concurrency primitives for the service layer.

Currently exposes a Postgres advisory-lock helper keyed by Sample UUID,
used to serialise concurrent writers against the same sample (annotation
save, assignment change, status transition).
"""

from __future__ import annotations

import uuid

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession


def sample_busy(exc: BaseException) -> bool:
    """Whether an error means the sample is busy with another change: the wait
    for its lock, or for a row locked by another transaction, ran out
    (lock_timeout). The workers try again later instead of failing their run."""
    if isinstance(exc, HTTPException):
        return exc.status_code == 503
    if isinstance(exc, DBAPIError):
        code = getattr(exc.orig, "sqlstate", None) or getattr(exc.orig, "pgcode", None)
        return code == "55P03" or "lock timeout" in str(exc).lower()
    return False


def missing_reference(exc: BaseException) -> bool:
    """Whether an error is an insert or update that refers to a row that does
    not exist (foreign_key_violation): a row another request deleted after
    this one read it, such as a comment sent while its issue is deleted."""
    if not isinstance(exc, DBAPIError):
        return False
    code = getattr(exc.orig, "sqlstate", None) or getattr(exc.orig, "pgcode", None)
    return code == "23503" and "insert or update" in str(exc.orig)


async def acquire_live_sample_lock(db: AsyncSession, sample_id: uuid.UUID) -> None:
    """acquire_sample_lock, then check that the sample still exists. Deleting a
    sample takes the same lock, so a request that waited behind the delete
    gets a 404 instead of failing on the missing row."""
    from sqlalchemy import select

    from src.models.sample import Sample

    await acquire_sample_lock(db, sample_id)
    if (await db.execute(select(Sample.id).where(Sample.id == sample_id))).first() is None:
        raise HTTPException(status_code=404, detail="Sample not found")


async def acquire_sample_lock(db: AsyncSession, sample_id: uuid.UUID) -> None:
    """Take a transaction-scoped advisory lock keyed by ``sample_id``. The
    lock is released automatically when the surrounding transaction commits
    or rolls back.
    """
    hi = (sample_id.int >> 64) & 0x7FFFFFFFFFFFFFFF
    lo = sample_id.int & 0x7FFFFFFFFFFFFFFF
    # Bound the wait so a stuck transaction cannot block request workers
    # indefinitely; the caller gets a clean 503 instead.
    await db.execute(text("SET LOCAL lock_timeout = '5s'"))
    try:
        await db.execute(
            text("SELECT pg_advisory_xact_lock(:hi, :lo)"),
            {"hi": int(hi % 2147483647), "lo": int(lo % 2147483647)},
        )
    except DBAPIError as exc:
        # 55P03, lock_not_available: the wait ran out. That means "busy, try
        # again", which the client can act on, so it becomes a 503.
        code = getattr(exc.orig, "sqlstate", None) or getattr(exc.orig, "pgcode", None)
        if code == "55P03" or "lock timeout" in str(exc).lower():
            raise HTTPException(
                status_code=503,
                detail="This sample is busy with another change. Try again in a moment.",
                headers={"Retry-After": "2"},
            ) from exc
        raise
    # The five-second limit is for this wait only. SET LOCAL lasts for the
    # whole transaction, so without this reset every later lock wait in it (a
    # label row, a row being updated) would also time out after five seconds
    # and fail the request.
    await db.execute(text("SET LOCAL lock_timeout = DEFAULT"))
