"""Malformed requests are answered 400 before any work starts: the body, ids,
prompts, outline unions, video sessions, propagations and trainings."""

import base64
import io
import weakref

import numpy as np
import pytest
from PIL import Image
from werkzeug.exceptions import BadRequest

import app
import detector
import jobs
import predictor_pool
import propagation
import routes_segment
from http_helpers import MAX_INDEX, index_of


def _png() -> str:
    buf = io.BytesIO()
    Image.new("RGB", (8, 8)).save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode()


PNG = _png()


@pytest.fixture
def client():
    return app.app.test_client()


@pytest.fixture
def video_model(monkeypatch):
    monkeypatch.setitem(app.model_loading._loaded, ("video", "large"), object())


# ── The body and ids ──


@pytest.mark.parametrize("path", ["/session/release", "/masks/union", "/video/close"])
def test_a_deeply_nested_body_is_a_400(client, path):
    resp = client.post(path, data="[" * 100_000 + "]" * 100_000, content_type="application/json")
    assert resp.status_code == 400
    assert resp.get_json() == {"error": "The request body must be a JSON object."}


@pytest.mark.parametrize("session_id", [["a"], {"a": 1}, 5, "x" * 129])
@pytest.mark.parametrize("path", ["/session/release", "/video/close", "/video/propagate"])
def test_an_id_that_is_not_short_text_is_a_400(client, video_model, path, session_id):
    resp = client.post(path, json={"session_id": session_id})
    assert resp.status_code == 400
    assert "session_id must be text" in resp.get_json()["error"]


def test_a_missing_index_or_a_null_one_is_the_default():
    with app.app.test_request_context():
        assert index_of({}, "frame_idx", 0) == 0
        assert index_of({"frame_idx": None}, "frame_idx", 0) == 0
        assert index_of({"frame_idx": 4}, "frame_idx", 0) == 4
        for wrong in (-1, MAX_INDEX + 1, 1.5, "2", True, [1]):
            with pytest.raises(BadRequest):
                index_of({"frame_idx": wrong}, "frame_idx", 0)


# ── Prompts ──


@pytest.mark.parametrize("image", [5, ["x"], {"a": 1}, True, "", "\ud800"])
@pytest.mark.parametrize("path", ["/segment/point", "/segment/box", "/segment/combined"])
def test_a_picture_that_is_not_base64_text_is_a_400(client, path, image):
    body = {"image": image, "session_id": "s", "points": [[1, 1]], "box": [0, 0, 4, 4]}
    resp = client.post(path, json=body)
    assert resp.status_code == 400
    assert "base64 picture" in resp.get_json()["error"]


def test_a_prompt_of_more_than_500_points_is_a_400(client):
    resp = client.post(
        "/segment/point", json={"image": PNG, "session_id": "s", "points": [[1, 1]] * 501}
    )
    assert resp.status_code == 400
    assert "at most 500 points" in resp.get_json()["error"]


@pytest.mark.parametrize("labels", [[2**64], [-(2**63)]])
def test_a_label_too_large_for_its_type_is_a_400(client, labels):
    body = {"image": PNG, "session_id": "s", "points": [[1, 1]], "labels": labels}
    resp = client.post("/segment/point", json=body)
    assert resp.status_code == 400


# ── Outline unions ──


def _union(**fields) -> dict:
    return {"width": 8, "height": 8, "epsilon_factor": 0.01, "min_area": 0, "frames": [], **fields}


@pytest.mark.parametrize(
    "fields",
    [
        {"epsilon_factor": -0.01},
        {"epsilon_factor": 1},
        {"epsilon_factor": float("nan")},
        {"epsilon_factor": 10**400},
        {"min_area": -1},
        {"min_area": 65},
        {"frames": 5},
        {"frames": [5]},
        {"frames": [[5]]},
        {"frames": [[[["a", "b"], ["c", "d"], ["e", "f"]]]]},
    ],
)
def test_a_union_with_settings_or_frames_of_the_wrong_kind_is_a_400(client, fields):
    resp = client.post("/masks/union", json=_union(**fields))
    assert resp.status_code == 400


def test_a_union_of_too_many_large_frames_is_refused_before_drawing(client, monkeypatch):
    def drawn(*args):
        raise AssertionError("no frame is drawn")

    monkeypatch.setattr(routes_segment, "union_outlines", drawn)
    ring = [[0, 0], [10, 0], [10, 10]]
    body = _union(width=8192, height=8192, frames=[[ring]] * 9)
    resp = client.post("/masks/union", json=body)
    assert resp.status_code == 400
    assert resp.get_json() == {"error": "Too many frames of this size at once."}


def test_the_empty_frames_of_a_union_are_not_drawn(client, monkeypatch):
    def drawn(*args):
        raise AssertionError("no frame is drawn")

    monkeypatch.setattr(routes_segment, "union_outlines", drawn)
    resp = client.post("/masks/union", json=_union(width=8192, height=8192, frames=[[]] * 50))
    assert resp.status_code == 200
    assert resp.get_json() == {"frames": [[]] * 50}


# ── Video sessions and propagations ──


