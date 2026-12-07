"""A deleted workspace's models are removed from the AI service even when the
service is down at the time of the deletion (services/owed_purges.py).

The deletion records the purge as owed in its own transaction; the purge runs
after the commit; a workspace whose purge did not finish stays owed and is
tried again later, with a growing wait, by one API process at a time.
"""

import uuid
from datetime import UTC, datetime, timedelta

import pytest
from fastapi import HTTPException
from fastapi.responses import JSONResponse
from sqlalchemy import select, update

from src.db.engine import async_session_factory
from src.models.owed_purge import OwedPurge
from src.services import one_at_a_time, owed_purges, sam2_gateway


@pytest.fixture
def ai(monkeypatch):
    """The AI service's model store, which can be made to stop answering."""
    state: dict = {"up": True, "models": [], "detectors": [], "gone": set()}

    def answer_or_fail():
        if not state["up"]:
            raise HTTPException(503, "The AI service is not answering.")

    async def fake_get(path, timeout=None):
        answer_or_fail()
        key = "models" if path.startswith("/finetune") else "detectors"
        return JSONResponse({"models": state[key]})

    async def fake_post(path, payload, timeout=None):
        answer_or_fail()
        return JSONResponse({"cancelled": 0})

    async def fake_delete(path, payload, timeout=None):
        answer_or_fail()
        if path == "/finetune/choice":
            return JSONResponse({"deleted": True})
        model_id = path.rsplit("/", 1)[1]
        if model_id in state["gone"]:
            return JSONResponse({"error": "Model not found"}, status_code=404)
        for key in ("models", "detectors"):
            state[key] = [m for m in state[key] if m["model_id"] != model_id]
        return JSONResponse({"deleted": True})

    monkeypatch.setattr(sam2_gateway, "forward_get", fake_get)
    monkeypatch.setattr(sam2_gateway, "forward_post", fake_post)
    monkeypatch.setattr(sam2_gateway, "forward_delete", fake_delete)
    return state


async def _owed() -> dict[str, OwedPurge]:
    async with async_session_factory() as db:
        rows = (await db.execute(select(OwedPurge))).scalars().all()
    return {str(r.workspace_id): r for r in rows}


async def _make_due() -> None:
    async with async_session_factory() as db:
        await db.execute(update(OwedPurge).values(next_try=datetime.now(UTC)))
        await db.commit()


def _model(ws: str, kind: str = "m") -> dict:
    return {"model_id": f"{kind}-{uuid.uuid4().hex[:8]}", "workspace_id": ws}


async def test_a_workspace_deleted_while_the_ai_service_is_down_is_purged_later(
    project, password, ai
):
    owner, ws = project["owner"], project["ws"]["id"]
    ai["models"] = [_model(ws), _model("another")]
    ai["detectors"] = [_model(ws, "d")]
    ai["up"] = False

    r = await owner.delete(f"/api/workspaces/{ws}", {"password": password})
    assert r.status_code == 204
    owed = await _owed()
    assert list(owed) == [ws]
    assert owed[ws].tries == 1
    assert owed[ws].next_try > datetime.now(UTC) + timedelta(minutes=4)

    # Not due yet: nothing is tried.
    ai["up"] = True
    assert await owed_purges.retry_due() == 0
    assert len(ai["models"]) == 2

    await _make_due()
    assert await owed_purges.retry_due() == 1
    assert [m["workspace_id"] for m in ai["models"]] == ["another"]
    assert ai["detectors"] == []
    assert await _owed() == {}


async def test_a_purge_that_finishes_leaves_nothing_owed(project, password, ai):
    owner, ws = project["owner"], project["ws"]["id"]
    ai["models"] = [_model(ws)]
    r = await owner.delete(f"/api/workspaces/{ws}", {"password": password})
    assert r.status_code == 204
    assert ai["models"] == []
    assert await _owed() == {}


async def test_an_organization_deleted_while_the_ai_service_is_down_owes_each_workspace(
    project, password, ai
):
    owner, org = project["owner"], project["org"]
    r = await owner.post(
        f"/api/workspaces?organization_id={org['id']}", {"name": "Second", "slug": "second"}
    )
    assert r.status_code == 201, r.text
    second = r.json()["id"]
    ai["up"] = False
    r = await owner.delete(f"/api/organizations/{org['slug']}", {"password": password})
    assert r.status_code == 204, r.text
    assert sorted(await _owed()) == sorted([project["ws"]["id"], second])


@pytest.mark.usefixtures("client")  # the database, emptied after the test
async def test_each_try_that_does_not_finish_waits_longer(ai):
    ws = str(uuid.uuid4())
    async with async_session_factory() as db:
        await owed_purges.record(db, [ws])
        await db.commit()
    ai["up"] = False
    waits = []
    for _ in range(3):
        await _make_due()
        before = datetime.now(UTC)
        assert await owed_purges.retry_due() == 1
        waits.append((await _owed())[ws].next_try - before)
    assert (await _owed())[ws].tries == 3
    assert waits[0] < waits[1] < waits[2] <= owed_purges.LONGEST_WAIT + timedelta(seconds=5)


@pytest.mark.usefixtures("client")  # the database, emptied after the test
async def test_a_model_the_service_no_longer_has_counts_as_purged(ai):
    ws = str(uuid.uuid4())
    gone = _model(ws)
    ai["models"] = [gone]
    ai["gone"].add(gone["model_id"])
    async with async_session_factory() as db:
        await owed_purges.record(db, [ws])
        await db.commit()
    await owed_purges.purge([ws])
    assert await _owed() == {}


@pytest.mark.usefixtures("client")  # the database, emptied after the test
async def test_only_one_process_tries_the_owed_purges_at_a_time(ai):
    ws = str(uuid.uuid4())
    async with async_session_factory() as db:
        await owed_purges.record(db, [ws])
        await db.commit()
    async with one_at_a_time.claim("owed-purges"):
        assert await owed_purges.retry_due() == 0
    assert list(await _owed()) == [ws]
    assert await owed_purges.retry_due() == 1
    assert await _owed() == {}
