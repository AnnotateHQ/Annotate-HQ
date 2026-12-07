"""The tracking worker: follows every object of a sample through its video on
the server, with no browser open.

Run as its own process (the `tracker` service):

    python -m src.workers.tracker

The worker runs one loop and processes one chunk at a time. Each pass picks the
next run in turn (_claim: a run whose frames are all done first, then the
person who has waited longest), tracks one chunk of it, and writes the results
and the run's new position in one transaction. There is no other state: after a
restart, a crash, or when a run's turn comes round again, the same code reads
the run from the database and continues from its last finished frame.

A chunk is as many frames as the AI service has room for (at most
`chunk_frames`, and no more than the service reports it can take right now).
The next chunk starts from the masks of the previous chunk's last frame.

A run goes forward only, from the first frame each object is drawn on to the
end of the frame range, then checks the result (tracking_quality). Nothing the
model found is removed, and the check only reports what looks wrong. The only
change made to the model's output: shapes of the same label where one lies
inside the other on a frame are joined into one outline (tracking_join).
Whether an object is visible on a frame is left to the model: an object the
model loses has no shape on that frame, is still being tracked, and gets
shapes again when the model finds it.
"""

import asyncio
import logging
import os
import signal
import socket
import time
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta

from sqlalchemy import ColumnElement, case, select, true, update

from src.config import settings
from src.db.engine import async_session_factory, engine
from src.logging_config import configure_logging
from src.models.tracking import ACTIVE, TrackingPhase, TrackingRun, TrackingStatus
from src.services import ai_use, media_words
from src.services._locks import sample_busy
from src.services.stream_frames import StreamUnreadable
from src.services.tracking_ai import (
    AIOutOfMemory,
    AIRefused,
    AIUnavailable,
    Interrupted,
    SessionLost,
    TrackingAI,
)
from src.workers.detector import DetectWorker
from src.workers.exporter import ExportWorker
from src.workers.segmenter import SegmentWorker
from src.workers.tracker_chunk import do_chunk
from src.workers.tracker_commit import finish, set_waiting, shrink
from src.workers.tracker_common import (
    BUSY_SECONDS,
    IDLE_SECONDS,
    LEASE_SECONDS,
    MAX_ATTEMPTS,
    MAX_NEAR_MISSES,
    WAIT_SECONDS,
    CannotGoOn,
    RunGone,
    RunMovedOn,
    StopAsked,
    VideoBusy,
    kind_of_run,
    last_turn_of_owner,
)

logger = logging.getLogger(__name__)


def _finishing() -> ColumnElement[bool]:
    """A run whose frames are all done: what is left of it reads no frames
    and does not use the AI service."""
    return (TrackingRun.phase == TrackingPhase.tidying.value) | (
        (TrackingRun.frames_done > 0) & (TrackingRun.frames_done >= TrackingRun.frames_total)
    )


async def _claim(worker: str, finishing_only: bool = False) -> uuid.UUID | None:
    """Claim the run whose owner has waited longest, and among that owner's
    runs the one that has waited longest (only a run whose frames are all
    done, with ``finishing_only``).

    Runs take turns chunk by chunk, so a long video does not keep a short one
    waiting for hours. A run whose frames are all done goes first: what is
    left of it takes seconds, and its shapes stay locked until it ends.
    tracking_eta.schedule simulates this order, so a change to one must also
    be made to the other."""
    now = datetime.now(UTC)
    finishing = _finishing()
    async with async_session_factory() as db:
        run = (
            await db.execute(
                select(TrackingRun)
                .where(
                    TrackingRun.status.in_(ACTIVE),
                    (TrackingRun.lease_until.is_(None)) | (TrackingRun.lease_until < now),
                    finishing if finishing_only else true(),
                )
                .order_by(
                    case((finishing, 0), else_=1),
                    last_turn_of_owner(TrackingRun).asc().nulls_first(),
                    TrackingRun.last_chunk_at.asc().nulls_first(),
                    TrackingRun.created_at,
                )
                .limit(1)
                .with_for_update(skip_locked=True, of=TrackingRun)
            )
        ).scalar_one_or_none()
        if run is None:
            return None
        run.status = TrackingStatus.running
        run.lease_until = now + timedelta(seconds=LEASE_SECONDS)
        if run.started_at is None:
            run.started_at = now
        await db.commit()
        logger.debug("%s took run %s", worker, run.id)
        return run.id


