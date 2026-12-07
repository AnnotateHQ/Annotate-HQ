"""People using AI from the editor go first: a training waits to start, and
pauses between batches, while AI Segment, Propagate, Track or Detect has been
used in the last IDLE_SECONDS (editor_use, jobs.wait_for_people).

The training-loop tests run the real loop with a stand-in model, as
test_finetune_cancel.py does, so they need torch but no SAM2 weights.
"""

import threading
import time

import numpy as np
import pytest
import torch

import app
import editor_use
import finetune
import jobs
import model_store


@pytest.fixture(autouse=True)
def quick_checks(monkeypatch):
    monkeypatch.setattr(jobs, "WAIT_CHECK_SECONDS", 0.02)


def test_ai_counts_as_in_use_for_the_idle_time_after_its_last_request(monkeypatch):
    monkeypatch.setattr(editor_use, "IDLE_SECONDS", 180.0)
    assert not editor_use.in_use(now=1000.0)
    editor_use.note(now=1000.0)
    assert editor_use.in_use(now=1000.0 + 179)
    assert not editor_use.in_use(now=1000.0 + 180)
    assert editor_use.idle_text() == "3 minutes"
    monkeypatch.setattr(editor_use, "IDLE_SECONDS", 20.0)
    assert editor_use.idle_text() == "20 seconds"


def test_the_editor_routes_are_ai_segment_propagate_track_and_detect():
    for path in (
        "/segment/point",
        "/segment/keyframe",
        "/video/init",
        "/video/add_prompt",
        "/video/propagate",
        "/video/propagate/status/abc",
        "/detector/detect",
    ):
        assert editor_use.is_editor_route(path), path
    for path in (
        "/finetune/start",
        "/detector/start",
        "/training/current",
        "/stats",
        "/health",
        "/session/release",
        "/finetune/models",
    ):
        assert not editor_use.is_editor_route(path), path


def test_a_request_of_the_editor_is_noted_and_other_requests_are_not():
    client = app.app.test_client()
    client.get("/stats", headers={"Host": "sam2"})
    client.post("/finetune/start", json={}, headers={"Host": "sam2"})
    assert not editor_use.in_use()
    # Refused (no picture), but someone is using AI Segment all the same.
    client.post("/segment/point", json={}, headers={"Host": "sam2"})
    assert editor_use.in_use()


def test_with_no_ai_in_use_nothing_waits():
    registry = jobs.JobRegistry("sam2")
    registry.add("j", {"status": "training", "message": "Training…", "created_at": 0})
    assert jobs.wait_for_people(registry, "j", "pause") is True
    job = registry.get("j")
    assert job["message"] == "Training…"
    assert "waiting" not in job


def _in_use_for(seconds: float, monkeypatch) -> None:
    monkeypatch.setattr(editor_use, "IDLE_SECONDS", seconds)
    editor_use.note()


def test_a_pause_says_so_and_ends_once_ai_is_unused(monkeypatch):
    registry = jobs.JobRegistry("sam2")
    registry.add("j", {"status": "training", "message": "Training…", "created_at": 0})
    _in_use_for(0.3, monkeypatch)
    seen = {}
    freed = []

    def look():
        time.sleep(0.1)
        seen["job"] = registry.get("j")
        seen["training_now"] = jobs.training_now()

    jobs.TRAINING_SLOT.acquire()
    try:
        watcher = threading.Thread(target=look)
        watcher.start()
        started = time.monotonic()
        assert jobs.wait_for_people(registry, "j", "pause", lambda: freed.append(1)) is True
        waited = time.monotonic() - started
        watcher.join()
    finally:
        jobs.TRAINING_SLOT.release()
    assert waited >= 0.2
    assert freed == [1]
    assert seen["job"]["waiting"] == "pause"
    assert seen["job"]["message"] == (
        "Paused: AI is in use in the editor. Training goes on after 0 seconds without AI use."
    )
    assert seen["job"]["pauses"] == 1
    # A paused training is not counted as training.
    assert seen["training_now"] is False
    job = registry.get("j")
    assert job["waiting"] is None
    assert job["message"] == "Training…"
    assert job["pauses"] == 1


def test_a_training_waiting_to_start_says_so(monkeypatch):
    registry = jobs.JobRegistry("detector")
    registry.add("j", {"status": "queued", "created_at": 0})
    _in_use_for(0.2, monkeypatch)
    monkeypatch.setattr(editor_use, "idle_text", lambda: "3 minutes")
    seen = {}

    def look():
        time.sleep(0.05)
        seen["job"] = registry.get("j")

    watcher = threading.Thread(target=look)
    watcher.start()
    assert jobs.wait_for_people(registry, "j", "start") is True
    watcher.join()
    assert seen["job"]["waiting"] == "start"
    assert seen["job"]["message"] == (
        "Waiting: AI is in use in the editor. Training starts after 3 minutes without AI use."
    )
    assert registry.get("j")["pauses"] == 0


