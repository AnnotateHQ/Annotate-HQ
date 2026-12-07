"""Fine-tuned models in use: their cached predictors are built once, refused
when the weights do not fit, and dropped when a run keeps no model. A small
linear layer stands in for SAM2."""

import threading
import time
import uuid

import numpy as np
import pytest
import torch

import app
import finetune
import http_helpers
import jobs
import model_loading
import model_store

MODEL_ID = str(uuid.uuid4())


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setattr(finetune, "STORE", model_store.ModelStore(tmp_path, ".torch"))
    monkeypatch.setattr(finetune, "_predictor_cache", finetune.OrderedDict())
    monkeypatch.setattr(finetune, "_finetuned_video_predictors", finetune.OrderedDict())
    return finetune.STORE


def _checkpoint(store, weights: dict) -> None:
    torch.save(weights, store.new_checkpoint(MODEL_ID))


def test_a_fine_tuned_image_predictor_is_built_once_for_concurrent_callers(store, monkeypatch):
    _checkpoint(store, torch.nn.Linear(2, 2).state_dict())
    builds = []

    def slow_build(*_a, **_k):
        builds.append(1)
        time.sleep(0.3)
        return torch.nn.Linear(2, 2)

    monkeypatch.setattr(finetune, "build_model", slow_build)
    monkeypatch.setattr(finetune, "image_predictor", lambda model: ("predictor", model))
    got = []
    threads = [
        threading.Thread(target=lambda: got.append(finetune.get_finetuned_predictor(MODEL_ID)))
        for _ in range(3)
    ]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert builds == [1]
    assert len(got) == 3
    assert got[0] is got[1] is got[2]


class _Predictor:
    """A stand-in image predictor whose set_image runs ``on_image``."""

    def __init__(self, on_image):
        self.on_image = on_image

    def set_image(self, image):
        self.on_image()

    def predict(self, **_k):
        return np.zeros((1, 2, 2), bool), np.ones(1), None


def _cached(store, model_id, predictor):
    store.write_meta({"model_id": model_id, "workspace_id": "w", "name": model_id})
    finetune._predictor_cache[model_id] = (predictor, threading.Lock())


def test_one_fine_tuned_model_does_not_wait_for_another(store):
    other = str(uuid.uuid4())
    second_started = threading.Event()
    waited: list[bool] = []
    _cached(store, MODEL_ID, _Predictor(lambda: waited.append(second_started.wait(2))))
    _cached(store, other, _Predictor(second_started.set))
    image = np.zeros((2, 2, 3), np.uint8)
    first = threading.Thread(
        target=finetune.predict_with_model, args=(MODEL_ID, image, [[0, 0]], [1])
    )
    first.start()
    time.sleep(0.1)
    finetune.predict_with_model(other, image, [[0, 0]], [1])
    first.join()
    assert waited == [True]


def test_one_fine_tuned_model_serves_one_request_at_a_time(store):
    running, most = [0], [0]

    def on_image():
        running[0] += 1
        most[0] = max(most[0], running[0])
        time.sleep(0.05)
        running[0] -= 1

    _cached(store, MODEL_ID, _Predictor(on_image))
    image = np.zeros((2, 2, 3), np.uint8)
    threads = [
        threading.Thread(target=finetune.predict_with_model, args=(MODEL_ID, image, [[0, 0]], [1]))
        for _ in range(4)
    ]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert most == [1]


def test_a_fine_tuned_model_is_built_only_with_memory_to_spare(store, monkeypatch):
    _checkpoint(store, torch.nn.Linear(2, 2).state_dict())
    builds = []
    monkeypatch.setattr(
        finetune, "build_model", lambda *a, **k: builds.append(1) or torch.nn.Linear(2, 2)
    )
    monkeypatch.setattr(finetune, "image_predictor", lambda model: ("predictor", model))
    monkeypatch.setattr(finetune.memory, "has_memory_headroom", lambda: False)
    with pytest.raises(finetune.NoRoom):
        finetune.get_finetuned_predictor(MODEL_ID)
    assert builds == []
    # Memory comes back once the oldest cached model is dropped.
    older, newer = str(uuid.uuid4()), str(uuid.uuid4())
    finetune._predictor_cache.update(
        {older: ("p", threading.Lock()), newer: ("p", threading.Lock())}
    )
    monkeypatch.setattr(
        finetune.memory, "has_memory_headroom", lambda: older not in finetune._predictor_cache
    )
    predictor, _lock = finetune.get_finetuned_predictor(MODEL_ID)
    assert predictor[0] == "predictor"
    assert list(finetune._predictor_cache) == [newer, MODEL_ID]


def test_no_memory_for_a_fine_tuned_model_is_busy_retry(store, monkeypatch):
    def no_room(_model_id):
        raise finetune.NoRoom("full")

    import base64
    import io

    from PIL import Image

    png = io.BytesIO()
    Image.new("RGB", (8, 8)).save(png, format="PNG")
    monkeypatch.setattr(finetune, "get_finetuned_predictor", no_room)
    resp = app.app.test_client().post(
        "/segment/point",
        json={
            "image": base64.b64encode(png.getvalue()).decode(),
            "points": [[1, 2]],
            "finetune_model_id": MODEL_ID,
        },
    )
    assert resp.status_code == 503
    assert resp.get_json()["retry_after"] == 5


def test_a_fine_tuned_video_predictor_whose_weights_do_not_fit_is_refused(store, monkeypatch):
    monkeypatch.setattr(finetune, "build_model", lambda *a, **k: torch.nn.Linear(2, 2))
    _checkpoint(store, {"weight": torch.zeros(2, 2)})  # the bias is missing
    assert finetune.get_finetuned_video_predictor(MODEL_ID) is None
    _checkpoint(store, torch.nn.Linear(2, 2).state_dict())
    assert isinstance(finetune.get_finetuned_video_predictor(MODEL_ID), torch.nn.Linear)


