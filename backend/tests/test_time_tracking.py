"""Per-user, per-sample time tracking.

Time must be attributed to a USER (not a role), accumulate across flushes and
sessions, stay isolated per user, and survive role changes. Time spent in each
sample STATUS is derivable from the status-transition log.
"""

import uuid

import pytest_asyncio
from sqlalchemy import select, text

from src.db.engine import async_session_factory
from src.models.status_log import SampleStatusLog
from src.services.sample_time import GRACE_SECONDS


@pytest_asyncio.fixture
async def scene(project, make_user, add_member):
    """The owner (a manager) and two annotators assigned to one sample.

    Logging time on a sample requires being assigned to it (an unassigned
    annotator is refused), so both are assigned here.
    """
    u1 = await make_user("Ann One")
    u2 = await make_user("Ann Two")
    for u in (u1, u2):
        await add_member(project["owner"], project["org"]["slug"], u, "annotator")
    await project["owner"].put(
        f"/api/samples/{project['sample']['id']}/assignments",
        {"annotator_ids": [u1.id, u2.id], "reviewer_ids": []},
    )
    return {**project, "u1": u1, "u2": u2, "sid": project["sample"]["id"]}


async def _put_time(actor, sid, seconds, last_frame=0):
    return await actor.put(
        f"/api/samples/{sid}/time", {"time_spent_seconds": seconds, "last_frame": last_frame}
    )


async def test_time_accumulates_across_flushes(scene):
    sid, u1 = scene["sid"], scene["u1"]
    assert (await _put_time(u1, sid, 30)).status_code == 200
    r = await _put_time(u1, sid, 45, last_frame=12)
    assert r.status_code == 200
    assert r.json()["my_seconds"] == 75
    mine = (await u1.get(f"/api/samples/{sid}/my-time")).json()
    assert mine["seconds"] == 75
    assert mine["last_frame"] == 12  # last position is remembered


async def test_time_is_isolated_per_user(scene):
    sid, u1, u2 = scene["sid"], scene["u1"], scene["u2"]
    await _put_time(u1, sid, 30)
    await _put_time(u2, sid, 50)
    assert (await u1.get(f"/api/samples/{sid}/my-time")).json()["seconds"] == 30
    assert (await u2.get(f"/api/samples/{sid}/my-time")).json()["seconds"] == 50
    # per-user breakdown lists both
    logs = (await scene["owner"].get(f"/api/samples/{sid}/time-logs")).json()
    by_user = {row["user_id"]: row["seconds"] for row in logs}
    assert by_user[u1.id] == 30
    assert by_user[u2.id] == 50


async def test_aggregate_is_sum_of_users(scene):
    sid = scene["sid"]
    await _put_time(scene["u1"], sid, 30)
    await _put_time(scene["u2"], sid, 50)
    sample = (await scene["owner"].get(f"/api/samples/{sid}")).json()
    assert sample["time_spent_seconds"] == 80


async def test_time_is_linked_to_user_not_role(scene):
    """A user's time persists and keeps accruing to them even when their role
    on the sample changes (annotator -> reviewer)."""
    sid, u1, owner = scene["sid"], scene["u1"], scene["owner"]
    # u1 works as an annotator
    await owner.put(
        f"/api/samples/{sid}/assignments", {"annotator_ids": [u1.id], "reviewer_ids": []}
    )
    await _put_time(u1, sid, 40)
    # u1 is reassigned as a reviewer
    await owner.put(
        f"/api/samples/{sid}/assignments", {"annotator_ids": [], "reviewer_ids": [u1.id]}
    )
    await _put_time(u1, sid, 20)
    # the time followed the user across the role change
    assert (await u1.get(f"/api/samples/{sid}/my-time")).json()["seconds"] == 60


async def test_time_clamped_to_one_hour_per_flush(scene):
    sid, u1 = scene["sid"], scene["u1"]
    r = await _put_time(u1, sid, 99999)  # absurd single tick
    assert r.status_code == 422 or r.json().get("my_seconds", 0) <= 3600


async def test_reports_cannot_add_more_time_than_has_passed(scene):
    """Each report adds at most the time since the last one (and a little
    not yet reported), however many reports are sent."""
    sid, u1 = scene["sid"], scene["u1"]
    assert (await _put_time(u1, sid, 30)).status_code == 200
    for _ in range(3):
        r = await _put_time(u1, sid, 3600)
        assert r.status_code == 200, r.text
    assert 30 <= r.json()["my_seconds"] <= 30 + GRACE_SECONDS + 5
    sample = (await scene["owner"].get(f"/api/samples/{sid}")).json()
    assert sample["time_spent_seconds"] == r.json()["my_seconds"]

    # An hour later, an hour can be reported.
    before = r.json()["my_seconds"]
    async with async_session_factory() as db:
        await db.execute(
            text(
                "UPDATE sample_time_logs SET updated_at = updated_at - interval '1 hour' "
                "WHERE user_id = :u"
            ),
            {"u": u1.id},
        )
        await db.commit()
    r = await _put_time(u1, sid, 3600)
    assert r.json()["my_seconds"] == before + 3600


async def test_time_in_status_is_tracked(project, db_session):
    """Status transitions are logged with timestamps, so time spent in each
    state (pending, in_progress, ...) is reconstructable."""
    owner, sid = project["owner"], project["sample"]["id"]
    await owner.put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    await owner.put(f"/api/samples/{sid}/status", {"status": "completed"})
    rows = (
        (
            await db_session.execute(
                select(SampleStatusLog).where(SampleStatusLog.sample_id == uuid.UUID(sid))
            )
        )
        .scalars()
        .all()
    )
    transitions = {(r.from_status, r.to_status) for r in rows}
    assert ("pending", "in_progress") in transitions
    assert ("in_progress", "completed") in transitions
    assert all(r.created_at for r in rows)  # timestamps present for duration math


# ── A time report without a position ──


async def test_a_time_report_without_a_position_keeps_the_saved_one(project):
    owner, sid = project["owner"], project["sample"]["id"]
    r = await owner.put(f"/api/samples/{sid}/time", {"time_spent_seconds": 5, "last_frame": 42})
    assert r.status_code == 200, r.text
    r = await owner.put(f"/api/samples/{sid}/time", {"time_spent_seconds": 5})
    assert r.status_code == 200, r.text
    mine = (await owner.get(f"/api/samples/{sid}/my-time")).json()
    assert mine == {"seconds": 10, "last_frame": 42}
