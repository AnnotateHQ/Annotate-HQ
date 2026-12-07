"""Two people acting on the same sample at the same time.

The platform is explicitly multi-rater: several annotators work the same sample
and a reviewer watches. Everything here goes through a Postgres advisory lock
keyed by sample id, and these tests check that the lock gives the guarantees it
exists for.

These drive real concurrent HTTP requests through the app. Each request gets its
own session and connection, so the interleaving is genuine rather than simulated.
"""

import asyncio
import uuid

import pytest_asyncio
from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import async_sessionmaker

from src.models.annotation import Annotation
from src.models.sample_assignment import SampleAssignment
from src.models.status_log import SampleStatusLog
from src.services._locks import acquire_sample_lock
from tests.helpers import point_annotation


@pytest_asyncio.fixture
async def two_raters(project, make_user, add_member, make_label):
    """Two annotators assigned to one sample, plus a label to draw with."""
    owner = project["owner"]
    a1 = await make_user("Rater1")
    a2 = await make_user("Rater2")
    for u in (a1, a2):
        await add_member(owner, project["org"]["slug"], u, "annotator")
    sid = project["sample"]["id"]
    await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a1.id, a2.id], "reviewer_ids": []},
    )
    label = await make_label(owner, project["ws"]["id"])
    return {**project, "a1": a1, "a2": a2, "sid": sid, "label_id": label["id"]}


async def test_simultaneous_saves_do_not_clobber_each_other(two_raters, db_session):
    """The multi-rater guarantee: saving is scoped to your own work.

    Both annotators save their whole set at the same instant. Saving deletes the
    author's existing annotations and recreates them, so without the lock and the
    ownership scoping one of them would delete the other's rows mid-flight.
    """
    sid, label = two_raters["sid"], two_raters["label_id"]
    a1_frames = [0, 1, 2]
    a2_frames = [10, 11]

    r1, r2 = await asyncio.gather(
        two_raters["a1"].put(
            f"/api/annotations/save/{sid}",
            {"annotations": [point_annotation(sid, label, f) for f in a1_frames]},
        ),
        two_raters["a2"].put(
            f"/api/annotations/save/{sid}",
            {"annotations": [point_annotation(sid, label, f) for f in a2_frames]},
        ),
    )
    assert r1.status_code == 200, r1.text
    assert r2.status_code == 200, r2.text

    rows = (
        await db_session.execute(
            select(Annotation.created_by_id, Annotation.frame_number).where(
                Annotation.sample_id == sid
            )
        )
    ).all()
    by_user: dict[str, set[int]] = {}
    for uid, frame in rows:
        by_user.setdefault(str(uid), set()).add(frame)

    assert by_user.get(two_raters["a1"].id) == set(a1_frames)
    assert by_user.get(two_raters["a2"].id) == set(a2_frames)


async def test_a_double_click_on_save_does_not_duplicate(two_raters, db_session):
    """The same user saving twice at once still ends with one copy of their work:
    the editor names its new shapes with ids of its own, and the second save,
    behind the first, finds them stored."""
    sid, label = two_raters["sid"], two_raters["label_id"]
    payload = {
        "annotations": [
            {**point_annotation(sid, label, f), "id": str(uuid.uuid4())} for f in (3, 4)
        ]
    }

    results = await asyncio.gather(
        two_raters["a1"].put(f"/api/annotations/save/{sid}", payload),
        two_raters["a1"].put(f"/api/annotations/save/{sid}", payload),
    )
    assert all(r.status_code == 200 for r in results)

    count = (
        await db_session.execute(
            select(func.count(Annotation.id)).where(
                Annotation.sample_id == sid,
                Annotation.created_by_id == two_raters["a1"].id,
            )
        )
    ).scalar_one()
    assert count == 2, "a concurrent re-save should update, not accumulate"


async def test_two_clicks_of_start_annotating_log_one_transition(two_raters, db_session):
    """Idempotent by design: the loser of the race must not write a second log.

    Status history feeds the statistics page, so a duplicated transition is not
    cosmetic; it doubles a state's recorded duration.
    """
    sid = two_raters["sid"]
    results = await asyncio.gather(
        two_raters["a1"].put(f"/api/samples/{sid}/status", {"status": "in_progress"}),
        two_raters["a1"].put(f"/api/samples/{sid}/status", {"status": "in_progress"}),
    )
    assert all(r.status_code == 200 for r in results), [r.text for r in results]
    assert all(r.json()["status"] == "in_progress" for r in results)

    logged = (
        await db_session.execute(
            select(func.count(SampleStatusLog.id)).where(
                SampleStatusLog.sample_id == sid,
                SampleStatusLog.to_status == "in_progress",
            )
        )
    ).scalar_one()
    assert logged == 1, f"expected one logged transition, got {logged}"


