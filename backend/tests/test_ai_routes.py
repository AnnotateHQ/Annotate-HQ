"""AI / SAM2 route tests.

These exercise the route handlers in ``routes/ai`` (auth gating, request-payload
shaping, owner checks and session binding) with the SAM2 gateway **mocked**, so
no real SAM2 service is needed. The gateway's own HTTP and error logic is
covered by ``test_sam2_gateway``.
"""

import base64
import uuid

import pytest
from fastapi import HTTPException
from fastapi.responses import JSONResponse

from src.services import sam2_gateway

# The smallest image the routes accept: a PNG signature. The routes check that
# the image is base64 and starts with an image signature before calling the AI.
IMG = base64.b64encode(b"\x89PNG\r\n\x1a\n" + bytes(8)).decode()


@pytest.fixture
def sam2_mock(monkeypatch):
    """Replace every outgoing gateway call with a recorder, so SAM2 is never called."""
    rec = {"post": [], "get": [], "owner": [], "bind": [], "status": 0}

    async def fake_post(path, payload, timeout=None):
        rec["post"].append({"path": path, "payload": payload, "timeout": timeout})
        return JSONResponse({"ok": True, "session_id": "sess-123"})

    async def fake_get(path, timeout=None):
        rec["get"].append(path)
        return JSONResponse({"ok": True, "path": path})

    async def fake_owner(session_id, user):
        rec["owner"].append(session_id)

    async def fake_bind(sid, uid):
        rec["bind"].append((sid, uid))

    async def fake_status():
        rec["status"] += 1
        return {"status": "ok"}

    monkeypatch.setattr(sam2_gateway, "forward_post", fake_post)
    monkeypatch.setattr(sam2_gateway, "forward_get", fake_get)
    monkeypatch.setattr(sam2_gateway, "assert_session_owner", fake_owner)
    monkeypatch.setattr(sam2_gateway, "bind_session", fake_bind)
    monkeypatch.setattr(sam2_gateway, "get_status", fake_status)
    return rec


# ── auth gating ────────────────────────────────────────────────────────────


async def test_segment_point_requires_auth(client, sam2_mock):
    r = await client.post("/api/ai/segment/point", json={"image_base64": "x", "points": []})
    assert r.status_code == 401
    assert sam2_mock["post"] == []  # never reached the gateway


async def test_status_requires_auth(client, sam2_mock):
    assert (await client.get("/api/ai/status")).status_code == 401


async def test_status_returns_gateway_payload(make_user, sam2_mock):
    user = await make_user()
    r = await user.get("/api/ai/status")
    assert r.status_code == 200
    assert r.json() == {"status": "ok"}
    assert sam2_mock["status"] == 1


# ── image segmentation: payload shaping + session binding ───────────────────


async def test_segment_point_shapes_payload_and_binds_session(make_user, sam2_mock):
    user = await make_user()
    r = await user.post(
        "/api/ai/segment/point",
        json={
            "image_base64": IMG,
            "points": [{"x": 1, "y": 2, "label": 1}, {"x": 3, "y": 4, "label": 0}],
            "return_polygon": True,
        },
    )
    assert r.status_code == 200
    call = sam2_mock["post"][0]
    assert call["path"] == "/segment/point"
    # A session id is always sent, minted when the client gave none, so that
    # every request counts towards the person's session cap.
    minted = call["payload"].pop("session_id")
    assert uuid.UUID(minted)
    assert call["payload"] == {
        "image": IMG,
        "points": [[1.0, 2.0], [3.0, 4.0]],
        "labels": [1, 0],
        "return_polygon": True,
    }
    # gateway returned a session id → it must be bound to this user
    assert sam2_mock["bind"] == [("sess-123", str(user.id))]


async def test_segment_point_with_session_checks_owner_and_forwards_id(make_user, sam2_mock):
    user = await make_user()
    r = await user.post(
        "/api/ai/segment/point",
        json={"image_base64": IMG, "points": [{"x": 1, "y": 1}], "session_id": "abc"},
    )
    assert r.status_code == 200
    assert sam2_mock["owner"] == ["abc"]  # ownership enforced before forwarding
    assert sam2_mock["post"][0]["payload"]["session_id"] == "abc"


async def test_segment_point_forwards_base_model(make_user, sam2_mock):
    user = await make_user()
    r = await user.post(
        "/api/ai/segment/point",
        json={"image_base64": IMG, "points": [{"x": 1, "y": 1}], "base_model": "small"},
    )
    assert r.status_code == 200
    assert sam2_mock["post"][0]["payload"]["base_model"] == "small"


async def test_segment_point_rejects_unknown_base_model(make_user, sam2_mock):
    user = await make_user()
    r = await user.post(
        "/api/ai/segment/point",
        json={"image_base64": IMG, "points": [{"x": 1, "y": 1}], "base_model": "huge"},
    )
    assert r.status_code == 422  # only "large", "small" and "surgisam2" allowed
    assert sam2_mock["post"] == []  # rejected before forwarding


async def test_segment_point_forwards_surgisam2(make_user, sam2_mock):
    user = await make_user()
    r = await user.post(
        "/api/ai/segment/point",
        json={"image_base64": IMG, "points": [{"x": 1, "y": 1}], "base_model": "surgisam2"},
    )
    assert r.status_code == 200
    assert sam2_mock["post"][0]["payload"]["base_model"] == "surgisam2"


async def test_video_init_forwards_base_model(make_user, sam2_mock):
    user = await make_user()
    r = await user.post("/api/ai/video/init", json={"frames": ["f0", "f1"], "base_model": "small"})
    assert r.status_code == 200
    call = next(c for c in sam2_mock["post"] if c["path"] == "/video/init")
    assert call["payload"]["base_model"] == "small"


async def test_segment_box_shapes_payload(make_user, sam2_mock):
    user = await make_user()
    r = await user.post(
        "/api/ai/segment/box",
        json={"image_base64": IMG, "box": [0, 0, 10, 10], "return_polygon": False},
    )
    assert r.status_code == 200
    call = sam2_mock["post"][0]
    assert call["path"] == "/segment/box"
    assert uuid.UUID(call["payload"].pop("session_id"))
    assert call["payload"] == {"image": IMG, "box": [0, 0, 10, 10], "return_polygon": False}


