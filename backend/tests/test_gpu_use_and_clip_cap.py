"""What the editor's AI requests leave behind: who is using AI now (for the
GPU line in the status bar, and for people go first), and the cap of two AI
video sessions per person (routes/ai.py, services/sam2_gateway.py)."""

import base64
import uuid

import pytest
from fastapi.responses import JSONResponse

from src.services import ai_use, sam2_gateway
from tests import tracking_world
from tests.tracking_world import draw, start

world = tracking_world.world

IMG = base64.b64encode(b"\x89PNG\r\n\x1a\n" + bytes(8)).decode()
FRAME = "data:image/jpeg;base64,/9j/4AAQ"
STATS = {
    "device": "cuda",
    "ram": {"used_gb": 1.0, "total_gb": 32.0, "percent": 3.1},
    "vram": {"used_gb": 1.0, "total_gb": 24.0, "percent": 4.2},
    "predictor_pool": {"active_sessions": 0},
    "propagation": {"active": False, "progress": 0, "queued": 0},
    "training": False,
}


@pytest.fixture
def ai(monkeypatch):
    """The AI service, recorded: what is posted to it, and the sessions the
    cap closes (which go to it directly, not through forward_post)."""
    rec = {"posted": [], "closed": [], "stats": dict(STATS)}

    async def fake_post(path, payload, timeout=None):
        rec["posted"].append(path)
        if path == "/video/init":
            return JSONResponse({"success": True, "session_id": f"vs-{uuid.uuid4()}"})
        return JSONResponse({"success": True})

    async def fake_get(path, timeout=None):
        return JSONResponse(rec["stats"])

    class _Client:
        async def post(self, url, json=None, timeout=None):
            rec["closed"].append((url.removeprefix(sam2_gateway.SAM2_URL), json["session_id"]))

    async def fake_owner(session_id, user):
        pass

    monkeypatch.setattr(sam2_gateway, "forward_post", fake_post)
    monkeypatch.setattr(sam2_gateway, "forward_get", fake_get)
    monkeypatch.setattr(sam2_gateway, "_client", lambda: _Client())
    monkeypatch.setattr(sam2_gateway, "assert_session_owner", fake_owner)
    return rec


async def _open(user) -> str:
    r = await user.post("/api/ai/video/init", json={"frames": [FRAME]})
    assert r.status_code == 200, r.text
    return r.json()["session_id"]


# ── The 2-clip cap ──


async def test_a_third_video_session_closes_the_persons_own_oldest(make_user, ai):
    me, other = await make_user(), await make_user()
    theirs = await _open(other)
    first = await _open(me)
    await _open(me)
    assert ai["closed"] == []
    await _open(me)
    assert ai["closed"] == [("/video/close", first)]
    # Someone else's session is not counted with mine, nor closed.
    assert theirs not in [sid for _, sid in ai["closed"]]


async def test_a_session_closed_from_the_editor_no_longer_counts(make_user, ai):
    me = await make_user()
    first = await _open(me)
    await _open(me)
    r = await me.post("/api/ai/video/close", json={"session_id": first})
    assert r.status_code == 200
    await _open(me)
    assert ai["closed"] == []


async def test_ai_segment_sessions_are_counted_apart(make_user, ai):
    """AI Segment keeps its own cap of three sessions."""
    me = await make_user()
    await _open(me)
    await _open(me)
    for _ in range(3):
        r = await me.post(
            "/api/ai/segment/point",
            json={"image_base64": IMG, "points": [{"x": 1, "y": 2, "label": 1}]},
        )
        assert r.status_code == 200
    assert ai["closed"] == []


# ── Who is using AI ──


async def test_ai_segment_and_propagate_count_as_using_ai(make_user, ai):
    clicker, propagator, idle = await make_user(), await make_user(), await make_user()
    await clicker.post(
        "/api/ai/segment/point",
        json={"image_base64": IMG, "points": [{"x": 1, "y": 2, "label": 1}]},
    )
    await propagator.post(
        "/api/ai/video/propagate",
        json={"session_id": "s", "object_ids": [1], "direction": "forward"},
    )
    await idle.get("/api/ai/stats")
    assert await ai_use.people_using_ai() == 2


async def test_everyone_sees_what_the_gpu_is_doing_as_counts(world, make_user, ai):
    await draw(world, 0)
    await start(world)
    await ai_use.note_use(uuid.uuid4())
    await ai_use.note_use(uuid.uuid4())
    ai["stats"]["training"] = True
    expected = {"tracking": 1, "detection": 0, "training": 1, "people": 2}
    # A person with no workspace at all sees the same counts, and nothing
    # about whose runs they are.
    stranger = await make_user()
    for viewer in (world["owner"], stranger):
        body = (await viewer.get("/api/ai/stats")).json()
        assert body["gpu_use"] == expected


async def test_superusers_get_the_counts_with_the_full_statistics(superuser, ai):
    body = (await superuser.get("/api/ai/stats")).json()
    assert body == {**STATS, "gpu_use": {"tracking": 0, "detection": 0, "training": 0, "people": 0}}


async def test_a_run_that_ended_is_not_counted(world, ai):
    await draw(world, 0)
    run_id = await start(world)
    r = await world["owner"].post(f"/api/tracking/runs/{run_id}/stop")
    assert r.status_code == 200, r.text
    body = (await world["owner"].get("/api/ai/stats")).json()
    assert body["gpu_use"]["tracking"] == 0
