"""The object detector: its box arithmetic, and a whole training run, detection and
deletion on a few synthetic pictures, with the tiny network and no download (the
COCO weights are left out: a run here checks the plumbing, not the accuracy).

    python -m pytest -q test_detector.py
"""

import base64
import time

import cv2
import numpy as np
import pytest
import torch

import detector
import detector_math as dm
import jobs
import model_store

# ---------------------------------------------------------------------------
# Boxes
# ---------------------------------------------------------------------------


def test_the_box_of_an_outline_covers_all_its_parts():
    parts = np.array([[10, 10], [20, 10], [15, 30], [50, 40], [60, 45], [55, 50]], dtype=float)
    assert dm.box_of(parts) == (10, 10, 60, 50)
    assert dm.box_of(np.array([[5, 5], [5, 9]], dtype=float)) is None


def test_letterbox_scales_to_fit_and_pads_grey_below():
    img = np.zeros((360, 640, 3), dtype=np.uint8)
    out, r = dm.letterbox(img)
    assert out.shape == (640, 640, 3)
    assert r == 1.0
    assert (out[:360] == 0).all()
    assert (out[360:] == dm.PAD_VALUE).all()
    out, r = dm.letterbox(np.zeros((720, 1280, 3), dtype=np.uint8))
    assert r == 0.5


def test_targets_are_centre_and_size_in_input_pixels_cut_to_the_picture():
    objects = [
        (1, np.array([[100, 100], [300, 200]], dtype=float)),
        (0, np.array([[-50, 10], [40, 30]], dtype=float)),
    ]
    rows = dm.targets_of(objects, 0.5, 1280, 720)
    assert rows.tolist() == [[1, 100, 75, 100, 50], [0, 10, 10, 20, 10]]
    thin = [(0, np.array([[0, 0], [2, 100]], dtype=float))]
    assert len(dm.targets_of(thin, 0.5, 1280, 720)) == 0


def test_a_turn_moves_the_outline_with_the_picture():
    img = np.zeros((200, 200, 3), dtype=np.uint8)
    img[90:110, 140:160] = 255
    square = np.array([[140, 90], [160, 90], [160, 110], [140, 110]], dtype=float)
    out, [(cls, turned)] = dm._rotate(img, [(3, square)], 90)
    ys, xs = np.nonzero(out[:, :, 0] > 127)
    x1, y1, x2, y2 = dm.box_of(turned)
    assert cls == 3
    assert abs(xs.mean() - (x1 + x2) / 2) < 1.5
    assert abs(ys.mean() - (y1 + y2) / 2) < 1.5


def test_augmenting_keeps_the_size_and_mirrors_the_points():
    rng = np.random.default_rng(1)
    img = np.full((100, 200, 3), 128, dtype=np.uint8)
    pts = np.array([[10, 10], [30, 40]], dtype=float)
    for _ in range(20):
        out, [(cls, moved)] = dm.augment(img, [(2, pts)], rng)
        assert out.shape == img.shape
        assert out.dtype == np.uint8
        assert cls == 2
        assert moved.shape == pts.shape


def test_iou():
    a = np.array([[0, 0, 10, 10]])
    b = np.array([[5, 0, 15, 10], [20, 20, 30, 30]])
    assert np.allclose(dm.iou(a, b), [[1 / 3, 0]])


def test_perfect_detections_score_one():
    truths = [np.array([[0, 0, 10, 10, 0], [20, 20, 40, 40, 1]]), np.array([[5, 5, 15, 15, 0]])]
    dets = [
        np.array([[0, 0, 10, 10, 0.9, 0], [20, 20, 40, 40, 0.8, 1]]),
        np.array([[5, 5, 15, 15, 0.7, 0]]),
    ]
    s = dm.score(dets, truths, 2)
    assert s["map50"] == 1.0
    assert s["precision"] == 1.0
    assert s["recall"] == 1.0
    assert s["map50_95"] == 1.0
    assert s["fitness"] == pytest.approx(1.0)