def _near_miss(exc: AIOutOfMemory) -> bool:
    """True when the AI service refused the chunk by only a few frames: its free
    memory dropped slightly between the memory query and the chunk, so the
    chunk is not really too large."""
    if exc.asked is None or exc.fits is None:
        return False
    return 0 < exc.asked - exc.fits <= max(5, exc.asked // 10)


class Worker:
    #: Seconds between checks of the run (stop requested, run deleted) while a
    #: chunk is tracked.
    look_seconds = 5.0

    def __init__(self, ai: TrackingAI | None = None) -> None:
        self.name = f"{socket.gethostname()}-{os.getpid()}"
        self.ai = ai or TrackingAI()
        self.stopping = asyncio.Event()
        self.min_chunk = settings.tracking_min_chunk_frames
        self.attempts: dict[uuid.UUID, int] = {}
        # Chunks refused by only a few frames in a row, per run (see _near_miss).
        self.near_misses: dict[uuid.UUID, int] = {}
        # People go first (ai_use.GiveWay). True until the first pass clears
        # any mark left by an earlier start.
        self.give_way = ai_use.GiveWay()
        self.paused = True

    async def _hold(self, run_id: uuid.UUID) -> None:
        """Renew the lease for as long as a chunk takes, including the time
        spent reading and loading its frames. A run whose lease has expired
        looks free, and a Stop would end it at once while its chunk is still
        being processed."""
        while True:
            await asyncio.sleep(LEASE_SECONDS / 3)
            try:
                async with async_session_factory() as db:
                    await db.execute(
                        update(TrackingRun)
                        .where(TrackingRun.id == run_id, TrackingRun.lease_until.is_not(None))
                        .values(lease_until=datetime.now(UTC) + timedelta(seconds=LEASE_SECONDS))
                    )
                    await db.commit()
            except Exception:  # noqa: BLE001 logged; the next tick tries again
                logger.warning("run %s: could not renew its lease", run_id)

    def report(self, run_id: uuid.UUID) -> Callable[[int, int], Awaitable[None]]:
        """Return a callback awaited while a chunk is tracked, with how many of
        its frames are done and how many propagations are ahead of it in the
        AI service. It writes them to the run at most once a second, so the
        run's progress moves during the chunk."""
        last = {"at": 0.0, "done": -1, "ahead": -1}

        async def say(done: int, ahead: int = 0) -> None:
            now = time.monotonic()
            unchanged = done == last["done"] and ahead == last["ahead"]
            if unchanged or now - last["at"] < 1.0:
                return
            last["at"], last["done"], last["ahead"] = now, done, ahead
            try:
                async with async_session_factory() as db:
                    await db.execute(
                        update(TrackingRun)
                        .where(
                            TrackingRun.id == run_id, TrackingRun.status == TrackingStatus.running
                        )
                        .values(chunk_done=done, ai_ahead=ahead)
                    )
                    await db.commit()
            except Exception:  # noqa: BLE001 best effort, logged
                logger.info("run %s: could not say how far it has got", run_id)

        return say

    def keep_going(self, run_id: uuid.UUID) -> Callable[[], Awaitable[None]]:
        """Return a check awaited while a chunk runs, so a stop or a delete
        takes effect within a few seconds instead of at the end of the chunk."""
        last = {"at": 0.0}

        async def check() -> None:
            if self.stopping.is_set():
                raise Interrupted
            now = time.monotonic()
            if now - last["at"] < self.look_seconds:
                return
            last["at"] = now
            async with async_session_factory() as db:
                run = await db.get(TrackingRun, run_id)
                if run is None:
                    raise RunGone
                if run.stop_requested:
                    raise StopAsked

        return check

    async def one_pass(self) -> float:
        """Process one chunk of the next run. Returns how long to wait before
        the next pass."""
        finishing_only = False
        people = await ai_use.people_using_ai_ids()
        if self.give_way.waits(len(people)):
            # People go first: runs wait between chunks, except those whose
            # frames are all done, which do not use the AI service.
            if await ai_use.pause_runs(TrackingRun, people, ~_finishing()):
                self.paused = finishing_only = True
            else:
                self.give_way.reset()
        if self.paused and not finishing_only:
            await ai_use.resume_runs(TrackingRun)
            self.paused = False
        run_id = await _claim(self.name, finishing_only)
        if run_id is None:
            return ai_use.CHECK_SECONDS if finishing_only else IDLE_SECONDS
        holding = asyncio.create_task(self._hold(run_id))
        try:
            return await self._chunk_of(run_id)
        finally:
            holding.cancel()

    async def _chunk_of(self, run_id: uuid.UUID) -> float:
        try:
            await do_chunk(run_id, self.ai, self)
            self.attempts.pop(run_id, None)
            self.near_misses.pop(run_id, None)
        except RunMovedOn:
            logger.info("run %s moved on without this chunk", run_id)
        except RunGone:
            logger.info("run %s is gone", run_id)
        except StopAsked:
            await finish(run_id, TrackingStatus.stopped)
        except CannotGoOn as exc:
            await finish(run_id, TrackingStatus.stopped, str(exc))
        except Interrupted:
            # The worker itself is shutting down: the run waits, and a worker
            # picks it up again after the restart.
            await set_waiting(run_id, None)
        except AIOutOfMemory as exc:
            logger.warning("run %s: out of memory: %s", run_id, exc)
            # Refused by only a few frames: retry the chunk, sized again with
            # its safety margin, instead of halving the chunk size for the
            # rest of the run.
            misses = self.near_misses.get(run_id, 0)
            if _near_miss(exc) and misses < MAX_NEAR_MISSES:
                self.near_misses[run_id] = misses + 1
                await shrink(run_id, self.min_chunk, halve=False)
                return 0.0
            self.near_misses.pop(run_id, None)
            if not await shrink(run_id, self.min_chunk):
                await finish(
                    run_id,
                    TrackingStatus.failed,
                    "Stopped: the AI service is out of memory. Stop other AI work, then "
                    "press Resume.",
                )
        except AIUnavailable as exc:
            logger.info("run %s waits: %s", run_id, exc)
            await set_waiting(run_id, "Waiting for the AI service…")
            return WAIT_SECONDS
        except VideoBusy as exc:
            await set_waiting(run_id, str(exc))
            return WAIT_SECONDS
        except (SessionLost, AIRefused, OSError) as exc:
            attempt = self.attempts.get(run_id, 0) + 1
            self.attempts[run_id] = attempt
            logger.warning("run %s: chunk attempt %d failed: %s", run_id, attempt, exc)
            if attempt >= MAX_ATTEMPTS:
                self.attempts.pop(run_id, None)
                # The details go only to the log: the AI service's error text
                # can name server paths and library errors, and this message is
                # shown to people.
                async with async_session_factory() as db:
                    w = media_words.words(await db.scalar(kind_of_run(TrackingRun, run_id)))
                await finish(
                    run_id,
                    TrackingStatus.failed,
                    f"Stopped: part of the {w.video} could not be tracked. What was tracked "
                    "is kept. Press Resume to go on.",
                )
            else:
                await set_waiting(run_id, None)
        except StreamUnreadable as exc:
            await finish(run_id, TrackingStatus.failed, f"Tracking stopped: {exc}.")
        except Exception as exc:
            if sample_busy(exc):
                # Someone is saving or accepting many shapes on the sample:
                # the chunk is tracked again shortly.
                logger.info("run %s: the sample is busy, trying again", run_id)
                await set_waiting(run_id, None)
                return BUSY_SECONDS
            logger.exception("run %s failed", run_id)
            await finish(
                run_id,
                TrackingStatus.failed,
                "Stopped by an unexpected error. What was tracked is kept. Press Resume to go on.",
            )
        return 0.0

    async def run_forever(self) -> None:
        logger.info("tracking worker %s started", self.name)
        while not self.stopping.is_set():
            try:
                pause = await self.one_pass()
            except Exception:
                # Most likely the database is unreachable. Nothing is lost:
                # every chunk is written in one transaction, so the next pass
                # continues from the last chunk written.
                logger.exception("tracking worker pass failed")
                pause = WAIT_SECONDS
            if pause:
                try:
                    await asyncio.wait_for(self.stopping.wait(), pause)
                except TimeoutError:
                    pass
        await self.ai.aclose()


async def main() -> None:
    configure_logging(debug=settings.debug, sql_echo=settings.sql_echo)
    # Do not log a line for every call to the AI service.
    logging.getLogger("httpx").setLevel(logging.WARNING)
    # The same process also runs detection runs, which read the same streams
    # and call the same AI service, TotalSegmentator runs on CT scans, which
    # call their own service, and exports for training, which read the same
    # streams.
    worker = Worker()
    detect = DetectWorker(stopping=worker.stopping)
    segment = SegmentWorker(stopping=worker.stopping)
    export = ExportWorker(stopping=worker.stopping)
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, worker.stopping.set)
    try:
        await asyncio.gather(
            worker.run_forever(),
            detect.run_forever(),
            segment.run_forever(),
            export.run_forever(),
        )
    finally:
        await engine.dispose()


if __name__ == "__main__":
    asyncio.run(main())