async def test_segment_combined_includes_points_and_box_when_present(make_user, sam2_mock):
    user = await make_user()
    r = await user.post(
        "/api/ai/segment/combined",
        json={
            "image_base64": IMG,
            "points": [{"x": 5, "y": 6, "label": 1}],
            "box": [1, 2, 3, 4],
        },
    )
    assert r.status_code == 200
    payload = sam2_mock["post"][0]["payload"]
    assert payload["points"] == [[5.0, 6.0]]
    assert payload["labels"] == [1]
    assert payload["box"] == [1, 2, 3, 4]


# ── superuser-only endpoints ────────────────────────────────────────────────


# A realistic SAM2 /stats payload: operational fields the editor's stats bar
# shows, plus internals (gpu identity, cpu topology, pool sizing) that only
# superusers should see.
_FULL_STATS = {
    "device": "cuda",
    "model_loaded": True,
    "cpu": {"percent": 12.0, "cores": 8, "threads": 16},
    # Mirrors what the service returns: the usage figures the editor's stats
    # bar renders, plus the admission guard. All of them are here so that a
    # change that drops one from the real payload fails a test instead of
    # leaving the bar blank.
    "ram": {
        "used_gb": 10.2,
        "total_gb": 32.0,
        "percent": 31.9,
        "free_gb": 21.0,
        "min_free_guard_mb": 4000,
        "headroom_ok": True,
    },
    "gpu": {"name": "NVIDIA GeForce RTX 4090", "id": 0},
    "vram": {
        "used_gb": 2.1,
        "reserved_gb": 3.0,
        "total_gb": 24.0,
        "free_gb": 20.5,
        "percent": 8.8,
        "min_free_guard_mb": 1500,
        "headroom_ok": True,
    },
    "predictor_pool": {
        "active_sessions": 1,
        "active_video_sessions": 0,
        "pool_size": 2,
        "limit": "memory",
        "session_ttl_seconds": 300,
        "idle_seconds": 12.3,
    },
    "propagation": {"active": False, "progress": 0, "queued": 0},
    "training": False,
}


@pytest.fixture
def full_stats_mock(monkeypatch, sam2_mock):
    sam2_mock["stats"] = _FULL_STATS

    async def fake_get(path, timeout=None):
        sam2_mock["get"].append(path)
        return JSONResponse(sam2_mock["stats"])

    monkeypatch.setattr(sam2_gateway, "forward_get", fake_get)
    return sam2_mock


async def test_stats_sanitized_for_regular_user(make_user, full_stats_mock):
    """Members get the operational subset (the editor's stats bar polls this for
    everyone); service internals stay out of the payload."""
    user = await make_user()
    r = await user.get("/api/ai/stats")
    assert r.status_code == 200
    body = r.json()
    assert set(body) == {
        "device",
        "ram",
        "vram",
        "predictor_pool",
        "propagation",
        "training",
        "gpu_use",
    }
    assert body["training"] is False
    assert "min_free_guard_mb" not in body["vram"]
    # ...and not through `ram` either, which has the same guard fields as
    # `vram` and is filtered the same way.
    assert "min_free_guard_mb" not in body["ram"]
    assert "pool_size" not in body["predictor_pool"]
    assert body["vram"]["headroom_ok"] is True
    assert body["propagation"] == {"active": False, "progress": 0, "queued": 0}

    # The three fields the editor's stats bar renders every two seconds. If
    # one were dropped (for example by replacing the ram block instead of
    # extending it when adding guard fields), the bar would show
    # "RAM /31.06GB()" to everyone.
    for field in ("used_gb", "total_gb", "percent"):
        assert field in body["ram"], f"the stats bar needs ram.{field}"


async def test_every_member_learns_that_a_model_is_training_and_nothing_else(
    make_user, full_stats_mock
):
    """The editor tells everyone that AI Segment is slower while a model
    trains. Whose training it is, and for which workspace, stays out of the
    reply, even if the service were to report it next to the flag."""
    full_stats_mock["stats"] = {
        **_FULL_STATS,
        "training": True,
        "training_job": {"workspace_id": str(uuid.uuid4()), "created_by": "someone@example.com"},
    }
    r = await (await make_user()).get("/api/ai/stats")
    assert r.status_code == 200
    body = r.json()
    assert body["training"] is True
    assert "training_job" not in body
    assert "someone@example.com" not in r.text


@pytest.mark.parametrize("reported", [None, "yes", 1, {"active": True}])
async def test_the_training_flag_is_a_plain_boolean_whatever_the_service_sends(
    make_user, full_stats_mock, reported
):
    """A service of an earlier version sends no flag, which reads as no
    training; anything but true is not passed on."""
    stats = {k: v for k, v in _FULL_STATS.items() if k != "training"}
    if reported is not None:
        stats["training"] = reported
    full_stats_mock["stats"] = stats
    body = (await (await make_user()).get("/api/ai/stats")).json()
    assert body["training"] is False


async def test_stats_raw_for_superuser(superuser, full_stats_mock):
    r = await superuser.get("/api/ai/stats")
    assert r.status_code == 200
    nothing = {"tracking": 0, "detection": 0, "training": 0, "people": 0}
    assert r.json() == {**_FULL_STATS, "gpu_use": nothing}
    assert full_stats_mock["get"] == ["/stats"]


async def test_stats_requires_auth(client, sam2_mock):
    assert (await client.get("/api/ai/stats")).status_code == 401
    assert sam2_mock["get"] == []


async def test_load_is_superuser_only_and_uses_load_timeout(superuser, make_user, sam2_mock):
    assert (await (await make_user()).post("/api/ai/load")).status_code == 403
    r = await superuser.post("/api/ai/load")
    assert r.status_code == 200
    call = sam2_mock["post"][0]
    assert call["path"] == "/load"
    assert call["timeout"] == sam2_gateway.LOAD_TIMEOUT


async def test_warmup_allowed_for_any_user_and_loads(make_user, sam2_mock):
    # Unlike /load, /warmup is callable by any authenticated user (on-demand GPU).
    user = await make_user()
    r = await user.post("/api/ai/warmup")
    assert r.status_code == 200
    call = sam2_mock["post"][0]
    assert call["path"] == "/load"
    assert call["timeout"] == sam2_gateway.LOAD_TIMEOUT