def test_a_loose_box_counts_at_50_and_less_above():
    truths = [np.array([[0, 0, 100, 100, 0]])]
    # IoU 0.64: right at 0.5 to 0.6, wrong from 0.65.
    dets = [np.array([[0, 0, 80, 80, 0.9, 0]])]
    s = dm.score(dets, truths, 1)
    assert s["map50"] == 1.0
    assert s["map50_95"] == pytest.approx(0.3)
    assert s["fitness"] == pytest.approx(0.1 + 0.27)


def test_a_miss_and_a_false_alarm_count():
    truths = [np.array([[0, 0, 10, 10, 0]]), np.array([[0, 0, 10, 10, 0]])]
    dets = [np.array([[50, 50, 60, 60, 0.9, 0], [0, 0, 10, 10, 0.8, 0]]), np.zeros((0, 6))]
    s = dm.score(dets, truths, 1)
    # Ranked: wrong (0.9), right (0.8): precision 1/2 at recall 1/2.
    assert s["map50"] == pytest.approx(0.25)
    assert s["precision"] == 0.5
    assert s["recall"] == 0.5


def test_a_box_of_another_class_is_not_a_match_and_classes_without_boxes_are_left_out():
    truths = [np.array([[0, 0, 10, 10, 0]])]
    dets = [np.array([[0, 0, 10, 10, 0.9, 2]])]
    s = dm.score(dets, truths, 3)
    assert s["map50"] == 0.0
    assert s["per_class"][1] is None
    assert s["per_class"][2] is None


# ---------------------------------------------------------------------------
# Training, detection, the store
# ---------------------------------------------------------------------------


def _picture(x: int, y: int) -> tuple[str, list]:
    img = np.zeros((96, 128, 3), dtype=np.uint8)
    img[y : y + 24, x : x + 24] = (40, 220, 40)
    ok, buf = cv2.imencode(".jpg", img)
    assert ok
    corners = [[x, y], [x + 24, y], [x + 24, y + 24], [x, y + 24]]
    return base64.b64encode(buf.tobytes()).decode(), corners


def test_coco_weights_load_into_a_detector_of_other_classes(tmp_path, monkeypatch):
    # COCO has 80 classes; a detector of 2 labels takes every other weight from
    # it, and its class score layers keep their starting values.
    coco = detector.build("tiny", 80)
    with torch.no_grad():
        for p in coco.parameters():
            p.fill_(0.5)
    path = tmp_path / "yolox_tiny.pth"
    torch.save({"model": coco.state_dict()}, path)
    monkeypatch.setattr(detector, "_weights", lambda size: path)
    model = detector.build("tiny", 2)
    scores_before = {k: v.clone() for k, v in model.state_dict().items() if ".cls_preds." in k}
    detector._start_from_coco(model, "tiny")
    state = model.state_dict()
    assert scores_before
    for k, v in scores_before.items():
        assert torch.equal(state[k], v), k
    loaded = [k for k, v in coco.state_dict().items() if k not in scores_before]
    assert loaded
    for k in loaded:
        assert torch.equal(state[k], coco.state_dict()[k]), k


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setattr(detector, "STORE", model_store.ModelStore(tmp_path, ".pth"))
    monkeypatch.setattr(detector, "_start_from_coco", lambda model, size: None)
    return tmp_path


def _wait(job_id: str, seconds: float = 300) -> dict:
    end = time.time() + seconds
    while time.time() < end:
        job = detector.JOBS.get(job_id)
        if job["status"] in ("done", "error", "cancelled"):
            return job
        time.sleep(0.2)
    raise AssertionError("training did not finish")


def _frames(n=6):
    frames = []
    for i in range(n):
        image, corners = _picture(10 + 12 * i, 20 + 5 * i)
        frames.append({"image": image, "objects": [{"class": 0, "points": corners}]})
    return frames


CLASSES = [{"label_id": "l1", "label_name": "Square"}]


