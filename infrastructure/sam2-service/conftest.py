"""Shared set-up for the SAM2 service's tests.

The model store and the checkpoint folder are temporary directories, set here
before any test module imports the service: inside the service container the
default store is the volume with the models users trained, and no test may
write to it or delete from it.
"""

import os
import sys
import tempfile
import types

import pytest

os.environ["SAM2_FINETUNE_DIR"] = tempfile.mkdtemp(prefix="annotatehq-ft-test-")
os.environ["SAM2_CHECKPOINT_DIR"] = tempfile.mkdtemp(prefix="annotatehq-ckpt-test-")


@pytest.fixture
def fake_sam2_predictor(monkeypatch):
    """A stand-in for SAM2's image predictor class, so the pool can make
    predictors with no checkpoint and without the sam2 package."""
    fake = types.ModuleType("sam2.sam2_image_predictor")
    fake.SAM2ImagePredictor = lambda base: types.SimpleNamespace(model=base)
    monkeypatch.setitem(sys.modules, "sam2.sam2_image_predictor", fake)
    return fake


@pytest.fixture(autouse=True)
def no_checkpoint_downloads(monkeypatch):
    """Keep tests from downloading base model checkpoints (hundreds of
    megabytes): any requested base model is reported as not ready."""
    import model_loading

    def not_ready():
        raise model_loading.CheckpointNotReady("not fetched in tests")

    monkeypatch.setattr(model_loading, "download_checkpoint", not_ready)
    monkeypatch.setattr(model_loading, "ensure_small_checkpoint", not_ready)
    monkeypatch.setattr(model_loading, "_fetch_surgisam2_checkpoint", not_ready)


@pytest.fixture(autouse=True)
def no_editor_use_left_over():
    """Each test starts with no AI use noted: a request of AI Segment in one
    test would otherwise make the trainings of the next ones wait."""
    import editor_use

    editor_use.forget()
    yield
    editor_use.forget()