async def test_warmup_requires_auth(client, sam2_mock):
    assert (await client.post("/api/ai/warmup")).status_code == 401


# ── video propagation ───────────────────────────────────────────────────────


async def test_video_limit_requires_auth(client, sam2_mock):
    r = await client.get("/api/ai/video/limit?width=1024&height=576")
    assert r.status_code == 401
    assert sam2_mock["get"] == []


async def test_video_limit_forwards_dimensions(make_user, sam2_mock):
    user = await make_user()
    r = await user.get("/api/ai/video/limit?width=1024&height=576")
    assert r.status_code == 200
    assert sam2_mock["get"] == ["/video/limit?width=1024&height=576"]


async def test_video_limit_rejects_absurd_dimensions(make_user, sam2_mock):
    """Invalid sizes are refused at the gateway, so the AI service never sees them."""
    user = await make_user()
    for query in ("width=0&height=576", "width=1024&height=99999", "width=-3&height=5"):
        r = await user.get(f"/api/ai/video/limit?{query}")
        assert r.status_code == 400, query
    assert sam2_mock["get"] == []


async def test_video_init_uses_long_timeout_and_binds(make_user, sam2_mock):
    user = await make_user()
    r = await user.post(
        "/api/ai/video/init",
        json={"frames": ["f1", "f2"], "frame_indices": [0, 5]},
    )
    assert r.status_code == 200
    call = sam2_mock["post"][0]
    assert call["path"] == "/video/init"
    assert call["payload"] == {"frames": ["f1", "f2"], "frame_indices": [0, 5]}
    assert call["timeout"] == sam2_gateway.LONG_TIMEOUT
    assert sam2_mock["bind"] == [("sess-123", str(user.id))]


async def test_video_prompt_forwards_to_add_prompt(make_user, sam2_mock):
    user = await make_user()
    r = await user.post(
        "/api/ai/video/prompt",
        json={"session_id": "s", "frame_idx": 3, "object_id": 7, "box": [0, 0, 2, 2]},
    )
    assert r.status_code == 200
    assert sam2_mock["owner"] == ["s"]
    call = sam2_mock["post"][0]
    assert call["path"] == "/video/add_prompt"
    assert call["payload"] == {
        "session_id": "s",
        "frame_idx": 3,
        "object_id": 7,
        "box": [0, 0, 2, 2],
    }


async def test_video_propagate_starts_job_without_long_timeout(make_user, sam2_mock):
    user = await make_user()
    r = await user.post(
        "/api/ai/video/propagate",
        json={"session_id": "s", "object_ids": [1, 2], "direction": "forward"},
    )
    assert r.status_code == 200
    assert sam2_mock["owner"] == ["s"]
    call = sam2_mock["post"][0]
    assert call["path"] == "/video/propagate"
    assert call["payload"] == {
        "session_id": "s",
        "return_polygons": True,
        "direction": "forward",
        "object_ids": [1, 2],
    }
    # Propagation returns a job_id immediately, so starting it does not keep a
    # long-lived connection open (the client polls /video/propagate/status).
    assert call["timeout"] != sam2_gateway.LONG_TIMEOUT


async def test_video_propagate_passes_on_the_shapes_to_take_on_the_way(make_user, sam2_mock):
    user = await make_user()
    shape = {"object_id": 1, "frame_idx": 12, "mask": "iVBORw0KGgo="}
    r = await user.post("/api/ai/video/propagate", json={"session_id": "s", "pick_up": [shape]})
    assert r.status_code == 200
    assert sam2_mock["post"][0]["payload"]["pick_up"] == [shape]
    r = await user.post(
        "/api/ai/video/propagate",
        json={"session_id": "s", "pick_up": [shape] * 2001},
    )
    assert r.status_code == 422


async def test_video_propagate_passes_on_boxes_to_take_on_the_way(make_user, sam2_mock):
    user = await make_user()
    box = {"object_id": 1, "frame_idx": 12, "box": [10.0, 20.0, 30.0, 40.0]}
    r = await user.post("/api/ai/video/propagate", json={"session_id": "s", "pick_up": [box]})
    assert r.status_code == 200
    assert sam2_mock["post"][0]["payload"]["pick_up"] == [box]
    # One of the two, a mask or a box.
    for bad in (
        {"object_id": 1, "frame_idx": 12},
        {**box, "mask": "iVBORw0KGgo="},
        {**box, "box": [1, 2, 3]},
    ):
        r = await user.post("/api/ai/video/propagate", json={"session_id": "s", "pick_up": [bad]})
        assert r.status_code == 422, bad


async def test_video_propagate_status_forwards_to_gateway(make_user, sam2_mock):
    user = await make_user()
    r = await user.get("/api/ai/video/propagate/status/job-xyz")
    assert r.status_code == 200
    assert sam2_mock["get"] == ["/video/propagate/status/job-xyz"]


async def test_video_propagate_status_checks_session_owner(make_user, sam2_mock, monkeypatch):
    # When the job payload names its session, the route must verify the caller
    # owns that session before returning the results.
    from starlette.responses import JSONResponse

    from src.services import sam2_gateway

    async def fake_get_with_session(path, timeout=None):
        return JSONResponse({"job_id": "job-xyz", "status": "done", "session_id": "sess-9"})

    monkeypatch.setattr(sam2_gateway, "forward_get", fake_get_with_session)
    user = await make_user()
    r = await user.get("/api/ai/video/propagate/status/job-xyz")
    assert r.status_code == 200
    assert sam2_mock["owner"] == ["sess-9"]  # ownership was asserted


async def test_release_and_close_check_owner_and_forward(make_user, sam2_mock):
    user = await make_user()
    assert (
        await user.post("/api/ai/session/release", json={"session_id": "s1"})
    ).status_code == 200
    assert (await user.post("/api/ai/video/close", json={"session_id": "s2"})).status_code == 200
    assert sam2_mock["owner"] == ["s1", "s2"]
    assert [c["path"] for c in sam2_mock["post"]] == ["/session/release", "/video/close"]