async def test_concurrent_assignment_writes_leave_a_consistent_roster(two_raters, db_session):
    """Assignment replacement is a delete-then-insert; it must not interleave.

    Two managers editing the roster at once should leave exactly one of the two
    rosters, never a merge of both or a half-applied one.
    """
    owner, sid = two_raters["owner"], two_raters["sid"]
    a1, a2 = two_raters["a1"], two_raters["a2"]

    await asyncio.gather(
        owner.put(
            f"/api/samples/{sid}/assignments", {"annotator_ids": [a1.id], "reviewer_ids": []}
        ),
        owner.put(
            f"/api/samples/{sid}/assignments", {"annotator_ids": [a2.id], "reviewer_ids": []}
        ),
    )

    rows = (
        await db_session.execute(
            select(SampleAssignment.user_id, SampleAssignment.role).where(
                SampleAssignment.sample_id == sid
            )
        )
    ).all()
    assert len(rows) == 1, f"roster should hold one annotator, got {rows}"
    assert str(rows[0][0]) in {a1.id, a2.id}


async def test_a_reviewer_and_an_annotator_can_write_at_once(
    two_raters, db_session, make_user, add_member
):
    """The lock serialises writers; it must not stop them succeeding.

    A reviewer saving their own layer while an annotator saves theirs is normal
    review traffic, not contention to be refused.
    """
    owner, sid, label = two_raters["owner"], two_raters["sid"], two_raters["label_id"]
    rev = await make_user("Rev")
    await add_member(owner, two_raters["org"]["slug"], rev, "annotator")
    await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [two_raters["a1"].id], "reviewer_ids": [rev.id]},
    )

    r1, r2 = await asyncio.gather(
        two_raters["a1"].put(
            f"/api/annotations/save/{sid}", {"annotations": [point_annotation(sid, label, 7)]}
        ),
        rev.put(f"/api/annotations/save/{sid}", {"annotations": [point_annotation(sid, label, 8)]}),
    )
    assert r1.status_code == 200
    assert r2.status_code == 200

    authors = {
        str(u)
        for (u,) in (
            await db_session.execute(
                select(Annotation.created_by_id).where(Annotation.sample_id == sid).distinct()
            )
        ).all()
    }
    assert authors == {two_raters["a1"].id, rev.id}


# ── Requests that wait for the sample's lock, and races on members and owners ──


async def _member_id(owner, slug, user_id):
    detail = (await owner.get(f"/api/organizations/{slug}")).json()
    return next(m["id"] for m in detail["members"] if m["user_id"] == user_id)


async def test_the_five_second_limit_is_for_the_sample_lock_only(db_session, project):
    """SET LOCAL would last the whole transaction and make every later lock
    wait in a save give up after five seconds too, so the timeout is back to 0
    once the sample lock is taken."""
    factory = async_sessionmaker(db_session.bind, expire_on_commit=False)
    async with factory() as session:
        await acquire_sample_lock(session, uuid.UUID(project["sample"]["id"]))
        after = (await session.execute(text("SHOW lock_timeout"))).scalar_one()
        await session.rollback()
    assert after == "0"


async def test_an_edit_that_waited_for_a_save_that_deleted_its_row_gets_404(
    project, make_label, db_session
):
    """The row is loaded and checked before the sample's lock, and a save that
    has the lock can delete it meanwhile; the edit then answers 404."""
    owner, sid = project["owner"], project["sample"]["id"]
    label = await make_label(owner, project["ws"]["id"])
    r = await owner.post(
        "/api/annotations",
        {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": 0,
            "annotation_type": "point",
            "geometry": {"points": [[1, 1]]},
        },
    )
    assert r.status_code == 201, r.text
    ann_id = r.json()["id"]

    key = uuid.UUID(sid).int
    hi = ((key >> 64) & 0x7FFFFFFFFFFFFFFF) % 2147483647
    lo = (key & 0x7FFFFFFFFFFFFFFF) % 2147483647
    await db_session.execute(text("SELECT pg_advisory_xact_lock(:hi, :lo)"), {"hi": hi, "lo": lo})
    edit = asyncio.create_task(
        owner.patch(f"/api/annotations/{ann_id}", {"geometry": {"points": [[2, 2]]}})
    )
    # Wait until the edit really is waiting on the lock. A fixed sleep could let
    # a slow run delete the row before the edit had even read it, and the test
    # would pass without testing anything.
    for _ in range(100):
        waiting = (
            await db_session.execute(
                text("SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")
            )
        ).scalar_one()
        if waiting:
            break
        await asyncio.sleep(0.05)
    assert waiting, "the edit never queued on the sample lock"
    await db_session.execute(text("DELETE FROM annotations WHERE id = :id"), {"id": ann_id})
    await db_session.commit()  # releases the lock
    r = await edit
    assert r.status_code == 404, r.text


