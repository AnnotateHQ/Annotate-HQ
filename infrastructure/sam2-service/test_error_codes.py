"""The code each refusal gives next to its message ("code" in the JSON body),
which the backend reads instead of the wording."""

import base64
import io
import threading
import time

import pytest
import torch
from PIL import Image

import app
import error_codes as codes
import finetune
import image_utils
import memory
import model_loading
import propagation
import video_sessions as vs


def _picture(fmt: str = "PNG", size: tuple[int, int] = (16, 16)) -> str:
    buf = io.BytesIO()
    Image.new("RGB", size, (90, 120, 150)).save(buf, format=fmt)
    return base64.b64encode(buf.getvalue()).decode()


PNG = _picture()
NOT_A_PICTURE = base64.b64encode(b"plain text, not a picture").decode()


class FakeVideoPredictor:
    """Answers like SAM2's video predictor, with an empty mask, or fails as
    told."""

    image_size = 1024

    def __init__(self, prompt_error=None, propagate_error=None):
        self.prompt_error = prompt_error
        self.propagate_error = propagate_error

    def init_state(self, video_path):
        return {"video_path": video_path}

    def add_new_points_or_box(self, inference_state, frame_idx, obj_id, points, labels, box):
        if self.prompt_error is not None:
            raise self.prompt_error
        return frame_idx, [obj_id], torch.zeros(1, 1, 4, 4)

    def propagate_in_video(self, inference_state, start_frame_idx=None, reverse=False):
        if self.propagate_error is not None:
            raise self.propagate_error
        yield 0, [1], torch.zeros(1, 1, 4, 4)


@pytest.fixture(autouse=True)
def clean_sessions(monkeypatch):
    monkeypatch.setattr(memory, "has_memory_headroom", lambda: True)
    vs.video_sessions.clear()
    propagation.prop_jobs.clear()
    yield
    for session_id, session in list(vs.video_sessions.items()):
        vs.destroy_session(session_id, session)
    vs.video_sessions.clear()
    propagation.prop_jobs.clear()


@pytest.fixture
def client():
    return app.app.test_client()


def _video(monkeypatch, predictor=None) -> FakeVideoPredictor:
    predictor = predictor or FakeVideoPredictor()
    monkeypatch.setitem(model_loading._loaded, ("video", "large"), predictor)
    return predictor


def _session(client) -> str:
    resp = client.post("/video/init", json={"frames": [PNG] * 3})
    assert resp.status_code == 200, resp.get_json()
    return resp.get_json()["session_id"]


# ── Failures no route handled ──


@pytest.mark.parametrize(
    ("error", "code", "message"),
    [
        (
            torch.cuda.OutOfMemoryError("CUDA out of memory. Tried to allocate 2 GiB"),
            "out_of_memory",
            "The AI service ran out of memory.",
        ),
        (
            RuntimeError("MPS backend out of memory"),
            "out_of_memory",
            "The AI service ran out of memory.",
        ),
        (
            image_utils.ImageUnreadable("cannot identify image file <_io.BytesIO at 0x7f>"),
            "bad_image",
            "The picture could not be read.",
        ),
        (
            image_utils.ImageTooLarge("image too large: 9000x9000"),
            "image_too_large",
            "The picture is too large.",
        ),
    ],
)
def test_an_unexpected_error_of_a_known_cause_gives_its_code(
    client, monkeypatch, error, code, message
):
    def broken():
        raise error

    monkeypatch.setattr(app.propagation, "activity", broken)
    resp = client.get("/stats")
    assert resp.status_code == 500
    # A fixed message: the error's own text (an object's address, a path)
    # stays in the log.
    assert resp.get_json() == {"error": message, "code": code}


def test_an_unexpected_error_of_another_cause_has_no_code(client, monkeypatch):
    def broken():
        raise KeyError("frames")

    monkeypatch.setattr(app.propagation, "activity", broken)
    assert "code" not in client.get("/stats").get_json()


# ── Pictures ──


def _truncated_png() -> str:
    buf = io.BytesIO()
    Image.effect_noise((64, 64), 40).convert("RGB").save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()[:-200]).decode()


@pytest.mark.parametrize(
    "data",
    ["not base64 at all!", NOT_A_PICTURE, _picture("GIF"), _truncated_png(), "é"],
)
def test_a_picture_that_cannot_be_decoded_is_unreadable(data):
    with pytest.raises(image_utils.ImageUnreadable):
        image_utils.decode_image(data)
    with pytest.raises(image_utils.ImageUnreadable):
        image_utils.decode_mask(data)


def test_a_picture_over_the_limit_is_too_large(monkeypatch):
    monkeypatch.setattr(image_utils, "MAX_IMAGE_PIXELS", 100)
    with pytest.raises(image_utils.ImageTooLarge):
        image_utils.image_size(PNG)


