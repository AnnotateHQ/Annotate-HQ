"""What a fine-tune reports and keeps: the mask a prediction actually uses.

SAM2 answers a click with three candidate masks and a predicted score for
each; a prediction uses the one with the highest score (predict_with_model).
Training teaches the first candidate. Measured on the first candidate alone,
the reported score can be far below what predictions achieve, and the
checkpoint would be chosen on a mask that predictions may never use.

These tests run the real training loop with a stand-in model: they need torch
but no SAM2 weights. The model store is a temporary directory, never the real
one.

    python -m pytest -q test_finetune_metric.py
"""

import threading

import numpy as np
import pytest
import torch

import finetune
import jobs
import model_store


def _three_masks(h: int = 20, w: int = 20):
    """gt: the whole object. Candidate 0: one stripe of it; 1: a corner blob;
    2: the whole object. As logits (>0 inside)."""
    gt = torch.zeros(h, w)
    gt[4:16, 4:16] = 1
    logits = torch.full((1, 3, h, w), -5.0)
    logits[0, 0, 4:7, 4:16] = 5.0  # a stripe: IoU 36/144 = 0.25
    logits[0, 1, 0:3, 0:3] = 5.0  # outside the object: IoU 0
    logits[0, 2, 4:16, 4:16] = 5.0  # the object: IoU 1
    return logits, gt


def test_the_kept_mask_is_the_one_rated_highest():
    logits, gt = _three_masks()
    iou, dice = finetune._kept_mask_scores(logits, torch.tensor([[0.3, 0.2, 0.9]]), gt)
    assert iou == pytest.approx(1.0, abs=1e-4)
    assert dice == pytest.approx(1.0, abs=1e-4)
    # When the stripe has the highest score, a prediction returns the stripe.
    iou, _ = finetune._kept_mask_scores(logits, torch.tensor([[0.9, 0.2, 0.3]]), gt)
    assert iou == pytest.approx(0.25, abs=1e-4)


class _FakePredictor:
    def __init__(self):
        self.model = torch.nn.Linear(2, 1)


def test_training_keeps_the_best_checkpoint_as_used_and_does_not_stop_while_the_taught_mask_learns(
    tmp_path, monkeypatch
):
    """The highest-scored mask scores best on the first epoch and a little
    lower afterwards, while the trained (first) mask improves for twelve
    epochs. The run must report and keep the checkpoint that is best on the
    mask predictions use, and must not stop five epochs in."""
    monkeypatch.setattr(finetune, "STORE", model_store.ModelStore(tmp_path, ".torch"))
    predictor = _FakePredictor()
    epoch = {"n": 0}

    def scripted(pred, _img, _msk):
        loss = pred.model(torch.ones(1, 2)).pow(2).mean()
        if not pred.model.training:  # a validation pass: one per epoch here
            epoch["n"] += 1
        e = max(1, epoch["n"])
        kept = 0.9 if e == 1 else 0.85
        first = min(0.1 + 0.05 * e, 0.7)  # flat from epoch 12
        return loss, kept, kept, first

    monkeypatch.setattr(finetune, "_build_trainable_predictor", lambda device, size: predictor)
    monkeypatch.setattr(finetune, "_forward_loss", scripted)
    monkeypatch.setattr(finetune, "_run_evaluation", lambda *a, **k: None)
    job_id, model_id = "metric-job", "11111111-2222-4333-8444-555555555555"
    finetune.JOBS.jobs[job_id] = {"job_id": job_id, "model_id": model_id, "status": "queued"}
    jobs.TRAINING_SLOT.acquire()
    # Six samples: one for validation and five to train, one step per epoch.
    samples = [(np.zeros((8, 8, 3), np.uint8), np.ones((8, 8), np.uint8)) for _ in range(6)]
    params = {"model_id": model_id, "epochs": 40, "name": "t", "workspace_id": "ws-a"}
    t = threading.Thread(target=finetune._train, args=(job_id, samples, [], params), daemon=True)
    t.start()
    t.join(timeout=30)
    assert not t.is_alive()

    job = finetune.JOBS.jobs[job_id]
    assert job["status"] == "done", job.get("message")
    assert job["best_iou"] == pytest.approx(0.9)
    meta = job["model"]
    # Improving until epoch 12, then five epochs without gain: 17 in total.
    assert meta["epochs_run"] == 17
    assert meta["converged"] is True
    assert meta["best_iou"] == pytest.approx(0.9)
    assert not jobs.TRAINING_SLOT.locked()