async def test_a_delete_that_waited_for_a_save_that_removed_its_row_gets_404(
    project, make_label, db_session
):
    """As for the edit above: the row is checked before the lock."""
    owner, sid = project["owner"], project["sample"]["id"]
    label = await make_label(owner, project["ws"]["id"])
    r = await owner.post(
        "/api/annotations",
        {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": 0,
            "annotation_type": "point",
            "geometry": {"points": [[1, 1]]},
        },
    )
    assert r.status_code == 201, r.text
    ann_id = r.json()["id"]

    key = uuid.UUID(sid).int
    hi = ((key >> 64) & 0x7FFFFFFFFFFFFFFF) % 2147483647
    lo = (key & 0x7FFFFFFFFFFFFFFF) % 2147483647
    await db_session.execute(text("SELECT pg_advisory_xact_lock(:hi, :lo)"), {"hi": hi, "lo": lo})
    gone = asyncio.create_task(owner.delete(f"/api/annotations/{ann_id}"))
    for _ in range(100):
        waiting = (
            await db_session.execute(
                text("SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")
            )
        ).scalar_one()
        if waiting:
            break
        await asyncio.sleep(0.05)
    assert waiting, "the delete never queued on the sample lock"
    await db_session.execute(text("DELETE FROM annotations WHERE id = :id"), {"id": ann_id})
    await db_session.commit()
    r = await gone
    assert r.status_code == 404, r.text


async def test_a_save_that_waited_behind_the_samples_deletion_is_a_404(
    project, make_label, monkeypatch
):
    """Once the save has the lock, the sample is gone, and the save answers 404."""
    from sqlalchemy import delete

    from src.models.sample import Sample
    from src.services import _locks

    owner, sid = project["owner"], project["sample"]["id"]
    label = await make_label(owner, project["ws"]["id"])
    real_lock = _locks.acquire_sample_lock

    async def deleted_meanwhile(db, sample_id):
        await db.execute(delete(Sample).where(Sample.id == sample_id))
        await real_lock(db, sample_id)

    monkeypatch.setattr(_locks, "acquire_sample_lock", deleted_meanwhile)
    r = await owner.put(
        f"/api/annotations/save/{sid}",
        {
            "annotations": [
                {
                    "sample_id": sid,
                    "label_id": label["id"],
                    "frame_number": 0,
                    "annotation_type": "point",
                    "geometry": {"points": [[1, 1]]},
                }
            ]
        },
    )
    assert r.status_code == 404, r.text


async def test_a_save_that_waited_behind_an_unassignment_is_refused(
    project, make_user, add_member, make_label, monkeypatch
):
    """A reviewer removed from the sample while their save waits for its lock
    is refused once the save has the lock: the roles read before the wait are
    read again."""
    from src.db.engine import async_session_factory
    from src.services import _locks

    owner, sid = project["owner"], project["sample"]["id"]
    rev = await make_user("Rev")
    await add_member(owner, project["org"]["slug"], rev, "annotator")
    r = await owner.put(
        f"/api/samples/{sid}/assignments", {"annotator_ids": [], "reviewer_ids": [rev.id]}
    )
    assert r.status_code == 200, r.text
    label = await make_label(owner, project["ws"]["id"])
    real_lock = _locks.acquire_sample_lock

    async def unassigned_meanwhile(db, sample_id):
        async with async_session_factory() as other:
            await other.execute(
                text("DELETE FROM sample_assignments WHERE user_id = :u"), {"u": rev.id}
            )
            await other.execute(
                text("UPDATE samples SET reviewer_id = NULL WHERE reviewer_id = :u"),
                {"u": rev.id},
            )
            await other.commit()
        await real_lock(db, sample_id)

    monkeypatch.setattr(_locks, "acquire_sample_lock", unassigned_meanwhile)
    r = await rev.post("/api/annotations", point_annotation(sid, label["id"]))
    assert r.status_code == 403, r.text


async def test_a_status_change_that_waited_behind_the_samples_deletion_is_a_404(
    project, monkeypatch
):
    from sqlalchemy import delete

    from src.models.sample import Sample
    from src.services import _locks

    owner, sid = project["owner"], project["sample"]["id"]
    real_lock = _locks.acquire_sample_lock

    async def deleted_meanwhile(db, sample_id):
        await db.execute(delete(Sample).where(Sample.id == sample_id))
        await real_lock(db, sample_id)

    monkeypatch.setattr(_locks, "acquire_sample_lock", deleted_meanwhile)
    r = await owner.put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    assert r.status_code == 404, r.text


