"""Who is using AI from the editor right now, and the background runs that
give way to them.

An AI Segment click, and a Propagate (its start, and the editor's checks on
it while it runs), note the person for WINDOW_SECONDS. While anyone is noted,
tracking and detection runs wait between their pieces of work (people go
first, GiveWay), and everyone sees how many people are using AI Segment in
the editor's status bar.

The record is kept in the job queue's Redis, the one the tracking worker can
reach (the main Redis is out of its reach on purpose).
"""

import logging
import time
import uuid
from collections.abc import Callable, Collection
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import case, update

from src.db.engine import async_session_factory
from src.models.tracking import ACTIVE
from src.redis_client import REDIS_ERRORS, get_queue_redis

logger = logging.getLogger(__name__)

#: How long a click or a Propagate counts as someone using AI.
WINDOW_SECONDS = 20
#: The longest a background run waits for people: then one piece of it runs,
#: and the next may wait again.
MAX_WAIT_SECONDS = 180
#: How often a waiting worker looks again.
CHECK_SECONDS = 3.0
#: How every text of a paused run starts (paused_words), so that resume_runs
#: finds them.
PAUSED = "Paused"
#: What pauses a run: the editor's AI Segment and Propagate (note_use).
_WHAT = "AI Segment or Propagate"
_KEY = "annotatehq:ai:people"


def paused_words(you: bool, others: int) -> str:
    """What a paused run says to its owner: whether they pause it themselves
    (``you``), and how many other people do. Their own use pauses it too."""
    if you and not others:
        return f"{PAUSED} while you use {_WHAT}"
    noun = "person" if others == 1 else "people"
    if you:
        return f"{PAUSED}: you and {others} other {noun} are using {_WHAT}"
    verb = "is" if others == 1 else "are"
    return f"{PAUSED}: {others} {noun} {verb} using {_WHAT}"


async def note_use(user_id: uuid.UUID | str) -> None:
    """Note that this person is using AI now. Best effort: without the store,
    background runs do not wait."""
    r = get_queue_redis()
    try:
        await r.zadd(_KEY, {str(user_id): time.time()})
        await r.expire(_KEY, 3600)
    except REDIS_ERRORS:
        logger.warning("AI use: Redis failed")


async def people_using_ai_ids() -> set[str]:
    """The ids of the people who used AI from the editor in the last
    WINDOW_SECONDS (none when the store cannot be reached)."""
    r = get_queue_redis()
    try:
        await r.zremrangebyscore(_KEY, "-inf", time.time() - WINDOW_SECONDS)
        members = await r.zrange(_KEY, 0, -1)
    except REDIS_ERRORS:
        return set()
    return {m.decode() if isinstance(m, bytes) else str(m) for m in members}


async def people_using_ai() -> int:
    """How many people used AI from the editor in the last WINDOW_SECONDS (0
    when the store cannot be reached)."""
    return len(await people_using_ai_ids())


class GiveWay:
    """For a worker of background runs: whether its next piece of work waits
    for the people using AI. It waits while anyone is, for at most
    MAX_WAIT_SECONDS; then one piece runs, and the next may wait again. A
    piece already running is never interrupted."""

    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._since: float | None = None

    def waits(self, people: int) -> bool:
        if not people:
            self._since = None
            return False
        now = self._clock()
        if self._since is None:
            self._since = now
        if now - self._since < MAX_WAIT_SECONDS:
            return True
        self._since = None
        return False

    def reset(self) -> None:
        """Forget the wait so far (there was no run to wait)."""
        self._since = None


async def pause_runs(model: Any, people: Collection[str], *where: Any) -> int:
    """Mark the active runs of ``model`` (TrackingRun or DetectionRun) that no
    worker is processing, and that match ``where``, as waiting for ``people``
    (their ids). Each run says whether its owner is one of them, and how many
    others are. Returns how many runs there are."""
    now = datetime.now(UTC)
    owners = []
    for p in people:
        try:
            owners.append(uuid.UUID(p))
        except ValueError:
            continue
    count = len(people)
    words: Any = paused_words(False, count)
    if owners:
        words = case(
            (model.created_by_id.in_(owners), paused_words(True, count - 1)),
            else_=words,
        )
    async with async_session_factory() as db:
        paused = await db.execute(
            update(model)
            .where(
                model.status.in_(ACTIVE),
                model.lease_until.is_(None) | (model.lease_until < now),
                *where,
            )
            .values(waiting_for=words)
            .returning(model.id)
        )
        count = len(paused.all())
        await db.commit()
    return count


async def resume_runs(model: Any) -> None:
    """Clear the waiting-for-people mark of the runs of ``model``."""
    async with async_session_factory() as db:
        await db.execute(
            update(model).where(model.waiting_for.startswith(PAUSED)).values(waiting_for=None)
        )
        await db.commit()
