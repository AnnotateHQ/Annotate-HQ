"""Two requests on the same thing at the same moment: an edit or a create
meeting a delete, the same verdict or export sent twice, time reported by
several tabs at once, an account deleted while it receives an organization.

Each request has its own connection (tests/database.py has no pool), so the
requests gathered here run in real, interleaved transactions. Where the order
matters, a side transaction locks a row so that the requests queue in a known
order behind it."""

import asyncio
import uuid

from sqlalchemy import func, select, text

from src.models.adjudication import Adjudication
from src.models.organization import MemberRole, OrganizationMember
from src.models.sample import Sample
from src.models.sample_time_log import SampleTimeLog
from src.models.training_export import ACTIVE_STATUSES, TrainingExport
from src.services.sample_time import GRACE_SECONDS, MAX_REPORT_SECONDS
from tests.database import engine
from tests.helpers import PASSWORD, point_annotation, two_annotators

GONE = "This was deleted in the meantime. Nothing was saved."


async def _lock_waiters(conn, n: int, seconds: float = 10) -> bool:
    """Wait until ``n`` sessions of this database wait for a lock."""
    for _ in range(int(seconds / 0.02)):
        # pg_stat_activity is read once per transaction unless cleared.
        await conn.execute(text("SELECT pg_stat_clear_snapshot()"))
        waiting = (
            await conn.execute(
                text(
                    "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()"
                    " AND wait_event_type = 'Lock'"
                )
            )
        ).scalar_one()
        if waiting >= n:
            return True
        await asyncio.sleep(0.02)
    return False


async def _behind_a_delete(table: str, row_id: str, delete, other):
    """Run ``delete`` then ``other`` while a side transaction locks the row,
    so that both queue on it in that order; then let them go. Returns both
    responses."""
    async with engine.connect() as conn:
        trans = await conn.begin()
        await conn.execute(
            text(f"SELECT id FROM {table} WHERE id = :i FOR UPDATE"), {"i": uuid.UUID(row_id)}
        )
        first = asyncio.create_task(delete())
        assert await _lock_waiters(conn, 1), "the delete did not wait"
        second = asyncio.create_task(other())
        assert await _lock_waiters(conn, 2), "the other request did not wait"
        await trans.rollback()
    return await first, await second


# ── An edit or a create meeting a delete ──


async def test_an_edit_of_a_label_deleted_meanwhile_is_a_404(project, make_label):
    owner, ws = project["owner"], project["ws"]
    label = await make_label(owner, ws["id"], "Forced")
    deleted, edited = await _behind_a_delete(
        "labels",
        label["id"],
        lambda: owner.delete(f"/api/labels/{label['id']}"),
        lambda: owner.patch(f"/api/labels/{label['id']}", {"color": "#00ff00"}),
    )
    assert deleted.status_code == 204, deleted.text
    assert edited.status_code == 404, edited.text
    assert edited.json()["detail"] == GONE


async def test_a_rename_of_a_dataset_deleted_meanwhile_is_a_404(project):
    owner, ws = project["owner"], project["ws"]
    d = (await owner.post(f"/api/datasets?workspace_id={ws['id']}", {"name": "F"})).json()
    deleted, renamed = await _behind_a_delete(
        "datasets",
        d["id"],
        lambda: owner.delete(f"/api/datasets/{d['id']}", {"password": PASSWORD}),
        lambda: owner.patch(f"/api/datasets/{d['id']}", {"name": "G"}),
    )
    assert deleted.status_code == 204, deleted.text
    assert renamed.status_code == 404, renamed.text


async def test_a_comment_on_an_issue_deleted_meanwhile_is_a_404(project):
    owner, sid = project["owner"], project["sample"]["id"]
    rid = (await owner.post("/api/reviews", {"sample_id": sid, "text": "x"})).json()["id"]
    deleted, commented = await _behind_a_delete(
        "reviews",
        rid,
        lambda: owner.delete(f"/api/reviews/{rid}"),
        lambda: owner.post(f"/api/reviews/{rid}/comments", {"text": "y"}),
    )
    assert deleted.status_code == 204, deleted.text
    assert commented.status_code == 404, commented.text
    assert commented.json()["detail"] == GONE


async def test_a_sample_added_to_a_dataset_deleted_meanwhile_is_a_404(project):
    owner, ws = project["owner"], project["ws"]
    d = (await owner.post(f"/api/datasets?workspace_id={ws['id']}", {"name": "D"})).json()
    deleted, created = await _behind_a_delete(
        "datasets",
        d["id"],
        lambda: owner.delete(f"/api/datasets/{d['id']}", {"password": PASSWORD}),
        lambda: owner.post(f"/api/samples?dataset_id={d['id']}", {"name": "S"}),
    )
    assert deleted.status_code == 204, deleted.text
    assert created.status_code == 404, created.text


async def test_a_label_added_to_a_workspace_deleted_meanwhile_is_a_404(project):
    owner, org = project["owner"], project["org"]
    w = (
        await owner.post(
            f"/api/workspaces?organization_id={org['id']}", {"name": "W", "slug": "w-forced"}
        )
    ).json()
    deleted, created = await _behind_a_delete(
        "workspaces",
        w["id"],
        lambda: owner.delete(f"/api/workspaces/{w['id']}", {"password": PASSWORD}),
        lambda: owner.post(
            "/api/labels", {"workspace_id": w["id"], "name": "L", "color": "#ff0000"}
        ),
    )
    assert deleted.status_code == 204, deleted.text
    assert created.status_code == 404, created.text