def test_a_training_stopped_during_a_wait_stops_and_keep_the_best_ends_the_wait(monkeypatch):
    registry = jobs.JobRegistry("sam2")
    registry.add("j", {"status": "training", "created_at": 0})
    _in_use_for(60.0, monkeypatch)
    threading.Timer(0.1, lambda: registry.cancel("j")).start()
    assert jobs.wait_for_people(registry, "j", "pause") is False

    registry.add("k", {"status": "training", "history": [{"epoch": 1}], "created_at": 0})
    threading.Timer(0.1, lambda: registry.finish("k")).start()
    started = time.monotonic()
    assert jobs.wait_for_people(registry, "k", "pause") is True
    assert time.monotonic() - started < 5


# ── In the training loop ──

SAMPLES = [(np.zeros((8, 8, 3), np.uint8), np.ones((8, 8), np.uint8)) for _ in range(6)]


class _FakePredictor:
    def __init__(self):
        self.model = torch.nn.Linear(2, 1)


def _run(monkeypatch, tmp_path, job_id, on_forward):
    monkeypatch.setattr(finetune, "STORE", model_store.ModelStore(tmp_path, ".torch"))
    monkeypatch.setitem(finetune.JOBS.jobs, job_id, {"job_id": job_id, "status": "queued"})
    predictor = _FakePredictor()
    monkeypatch.setattr(finetune, "_build_trainable_predictor", lambda device, size: predictor)
    monkeypatch.setattr(finetune, "_forward_loss", lambda pred, img, msk: on_forward(pred))
    monkeypatch.setattr(finetune, "_run_evaluation", lambda *a, **k: None)
    jobs.TRAINING_SLOT.acquire()
    params = {"model_id": "00000000-0000-4000-8000-0000000000e1", "epochs": 2, "name": "t"}
    thread = threading.Thread(target=finetune._train, args=(job_id, SAMPLES, [], params))
    thread.start()
    return thread


def _loss(pred):
    loss = pred.model(torch.ones(1, 2)).pow(2).mean()
    return loss, 0.5, 0.5, 0.5


def test_a_training_waits_to_start_while_someone_uses_ai(monkeypatch, tmp_path):
    _in_use_for(0.4, monkeypatch)
    forwards = []
    thread = _run(monkeypatch, tmp_path, "job-wait", lambda p: forwards.append(1) or _loss(p))
    time.sleep(0.15)
    waiting = finetune.JOBS.get("job-wait")
    assert waiting["waiting"] == "start"
    assert waiting["status"] == "queued"
    assert forwards == []
    thread.join(timeout=20)
    assert not thread.is_alive()
    assert finetune.JOBS.get("job-wait")["status"] == "done"
    assert not jobs.TRAINING_SLOT.locked()


def test_ai_used_during_a_training_pauses_it_between_batches(monkeypatch, tmp_path):
    monkeypatch.setattr(editor_use, "IDLE_SECONDS", 0.4)
    forwards = []
    seen = {}

    def forward(pred):
        forwards.append(time.monotonic())
        if len(forwards) == 1:
            # Someone clicks AI Segment while the first batch runs.
            editor_use.note()

            def look():
                time.sleep(0.15)
                seen["job"] = finetune.JOBS.get("job-pause")
                seen["forwards"] = len(forwards)

            threading.Thread(target=look).start()
        return _loss(pred)

    thread = _run(monkeypatch, tmp_path, "job-pause", forward)
    thread.join(timeout=20)
    assert not thread.is_alive()
    # Paused after the batch under way: no batch ran during the pause.
    assert seen["job"]["waiting"] == "pause"
    assert seen["job"]["status"] == "training"
    batch = finetune.JOBS.get("job-pause")
    # The batch under way (4 examples) and its epoch's scoring (1 example kept
    # aside) finish; nothing more runs during the pause.
    assert seen["forwards"] <= 5
    assert batch["status"] == "done"
    assert batch["pauses"] == 1
    assert batch["waiting"] is None
    assert not jobs.TRAINING_SLOT.locked()


def test_a_training_stopped_while_it_waits_to_start_is_cancelled(monkeypatch, tmp_path):
    _in_use_for(60.0, monkeypatch)
    thread = _run(monkeypatch, tmp_path, "job-gone", _loss)
    time.sleep(0.1)
    assert finetune.JOBS.cancel("job-gone")
    thread.join(timeout=20)
    assert not thread.is_alive()
    assert finetune.JOBS.get("job-gone")["status"] == "cancelled"
    assert not jobs.TRAINING_SLOT.locked()