async def test_two_assignment_changes_at_once_leave_one_whole_roster(
    project, make_user, add_member, db_session
):
    """The assignment rows and the legacy columns both come from the winning
    request. Mixing the two requests would let a person the winning change
    removed keep access and count as a rater."""
    import asyncio

    from sqlalchemy import select

    from src.models.sample import Sample
    from src.models.sample_assignment import SampleAssignment

    owner, slug, sid = project["owner"], project["org"]["slug"], project["sample"]["id"]
    people = [await make_user(f"P{i}") for i in range(4)]
    for p in people:
        await add_member(owner, slug, p, "annotator")
    a1, a2, r1, r2 = people
    for _ in range(6):
        await owner.put(
            f"/api/samples/{sid}/assignments", {"annotator_ids": [a1.id], "reviewer_ids": [r1.id]}
        )
        x, y = await asyncio.gather(
            owner.put(
                f"/api/samples/{sid}/assignments",
                {"annotator_ids": [a2.id], "reviewer_ids": [r2.id]},
            ),
            owner.put(
                f"/api/samples/{sid}/assignments",
                {"annotator_ids": [a1.id, a2.id], "reviewer_ids": [r1.id]},
            ),
        )
        assert x.status_code == y.status_code == 200
        db_session.expire_all()
        sample = (await db_session.execute(select(Sample).where(Sample.id == sid))).scalar_one()
        rows = (
            await db_session.execute(
                select(SampleAssignment.user_id, SampleAssignment.role).where(
                    SampleAssignment.sample_id == sid
                )
            )
        ).all()
        annotators = [str(u) for u, role in rows if role == "annotator"]
        reviewers = [str(u) for u, role in rows if role == "reviewer"]
        assert str(sample.assigned_to_id) in annotators
        assert str(sample.reviewer_id) in reviewers


async def test_a_member_removed_while_being_assigned_is_not_left_assigned(
    project, make_user, add_member
):
    """A removal in progress locks the organization's row (as remove_member
    does; here from another connection): the assignment waits for it, then
    finds the person gone and is refused. Without the wait it would validate
    the membership the removal is about to delete, and the person would stay
    assigned, a rater who never draws."""
    import asyncio
    import uuid

    from sqlalchemy import text

    from src.db.engine import engine

    owner, slug, sid = project["owner"], project["org"]["slug"], project["sample"]["id"]
    a, f = await make_user("A"), await make_user("F")
    for p in (a, f):
        await add_member(owner, slug, p, "annotator")
    mid = await _member_id(owner, slug, f.id)
    async with engine.connect() as conn:
        trans = await conn.begin()
        await conn.execute(
            text("SELECT id FROM organizations WHERE id = :o FOR UPDATE"),
            {"o": uuid.UUID(project["org"]["id"])},
        )
        assign = asyncio.create_task(
            owner.put(
                f"/api/samples/{sid}/assignments",
                {"annotator_ids": [a.id, f.id], "reviewer_ids": []},
            )
        )
        # Until the assignment is waiting on this connection's row lock.
        for _ in range(200):
            waiting = (
                await conn.execute(
                    text(
                        "SELECT count(*) FROM pg_locks WHERE NOT granted"
                        " AND pg_backend_pid() = ANY(pg_blocking_pids(pid))"
                    )
                )
            ).scalar_one()
            if waiting:
                break
            await asyncio.sleep(0.05)
        assert waiting, "the assignment did not wait for the removal"
        assert not assign.done()
        await conn.execute(
            text("DELETE FROM organization_members WHERE id = :m"), {"m": uuid.UUID(mid)}
        )
        await trans.commit()
    r = await assign
    assert r.status_code == 400, r.text
    assert "not a member" in r.json()["detail"]


async def test_two_transfers_at_once_leave_one_owner(project, make_user, add_member, password):
    import asyncio

    owner, slug = project["owner"], project["org"]["slug"]
    x, y = await make_user("X"), await make_user("Y")
    for p in (x, y):
        await add_member(owner, slug, p, "admin")
    mx, my = await _member_id(owner, slug, x.id), await _member_id(owner, slug, y.id)
    r1, r2 = await asyncio.gather(
        owner.post(
            f"/api/organizations/{slug}/transfer-ownership",
            {"new_owner_member_id": mx, "password": password},
        ),
        owner.post(
            f"/api/organizations/{slug}/transfer-ownership",
            {"new_owner_member_id": my, "password": password},
        ),
    )
    codes = sorted([r1.status_code, r2.status_code])
    assert codes[0] == 200, (r1.text, r2.text)
    assert codes[1] in (400, 403), (r1.text, r2.text)
    detail = (await x.get(f"/api/organizations/{slug}")).json()
    assert [m["role"] for m in detail["members"]].count("owner") == 1