def test_a_segment_call_on_a_picture_that_cannot_be_decoded_says_bad_image(client, monkeypatch):
    monkeypatch.setattr(app.model_loading, "load_base", lambda kind, size: True)
    resp = client.post(
        "/segment/point", json={"image": NOT_A_PICTURE, "points": [[1, 2]], "session_id": "s"}
    )
    assert resp.status_code == 500
    assert resp.get_json()["code"] == "bad_image"


def test_training_pictures_that_cannot_be_decoded_say_bad_image(monkeypatch):
    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    body, status = finetune.start_finetune([NOT_A_PICTURE] * 2, [PNG] * 2, {"model_size": "small"})
    assert status == 400
    assert body["code"] == "bad_image"
    assert body["error"].startswith("Failed to decode training data: ")


# ── Memory, start-up and loading ──


def test_a_full_predictor_pool_says_ai_busy(client, monkeypatch):
    monkeypatch.setattr(app.model_loading, "load_base", lambda kind, size: True)
    monkeypatch.setattr(
        app.predictor_pool, "get_or_create_predictor_for_session", lambda *a: (None, None)
    )
    resp = client.post("/segment/point", json={"image": PNG, "points": [[1, 2]], "session_id": "s"})
    assert resp.status_code == 503
    assert resp.get_json()["code"] == "ai_busy"
    assert resp.get_json()["retry_after"] == 5


@pytest.mark.parametrize(
    ("state", "code"), [("starting", "ai_starting"), ("failed", "model_not_loaded")]
)
def test_a_model_that_is_not_loaded_says_why(client, monkeypatch, state, code):
    monkeypatch.setattr(app.model_loading, "load_base", lambda kind, size: False)
    monkeypatch.setattr(app.model_loading, "readiness", lambda: (state, ""))
    resp = client.post("/segment/point", json={"image": PNG, "points": [[1, 2]], "session_id": "s"})
    assert resp.status_code == 503
    assert resp.get_json()["code"] == code


def test_no_room_for_a_new_video_session_says_ai_busy(client, monkeypatch):
    _video(monkeypatch)
    monkeypatch.setattr(memory, "has_memory_headroom", lambda: False)
    monkeypatch.setattr(vs, "video_frame_cap", lambda w, h: {"max_frames": 10, "limiting": "ram"})
    resp = client.post("/video/init", json={"frames": [PNG] * 3})
    assert resp.status_code == 503
    assert resp.get_json()["code"] == "ai_busy"


def test_too_many_frames_says_how_many_were_sent_and_how_many_fit(client, monkeypatch):
    _video(monkeypatch)
    monkeypatch.setattr(vs, "video_frame_cap", lambda w, h: {"max_frames": 2, "limiting": "ram"})
    resp = client.post("/video/init", json={"frames": [PNG] * 3})
    assert resp.status_code == 400
    body = resp.get_json()
    assert (body["code"], body["frames"], body["max_frames"]) == ("too_many_frames", 3, 2)


@pytest.mark.parametrize("frames", [[NOT_A_PICTURE, PNG], [PNG, NOT_A_PICTURE]])
def test_a_clip_frame_that_cannot_be_decoded_says_bad_frame(client, monkeypatch, frames):
    _video(monkeypatch)
    resp = client.post("/video/init", json={"frames": frames})
    assert resp.status_code == 400
    assert resp.get_json()["code"] == "bad_frame"


def test_the_video_model_not_loaded_says_so(client):
    resp = client.post("/video/add_prompt", json={"session_id": "s", "points": [[1, 2]]})
    assert resp.status_code == 503
    assert resp.get_json()["code"] == "model_not_loaded"


# ── Things that no longer exist ──


@pytest.mark.parametrize(
    ("path", "body"),
    [
        ("/video/add_prompt", {"session_id": "gone", "points": [[1, 2]]}),
        ("/video/propagate", {"session_id": "gone"}),
        ("/video/get_mask", {"session_id": "gone", "object_id": 1}),
    ],
)
def test_an_unknown_video_session_says_session_not_found(client, monkeypatch, path, body):
    _video(monkeypatch)
    resp = client.post(path, json=body)
    assert resp.status_code == 404
    assert resp.get_json()["code"] == "session_not_found"


@pytest.mark.parametrize(
    "path", ["/video/propagate/status/gone", "/finetune/status/gone", "/detector/status/gone"]
)
def test_an_unknown_job_says_job_not_found(client, path):
    resp = client.get(path)
    assert resp.status_code == 404
    assert resp.get_json()["code"] == "job_not_found"


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("get", "/finetune/models/gone/download"),
        ("post", "/finetune/models/gone/active"),
        ("delete", "/finetune/models/gone"),
        ("get", "/detector/models/gone/download"),
        ("delete", "/detector/models/gone"),
    ],
)
def test_an_unknown_model_says_model_not_found(client, method, path):
    resp = getattr(client, method)(path, json={"workspace_id": "w"})
    assert resp.status_code == 404
    assert resp.get_json()["code"] == "model_not_found"