@pytest.mark.parametrize(
    "fields",
    [
        {"frames": "abc"},
        {"frames": [PNG, 5]},
        {"frames": [PNG, PNG], "frame_indices": [0]},
        {"frames": [PNG, PNG], "frame_indices": [0, -1]},
        {"frames": [PNG, PNG], "frame_indices": {"0": 1}},
        {"frames": [PNG], "finetune_model_id": ["m"]},
    ],
)
def test_a_video_session_with_frames_of_the_wrong_kind_is_refused(client, fields):
    resp = client.post("/video/init", json=fields)
    assert resp.status_code == 400


@pytest.fixture
def idle_session(monkeypatch, video_model):
    session = {"frame_count": 3, "propagating": False, "masks": {1: {}}, "object_counter": 1}
    monkeypatch.setitem(app.routes_video.vs.video_sessions, "s", session)
    return session


@pytest.mark.parametrize(
    "fields",
    [
        {"object_ids": 7},
        {"object_ids": ["1"]},
        {"object_ids": list(range(10_001))},
        {"outline": "x"},
        {"outline": [1]},
        {"outline": {"epsilon_factor": -1, "min_area": 0}},
        {"outline": {"epsilon_factor": 0.01}},
    ],
)
def test_a_propagation_of_the_wrong_kind_is_refused_before_its_job(client, idle_session, fields):
    before = dict(propagation.prop_jobs)
    resp = client.post("/video/propagate", json={"session_id": "s", **fields})
    assert resp.status_code == 400
    assert propagation.prop_jobs == before
    assert idle_session["propagating"] is False


# ── Predictor leases ──


def test_a_lease_counts_for_its_own_base_model_only(monkeypatch):
    monkeypatch.setattr(predictor_pool, "predictor_pool", [{"base_model": "large"}])
    monkeypatch.setattr(predictor_pool, "session_predictor_map", {"s": 0})
    assert predictor_pool.has_lease("s")
    assert predictor_pool.has_lease("s", "large")
    # So a session that asks for the other model has its picture decoded
    # before a predictor of that model is built and leased.
    assert not predictor_pool.has_lease("s", "small")
    assert not predictor_pool.has_lease("t")


# ── Trainings and detection ──


@pytest.mark.parametrize(
    "fields",
    [
        {"images": [PNG] * 601, "masks": [PNG] * 601},
        {"images": [PNG, 5], "masks": [PNG, PNG]},
        {"images": [PNG, PNG], "masks": [PNG, PNG], "epochs": None},
        {"images": [PNG, PNG], "masks": [PNG, PNG], "epochs": 0},
        {"images": [PNG, PNG], "masks": [PNG, PNG], "epochs": 81},
        {"images": [PNG, PNG], "masks": [PNG, PNG], "model_size": ["small"]},
    ],
)
def test_a_training_of_the_wrong_kind_is_refused_before_it_starts(client, fields):
    resp = client.post("/finetune/start", json={"workspace_id": "w", **fields})
    assert resp.status_code == 400
    assert not jobs.TRAINING_SLOT.locked()


@pytest.mark.parametrize(
    "fields",
    [
        {"classes": [{"label_name": 5}]},
        {"classes": "a"},
        {"frames": [5]},
        {"frames": [{}] * 601},
        {"epochs": 0},
        {"epochs": "10"},
        {"model_size": 5},
    ],
)
def test_a_detector_training_of_the_wrong_kind_is_refused_before_it_starts(client, fields):
    body = {"classes": [{"label_name": "tool"}], "frames": [{}, {}], "workspace_id": "w", **fields}
    resp = client.post("/detector/start", json=body)
    assert resp.status_code == 400
    assert not jobs.TRAINING_SLOT.locked()


def test_detection_keeps_one_full_size_picture_at_a_time(monkeypatch):
    alive: list[weakref.ref] = []

    def decode(data):
        assert all(ref() is None for ref in alive), (
            "an earlier full-size picture is still in memory"
        )
        image = np.zeros((900, 1600, 3), dtype=np.uint8)
        alive.append(weakref.ref(image))
        return image

    def found(model, boxed, num_classes, confidence, device):
        assert all(b.shape == (detector.dm.INPUT_SIZE,) * 2 + (3,) for b, _, _, _ in boxed)
        assert all((h, w) == (900, 1600) for _, _, h, w in boxed)
        return [np.zeros((0, 6), dtype=np.float32)] * len(boxed)

    monkeypatch.setattr(detector, "_decode", decode)
    monkeypatch.setattr(detector, "_model", lambda model_id, device: (None, 1))
    monkeypatch.setattr(detector, "_found_boxed", found)
    assert detector.detect(["x"] * 20, "m", 0.5) == [[]] * 20
    assert len(alive) == 20


@pytest.mark.parametrize("images", ["abc", [5], {"a": "b"}])
def test_detection_on_pictures_that_are_not_a_list_of_text_is_a_400(client, monkeypatch, images):
    monkeypatch.setattr(detector, "_model", lambda model_id, device: (None, 1))
    resp = client.post("/detector/detect", json={"images": images, "model_id": "m"})
    assert resp.status_code == 400
