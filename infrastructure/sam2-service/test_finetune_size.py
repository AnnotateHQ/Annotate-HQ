"""Which SAM2 size a model is fine-tuned from: small, or the larger and heavier
large.

Each model records its size, and any code that loads it must build that
architecture, because the weights of one size do not fit the other. These tests
run the real training loop with a stand-in model: they need torch but no SAM2
weights. The model store is a temporary directory, never the real one.

    python -m pytest -q test_finetune_size.py
"""

import json
import threading

import numpy as np
import pytest
import torch

import finetune
import jobs
import model_store

MODEL_ID = "22222222-3333-4444-8555-666666666666"


class _FakePredictor:
    def __init__(self):
        self.model = torch.nn.Linear(2, 1)


def _train(monkeypatch, tmp_path, params, forward=None, evaluate=None):
    """Run the real training loop and return the sizes it built and the
    finished job."""
    monkeypatch.setattr(finetune, "STORE", model_store.ModelStore(tmp_path, ".torch"))
    built = []

    def build(_device, size):
        built.append(size)
        return _FakePredictor()

    def fit(pred, _img, _msk):
        return pred.model(torch.ones(1, 2)).pow(2).mean(), 0.9, 0.9, 0.5

    monkeypatch.setattr(finetune, "_build_trainable_predictor", build)
    monkeypatch.setattr(finetune, "_forward_loss", forward or fit)
    monkeypatch.setattr(finetune, "_run_evaluation", evaluate or (lambda *a, **k: None))
    job_id = f"size-job-{len(finetune.JOBS.jobs)}"
    finetune.JOBS.jobs[job_id] = {"job_id": job_id, "model_id": MODEL_ID, "status": "queued"}
    jobs.TRAINING_SLOT.acquire()
    samples = [(np.zeros((8, 8, 3), np.uint8), np.ones((8, 8), np.uint8)) for _ in range(6)]
    args = (job_id, samples, [], {"model_id": MODEL_ID, "epochs": 2, "name": "t", **params})
    t = threading.Thread(target=finetune._train, args=args, daemon=True)
    t.start()
    t.join(timeout=30)
    assert not t.is_alive()
    return built, finetune.JOBS.jobs[job_id]


def test_a_large_model_is_built_large_and_says_so_in_its_record(tmp_path, monkeypatch):
    built, job = _train(monkeypatch, tmp_path, {"model_size": "large"})
    assert built == ["large"]
    assert job["status"] == "done", job.get("message")
    assert job["model"]["model_size"] == "large"
    assert job["model"]["config"] == finetune.LARGE_CONFIG
    assert job["model"]["base_checkpoint"] == finetune.LARGE_CHECKPOINT_NAME
    # Code that loads the model later reads the same record.
    assert finetune.model_size(MODEL_ID) == "large"


def test_a_request_naming_no_size_trains_small(tmp_path, monkeypatch):
    built, job = _train(monkeypatch, tmp_path, {})
    assert built == ["small"]
    assert job["model"]["model_size"] == "small"
    assert job["model"]["config"] == finetune.SMALL_CONFIG


def test_a_model_with_no_recorded_size_is_small(tmp_path, monkeypatch):
    """A model whose metadata has no size is treated as small."""
    monkeypatch.setattr(finetune, "STORE", model_store.ModelStore(tmp_path, ".torch"))
    (tmp_path / f"{MODEL_ID}.json").write_text(json.dumps({"model_id": MODEL_ID}))
    assert finetune.model_size(MODEL_ID) == "small"


def test_the_comparison_against_base_loads_the_model_at_its_size(tmp_path, monkeypatch):
    """The metadata is written last, after the comparison, so during the
    comparison the size must come from the running job. Read from the
    metadata, a large model would be built small and its weights would not
    fit."""
    seen = []

    def evaluate(model_id, *_a):
        seen.append(finetune.model_size(model_id))

    _train(monkeypatch, tmp_path, {"model_size": "large"}, evaluate=evaluate)
    assert seen == ["large"]
    assert MODEL_ID not in finetune._training_sizes


def test_running_out_of_gpu_memory_says_what_to_do(tmp_path, monkeypatch):
    def too_big(*_a):
        raise torch.cuda.OutOfMemoryError("CUDA out of memory. Tried to allocate 2.00 GiB...")

    _, job = _train(monkeypatch, tmp_path, {"model_size": "large"}, forward=too_big)
    assert job["status"] == "error"
    assert "ran out of memory" in job["message"]
    assert "train the small model" in job["message"]
    assert "allocate" not in job["message"]
    # Nothing is left behind: not the half-made file, not the training slot.
    assert not list(tmp_path.glob("*.torch"))
    assert not jobs.TRAINING_SLOT.locked()


def _start(params):
    images = ["x", "y"]
    return finetune.start_finetune(images, images, params)


def test_an_unknown_size_is_refused(monkeypatch):
    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    body, code = _start({"model_size": "giant"})
    assert code == 400
    assert "small or large" in body["error"]
    assert not jobs.TRAINING_SLOT.locked()