# ── Verdicts ──


async def test_the_same_verdict_sent_twice_at_once_is_stored_once(
    project, make_user, add_member, make_label, db_session
):
    _owner, a1, _a2, rev, sid, label = await two_annotators(
        project, make_user, add_member, make_label
    )
    for frame in range(5):
        r = await a1.post("/api/annotations", point_annotation(sid, label["id"], frame))
        aid = r.json()["id"]
        r1, r2 = await asyncio.gather(
            rev.post("/api/adjudications", {"annotation_id": aid, "verdict": "accepted"}),
            rev.post("/api/adjudications", {"annotation_id": aid, "verdict": "rejected"}),
        )
        assert (r1.status_code, r2.status_code) == (201, 201), (r1.text, r2.text)
        stored = (
            await db_session.execute(
                select(func.count())
                .select_from(Adjudication)
                .where(Adjudication.annotation_id == aid)
            )
        ).scalar_one()
        assert stored == 1


async def test_a_verdict_on_an_annotation_deleted_meanwhile_is_a_404(
    project, make_user, add_member, make_label
):
    _owner, a1, _a2, rev, sid, label = await two_annotators(
        project, make_user, add_member, make_label
    )
    aid = (await a1.post("/api/annotations", point_annotation(sid, label["id"]))).json()["id"]
    deleted, judged = await _behind_a_delete(
        "annotations",
        aid,
        lambda: a1.delete(f"/api/annotations/{aid}"),
        lambda: rev.post("/api/adjudications", {"annotation_id": aid, "verdict": "accepted"}),
    )
    assert deleted.status_code == 204, deleted.text
    assert judged.status_code == 404, judged.text


# ── Exports and time ──


async def test_an_export_started_twice_at_once_is_made_once(project, make_label, db_session):
    owner, ws = project["owner"], project["ws"]
    label = await make_label(owner, ws["id"])
    body = {"workspace_id": ws["id"], "label_ids": [label["id"]]}
    r1, r2 = await asyncio.gather(
        owner.post("/api/training-exports", body), owner.post("/api/training-exports", body)
    )
    assert sorted([r1.status_code, r2.status_code]) == [201, 400], (r1.text, r2.text)
    active = (
        await db_session.execute(
            select(func.count())
            .select_from(TrainingExport)
            .where(
                TrainingExport.workspace_id == ws["id"],
                TrainingExport.status.in_(ACTIVE_STATUSES),
            )
        )
    ).scalar_one()
    assert active == 1


async def test_first_time_reports_sent_at_once_record_no_more_than_has_passed(
    project, make_user, add_member, db_session
):
    owner, org, sid = project["owner"], project["org"], project["sample"]["id"]
    a = await make_user("A")
    await add_member(owner, org["slug"], a, "annotator")
    await owner.put(
        f"/api/samples/{sid}/assignments", {"annotator_ids": [a.id], "reviewer_ids": []}
    )
    responses = await asyncio.gather(
        *(a.put(f"/api/samples/{sid}/time", {"time_spent_seconds": 3600}) for _ in range(10))
    )
    assert all(r.status_code == 200 for r in responses)
    mine = (
        await db_session.execute(
            select(SampleTimeLog.seconds).where(
                SampleTimeLog.sample_id == sid, SampleTimeLog.user_id == a.id
            )
        )
    ).scalar_one()
    total = (
        await db_session.execute(select(Sample.time_spent_seconds).where(Sample.id == sid))
    ).scalar_one()
    assert mine <= MAX_REPORT_SECONDS + GRACE_SECONDS
    assert total == mine


# ── Organizations ──


async def test_an_account_deleted_while_it_receives_an_organization_leaves_an_owner(
    project, make_user, add_member, superuser, db_session, monkeypatch
):
    """The deletion counts the organizations the account owns under the
    organizations' locks, so a transfer to it waits, then finds it gone."""
    from src.services import user_service

    owner, org = project["owner"], project["org"]
    u = await make_user("U")
    await add_member(owner, org["slug"], u, "annotator")
    detail = (await owner.get(f"/api/organizations/{org['slug']}")).json()
    member_id = next(m["id"] for m in detail["members"] if m["user_id"] == u.id)
    real = user_service.owned_organizations
    counted, go_on = asyncio.Event(), asyncio.Event()

    async def count_then_wait(db, user_id):
        n = await real(db, user_id)
        counted.set()
        await go_on.wait()
        return n

    monkeypatch.setattr(user_service, "owned_organizations", count_then_wait)
    delete = asyncio.create_task(
        superuser.delete(f"/api/admin/users/{u.id}", {"admin_password": PASSWORD})
    )
    try:
        await asyncio.wait_for(counted.wait(), 10)
        transfer = asyncio.create_task(
            owner.post(
                f"/api/organizations/{org['slug']}/transfer-ownership",
                {"new_owner_member_id": member_id, "password": PASSWORD},
            )
        )
        async with engine.connect() as conn:
            waited = await _lock_waiters(conn, 1)
    finally:
        go_on.set()
    deleted, transferred = await delete, await transfer
    assert waited, "the transfer did not wait for the deletion"
    assert deleted.status_code == 204, deleted.text
    assert transferred.status_code in (400, 404), transferred.text
    owners = (
        await db_session.execute(
            select(func.count())
            .select_from(OrganizationMember)
            .where(
                OrganizationMember.organization_id == org["id"],
                OrganizationMember.role == MemberRole.owner,
            )
        )
    ).scalar_one()
    assert owners == 1