# ── fine-tune job cancellation ─────────────────────────────────────────────
#
# Starting a job is manager-only, so stopping one must be too: otherwise any
# authenticated user who learns a job id can kill someone else's training run.
# A managing role is necessary but not sufficient: the job also has to belong to
# the workspace being claimed, or a manager of one workspace could cancel
# another's by guessing an id.

OTHER_WS = "11111111-1111-1111-1111-111111111111"


@pytest.fixture
def job_owned_by(monkeypatch, sam2_mock):
    """Point /finetune/status at a job belonging to `workspace_id`."""

    def _set(workspace_id):
        async def fake_get(path, timeout=None):
            sam2_mock["get"].append(path)
            return JSONResponse({"job_id": "j1", "workspace_id": workspace_id})

        monkeypatch.setattr(sam2_gateway, "forward_get", fake_get)
        return sam2_mock

    return _set


async def test_finetune_cancel_requires_auth(client, sam2_mock):
    r = await client.post(f"/api/ai/finetune/cancel/j1?workspace_id={OTHER_WS}")
    assert r.status_code == 401
    assert sam2_mock["post"] == []


async def test_annotator_cannot_cancel_finetune(project, make_user, add_member, job_owned_by):
    ws_id = project["ws"]["id"]
    rec = job_owned_by(str(ws_id))
    member = await make_user("Member")
    await add_member(project["owner"], project["org"]["slug"], member, "annotator")
    r = await member.post(f"/api/ai/finetune/cancel/j1?workspace_id={ws_id}")
    assert r.status_code == 403
    assert rec["post"] == []  # never reached the trainer


async def test_manager_can_cancel_a_job_in_their_workspace(
    project, make_user, add_member, job_owned_by
):
    ws_id = project["ws"]["id"]
    rec = job_owned_by(str(ws_id))
    manager = await make_user("Manager")
    await add_member(project["owner"], project["org"]["slug"], manager, "manager")
    r = await manager.post(f"/api/ai/finetune/cancel/j1?workspace_id={ws_id}")
    assert r.status_code == 200
    assert [c["path"] for c in rec["post"]] == ["/finetune/cancel/j1"]


async def test_manager_cannot_cancel_another_workspaces_job(project, job_owned_by):
    # Caller manages project["ws"], but the job belongs elsewhere.
    rec = job_owned_by(OTHER_WS)
    r = await project["owner"].post(
        f"/api/ai/finetune/cancel/j1?workspace_id={project['ws']['id']}"
    )
    assert r.status_code == 404
    assert rec["post"] == []


async def test_cancel_refuses_a_job_with_no_owning_workspace(project, job_owned_by):
    # A job with no recorded workspace_id is refused (fail closed).
    rec = job_owned_by(None)
    r = await project["owner"].post(
        f"/api/ai/finetune/cancel/j1?workspace_id={project['ws']['id']}"
    )
    assert r.status_code == 404
    assert rec["post"] == []


# ── propagation cancel ────────────────────────────────────────────────────


async def test_video_propagate_cancel_requires_auth(client, sam2_mock):
    r = await client.post("/api/ai/video/propagate/cancel/job-xyz")
    assert r.status_code == 401
    assert sam2_mock["post"] == []
    assert sam2_mock["get"] == []


async def test_video_propagate_cancel_checks_owner_then_forwards(make_user, sam2_mock, monkeypatch):
    """The route the editor calls. Ownership comes from the job's status
    payload and is checked before the cancel is sent, since a cancel cannot be
    undone."""

    async def fake_get_with_session(path, timeout=None):
        sam2_mock["get"].append(path)
        return JSONResponse({"job_id": "job-xyz", "status": "running", "session_id": "sess-9"})

    monkeypatch.setattr(sam2_gateway, "forward_get", fake_get_with_session)
    user = await make_user()
    r = await user.post("/api/ai/video/propagate/cancel/job-xyz")
    assert r.status_code == 200
    assert sam2_mock["get"] == ["/video/propagate/status/job-xyz"]
    assert sam2_mock["owner"] == ["sess-9"]
    assert [c["path"] for c in sam2_mock["post"]] == ["/video/propagate/cancel/job-xyz"]


async def test_video_propagate_cancel_refuses_another_users_job(make_user, sam2_mock, monkeypatch):
    async def fake_get_with_session(path, timeout=None):
        return JSONResponse({"job_id": "job-xyz", "status": "running", "session_id": "sess-9"})

    async def owner_rejects(session_id, user):
        raise HTTPException(403, "Session does not belong to this user")

    monkeypatch.setattr(sam2_gateway, "forward_get", fake_get_with_session)
    monkeypatch.setattr(sam2_gateway, "assert_session_owner", owner_rejects)
    user = await make_user()
    r = await user.post("/api/ai/video/propagate/cancel/job-xyz")
    assert r.status_code == 403
    assert sam2_mock["post"] == []  # nothing was cancelled


async def test_video_propagate_cancel_of_unknown_job_is_a_forwarded_no_op(
    make_user, sam2_mock, monkeypatch
):
    """The service treats an unknown or finished job as a successful no-op. The
    gateway must not turn that into an error either: the editor cancels on
    its way out of a sample, often after the job has already ended."""

    async def fake_get_not_found(path, timeout=None):
        return JSONResponse({"error": "Job not found"}, status_code=404)

    monkeypatch.setattr(sam2_gateway, "forward_get", fake_get_not_found)
    user = await make_user()
    r = await user.post("/api/ai/video/propagate/cancel/job-xyz")
    assert r.status_code == 200
    assert sam2_mock["owner"] == []  # no session to own
    assert [c["path"] for c in sam2_mock["post"]] == ["/video/propagate/cancel/job-xyz"]


async def test_video_propagate_job_ids_are_validated_before_forwarding(make_user, sam2_mock):
    user = await make_user()
    r = await user.post("/api/ai/video/propagate/cancel/not%20a%20job%20id")
    assert r.status_code == 422
    r = await user.get("/api/ai/video/propagate/status/not%20a%20job%20id")
    assert r.status_code == 422
    assert sam2_mock["post"] == []
    assert sam2_mock["get"] == []


# ── frame budget on /video/limit ──────────────────────────────────────────