def test_detecting_with_an_unknown_detector_says_model_not_found(client, monkeypatch):
    def unknown(*_args):
        raise LookupError("gone")

    monkeypatch.setattr(app.routes_detector.detector, "detect", unknown)
    resp = client.post("/detector/detect", json={"images": [PNG], "model_id": "gone"})
    assert resp.status_code == 404
    assert resp.get_json()["code"] == "model_not_found"


@pytest.mark.parametrize("path", ["/segment/point", "/segment/keyframe"])
def test_an_unknown_fine_tuned_model_says_model_not_found(client, monkeypatch, path):
    monkeypatch.setattr(finetune, "predict_with_model", lambda *a: None)
    monkeypatch.setattr(finetune, "use_model", lambda *a: None)
    resp = client.post(path, json={"image": PNG, "points": [[1, 2]], "finetune_model_id": "gone"})
    assert resp.status_code == 404
    assert resp.get_json()["code"] == "model_not_found"


# ── Video prompts ──


def test_a_prompt_off_the_clip_says_frame_not_in_clip(client, monkeypatch):
    _video(monkeypatch)
    sid = _session(client)
    resp = client.post(
        "/video/add_prompt", json={"session_id": sid, "frame_idx": 3, "points": [[1, 2]]}
    )
    assert resp.status_code == 400
    assert resp.get_json()["code"] == "frame_not_in_clip"


def test_a_frame_the_predictor_cannot_reach_says_frame_not_in_clip(client, monkeypatch):
    _video(monkeypatch, FakeVideoPredictor(prompt_error=IndexError("list index out of range")))
    sid = _session(client)
    resp = client.post(
        "/video/add_prompt", json={"session_id": sid, "frame_idx": 1, "points": [[1, 2]]}
    )
    assert resp.status_code == 500
    assert resp.get_json()["code"] == "frame_not_in_clip"
    # The session is not left locked.
    assert vs.video_sessions[sid]["lock"].acquire(blocking=False)


def test_a_prompt_with_nothing_to_prompt_with_says_no_prompt(client, monkeypatch):
    _video(monkeypatch)
    sid = _session(client)
    resp = client.post("/video/add_prompt", json={"session_id": sid, "frame_idx": 0, "mask": ""})
    assert resp.status_code == 400
    assert resp.get_json()["code"] == "no_prompt"
    assert vs.video_sessions[sid]["object_counter"] == 0


def test_a_mask_alone_that_cannot_be_decoded_says_bad_image(client, monkeypatch):
    _video(monkeypatch)
    sid = _session(client)
    resp = client.post(
        "/video/add_prompt", json={"session_id": sid, "frame_idx": 0, "mask": NOT_A_PICTURE}
    )
    assert resp.status_code == 500
    assert resp.get_json()["code"] == "bad_image"


# ── Propagation jobs ──


def _run_job(monkeypatch, error) -> dict:
    predictor = FakeVideoPredictor(propagate_error=error)
    vs.video_sessions["sid"] = {
        "inference_state": {},
        "predictor": predictor,
        "frame_indices": [0, 1, 2],
        "lock": threading.Lock(),
        "masks": {},
        "propagating": True,
        "last_access": time.time(),
    }
    propagation.prop_jobs["job"] = {
        "job_id": "job",
        "status": "queued",
        "progress": 0,
        "session_id": "sid",
        "created_at": time.time(),
    }
    propagation.run_propagation("job", "sid", [1], "forward", False)
    return propagation.prop_jobs["job"]


def test_a_job_that_runs_out_of_memory_says_out_of_memory(monkeypatch):
    job = _run_job(monkeypatch, torch.cuda.OutOfMemoryError("CUDA out of memory"))
    assert (job["status"], job["code"]) == ("error", "out_of_memory")


def test_a_job_that_fails_otherwise_has_no_code(monkeypatch):
    job = _run_job(monkeypatch, ValueError("something else"))
    assert job["status"] == "error"
    assert "code" not in job


def test_every_code_is_a_short_lowercase_word():
    values = [v for k, v in vars(codes).items() if k.isupper()]
    assert len(values) == len(set(values))
    assert all(v.replace("_", "").isalpha() and v == v.lower() for v in values)


# ── Uploads ──


def test_an_upload_too_large_is_a_413_and_one_cut_short_a_400(client, monkeypatch):
    import model_files

    monkeypatch.setattr(model_files, "UPLOAD_MAX_BYTES", 10)
    resp = client.post("/finetune/models/upload", data=b"x" * 11)
    assert resp.status_code == 413
    assert resp.get_json() == {"error": "The file is larger than 2 GB."}
    resp = client.post("/finetune/models/upload", data=b"")
    assert resp.status_code == 400
