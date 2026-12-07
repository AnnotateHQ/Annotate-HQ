"""The service as a whole: what importing it does, and how its routes respond
to requests they cannot serve."""

import base64
import io

import pytest
import torch
from PIL import Image

import app
import checkpoints


def _png() -> str:
    buf = io.BytesIO()
    Image.new("RGB", (8, 8)).save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode()


PNG = _png()


def test_importing_the_service_leaves_torch_layers_as_they_are():
    assert app.torch is torch
    assert torch.nn.Linear.forward.__module__ == "torch.nn.modules.linear"
    assert torch.nn.Linear.forward.__qualname__ == "Linear.forward"


def test_stats_report_the_ram_figures_and_its_guard():
    body = app.app.test_client().get("/stats").get_json()
    assert {"used_gb", "total_gb", "percent", "free_gb", "min_free_guard_mb", "headroom_ok"} <= set(
        body["ram"]
    )
    assert body["cpu"]["threads"] >= 1


def test_stats_say_whether_a_model_is_training_and_nothing_more_about_it():
    client = app.app.test_client()
    assert client.get("/stats").get_json()["training"] is False
    assert app.jobs.TRAINING_SLOT.acquire(blocking=False)
    try:
        body = client.get("/stats").get_json()
    finally:
        app.jobs.TRAINING_SLOT.release()
    assert body["training"] is True
    # Whose training it is, and for which workspace, is not in the stats.
    assert "job" not in body
    assert "workspace_id" not in str(body)
    assert "created_by" not in str(body)
    assert client.get("/stats").get_json()["training"] is False


@pytest.fixture
def client():
    return app.app.test_client()


@pytest.mark.parametrize(
    "path",
    [
        "/segment/point",
        "/segment/box",
        "/video/init",
        "/video/get_mask",
        "/video/close",
        "/finetune/start",
        "/detector/start",
        "/masks/union",
        "/session/release",
    ],
)
@pytest.mark.parametrize(
    "kwargs",
    [
        {"data": "not json", "content_type": "text/plain"},
        {"data": "null", "content_type": "application/json"},
        {"data": "[1, 2]", "content_type": "application/json"},
        {"data": "{broken", "content_type": "application/json"},
    ],
)
def test_a_body_that_is_not_a_json_object_is_a_400_in_json(client, path, kwargs):
    resp = client.post(path, **kwargs)
    assert resp.status_code == 400
    assert resp.get_json() == {"error": "The request body must be a JSON object."}


def test_an_unknown_route_answers_in_json(client):
    resp = client.get("/no/such/route")
    assert resp.status_code == 404
    assert "error" in resp.get_json()


def test_an_unexpected_error_is_a_json_500_with_a_fixed_message(client, monkeypatch):
    def broken():
        raise RuntimeError("CUDA out of memory, say")

    monkeypatch.setattr(app.propagation, "activity", broken)
    resp = client.get("/stats")
    assert resp.status_code == 500
    assert resp.get_json() == {
        "error": "The AI service ran out of memory.",
        "code": "out_of_memory",
    }


def test_an_unexpected_error_does_not_send_its_own_text(client, monkeypatch):
    def broken():
        raise RuntimeError("/usr/lib/python3/site-packages/torch/nn.py: shape mismatch")

    monkeypatch.setattr(app.propagation, "activity", broken)
    resp = client.get("/stats")
    assert resp.status_code == 500
    assert resp.get_json() == {"error": "The AI service failed."}


@pytest.mark.parametrize(
    ("path", "body"),
    [
        ("/load", {"base_model": "giant"}),
        (
            "/segment/point",
            {"image": "x", "points": [[1, 2]], "session_id": "s", "base_model": "giant"},
        ),
        ("/video/init", {"frames": [PNG], "base_model": "giant"}),
        ("/finetune/start", {"images": ["x"], "masks": ["x"], "base_model": "giant"}),
    ],
)
def test_an_unknown_base_model_is_refused(client, path, body):
    resp = client.post(path, json=body)
    assert resp.status_code == 400
    assert resp.get_json()["error"] == "base_model must be large, small or surgisam2"


# --- SurgiSAM2 ---------------------------------------------------------------


def test_surgisam2_is_refused_with_a_retry_until_its_file_is_fetched(client):
    resp = client.post(
        "/segment/point",
        json={"image": PNG, "points": [[1, 2]], "session_id": "s", "base_model": "surgisam2"},
    )
    assert resp.status_code == 503
    assert resp.get_json()["code"] == "ai_starting"
    assert "SurgiSAM2" in resp.get_json()["error"]
    assert resp.headers["Retry-After"] == "30"


def test_surgisam2_is_fetched_after_the_main_file_and_built_as_base_plus(monkeypatch):
    ml = app.model_loading
    path = ml.CHECKPOINT_DIR / ml.SURGISAM2_CHECKPOINT_NAME
    fetched = []

    def fetch():
        fetched.append(True)
        return path

    monkeypatch.setattr(ml, "_fetch_surgisam2_checkpoint", fetch)
    monkeypatch.setitem(ml._surgisam2, "state", "waiting")
    with pytest.raises(ml.CheckpointNotReady):
        ml._base_checkpoint("surgisam2")
    assert fetched == []
    ml._prepare_surgisam2()
    assert ml.surgisam2_fetch_state() == "ready"
    assert ml._base_checkpoint("surgisam2") == ("sam2.1_hiera_b+", path)