async def test_video_limit_is_capped_by_the_gateways_own_frame_budget(
    make_user, sam2_mock, monkeypatch
):
    """The service may allow 1000 frames while /video/init here accepts 601.
    Advertising the larger number would make the panel offer ranges that the
    next request refuses with a 422, so the answer is capped on the way through
    and reported as a configured limit."""
    from src.schemas.ai import MAX_CLIP_FRAMES as _MAX_CLIP_FRAMES

    async def fake_get_generous(path, timeout=None):
        return JSONResponse(
            {
                "success": True,
                "max_frames": _MAX_CLIP_FRAMES + 400,
                "ceiling": _MAX_CLIP_FRAMES + 400,
                "limiting": "config",
                "per_frame_ram_mb": 1.5,
                "per_frame_vram_mb": 0.0,
            }
        )

    monkeypatch.setattr(sam2_gateway, "forward_get", fake_get_generous)
    user = await make_user()
    r = await user.get("/api/ai/video/limit?width=1024&height=576")
    assert r.status_code == 200
    body = r.json()
    assert body["max_frames"] == _MAX_CLIP_FRAMES
    assert body["ceiling"] == _MAX_CLIP_FRAMES
    assert body["limiting"] == "config"
    assert body["per_frame_ram_mb"] == 1.5  # the rest of the payload passes through


async def test_video_limit_below_the_budget_keeps_the_services_reason(
    make_user, sam2_mock, monkeypatch
):
    from src.schemas.ai import MAX_CLIP_FRAMES as _MAX_CLIP_FRAMES

    async def fake_get_memory_bound(path, timeout=None):
        return JSONResponse(
            {
                "success": True,
                "max_frames": 140,
                "ceiling": _MAX_CLIP_FRAMES + 400,
                "limiting": "vram",
            }
        )

    monkeypatch.setattr(sam2_gateway, "forward_get", fake_get_memory_bound)
    user = await make_user()
    body = (await user.get("/api/ai/video/limit?width=1024&height=576")).json()
    assert body["max_frames"] == 140
    assert body["limiting"] == "vram"
    # The ceiling is the most the API will ever accept, whatever the service's own.
    assert body["ceiling"] == _MAX_CLIP_FRAMES


async def test_video_limit_passes_service_errors_through(make_user, sam2_mock, monkeypatch):
    async def fake_get_error(path, timeout=None):
        return JSONResponse({"error": "width and height must be integers"}, status_code=400)

    monkeypatch.setattr(sam2_gateway, "forward_get", fake_get_error)
    user = await make_user()
    r = await user.get("/api/ai/video/limit?width=1024&height=576")
    assert r.status_code == 400
    assert r.json() == {"error": "width and height must be integers"}


# ── using a fine-tuned model ────────────────────────────────────────────────
#
# A fine-tuned model is trained on one workspace's data. Listing, pairing,
# deleting and downloading are tied to that workspace, and so are the two
# routes that run a model: otherwise any signed-in user who had a model id
# could prompt another team's model.

MODEL_ID = "0a1b2c3d-0000-4000-8000-000000000001"


@pytest.fixture
def model_owned_by(monkeypatch, sam2_mock):
    """Make the SAM2 store contain one model, MODEL_ID, belonging to `workspace_id`."""

    store: list[dict] = []

    def _set(workspace_id):
        sam2_gateway._model_workspace.clear()
        sam2_gateway._last_store_scan = 0.0
        sam2_gateway._scan_task = None
        store[:] = [{"model_id": MODEL_ID, "workspace_id": workspace_id}]

        async def fake_get(path, timeout=None):
            sam2_mock["get"].append(path)
            return JSONResponse({"models": list(store)})

        monkeypatch.setattr(sam2_gateway, "forward_get", fake_get)
        sam2_mock["store"] = store
        return sam2_mock

    yield _set
    sam2_gateway._model_workspace.clear()
    sam2_gateway._scan_task = None


def _point_body(**extra):
    return {"image_base64": IMG, "points": [{"x": 1, "y": 2}], **extra}


async def test_member_can_segment_with_their_workspaces_model(
    project, make_user, add_member, model_owned_by
):
    ws_id = project["ws"]["id"]
    rec = model_owned_by(ws_id)
    member = await make_user("Member")
    await add_member(project["owner"], project["org"]["slug"], member, "annotator")
    r = await member.post(
        "/api/ai/segment/point", _point_body(finetune_model_id=MODEL_ID, workspace_id=ws_id)
    )
    assert r.status_code == 200, r.text
    assert rec["post"][0]["payload"]["finetune_model_id"] == MODEL_ID


async def test_a_model_id_alone_is_not_enough(project, model_owned_by):
    rec = model_owned_by(project["ws"]["id"])
    r = await project["owner"].post(
        "/api/ai/segment/point", _point_body(finetune_model_id=MODEL_ID)
    )
    assert r.status_code == 400
    assert rec["post"] == []


async def test_outsider_cannot_use_a_model_by_naming_its_workspace(
    project, make_user, model_owned_by
):
    ws_id = project["ws"]["id"]
    rec = model_owned_by(ws_id)
    outsider = await make_user("Outsider")
    for path, body in (
        ("/api/ai/segment/point", _point_body(finetune_model_id=MODEL_ID, workspace_id=ws_id)),
        (
            "/api/ai/video/init",
            {"frames": ["f"], "finetune_model_id": MODEL_ID, "workspace_id": ws_id},
        ),
    ):
        r = await outsider.post(path, body)
        assert r.status_code == 403, (path, r.text)
    assert rec["post"] == []


async def test_member_cannot_use_another_workspaces_model(project, model_owned_by):
    # The caller really is a member of the workspace they name; the model is
    # simply not one of its own.
    rec = model_owned_by(OTHER_WS)
    ws_id = project["ws"]["id"]
    for path, body in (
        ("/api/ai/segment/point", _point_body(finetune_model_id=MODEL_ID, workspace_id=ws_id)),
        (
            "/api/ai/video/init",
            {"frames": ["f"], "finetune_model_id": MODEL_ID, "workspace_id": ws_id},
        ),
    ):
        r = await project["owner"].post(path, body)
        assert r.status_code == 404, (path, r.text)
    assert rec["post"] == []


