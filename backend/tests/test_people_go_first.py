"""People go first: while anyone uses AI from the editor, tracking runs wait
between their chunks, for at most three minutes at a time (services/ai_use.py,
workers/tracker.py). Detection runs do the same (test_detection.py)."""

import time
import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import update

from src.models.tracking import TrackingRun
from src.redis_client import get_queue_redis
from src.services import ai_use
from src.workers import tracker
from tests import tracking_world
from tests.tracking_world import draw, start, the_run

# The fixture the tracking worker tests share, defined in tests/tracking_world.py.
world = tracking_world.world


class _Clock:
    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now


async def _nobody() -> None:
    """Everyone stops using AI."""
    await get_queue_redis().delete(ai_use._KEY)


#: What a run paused by one other person says.
SOMEONE = "Paused: 1 person is using AI Segment or Propagate"

# ── Who is using AI ──


async def test_each_person_is_counted_once_while_they_use_ai():
    a, b = uuid.uuid4(), uuid.uuid4()
    await ai_use.note_use(a)
    await ai_use.note_use(a)
    await ai_use.note_use(b)
    assert await ai_use.people_using_ai() == 2


async def test_a_use_older_than_twenty_seconds_is_not_counted():
    old = time.time() - ai_use.WINDOW_SECONDS - 1
    await get_queue_redis().zadd(ai_use._KEY, {str(uuid.uuid4()): old})
    await ai_use.note_use(uuid.uuid4())
    assert await ai_use.people_using_ai() == 1


async def test_without_the_store_nobody_is_counted_and_nothing_fails(monkeypatch):
    class _Down:
        async def zadd(self, *a, **k):
            raise ConnectionError("down")

        async def zremrangebyscore(self, *a, **k):
            raise ConnectionError("down")

    monkeypatch.setattr(ai_use, "get_queue_redis", lambda: _Down())
    await ai_use.note_use(uuid.uuid4())
    assert await ai_use.people_using_ai() == 0


def test_a_paused_run_says_whether_its_owner_pauses_it_and_how_many_others_do():
    assert ai_use.paused_words(True, 0) == "Paused while you use AI Segment or Propagate"
    assert ai_use.paused_words(False, 2) == "Paused: 2 people are using AI Segment or Propagate"
    assert ai_use.paused_words(True, 1) == (
        "Paused: you and 1 other person are using AI Segment or Propagate"
    )


async def test_the_people_using_ai_are_known_by_their_ids():
    a, b = uuid.uuid4(), uuid.uuid4()
    await ai_use.note_use(a)
    await ai_use.note_use(b)
    assert await ai_use.people_using_ai_ids() == {str(a), str(b)}


def test_a_worker_waits_while_anyone_uses_ai_for_at_most_three_minutes():
    clock = _Clock()
    way = ai_use.GiveWay(clock)
    assert not way.waits(0)
    assert way.waits(1)
    clock.now = ai_use.MAX_WAIT_SECONDS - 1
    assert way.waits(2)
    # Three minutes on, one piece of work runs, and the next waits again.
    clock.now = ai_use.MAX_WAIT_SECONDS
    assert not way.waits(2)
    assert way.waits(2)
    # Once nobody uses AI, the three minutes start again from the next use.
    assert not way.waits(0)
    clock.now += ai_use.MAX_WAIT_SECONDS - 1
    assert way.waits(1)


# ── Tracking runs ──


async def test_a_run_waits_between_chunks_while_someone_uses_ai(world):
    await draw(world, 0)
    run_id = await start(world)
    await ai_use.note_use(uuid.uuid4())
    assert await world["worker"].one_pass() == ai_use.CHECK_SECONDS
    run = await the_run(world)
    assert run.waiting_for == SOMEONE
    assert run.frames_done == 0
    assert world["ai"].sessions == []
    # The run's owner sees why it waits.
    mine = (await world["owner"].get(f"/api/tracking/samples/{world['sid']}")).json()["runs"]
    assert [r["waiting_for"] for r in mine if r["id"] == run_id] == [SOMEONE]

    await _nobody()
    await world["worker"].one_pass()
    run = await the_run(world)
    assert run.waiting_for is None
    assert run.frames_done > 0
    assert len(world["ai"].sessions) == 1


async def test_a_run_paused_by_its_owner_says_so(world):
    """Their own AI Segment clicks pause their run too, and the run says it is
    them rather than others."""
    await draw(world, 0)
    await start(world)
    await ai_use.note_use(world["owner"].id)
    await world["worker"].one_pass()
    assert (await the_run(world)).waiting_for == "Paused while you use AI Segment or Propagate"
    await ai_use.note_use(uuid.uuid4())
    await world["worker"].one_pass()
    assert (await the_run(world)).waiting_for == (
        "Paused: you and 1 other person are using AI Segment or Propagate"
    )


async def test_after_three_minutes_of_waiting_one_chunk_runs(world):
    clock = _Clock()
    world["worker"].give_way = ai_use.GiveWay(clock)
    # Small chunks, so that the run is far from done after one.
    world["ai"].room = 40
    await draw(world, 0)
    await start(world)
    await ai_use.note_use(uuid.uuid4())
    assert await world["worker"].one_pass() == ai_use.CHECK_SECONDS
    clock.now = ai_use.MAX_WAIT_SECONDS
    await world["worker"].one_pass()
    assert len(world["ai"].sessions) == 1
    # And the next chunk waits again.
    assert await world["worker"].one_pass() == ai_use.CHECK_SECONDS
    assert len(world["ai"].sessions) == 1
    assert (await the_run(world)).waiting_for == SOMEONE


async def test_a_run_whose_frames_are_all_done_does_not_wait(world):
    """What is left of it reads no frames and does not use the AI service,
    and its shapes stay locked until it ends."""
    await draw(world, 0)
    run_id = uuid.UUID(await start(world))
    async with world["factory"]() as db:
        await db.execute(
            update(TrackingRun)
            .where(TrackingRun.id == run_id)
            .values(frames_done=40, frames_total=40)
        )
        await db.commit()
    assert await ai_use.pause_runs(TrackingRun, {str(uuid.uuid4())}, ~tracker._finishing()) == 0
    assert await tracker._claim("w", finishing_only=True) == run_id

    async with world["factory"]() as db:
        await db.execute(
            update(TrackingRun)
            .where(TrackingRun.id == run_id)
            .values(frames_done=0, lease_until=None)
        )
        await db.commit()
    assert await tracker._claim("w", finishing_only=True) is None


async def test_a_mark_left_by_an_earlier_start_is_cleared(world):
    """A worker stopped while runs were paused: the next one clears the mark
    before it takes a run."""
    await draw(world, 0)
    await start(world)
    await ai_use.note_use(uuid.uuid4())
    await world["worker"].one_pass()
    assert (await the_run(world)).waiting_for == SOMEONE

    # Leased by another worker, so that this one does not take it and only
    # the clearing is seen.
    async with world["factory"]() as db:
        await db.execute(
            update(TrackingRun).values(lease_until=datetime.now(UTC) + timedelta(hours=1))
        )
        await db.commit()
    await _nobody()
    fresh = tracker.Worker(world["ai"])
    assert await fresh.one_pass() == tracker.IDLE_SECONDS
    assert (await the_run(world)).waiting_for is None
