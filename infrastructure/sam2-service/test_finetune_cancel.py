"""Stopping a fine-tune, and what a stopped run leaves behind.

These run the real training loop with a stand-in model, so they need torch
but no SAM2 weights. The model store is a temporary directory.
"""

import threading

import numpy as np
import pytest
import torch

import finetune
import jobs
import model_store

SAMPLES = [(np.zeros((8, 8, 3), np.uint8), np.ones((8, 8), np.uint8)) for _ in range(6)]


class _FakePredictor:
    def __init__(self):
        self.model = torch.nn.Linear(2, 1)


def _fake_loss(predictor):
    loss = predictor.model(torch.ones(1, 2)).pow(2).mean()
    return loss, 0.5, 0.5, 0.5


@pytest.fixture
def train(monkeypatch, tmp_path):
    """Run _train for one job in a thread and return (finished, job,
    checkpoint path)."""
    monkeypatch.setattr(finetune, "STORE", model_store.ModelStore(tmp_path, ".torch"))

    def run(job_id, model_id, on_forward=_fake_loss, epochs=20, evaluation=None):
        monkeypatch.setitem(
            finetune.JOBS.jobs, job_id, {"job_id": job_id, "model_id": model_id, "status": "queued"}
        )
        predictor = _FakePredictor()
        monkeypatch.setattr(finetune, "_build_trainable_predictor", lambda device, size: predictor)
        monkeypatch.setattr(finetune, "_forward_loss", lambda pred, img, msk: on_forward(pred))
        monkeypatch.setattr(finetune, "_run_evaluation", evaluation or (lambda *a, **k: None))
        jobs.TRAINING_SLOT.acquire()
        params = {"model_id": model_id, "epochs": epochs, "name": "t", "workspace_id": "ws-a"}
        thread = threading.Thread(
            target=finetune._train, args=(job_id, SAMPLES, [], params), daemon=True
        )
        thread.start()
        thread.join(timeout=20)
        return not thread.is_alive(), finetune.JOBS.jobs.get(job_id), tmp_path / f"{model_id}.torch"

    return run


def _job_lock_is_free() -> bool:
    got = finetune.JOBS.lock.acquire(timeout=2)
    if got:
        finetune.JOBS.lock.release()
    return got


def test_a_cancelled_run_stops_and_the_service_keeps_answering(train):
    calls = {"n": 0}
    accepted = []

    def cancel_on_first_step(pred):
        calls["n"] += 1
        if calls["n"] == 1:
            accepted.append(finetune.JOBS.cancel("job-cancel"))
        return _fake_loss(pred)

    finished, job, ckpt = train(
        "job-cancel", "00000000-0000-4000-8000-00000000000a", cancel_on_first_step
    )
    assert accepted == [True]
    assert finished
    assert _job_lock_is_free()
    assert finetune.JOBS.get("job-cancel") is not None
    assert job["status"] == "cancelled", job
    assert not jobs.TRAINING_SLOT.locked()
    assert not ckpt.exists()


def test_a_run_that_fails_midway_leaves_no_checkpoint(train):
    calls = {"n": 0}

    def fail_after_the_first_epoch(pred):
        calls["n"] += 1
        if calls["n"] > 5:  # step 1 (4 training and 1 validation frame) saved a checkpoint
            raise RuntimeError("out of memory, say")
        return _fake_loss(pred)

    finished, job, ckpt = train(
        "job-fail", "00000000-0000-4000-8000-00000000000b", fail_after_the_first_epoch
    )
    assert finished
    assert job["status"] == "error", job
    assert not ckpt.exists()
    assert not jobs.TRAINING_SLOT.locked()


def test_a_run_that_loses_the_gpu_frees_the_training_slot_and_says_why(train, monkeypatch):
    import gpu_watch

    monkeypatch.setattr(gpu_watch, "_lost", None)
    exits = []
    monkeypatch.setattr(gpu_watch, "_schedule_exit", lambda: exits.append(True))

    def every_cuda_call_fails(*_args):
        raise RuntimeError("CUDA error: unknown error")

    calls = {"n": 0}

    def gpu_lost_after_the_first_epoch(pred):
        calls["n"] += 1
        if calls["n"] > 5:
            # From here on the device no longer works: the probe and the
            # cleanup's cache release fail too.
            monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
            monkeypatch.setattr(torch.cuda, "empty_cache", every_cuda_call_fails)
            monkeypatch.setattr(gpu_watch, "_probe", every_cuda_call_fails)
            raise RuntimeError("CUDA error: unknown error")
        return _fake_loss(pred)

    finished, job, ckpt = train(
        "job-gpu-lost", "00000000-0000-4000-8000-00000000000e", gpu_lost_after_the_first_epoch
    )
    assert finished
    assert job["status"] == "error", job
    assert job["message"] == gpu_watch.RESTARTING
    assert not ckpt.exists()
    assert not jobs.TRAINING_SLOT.locked()
    assert exits == [True]