def test_surgisam2_is_checked_against_a_known_hash():
    ml = app.model_loading
    assert len(checkpoints.expected_sha256(ml.SURGISAM2_CHECKPOINT_NAME, None)) == 64


def test_a_leased_segment_call_must_name_its_session(client, monkeypatch):
    monkeypatch.setattr(app.model_loading, "load_base", lambda kind, size: True)
    resp = client.post("/segment/box", json={"image": PNG, "box": [0, 0, 1, 1]})
    assert resp.status_code == 400
    assert resp.get_json()["error"] == "Missing 'session_id'"
    assert app.predictor_pool.active_sessions() == 0


def test_a_propagation_direction_must_be_known(client, monkeypatch):
    monkeypatch.setitem(app.model_loading._loaded, ("video", "large"), object())
    resp = client.post("/video/propagate", json={"session_id": "s", "direction": "sideways"})
    assert resp.status_code == 400
    assert "direction" in resp.get_json()["error"]


@pytest.mark.parametrize(
    ("width", "height"), [(100_000, 100_000), (0, 10), ("a", 10), (None, None)]
)
def test_the_picture_a_union_is_drawn_in_is_bounded(client, width, height):
    resp = client.post(
        "/masks/union",
        json={
            "width": width,
            "height": height,
            "epsilon_factor": 0.001,
            "min_area": 0,
            "frames": [],
        },
    )
    assert resp.status_code == 400
    assert "width and height" in resp.get_json()["error"]


def test_a_union_of_overlapping_outlines(client):
    square = [[10, 10], [50, 10], [50, 50], [10, 50]]
    inner = [[20, 20], [30, 20], [30, 30], [20, 30]]
    resp = client.post(
        "/masks/union",
        json={
            "width": 64,
            "height": 64,
            "epsilon_factor": 0.001,
            "min_area": 0,
            "frames": [[square, inner], []],
        },
    )
    assert resp.status_code == 200
    frames = resp.get_json()["frames"]
    assert len(frames) == 2
    assert len(frames[0]) == 1
    assert frames[1] == []


@pytest.mark.parametrize(
    ("path", "body", "field"),
    [
        ("/segment/point", {"points": "abc"}, "points"),
        ("/segment/point", {"points": [[1, 2], [3]]}, "points"),
        ("/segment/point", {"points": [[1, 2, 3]]}, "points"),
        ("/segment/point", {"points": [1, 2]}, "points"),
        ("/segment/point", {"points": []}, "points"),
        ("/segment/point", {"points": [["x", 1]]}, "points"),
        ("/segment/point", {"points": [[1, 2]], "labels": [1, 0]}, "labels"),
        ("/segment/point", {"points": [[1, 2]], "labels": [7]}, "labels"),
        ("/segment/point", {"points": [[1, 2]], "finetune_model_id": "m", "labels": "a"}, "labels"),
        ("/segment/box", {"box": [0, 0, 1]}, "box"),
        ("/segment/box", {"box": "wide"}, "box"),
        ("/segment/combined", {"box": [[0, 0, 1, 1]]}, "box"),
        ("/segment/combined", {"points": [[1]]}, "points"),
        ("/segment/keyframe", {"points": [[1, 2]], "negatives": [[1]]}, "negatives"),
        ("/segment/keyframe", {"points": [[1, 2]], "min_area": "big"}, "min_area"),
    ],
)
def test_a_malformed_prompt_is_a_400_before_any_predictor_is_used(
    client, monkeypatch, path, body, field
):
    loads = []
    monkeypatch.setattr(app.model_loading, "load_base", lambda *a: loads.append(a) or True)
    resp = client.post(path, json={"image": PNG, "session_id": "s", **body})
    assert resp.status_code == 400
    assert field in resp.get_json()["error"]
    assert loads == []
    assert app.predictor_pool.active_sessions() == 0


@pytest.fixture
def video_session(monkeypatch):
    monkeypatch.setitem(app.model_loading._loaded, ("video", "large"), object())
    session = {"frame_count": 3, "propagating": False, "masks": {}, "object_counter": 0}
    monkeypatch.setitem(app.routes_video.vs.video_sessions, "s", session)
    return session


@pytest.mark.parametrize(
    ("body", "said"),
    [
        ({"frame_idx": 3, "points": [[1, 2]]}, "out of bounds"),
        ({"frame_idx": -1, "points": [[1, 2]]}, "whole number from 0"),
        ({"frame_idx": "2", "points": [[1, 2]]}, "whole number"),
        ({"frame_idx": 0, "points": [[1, 2, 3]]}, "points"),
        ({"frame_idx": 0, "box": [1, 2]}, "box"),
    ],
)
def test_a_video_prompt_off_the_clip_or_malformed_is_a_400(client, video_session, body, said):
    resp = client.post("/video/add_prompt", json={"session_id": "s", **body})
    assert resp.status_code == 400
    assert said in resp.get_json()["error"]
    assert video_session["object_counter"] == 0
