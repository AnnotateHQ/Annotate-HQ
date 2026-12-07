"""How long tracking runs will take, and when a waiting run will get its turn.

The tracking worker tracks one chunk at a time, and runs take turns chunk by
chunk, person by person, then run by run (tracker._claim). A run's time left is
therefore its own frames at its own pace, plus the chunks of the other runs
that come before its last chunk. This module simulates the turns in the
worker's order, each run at its pace so far: the time spent on its chunks
(including the current one) divided by its frames done. A run with no pace of
its own yet uses the median pace of the runs that have one.
"""

import statistics
import uuid
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import defer

from src.models.tracking import ACTIVE, TrackingPhase, TrackingRun, TrackingStatus

#: Frames done and seconds spent before a run's pace is used. The first frames
#: of a chunk include its start-up cost (reading the frames, loading the
#: model), which later frames spread out.
MIN_FRAMES = 30
MIN_SECONDS = 10.0
#: Maximum number of turns simulated. Far more than any real queue; it only
#: guards against an endless loop.
MAX_TURNS = 20_000


@dataclass
class Seat:
    """A run as seen by the turn simulation. Times are in seconds relative to
    now."""

    id: uuid.UUID
    owner: uuid.UUID
    #: Frames still to track, including the current chunk's.
    left: int
    #: Frames per chunk.
    chunk: int
    #: Seconds per frame, None when not known.
    pace: float | None
    #: When it last had a turn (negative: in the past), None for never.
    last: float | None
    #: When it was created, used as the worker's final tie-break.
    created: float
    #: For a run in a chunk now: the frames of that chunk still to track.
    busy_left: int | None = None


@dataclass
class Estimate:
    #: Seconds until it ends, None when not known.
    seconds_left: float | None = None
    #: Seconds until its next turn, for a run not in a chunk now.
    next_turn: float | None = None


def _first(value: float | None) -> tuple[int, float]:
    """A sort key that puts None first, as the worker's NULLS FIRST does."""
    return (0, 0.0) if value is None else (1, value)


def schedule(
    seats: Sequence[Seat], owner_last: Mapping[uuid.UUID, float]
) -> dict[uuid.UUID, Estimate]:
    """When each run gets its next turn and when it ends, by simulating the
    worker's turns. ``owner_last`` is when each owner last had a turn, with any
    of their runs (finished ones included). A run with nothing left ends at its
    next turn: what remains of it takes seconds, and the worker takes it first.

    The order is the one in which the tracking worker claims runs
    (tracker._claim), so a change to one must also be made to the other."""
    out = {s.id: Estimate() for s in seats}
    known = [s.pace for s in seats if s.pace is not None]
    middle = statistics.median(known) if known else None
    left = {s.id: s.left for s in seats}
    last = {s.id: s.last for s in seats}
    owners = dict(owner_last)
    t = 0.0

    busy = next((s for s in seats if s.busy_left is not None), None)
    if busy is not None:
        pace = busy.pace if busy.pace is not None else middle
        if pace is None:
            # When the current chunk will end is not known, so nothing after
            # it is known either.
            return out
        n = min(busy.busy_left or 0, left[busy.id])
        t = n * pace
        left[busy.id] -= n
        last[busy.id] = t
        owners[busy.owner] = t
        if left[busy.id] <= 0:
            out[busy.id].seconds_left = t

    waiting = [s for s in seats if s is not busy]
    # Runs with nothing left go first and take no time.
    for s in waiting:
        if left[s.id] <= 0:
            out[s.id].next_turn = out[s.id].seconds_left = t
    pending = [s for s in seats if left[s.id] > 0]
    for _ in range(MAX_TURNS):
        pending = [s for s in pending if left[s.id] > 0]
        if not pending:
            break
        s = min(
            pending,
            key=lambda s: (_first(owners.get(s.owner)), _first(last[s.id]), s.created),
        )
        pace = s.pace if s.pace is not None else middle
        if out[s.id].next_turn is None and s is not busy:
            out[s.id].next_turn = t
        if pace is None:
            # With no pace known, the length of this chunk is unknown, and so
            # is everything after it.
            break
        n = min(s.chunk, left[s.id])
        t += n * pace
        left[s.id] -= n
        last[s.id] = t
        owners[s.owner] = t
        if left[s.id] <= 0:
            out[s.id].seconds_left = t
    return out


def _pace(run: TrackingRun, busy: bool, now: datetime) -> float | None:
    done = run.frames_done
    seconds = run.seconds_tracking
    if busy:
        done += run.chunk_done
        if run.chunk_started_at is not None:
            seconds += max(0.0, (now - run.chunk_started_at).total_seconds())
    if done < MIN_FRAMES or seconds < MIN_SECONDS:
        return None
    return seconds / done


def seat_of(run: TrackingRun, now: datetime) -> Seat | None:
    """The run as seen by the turn simulation; None for a run that takes no
    more turns (no owner, or a stop was requested: it ends at its next turn)."""
    if run.created_by_id is None or run.stop_requested:
        return None
    # A run with a valid lease is in a chunk now. An expired lease means its
    # worker is gone, and the chunk progress it reported no longer applies.
    busy = run.lease_until is not None and run.lease_until > now
    tidying = run.phase == TrackingPhase.tidying.value
    stored = max(0, run.frames_total - run.frames_done)
    busy_left = None
    if busy:
        # The current chunk has at most chunk_frames frames, out of those not
        # stored yet.
        busy_left = 0 if tidying else max(0, min(run.chunk_frames, stored) - run.chunk_done)
    left = 0 if tidying else max(0, stored - (run.chunk_done if busy else 0))
    return Seat(
        id=run.id,
        owner=run.created_by_id,
        left=left,
        chunk=max(1, run.chunk_frames),
        pace=_pace(run, busy, now),
        last=None if run.last_chunk_at is None else (run.last_chunk_at - now).total_seconds(),
        created=(run.created_at - now).total_seconds(),
        busy_left=busy_left,
    )


async def estimates(db: AsyncSession, now: datetime) -> dict[uuid.UUID, Estimate]:
    """Every active run on the server, with when it ends and when it next gets
    a turn."""
    runs = (
        (
            await db.execute(
                select(TrackingRun)
                .options(defer(TrackingRun.checkpoint), defer(TrackingRun.quality))
                .where(TrackingRun.status.in_(ACTIVE))
            )
        )
        .scalars()
        .all()
    )
    seats = [s for r in runs if (s := seat_of(r, now)) is not None]
    if not seats:
        return {}
    owners = {s.owner for s in seats}
    rows = (
        await db.execute(
            select(TrackingRun.created_by_id, func.max(TrackingRun.last_chunk_at))
            .where(TrackingRun.created_by_id.in_(owners))
            .group_by(TrackingRun.created_by_id)
        )
    ).all()
    owner_last = {owner: (at - now).total_seconds() for owner, at in rows if at is not None}
    return schedule(seats, owner_last)


async def fill(db: AsyncSession, runs: Sequence[TrackingRun], now: datetime) -> None:
    """Set on each active run when it will end (TrackingRun.seconds_left) and,
    while it is queued, when its next turn comes (TrackingRun.starts_in)."""
    going = [r for r in runs if r.status in ACTIVE]
    if not going:
        return
    found = await estimates(db, now)
    for r in going:
        e = found.get(r.id)
        if e is None:
            continue
        r.seconds_left = None if e.seconds_left is None else round(e.seconds_left)
        r.starts_in = (
            round(e.next_turn)
            if e.next_turn is not None and r.status == TrackingStatus.queued
            else None
        )