def test_a_finished_run_keeps_its_checkpoint_metadata_and_curves(train, tmp_path):
    model_id = "00000000-0000-4000-8000-00000000000c"
    finished, job, ckpt = train("job-done", model_id, epochs=1)
    assert finished, job
    assert job["status"] == "done", job
    assert ckpt.exists()
    assert (tmp_path / f"{model_id}.json").exists()
    assert not list(tmp_path.glob("*.partial"))
    assert any(m.get("model_id") == model_id for m in finetune.STORE.list())
    status = finetune.JOBS.get("job-done")
    curve = status.get("history") or []
    assert len(curve) == 1, curve
    assert {"train_loss", "train_iou", "val_loss", "val_iou"} <= set(curve[0])
    assert status.get("patience") == 5
    assert status.get("best_epoch") == 1


def test_the_stats_say_a_model_is_training_while_a_run_goes_and_not_after(train):
    import app

    seen = []

    def look_on_the_first_step(pred):
        if not seen:
            seen.append(app.app.test_client().get("/stats").get_json()["training"])
        return _fake_loss(pred)

    finished, job, _ = train(
        "job-stats", "00000000-0000-4000-8000-000000000010", look_on_the_first_step, epochs=1
    )
    assert finished, job
    assert seen == [True]
    assert app.app.test_client().get("/stats").get_json()["training"] is False


def test_stop_and_keep_records_the_best_epoch_so_far(train, tmp_path):
    model_id = "00000000-0000-4000-8000-00000000000e"
    calls = {"n": 0}
    accepted = []

    def finish_after_a_few_epochs(pred):
        calls["n"] += 1
        if calls["n"] == 40:  # a best checkpoint is on disk by then
            accepted.append(finetune.JOBS.finish("job-finish"))
        # A score that keeps improving, so the run does not stop on its own first.
        loss, *_ = _fake_loss(pred)
        score = calls["n"] / 1000
        return loss, score, score, score

    finished, job, ckpt = train("job-finish", model_id, finish_after_a_few_epochs, epochs=500)
    assert accepted == [True]
    assert finished, job
    assert job["status"] == "done", job
    assert calls["n"] < 200
    assert ckpt.exists()
    assert (tmp_path / f"{model_id}.json").exists()
    assert finetune.JOBS.finish("job-finish") is False


def test_a_run_cancelled_during_the_comparison_records_nothing(train):
    model_id = "00000000-0000-4000-8000-00000000000d"
    accepted = []

    def cancel_during_evaluation(*_a, **_k):
        accepted.append(finetune.JOBS.cancel("job-eval"))
        return None

    finished, job, ckpt = train("job-eval", model_id, epochs=1, evaluation=cancel_during_evaluation)
    assert accepted == [True]
    assert finished, job
    assert job["status"] == "cancelled", job
    assert not ckpt.exists()
    assert not any(m.get("model_id") == model_id for m in finetune.STORE.list())


def test_deleting_a_workspace_stops_its_runs(train):
    calls = {"n": 0}
    counts = []

    def workspace_deleted_on_first_step(pred):
        calls["n"] += 1
        if calls["n"] == 1:
            finetune.JOBS.jobs["job-ws"]["workspace_id"] = "ws-gone"
            counts.append(finetune.JOBS.cancel_workspace("ws-gone"))
            counts.append(finetune.JOBS.cancel_workspace("ws-other"))
        return _fake_loss(pred)

    finished, job, ckpt = train(
        "job-ws", "00000000-0000-4000-8000-00000000000f", workspace_deleted_on_first_step
    )
    assert counts == [1, 0]
    assert finished, job
    assert job["status"] == "cancelled", job
    assert not ckpt.exists()