async def test_video_init_with_the_workspaces_model_is_forwarded(project, model_owned_by):
    ws_id = project["ws"]["id"]
    rec = model_owned_by(ws_id)
    r = await project["owner"].post(
        "/api/ai/video/init",
        {"frames": ["f0", "f1"], "finetune_model_id": MODEL_ID, "workspace_id": ws_id},
    )
    assert r.status_code == 200, r.text
    assert rec["post"][0]["payload"]["finetune_model_id"] == MODEL_ID
    # The workspace is this API's concern; the service is not sent it.
    assert "workspace_id" not in rec["post"][0]["payload"]


async def test_base_model_requests_need_no_workspace(make_user, sam2_mock):
    user = await make_user()
    r = await user.post("/api/ai/segment/point", _point_body())
    assert r.status_code == 200
    assert sam2_mock["get"] == []  # no model lookup when no model is named


async def test_model_lookup_is_remembered(project, model_owned_by):
    ws_id = project["ws"]["id"]
    rec = model_owned_by(ws_id)
    body = _point_body(finetune_model_id=MODEL_ID, workspace_id=ws_id)
    for _ in range(3):
        assert (await project["owner"].post("/api/ai/segment/point", body)).status_code == 200
    assert rec["get"] == ["/finetune/models"]


async def test_made_up_model_ids_do_not_each_read_the_model_store(project, model_owned_by):
    """An unknown id does not read every model's metadata on the AI service each
    time. There is at most one read a second, shared by every lookup waiting
    for it: five at once cost one read, or two if the first finished before
    the others arrived."""
    import asyncio

    ws_id = project["ws"]["id"]
    rec = model_owned_by(ws_id)
    replies = await asyncio.gather(
        *(
            project["owner"].post(
                "/api/ai/segment/point",
                _point_body(
                    finetune_model_id=f"0a1b2c3d-0000-4000-8000-00000000009{n}",
                    workspace_id=ws_id,
                ),
            )
            for n in range(5)
        )
    )
    assert [r.status_code for r in replies] == [404] * 5
    assert 1 <= len(rec["get"]) <= 2


async def test_a_model_trained_a_moment_ago_is_found(project, model_owned_by):
    """A lookup soon after another one still reads the store when the id is
    not known yet, so a model trained a moment earlier is found."""
    ws_id = project["ws"]["id"]
    rec = model_owned_by(ws_id)
    r = await project["owner"].post(
        "/api/ai/segment/point",
        _point_body(finetune_model_id="0a1b2c3d-0000-4000-8000-000000000099", workspace_id=ws_id),
    )
    assert r.status_code == 404
    # The editor fetches the label's model pairing again on this code.
    assert r.json()["code"] == "model_not_found"
    fresh = "0a1b2c3d-0000-4000-8000-000000000077"
    rec["store"].append({"model_id": fresh, "workspace_id": ws_id})
    r = await project["owner"].post(
        "/api/ai/segment/point", _point_body(finetune_model_id=fresh, workspace_id=ws_id)
    )
    assert r.status_code == 200, r.text
    assert len(rec["get"]) == 2


async def test_finetune_status_belongs_to_the_jobs_workspace(
    project, make_user, add_member, job_owned_by
):
    """A job's status is shown only under the job's own workspace, to its managers."""
    ws_id = project["ws"]["id"]
    job_owned_by(ws_id)
    owner = project["owner"]
    r = await owner.get(f"/api/ai/finetune/status/j1?workspace_id={ws_id}")
    assert r.status_code == 200, r.text
    # Named under another workspace the caller manages: not found.
    r2 = await owner.post(
        f"/api/workspaces?organization_id={project['org']['id']}",
        {"name": "Other", "slug": f"other-{owner.id[:8]}"},
    )
    other_ws = r2.json()["id"]
    r = await owner.get(f"/api/ai/finetune/status/j1?workspace_id={other_ws}")
    assert r.status_code == 404
    # An annotator of the right workspace cannot see it either.
    member = await make_user("Annotator")
    await add_member(owner, project["org"]["slug"], member, "annotator")
    r = await member.get(f"/api/ai/finetune/status/j1?workspace_id={ws_id}")
    assert r.status_code == 403


async def test_only_managers_see_who_trained_a_model_and_on_what(
    project, make_user, add_member, monkeypatch
):
    ws = project["ws"]["id"]
    stored = {
        "model_id": "m1",
        "name": "Car v1",
        "description": "Cars seen from above",
        "label_id": "l1",
        "label_name": "car",
        "workspace_id": ws,
        "best_iou": 0.8,
        "active": True,
        "model_size": "large",
        "num_frames": 40,
        "train_frames": 32,
        "val_frames": 8,
        "created_by": "Alice Example",
        "created_by_id": "u-alice",
        "samples": ["Patient 12, left knee"],
        "file": "m1.torch",
    }

    async def fake_get(path, timeout=None):
        return JSONResponse({"models": [stored]})

    monkeypatch.setattr(sam2_gateway, "forward_get", fake_get)
    annotator = await make_user("Annotator")
    await add_member(project["owner"], project["org"]["slug"], annotator)

    seen = (await annotator.get(f"/api/ai/finetune/models?workspace_id={ws}")).json()["models"]
    assert seen[0]["model_id"] == "m1"
    assert seen[0]["active"] is True
    # The size and the frame counts are not about people or samples: everyone
    # sees them.
    assert seen[0]["model_size"] == "large"
    assert (seen[0]["num_frames"], seen[0]["train_frames"], seen[0]["val_frames"]) == (40, 32, 8)
    assert seen[0]["description"] == "Cars seen from above"
    assert not {"created_by", "created_by_id", "samples", "file"} & seen[0].keys()

    full = (await project["owner"].get(f"/api/ai/finetune/models?workspace_id={ws}")).json()
    assert full["models"][0]["samples"] == ["Patient 12, left knee"]