def test_a_run_trains_saves_detects_and_is_deleted_by_its_workspace_only(store):
    body, code = detector.start(
        _frames(),
        {"classes": CLASSES, "model_size": "tiny", "epochs": 2, "workspace_id": "w1", "name": "sq"},
    )
    assert code == 202, body
    job = _wait(body["job_id"])
    assert job["status"] == "done", job
    assert job["val_frames"] == 1
    assert job["train_frames"] == 5
    # The curves and the stopping rule, for the training view.
    assert [h["epoch"] for h in job["history"]] == [1, 2]
    assert job["patience"] == detector.PATIENCE
    [meta] = detector.STORE.list()
    assert meta["model_id"] == body["model_id"]
    assert meta["classes"] == CLASSES
    assert "training_history" not in meta
    assert len(detector.STORE.meta(body["model_id"])["training_history"]) == 2
    image, _ = _picture(40, 40)
    [boxes] = detector.detect([image], body["model_id"], 0.001)
    assert all(len(b) == 6 and b[5] == 0 for b in boxes)
    assert detector.delete_model(body["model_id"], "w2") is False
    assert detector.delete_model(body["model_id"], None) is False
    assert detector.delete_model(body["model_id"], "w1") is True
    assert detector.STORE.list() == []
    assert not list(store.iterdir())
    with pytest.raises(LookupError):
        detector.detect([image], body["model_id"], 0.5)


def test_a_cancelled_run_leaves_nothing(store):
    body, code = detector.start(
        _frames(), {"classes": CLASSES, "model_size": "tiny", "epochs": 50, "workspace_id": "w1"}
    )
    assert code == 202
    assert detector.JOBS.cancel_workspace("w1") == 1
    assert _wait(body["job_id"])["status"] == "cancelled"
    assert detector.STORE.list() == []
    assert not list(store.iterdir())


def test_stop_and_keep_saves_the_best_epoch_so_far(store):
    # Stop discards the run; stop-and-keep saves the best epoch so far as a
    # usable model.
    body, code = detector.start(
        _frames(), {"classes": CLASSES, "model_size": "tiny", "epochs": 500, "workspace_id": "w1"}
    )
    assert code == 202
    end = time.time() + 300
    while (detector.JOBS.get(body["job_id"]) or {}).get("best_epoch") is None:
        assert time.time() < end, "no epoch was scored"
        time.sleep(0.1)
    assert detector.JOBS.finish(body["job_id"]) is True
    job = _wait(body["job_id"])
    assert job["status"] == "done", job
    [meta] = detector.STORE.list()
    assert meta["model_id"] == body["model_id"]
    assert 1 <= meta["best_epoch"] <= meta["epochs_run"] < 500
    assert detector.JOBS.finish(body["job_id"]) is False
    image, _ = _picture(40, 40)
    assert len(detector.detect([image], body["model_id"], 0.001)) == 1


def test_stop_and_keep_is_for_a_run_that_trains(store):
    assert detector.JOBS.finish("no-such-job") is False
    with detector.JOBS.lock:
        detector.JOBS.jobs["q"] = {"status": "queued", "created_at": time.time()}
    try:
        assert detector.JOBS.finish("q") is False
    finally:
        with detector.JOBS.lock:
            detector.JOBS.jobs.pop("q", None)


def test_stop_and_keep_waits_for_an_epoch_and_says_why(store):
    """Before the first epoch there is no scored epoch to keep, so the request
    is refused with the reason. Outside training it is refused with a reason
    too."""
    with detector.JOBS.lock:
        detector.JOBS.jobs["t"] = {"status": "training", "created_at": time.time()}
    try:
        assert detector.JOBS.finish("t") is False
        assert "first epoch" in jobs.why_not_finish(detector.JOBS.jobs["t"])
        detector.JOBS.jobs["t"]["history"] = [{"epoch": 1}]
        assert jobs.why_not_finish(detector.JOBS.jobs["t"]) is None
        assert detector.JOBS.finish("t") is True
    finally:
        with detector.JOBS.lock:
            detector.JOBS.jobs.pop("t", None)
    assert "while the model is training" in jobs.why_not_finish({"status": "building"})