def test_a_run_that_keeps_no_model_drops_its_cached_predictors(store, monkeypatch):
    other = str(uuid.uuid4())
    finetune._predictor_cache.update({MODEL_ID: "image", other: "image"})
    finetune._finetuned_video_predictors.update({MODEL_ID: "video", other: "video"})

    def fail(*_a):
        raise RuntimeError("no room")

    monkeypatch.setattr(finetune, "_build_trainable_predictor", fail)
    monkeypatch.setitem(finetune.JOBS.jobs, "job", {"job_id": "job", "status": "queued"})
    jobs.TRAINING_SLOT.acquire()
    samples = [(np.zeros((8, 8, 3), np.uint8), np.ones((8, 8), np.uint8))] * 2
    finetune._train("job", samples, [], {"model_id": MODEL_ID, "epochs": 1})
    assert finetune.JOBS.jobs["job"]["status"] == "error"
    assert not jobs.TRAINING_SLOT.locked()
    assert list(finetune._predictor_cache) == [other]
    assert list(finetune._finetuned_video_predictors) == [other]


def test_a_fine_tune_started_without_an_epoch_cap_gets_the_trainers_own(monkeypatch):
    seen = {}

    def start(_images, _masks, params, _clip):
        seen.update(params)
        return {"job_id": "job"}, 202

    monkeypatch.setattr(finetune, "start_finetune", start)
    app.app.test_client().post("/finetune/start", json={"images": [], "masks": []})
    assert seen["epochs"] == 40


@pytest.mark.parametrize("action", ["activate", "delete"])
def test_another_workspaces_model_is_reported_as_missing(store, action):
    _checkpoint(store, torch.nn.Linear(2, 2).state_dict())
    store.write_meta({"model_id": MODEL_ID, "workspace_id": "mine", "name": "Tools"})
    client = app.app.test_client()
    if action == "activate":
        resp = client.post(f"/finetune/models/{MODEL_ID}/active", json={"workspace_id": "theirs"})
    else:
        resp = client.delete(f"/finetune/models/{MODEL_ID}", json={"workspace_id": "theirs"})
    assert resp.status_code == 404
    assert resp.get_json() == {"error": "Model not found", "code": "model_not_found"}
    assert store.meta(MODEL_ID)["workspace_id"] == "mine"
    assert store.checkpoint_path(MODEL_ID) is not None


def test_starting_a_fine_tune_loads_no_base_model(monkeypatch):
    loads = []
    monkeypatch.setattr(model_loading, "load_base", lambda *a: loads.append(a) or True)
    resp = app.app.test_client().post("/finetune/start", json={"images": [], "masks": []})
    assert resp.status_code == 400
    assert loads == []


def test_a_model_download_is_a_zip_built_outside_memory_and_left_nowhere(store):
    import io
    import json
    import zipfile

    _checkpoint(store, torch.nn.Linear(2, 2).state_dict())
    store.write_meta({"model_id": MODEL_ID, "workspace_id": "w", "name": "Tools"})
    before = sorted(p.name for p in store.directory.iterdir())
    # Streamed from a file, not from a buffer the size of the model.
    with app.app.test_request_context():
        direct = http_helpers.send_model_zip(store.new_checkpoint(MODEL_ID), "c", {}, "m.zip")
        assert not isinstance(direct.response.file, io.BytesIO)
        assert direct.response.file.fileno() >= 0
        direct.close()
    resp = app.app.test_client().get(f"/finetune/models/{MODEL_ID}/download")
    assert resp.status_code == 200
    data = resp.get_data()
    resp.close()
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        assert sorted(z.namelist()) == ["checkpoint.torch", "training_report.json"]
        assert json.loads(z.read("training_report.json"))["name"] == "Tools"
    assert sorted(p.name for p in store.directory.iterdir()) == before


def test_the_hydra_lock_covers_composing_the_config_only(monkeypatch, tmp_path):
    import sys
    import types

    seen = []

    class Model(torch.nn.Module):
        def load_state_dict(self, state, *a, **k):
            seen.append(("load", model_loading._hydra_build_lock.locked()))

        def to(self, device):
            seen.append(("to", model_loading._hydra_build_lock.locked()))
            return self

    class Context:
        def __init__(self, **_k):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    hydra = types.ModuleType("hydra")
    hydra.initialize_config_dir = Context
    hydra.compose = lambda **_k: types.SimpleNamespace(model={})
    global_hydra = types.ModuleType("hydra.core.global_hydra")
    global_hydra.GlobalHydra = types.SimpleNamespace(
        instance=lambda: types.SimpleNamespace(clear=lambda: None)
    )
    utils = types.ModuleType("hydra.utils")

    def instantiate(*_a, **_k):
        seen.append(("build", model_loading._hydra_build_lock.locked()))
        return Model()

    utils.instantiate = instantiate
    omegaconf = types.ModuleType("omegaconf")
    omegaconf.OmegaConf = types.SimpleNamespace(resolve=lambda cfg: None)
    for name, module in (
        ("hydra", hydra),
        ("hydra.core", types.ModuleType("hydra.core")),
        ("hydra.core.global_hydra", global_hydra),
        ("hydra.utils", utils),
        ("omegaconf", omegaconf),
    ):
        monkeypatch.setitem(sys.modules, name, module)
    monkeypatch.setattr(model_loading, "_get_sam2_config_dir", lambda: str(tmp_path))
    monkeypatch.setattr(model_loading.torch, "load", lambda *a, **k: {"model": {}})

    model_loading.build_sam2_model("cfg", "ckpt.pt", "cpu")
    assert seen == [("build", True), ("load", False), ("to", False)]