async def test_deleting_a_fine_tuned_model_asks_for_the_password(project, password, monkeypatch):
    calls = []

    async def fake_delete(path, payload, timeout=None):
        calls.append(path)
        return JSONResponse({"ok": True})

    monkeypatch.setattr(sam2_gateway, "forward_delete", fake_delete)
    owner, ws = project["owner"], project["ws"]["id"]
    model = "0b8f3c2e-4a1d-4c6e-9f00-123456789abc"
    url = f"/api/ai/finetune/models/{model}?workspace_id={ws}"
    assert (await owner.delete(url)).status_code == 403
    assert (await owner.delete(url, {"password": "Wrong!passw0rd9"})).status_code == 403
    assert calls == []
    assert (await owner.delete(url, {"password": password})).status_code == 200
    assert calls == [f"/finetune/models/{model}"]


# ── fine-tuning: which SAM2 ────────────────────────────────────────────────


def _training_body(project, **over):
    frame = base64.b64encode(b"x" * 32).decode()
    return {
        "images": [frame, frame],
        "masks": [frame, frame],
        "name": "Tools",
        "label_name": "Tools",
        "workspace_id": project["ws"]["id"],
        **over,
    }


@pytest.mark.parametrize(
    ("sent", "forwarded"),
    [({}, "large"), ({"size": "small"}, "small"), ({"size": "medsam2"}, "medsam2")],
)
async def test_finetune_start_names_which_sam2_to_train(project, sam2_mock, sent, forwarded):
    r = await project["owner"].post("/api/ai/finetune/start", _training_body(project, **sent))
    assert r.status_code == 200, r.text
    assert sam2_mock["post"][-1]["path"] == "/finetune/start"
    assert sam2_mock["post"][-1]["payload"]["model_size"] == forwarded


async def test_finetune_start_records_the_labels_own_name(project, sam2_mock, make_label):
    """The model is paired with the label: its name comes from the label,
    not from what the client sent, as for an uploaded model."""
    label = await make_label(project["owner"], project["ws"]["id"], "Grasper")
    body = _training_body(project, label_id=label["id"], label_name="Something else")
    r = await project["owner"].post("/api/ai/finetune/start", body)
    assert r.status_code == 200, r.text
    assert sam2_mock["post"][-1]["payload"]["label_name"] == "Grasper"


async def test_finetune_start_refuses_a_size_that_does_not_exist(project, sam2_mock):
    r = await project["owner"].post("/api/ai/finetune/start", _training_body(project, size="giant"))
    assert r.status_code == 422, r.text
    assert not sam2_mock["post"]


# The training the AI service is running now. A training left running blocks
# the next one, so a manager can see it and stop it.


@pytest.fixture
def training_now(monkeypatch, sam2_mock):
    """Point /training/current at a running job of `workspace_id`, or none."""

    def _set(workspace_id, kind="detector", patience=5):
        async def fake_get(path, timeout=None):
            sam2_mock["get"].append(path)
            if workspace_id is None:
                return JSONResponse({"job": None})
            return JSONResponse(
                {
                    "job": {
                        "job_id": "j9",
                        "kind": kind,
                        "name": "Car detector",
                        "status": "training",
                        "progress": 0.4,
                        "patience": patience,
                        "created_by": "Alex Kim",
                        "created_by_id": "secret-id",
                        "workspace_id": workspace_id,
                        "num_frames": 40,
                        "created_at": 0,
                    }
                }
            )

        monkeypatch.setattr(sam2_gateway, "forward_get", fake_get)
        return sam2_mock

    return _set


async def test_training_now_requires_auth(client, training_now):
    rec = training_now(OTHER_WS)
    r = await client.get("/api/ai/training/current")
    assert r.status_code == 401
    assert rec["get"] == []


async def test_training_now_is_told_in_full_to_a_manager_of_its_workspace(project, training_now):
    ws_id = str(project["ws"]["id"])
    training_now(ws_id)
    r = await project["owner"].get("/api/ai/training/current")
    assert r.status_code == 200, r.text
    job = r.json()["job"]
    assert job["job_id"] == "j9"
    assert job["kind"] == "detector"
    assert job["name"] == "Car detector"
    assert job["created_by"] == "Alex Kim"
    assert job["workspace_id"] == ws_id
    assert job["workspace_name"] == project["ws"]["name"]
    assert job["running_for_seconds"] > 0
    # The page says a training may stop early only when it has a patience.
    assert job["patience"] == 5
    # Only the fields the page shows: not the id of the person who started it,
    # nor the frame count.
    assert "created_by_id" not in job
    assert "num_frames" not in job
    assert r.json()["busy"] is None


async def test_training_now_shows_only_how_long_to_anyone_else(
    project, make_user, add_member, training_now
):
    ws_id = str(project["ws"]["id"])
    training_now(ws_id)
    annotator = await make_user("Annotator")
    await add_member(project["owner"], project["org"]["slug"], annotator, "annotator")
    r = await annotator.get("/api/ai/training/current")
    assert r.status_code == 200
    assert r.json()["job"] is None
    assert r.json()["busy"]["running_for_seconds"] > 0
    # Another workspace's training, to a manager of this one: the same.
    training_now(OTHER_WS)
    r = await project["owner"].get("/api/ai/training/current")
    assert r.json()["job"] is None
    assert r.json()["busy"] is not None


async def test_training_now_without_frames_kept_aside_has_no_patience(project, training_now):
    training_now(str(project["ws"]["id"]), patience=None)
    r = await project["owner"].get("/api/ai/training/current")
    assert r.status_code == 200, r.text
    assert r.json()["job"]["patience"] is None


async def test_training_now_tells_a_manager_that_it_waits_for_the_people_using_ai(
    project, training_now, monkeypatch
):
    """A training paused for the people using AI from the editor: the manager's
    view gets the pause and its message, as the service gives them."""
    ws_id = str(project["ws"]["id"])
    rec = training_now(ws_id)

    async def paused(path, timeout=None):
        rec["get"].append(path)
        return JSONResponse(
            {
                "job": {
                    "job_id": "j9",
                    "kind": "sam2",
                    "status": "training",
                    "waiting": "pause",
                    "pauses": 2,
                    "message": "Paused: AI is in use in the editor.",
                    "workspace_id": ws_id,
                    "created_at": 0,
                }
            }
        )

    monkeypatch.setattr(sam2_gateway, "forward_get", paused)
    r = await project["owner"].get("/api/ai/training/current")
    assert r.status_code == 200, r.text
    job = r.json()["job"]
    assert job["waiting"] == "pause"
    assert job["pauses"] == 2
    assert job["message"] == "Paused: AI is in use in the editor."