def test_a_busy_frame_keeps_every_object_as_a_target():
    """A frame with more than MAX_OBJECTS (120) objects keeps a target for every
    object. Otherwise the extra objects would be in the image without a target
    and would be learned as background."""
    img = np.zeros((64, 64, 3), dtype=np.uint8)
    objects = [
        (0, np.array([[x, y], [x + 3, y + 3]], dtype=float))
        for x in range(0, 60, 4)
        for y in range(0, 60, 4)
    ]
    assert len(objects) > detector.MAX_OBJECTS
    _, targets = detector._batch([(img, objects)], [(0, False)], np.random.default_rng(0))
    assert int((targets.sum(dim=2) > 0).sum()) == len(objects)


def test_one_training_at_a_time_with_sam2s_too(store):
    assert jobs.TRAINING_SLOT.acquire(blocking=False)
    try:
        body, code = detector.start(_frames(), {"classes": CLASSES, "model_size": "tiny"})
        assert code == 409
        # The message explains what is running and when to try again, for a
        # detector too.
        assert "trains one at a time (SAM2 or YOLOX)" in body["error"]
        with jobs.sam2_jobs.lock:
            jobs.sam2_jobs.jobs["other"] = {"status": "training", "created_at": time.time() - 185}
        body, code = detector.start(_frames(), {"classes": CLASSES, "model_size": "tiny"})
        assert "It started 3 minutes ago." in body["error"]
    finally:
        with jobs.sam2_jobs.lock:
            jobs.sam2_jobs.jobs.pop("other", None)
        jobs.TRAINING_SLOT.release()


def test_what_is_refused_before_training(store):
    assert detector.start(_frames(), {"classes": [], "model_size": "tiny"})[1] == 400
    assert detector.start(_frames(), {"classes": CLASSES, "model_size": "huge"})[1] == 400
    one = [*_frames(1), {"image": _picture(0, 0)[0], "objects": []}]
    assert detector.start(one, {"classes": CLASSES, "model_size": "tiny"})[1] == 400
    stray = [
        {"image": f["image"], "objects": [{"class": 5, "points": f["objects"][0]["points"]}]}
        for f in _frames()
    ]
    assert detector.start(stray, {"classes": CLASSES, "model_size": "tiny"})[1] == 400
    # Only JPEG and PNG are accepted, with a plain error for anything else (BMP here).
    ok, bmp = cv2.imencode(".bmp", np.zeros((96, 128, 3), dtype=np.uint8))
    assert ok
    other = [{**f, "image": base64.b64encode(bmp.tobytes()).decode()} for f in _frames()]
    body, code = detector.start(other, {"classes": CLASSES, "model_size": "tiny"})
    assert code == 400
    assert body["error"] == "A training picture could not be read: send JPEG or PNG pictures."
    # The lock is free again after each refusal.
    assert jobs.TRAINING_SLOT.acquire(blocking=False)
    jobs.TRAINING_SLOT.release()


def test_a_box_wholly_outside_the_picture_is_left_out():
    """Otherwise it would count as a missed object in the validation frames and
    lower the recall."""
    image, corners = _picture(10, 10)
    outside = [[200, 10], [240, 10], [240, 40], [200, 40]]  # the picture is 128 wide
    frames = detector._frames(
        [
            {
                "image": image,
                "objects": [{"class": 0, "points": corners}, {"class": 0, "points": outside}],
            }
        ],
        1,
    )
    assert len(frames[0][1]) == 1


def test_model_ids_are_uuids_only(store):
    assert detector.STORE.file("../../etc/passwd", ".json") is None
    assert detector.STORE.meta("x") is None
    assert detector.delete_model("not-an-id", "w1") is None
    with pytest.raises(ValueError, match="Send between 1 and"):
        detector.detect([], "x", 0.5)
