"""Purges of a deleted workspace's models that are tried until they finish.

Deleting a workspace or an organization removes the workspaces' models from
the AI service after the deletion is committed. If the service is down then
(it restarts, or is busy), the models would stay in its store for good, with
the names of the samples they were trained on, and a training left running
would write one more. So the deletion records each workspace as owed in the
same transaction (record), the purge runs after the commit (purge), and a
workspace whose purge did not finish stays owed. Every API process tries the
owed ones again from time to time (retry_loop), one process at a time.
"""

import asyncio
import logging
import uuid
from collections.abc import Iterable
from datetime import UTC, datetime, timedelta

from sqlalchemy import delete, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from src.db.engine import async_session_factory
from src.models.owed_purge import OwedPurge
from src.services import one_at_a_time, sam2_gateway

logger = logging.getLogger(__name__)

#: How often each API process looks for purges that are due.
CHECK_SECONDS = 5 * 60
#: The wait before the next try grows with each try that does not finish,
#: from FIRST_WAIT up to LONGEST_WAIT.
FIRST_WAIT = timedelta(minutes=5)
LONGEST_WAIT = timedelta(hours=6)


def _wait_after(tries: int) -> timedelta:
    return min(FIRST_WAIT * 2 ** min(tries, 10), LONGEST_WAIT)


async def record(db: AsyncSession, workspace_ids: Iterable[uuid.UUID | str]) -> None:
    """Record the purge of these workspaces' models as owed, in the caller's
    transaction (the deletion's), so it is not lost if the process stops
    before the purge runs."""
    rows = [{"workspace_id": uuid.UUID(str(w))} for w in workspace_ids]
    if rows:
        await db.execute(insert(OwedPurge).values(rows).on_conflict_do_nothing())


async def purge(workspace_ids: Iterable[uuid.UUID | str]) -> None:
    """Purge these workspaces' models now; those whose purge finished are no
    longer owed, the others are tried again later."""
    ids = [str(w) for w in workspace_ids]
    if not ids:
        return
    _deleted, unfinished = await sam2_gateway.purge_models_of(ids)
    await _settle(ids, unfinished)


async def _settle(ids: list[str], unfinished: set[str]) -> None:
    done = [uuid.UUID(w) for w in ids if w not in unfinished]
    left = [uuid.UUID(w) for w in ids if w in unfinished]
    async with async_session_factory() as db:
        if done:
            await db.execute(delete(OwedPurge).where(OwedPurge.workspace_id.in_(done)))
        if left:
            owed = (
                await db.execute(select(OwedPurge).where(OwedPurge.workspace_id.in_(left)))
            ).scalars()
            now = datetime.now(UTC)
            for row in owed:
                await db.execute(
                    update(OwedPurge)
                    .where(OwedPurge.workspace_id == row.workspace_id)
                    .values(tries=row.tries + 1, next_try=now + _wait_after(row.tries))
                )
        await db.commit()


async def retry_due() -> int:
    """Try again the owed purges that are due. Returns how many were tried
    (0 when another process is trying them now)."""
    try:
        async with one_at_a_time.claim("owed-purges"):
            async with async_session_factory() as db:
                due = list(
                    (
                        await db.execute(
                            select(OwedPurge.workspace_id).where(
                                OwedPurge.next_try <= datetime.now(UTC)
                            )
                        )
                    ).scalars()
                )
            if due:
                logger.info("Trying again the purge of the models of %d workspace(s)", len(due))
                await purge(due)
            return len(due)
    except one_at_a_time.Busy:
        return 0


async def retry_loop() -> None:
    """Run retry_due every CHECK_SECONDS for the life of the process."""
    while True:
        await asyncio.sleep(CHECK_SECONDS)
        try:
            await retry_due()
        except Exception:
            logger.warning("Trying the owed purges again failed", exc_info=True)