async def test_training_now_none(project, training_now):
    training_now(None)
    r = await project["owner"].get("/api/ai/training/current")
    assert r.status_code == 200
    assert r.json() == {"job": None, "busy": None}


# Stop a training early and keep the best epoch so far, so a long training can
# be ended without losing the model.


@pytest.mark.parametrize("kind", ["finetune", "detector"])
async def test_a_manager_can_stop_a_training_and_keep_it(
    project, make_user, add_member, job_owned_by, kind
):
    ws_id = project["ws"]["id"]
    rec = job_owned_by(str(ws_id))
    manager = await make_user("Manager")
    await add_member(project["owner"], project["org"]["slug"], manager, "manager")
    r = await manager.post(f"/api/ai/{kind}/finish/j1?workspace_id={ws_id}")
    assert r.status_code == 200, r.text
    assert [c["path"] for c in rec["post"]] == [f"/{kind}/finish/j1"]


@pytest.mark.parametrize("kind", ["finetune", "detector"])
async def test_stop_and_keep_is_for_managers_of_the_trainings_workspace(
    project, make_user, add_member, job_owned_by, kind
):
    ws_id = project["ws"]["id"]
    rec = job_owned_by(str(ws_id))
    annotator = await make_user("Annotator")
    await add_member(project["owner"], project["org"]["slug"], annotator, "annotator")
    r = await annotator.post(f"/api/ai/{kind}/finish/j1?workspace_id={ws_id}")
    assert r.status_code == 403
    # Another workspace's training, named under this one: not found.
    job_owned_by(OTHER_WS)
    r = await project["owner"].post(f"/api/ai/{kind}/finish/j1?workspace_id={ws_id}")
    assert r.status_code == 404
    assert rec["post"] == []


@pytest.mark.parametrize("kind", ["finetune", "detector"])
async def test_stop_and_keep_gives_the_reason_it_cannot_be_done_now(
    project, job_owned_by, monkeypatch, kind
):
    """Before the first epoch, or when nothing is training, the service refuses
    with a 409 and a reason, and the API passes both on so the page can show the
    reason. A 200 with "finishing": false would leave the page's buttons waiting."""
    ws_id = project["ws"]["id"]
    job_owned_by(str(ws_id))

    async def refuses(path, payload, timeout=None):
        return JSONResponse(
            {"error": "Wait until the first epoch ends, or use Stop.", "finishing": False},
            status_code=409,
        )

    monkeypatch.setattr(sam2_gateway, "forward_post", refuses)
    r = await project["owner"].post(f"/api/ai/{kind}/finish/j1?workspace_id={ws_id}")
    assert r.status_code == 409
    assert r.json()["detail"] == "Wait until the first epoch ends, or use Stop."


# ── Pictures and prompts checked before the AI service ──


JPEG = base64.b64encode(b"\xff\xd8\xff\xe0" + bytes(16)).decode()


@pytest.fixture
def sam2_calls(monkeypatch):
    calls: list[str] = []

    async def fake_post(path, payload, timeout=None):
        calls.append(path)
        return JSONResponse({"ok": True})

    async def nothing(*args, **kwargs):
        return None

    monkeypatch.setattr(sam2_gateway, "forward_post", fake_post)
    monkeypatch.setattr(sam2_gateway, "assert_session_owner", nothing)
    monkeypatch.setattr(sam2_gateway, "bind_session", nothing)
    return calls


@pytest.mark.parametrize(
    ("image", "says"),
    [
        ("not base64 at all!", "not valid base64"),
        ("abcde", "not valid base64"),  # bad padding
        (base64.b64encode(b"hello, this is text").decode(), "not a picture"),
        ("", "not a picture"),
        # Pictures, but not JPEG or PNG, the only formats the AI service opens.
        (base64.b64encode(b"GIF89a" + bytes(32)).decode(), "not a picture"),
        (base64.b64encode(b"BM" + bytes(32)).decode(), "not a picture"),
        (base64.b64encode(b"II*\x00" + bytes(32)).decode(), "not a picture"),
        (base64.b64encode(b"RIFF\x00\x00\x00\x00WEBPVP8 " + bytes(32)).decode(), "not a picture"),
    ],
)
@pytest.mark.parametrize(
    ("path", "prompt"),
    [
        ("/api/ai/segment/point", {"points": [{"x": 1, "y": 1}]}),
        ("/api/ai/segment/box", {"box": [0, 0, 5, 5]}),
        ("/api/ai/segment/combined", {"box": [0, 0, 5, 5]}),
    ],
)
async def test_an_image_that_is_not_one_is_a_422_before_the_ai_service(
    make_user, sam2_calls, image, says, path, prompt
):
    """Otherwise the AI service would answer with a 500 (its decoder's error)."""
    user = await make_user()
    r = await user.post(path, {"image_base64": image, **prompt})
    assert r.status_code == 422, r.text
    assert says in r.json()["detail"]
    assert sam2_calls == []


async def test_a_picture_passes_as_base64_as_a_data_url_or_wrapped(make_user, sam2_calls):
    user = await make_user()
    wrapped = "\n".join(JPEG[i : i + 8] for i in range(0, len(JPEG), 8))
    for image in (JPEG, f"data:image/jpeg;base64,{JPEG}", wrapped):
        r = await user.post(
            "/api/ai/segment/point", {"image_base64": image, "points": [{"x": 1, "y": 1}]}
        )
        assert r.status_code == 200, r.text
    assert len(sam2_calls) == 3


async def test_a_combined_prompt_with_nothing_in_it_is_refused(make_user, sam2_calls):
    """The model would answer a request with no point and no box with a mask of
    whatever it guessed."""
    user = await make_user()
    for prompt in ({}, {"points": []}, {"points": None, "box": None}):
        r = await user.post("/api/ai/segment/combined", {"image_base64": JPEG, **prompt})
        assert r.status_code == 422, r.text
        assert "point or a box" in r.json()["detail"]
    assert sam2_calls == []
    r = await user.post(
        "/api/ai/segment/combined", {"image_base64": JPEG, "points": [{"x": 2, "y": 3}]}
    )
    assert r.status_code == 200, r.text