def test_the_large_model_is_refused_without_a_gpu(monkeypatch):
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    body, code = _start({"model_size": "large"})
    assert code == 400
    assert "needs a GPU" in body["error"]
    assert not jobs.TRAINING_SLOT.locked()


@pytest.mark.parametrize("size", ["small", "large"])
def test_each_size_builds_from_its_own_config_and_checkpoint(size):
    """Both sizes, checked without loading anything."""
    entry = finetune.MODEL_SIZES[size]
    assert entry["name"] == f"hiera_{size}"
    assert ("hiera_s" if size == "small" else "hiera_l") in entry["config"]
    assert size in entry["checkpoint"]


# ── MedSAM2: research only ──


def test_the_large_model_is_not_offered_without_a_gpu(monkeypatch):
    """Offered on a machine without a GPU, it would only be refused once
    chosen."""
    monkeypatch.setattr(finetune, "RESEARCH_MODELS", False)
    monkeypatch.setattr(finetune.torch.cuda, "is_available", lambda: False)
    assert finetune.trainable_sizes() == ["small"]
    monkeypatch.setattr(finetune.torch.cuda, "is_available", lambda: True)
    assert finetune.trainable_sizes() == ["small", "large"]


def test_medsam2_is_offered_only_where_research_models_are_on(monkeypatch):
    monkeypatch.setattr(finetune.torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(finetune, "RESEARCH_MODELS", False)
    assert finetune.trainable_sizes() == ["small", "large"]
    body, code = _start({"model_size": "medsam2"})
    assert code == 400
    assert "cannot be fine-tuned here" in body["error"]
    assert not jobs.TRAINING_SLOT.locked()
    monkeypatch.setattr(finetune, "RESEARCH_MODELS", True)
    assert finetune.trainable_sizes() == ["small", "large", "medsam2"]


def test_medsam2_is_sam2_tiny_at_512_px_from_its_pinned_checkpoint(monkeypatch, tmp_path):
    import checkpoints

    fetched = []
    monkeypatch.setattr(
        checkpoints, "ensure", lambda url, path, sha: fetched.append((url, path.name, sha)) or path
    )
    built = []
    monkeypatch.setattr(
        finetune.model_loading, "build_sam2_model", lambda *a: built.append(a) or "model"
    )
    video = ["++model._target_=sam2.sam2_video_predictor.SAM2VideoPredictor"]

    assert finetune.build_model("medsam2", "cpu", video) == "model"

    url, name, sha = fetched[0]
    assert "/wanglab/MedSAM2/resolve/e4a6f35edd7e091619cbc0750f462f1574e23955/" in url
    assert name == "MedSAM2_latest.pt"
    assert sha == "c92743b99f00d078bf32a3afcc38aaa9faf1c1692dffe3eaa7a90938c1991060"
    config, ckpt, device, overrides = built[0]
    assert config == "sam2.1_hiera_t"
    assert ckpt.endswith("MedSAM2_latest.pt")
    assert device == "cpu"
    assert overrides == [*finetune.MEDSAM2_OVERRIDES, *video]
    assert "++model.image_size=512" in overrides
    # The standard SAM2 sizes have no extra config overrides.
    monkeypatch.setattr(finetune, "_ensure_checkpoint", lambda size: tmp_path / f"{size}.pt")
    finetune.build_model("small", "cpu")
    assert built[1][0] == finetune.SMALL_CONFIG
    assert built[1][3] is None


def test_a_predictor_works_at_its_models_image_size(monkeypatch):
    """SAM2's image predictor assumes 1024 px; MedSAM2 reads 512 px."""
    import sys
    import types

    fake = types.ModuleType("sam2.sam2_image_predictor")

    class Predictor:
        def __init__(self, model):
            self.model = model
            self._bb_feat_sizes = [(256, 256), (128, 128), (64, 64)]

    fake.SAM2ImagePredictor = Predictor
    # CI has no SAM2 installed: a stand-in package as well.
    monkeypatch.setitem(sys.modules, "sam2", types.ModuleType("sam2"))
    monkeypatch.setitem(sys.modules, "sam2.sam2_image_predictor", fake)
    small = finetune.image_predictor(types.SimpleNamespace(image_size=512))
    assert small._bb_feat_sizes == [(128, 128), (64, 64), (32, 32)]
    big = finetune.image_predictor(types.SimpleNamespace(image_size=1024))
    assert big._bb_feat_sizes == [(256, 256), (128, 128), (64, 64)]


def test_a_medsam2_model_says_it_is_research_only(tmp_path, monkeypatch):
    built, job = _train(monkeypatch, tmp_path, {"model_size": "medsam2"})
    assert built == ["medsam2"]
    assert job["status"] == "done", job.get("message")
    assert job["model"]["model_size"] == "medsam2"
    assert job["model"]["research_only"] is True
    assert job["model"]["base_checkpoint"] == "MedSAM2_latest.pt"
    assert finetune.model_size(MODEL_ID) == "medsam2"
    _, small = _train(monkeypatch, tmp_path, {"model_size": "small"})
    assert small["model"]["research_only"] is False
