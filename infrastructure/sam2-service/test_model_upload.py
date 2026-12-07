"""Uploaded models: a user's own SAM2 or YOLOX checkpoint.

The rules tested: a file is only ever read as weights (a file that contains
code is refused, never run); its weights must fit the model it is declared
as, and the refusal names the size it looks like instead; a download from
Annotate HQ is read together with its training report; a YOLOX file's size
and classes come from its weights, and it is stored only once a label is
chosen for at least one class; a model keeps the description it is given,
which its own workspace may change. The tests run without SAM2 installed (a
stand-in model replaces it) and with YOLOX's tiny network; the model store is
a temporary directory.

    python -m pytest -q test_model_upload.py
"""

import io
import json
import os
import zipfile
from pathlib import Path

import pytest
import torch

import app
import detector
import finetune
import model_files
import model_store

WS = "11111111-2222-4333-8444-555555555555"


# ── Reading a file ──


class _Evil:
    def __reduce__(self):
        return (os.system, ("touch /tmp/annotatehq-upload-ran",))


def test_a_file_containing_code_is_refused_and_never_run(tmp_path):
    Path("/tmp/annotatehq-upload-ran").unlink(missing_ok=True)
    path = tmp_path / "evil.pt"
    torch.save({"model": _Evil()}, path)
    with pytest.raises(model_files.UploadRefused, match="could run code"):
        model_files.read(path, ("checkpoint.torch",))
    assert not Path("/tmp/annotatehq-upload-ran").exists()


@pytest.mark.parametrize(
    "held",
    [
        lambda w: {"model": w, "epoch": 3},
        lambda w: {"state_dict": w},
        lambda w: w,
        lambda w: {f"module.{k}": v for k, v in w.items()},
    ],
)
def test_the_weights_are_found_however_they_were_saved(tmp_path, held):
    weights = {"a.weight": torch.ones(2, 2), "a.bias": torch.zeros(2)}
    path = tmp_path / "m.pt"
    torch.save(held(weights), path)
    got, report = model_files.read(path, ("checkpoint.torch",))
    assert report is None
    assert set(got) == set(weights)
    assert torch.equal(got["a.weight"], weights["a.weight"])


def test_a_file_with_no_weights_is_refused(tmp_path):
    path = tmp_path / "m.pt"
    torch.save({"epoch": 3, "note": "nothing"}, path)
    with pytest.raises(model_files.UploadRefused, match="no model weights"):
        model_files.read(path, ("checkpoint.torch",))


def test_an_annotatehq_download_is_read_with_its_report(tmp_path):
    inner = io.BytesIO()
    torch.save({"a.weight": torch.ones(1)}, inner)
    path = tmp_path / "export.zip"
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("checkpoint.torch", inner.getvalue())
        z.writestr("training_report.json", json.dumps({"model_size": "large", "name": "Tools"}))
    weights, report = model_files.read(path, ("checkpoint.torch",))
    assert list(weights) == ["a.weight"]
    assert report == {"model_size": "large", "name": "Tools"}
    assert [p.name for p in tmp_path.iterdir()] == ["export.zip"]


@pytest.mark.parametrize(
    ("inner", "asked_for", "told"),
    [
        (
            "checkpoint.torch",
            "yolox_model.pth",
            "This file is a SAM2 model. Upload it as a SAM2 model.",
        ),
        (
            "yolox_model.pth",
            "checkpoint.torch",
            "This file is a YOLOX detector. Upload it as a detector.",
        ),
        ("weights.bin", "checkpoint.torch", "This download has a different kind of model."),
    ],
)
def test_a_download_sent_to_the_wrong_kind_says_where_it_goes(tmp_path, inner, asked_for, told):
    path = tmp_path / "export.zip"
    with zipfile.ZipFile(path, "w") as z:
        z.writestr(inner, b"weights")
        z.writestr("training_report.json", json.dumps({"name": "Tools"}))
    with pytest.raises(model_files.UploadRefused) as refused:
        model_files.read(path, (asked_for,))
    assert str(refused.value) == told
    assert [p.name for p in tmp_path.iterdir()] == ["export.zip"]


def test_a_body_is_received_whole_or_not_at_all(tmp_path):
    got = model_files.receive(io.BytesIO(b"x" * 100), 100, tmp_path)
    assert got.read_bytes() == b"x" * 100
    with pytest.raises(model_files.UploadRefused, match="whole"):
        model_files.receive(io.BytesIO(b"x" * 50), 100, tmp_path)
    with pytest.raises(model_files.UploadRefused, match="2 GB"):
        model_files.receive(io.BytesIO(b""), model_files.UPLOAD_MAX_BYTES + 1, tmp_path)
    assert [p for p in tmp_path.iterdir() if p.suffix == ".partial" and p != got] == []


def _export(path, report: bytes, checkpoint: bytes, method=zipfile.ZIP_DEFLATED) -> None:
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("checkpoint.torch", checkpoint, compress_type=method)
        z.writestr("training_report.json", report, compress_type=zipfile.ZIP_DEFLATED)


def test_a_download_whose_report_expands_too_far_is_refused(tmp_path):
    path = tmp_path / "bomb.zip"
    _export(path, b" " * (model_files.REPORT_MAX_BYTES + 1), b"weights")
    assert path.stat().st_size < 100_000  # a small zip, a large report
    with pytest.raises(model_files.UploadRefused, match=r"report .* too large"):
        model_files.read(path, ("checkpoint.torch",))
    assert [p.name for p in tmp_path.iterdir()] == ["bomb.zip"]


def test_a_download_whose_model_expands_past_the_limit_is_refused(tmp_path, monkeypatch):
    monkeypatch.setattr(model_files, "UPLOAD_MAX_BYTES", 1000)
    path = tmp_path / "bomb.zip"
    _export(path, b"{}", b"\0" * 5000)
    assert path.stat().st_size < 1000
    with pytest.raises(model_files.UploadRefused, match="larger than"):
        model_files.read(path, ("checkpoint.torch",))
    assert [p.name for p in tmp_path.iterdir()] == ["bomb.zip"]


def test_a_damaged_download_is_refused_with_a_reason(tmp_path):
    payload = os.urandom(5000)
    path = tmp_path / "damaged.zip"
    _export(path, b"{}", payload, method=zipfile.ZIP_STORED)
    data = bytearray(path.read_bytes())
    start = data.index(payload)
    data[start + 100 : start + 120] = bytes(20)
    path.write_bytes(bytes(data))
    with pytest.raises(model_files.UploadRefused, match="damaged"):
        model_files.read(path, ("checkpoint.torch",))
    assert [p.name for p in tmp_path.iterdir()] == ["damaged.zip"]


# ── A SAM2 model (a small stand-in for SAM2's architecture) ──


class _Stand(torch.nn.Module):
    def __init__(self, width):
        super().__init__()
        self.layer = torch.nn.Linear(width, width)


@pytest.fixture
def sam2_store(tmp_path, monkeypatch):
    """SAM2 built as a stand-in: Small is 4 wide, Large 8 wide."""
    monkeypatch.setattr(finetune, "STORE", model_store.ModelStore(tmp_path, ".torch"))
    monkeypatch.setattr(finetune, "RESEARCH_MODELS", False)
    widths = {"small": 4, "large": 8, "tiny": 4, "base_plus": 6, "medsam2": 4}
    built = []

    def build(size, device, extra=None, *, base_weights=True):
        built.append((size, base_weights))
        return _Stand(widths[size])

    monkeypatch.setattr(finetune, "build_model", build)
    return built


def _sam2_file(tmp_path, width, name="m.pt"):
    path = tmp_path / name
    torch.save({"model": _Stand(width).state_dict()}, path)
    return path


def _upload(path, size, **extra):
    body, code = finetune.save_upload(
        path,
        {
            "workspace_id": WS,
            "label_id": "lab",
            "label_name": "Tools",
            "model_size": size,
            "filename": "m.pt",
            **extra,
        },
    )
    return code, body


def test_a_sam2_file_that_fits_is_kept_and_can_be_put_to_use(tmp_path, sam2_store):
    code, body = _upload(_sam2_file(tmp_path, 4), "small", active=True, name="Mine")
    assert code == 201, body
    model = body["model"]
    assert (model["model_size"], model["uploaded"], model["active"], model["name"]) == (
        "small",
        True,
        True,
        "Mine",
    )
    assert model["best_iou"] is None
    assert model["source_file"] == "m.pt"
    # Built as an architecture only: no base checkpoint fetched.
    assert sam2_store == [("small", False)]
    assert finetune.is_uploaded(model["model_id"])
    assert finetune.model_size(model["model_id"]) == "small"
    saved = torch.load(finetune.STORE.checkpoint_path(model["model_id"]), weights_only=True)
    assert set(saved) == {"layer.weight", "layer.bias"}
    # The file sent is not left behind.
    assert not (tmp_path / "m.pt").exists()


def test_a_sam2_file_of_another_size_is_refused_saying_what_it_looks_like(
    tmp_path, sam2_store, monkeypatch
):
    monkeypatch.setattr(finetune, "guess_size", lambda w: "small")
    code, body = _upload(_sam2_file(tmp_path, 4), "large")
    assert code == 400
    assert body["error"].startswith("These weights do not fit SAM2 Large (")
    assert "They look like SAM2 Small." in body["error"]
    assert finetune.STORE.list() == []


def test_medsam2_is_offered_only_where_research_models_are_on(tmp_path, sam2_store, monkeypatch):
    assert "medsam2" not in finetune.uploadable_sizes()
    assert _upload(_sam2_file(tmp_path, 4), "medsam2")[0] == 400
    monkeypatch.setattr(finetune, "RESEARCH_MODELS", True)
    code, body = _upload(_sam2_file(tmp_path, 4), "medsam2")
    assert code == 201
    assert body["model"]["research_only"] is True


def test_every_sam2_size_may_be_uploaded_but_only_some_trained():
    assert finetune.uploadable_sizes()[:2] == ["small", "large"]
    assert {"tiny", "base_plus"} <= set(finetune.uploadable_sizes())
    assert not {"tiny", "base_plus"} & set(finetune.trainable_sizes())
    with pytest.raises(ValueError, match="uploaded whole"):
        finetune._ensure_checkpoint("tiny")


def test_a_download_from_annotatehq_says_its_own_size(tmp_path, sam2_store):
    inner = io.BytesIO()
    torch.save(_Stand(8).state_dict(), inner)
    path = tmp_path / "export.zip"
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("checkpoint.torch", inner.getvalue())
        z.writestr("training_report.json", json.dumps({"model_size": "large", "name": "Tools v2"}))
    code, body = _upload(path, "small", name="")
    assert code == 201, body
    assert body["model"]["model_size"] == "large"
    assert body["model"]["name"] == "Tools v2"


def test_a_detector_sent_as_sam2_is_told_so(tmp_path, sam2_store):
    path = tmp_path / "det.pt"
    torch.save({"model": {"head.cls_preds.0.weight": torch.ones(3, 2, 1, 1)}}, path)
    code, body = _upload(path, "small")
    assert code == 400
    assert "YOLOX detector" in body["error"]


def test_the_sam2_size_is_guessed_from_the_image_encoder():
    def weights(width, blocks):
        w = {"image_encoder.trunk.patch_embed.proj.weight": torch.zeros(width, 3, 7, 7)}
        w.update(
            {f"image_encoder.trunk.blocks.{i}.norm1.weight": torch.zeros(1) for i in range(blocks)}
        )
        return w

    assert finetune.guess_size(weights(96, 16)) == "small"
    assert finetune.guess_size(weights(144, 48)) == "large"
    assert finetune.guess_size(weights(112, 24)) == "base_plus"
    assert finetune.guess_size(weights(96, 12)) == "tiny"
    assert finetune.guess_size({"other": torch.zeros(1)}) is None


# ── A YOLOX detector (the tiny network, real) ──


@pytest.fixture
def det_store(tmp_path, monkeypatch):
    monkeypatch.setattr(detector, "STORE", model_store.ModelStore(tmp_path, ".pth"))
    monkeypatch.setattr(detector, "PENDING", tmp_path / "pending")
    return tmp_path


def _yolox_file(tmp_path, size="tiny", classes=3):
    path = tmp_path / "yolox.pth"
    torch.save({"model": detector.build(size, classes).state_dict(), "start_epoch": 300}, path)
    return path


def test_a_yolox_file_says_its_size_and_classes_then_waits_for_labels(det_store):
    info, code = detector.inspect_upload(
        _yolox_file(det_store), {"workspace_id": WS, "filename": "y.pth"}
    )
    assert code == 200, info
    assert (info["model_size"], info["num_classes"], info["class_names"]) == ("tiny", 3, None)
    assert detector.STORE.list() == []
    # Stored only with a label for at least one class, and only by its own workspace.
    labels = [None, {"label_id": "lab-b", "label_name": "Scissors"}, None]
    assert (
        detector.finish_upload(info["pending_id"], {"workspace_id": WS, "classes": [None] * 3})[1]
        == 400
    )
    assert (
        detector.finish_upload(info["pending_id"], {"workspace_id": "other", "classes": labels})[1]
        == 404
    )
    assert (
        detector.finish_upload(info["pending_id"], {"workspace_id": WS, "classes": labels[:2]})[1]
        == 400
    )
    body, code = detector.finish_upload(
        info["pending_id"], {"workspace_id": WS, "classes": labels, "name": "Mine"}
    )
    assert code == 201, body
    model = body["model"]
    assert [c["label_id"] for c in model["classes"]] == [None, "lab-b", None]
    assert (model["kind"], model["uploaded"], model["model_size"], model["name"]) == (
        "detector",
        True,
        "tiny",
        "Mine",
    )
    assert [m["model_id"] for m in detector.STORE.list()] == [model["model_id"]]
    assert list((det_store / "pending").iterdir()) == []
    # It loads for detection, like a trained detector.
    _net, n = detector._model(model["model_id"], "cpu")
    assert n == 3


def test_an_80_class_file_is_offered_cocos_names_as_a_hint(det_store):
    info, code = detector.inspect_upload(_yolox_file(det_store, classes=80), {"workspace_id": WS})
    assert code == 200
    assert info["names_from"] == "coco"
    assert info["class_names"][:2] == ["person", "bicycle"]


def test_a_yolox_file_that_does_not_fit_is_refused(det_store):
    path = det_store / "bad.pth"
    weights = detector.build("tiny", 3).state_dict()
    weights.pop(next(k for k in weights if k.startswith("head.reg_preds.")))
    torch.save(weights, path)
    info, code = detector.inspect_upload(path, {"workspace_id": WS})
    assert code == 400
    assert info["error"].startswith("These weights do not fit YOLOX-tiny (")


def test_a_waiting_file_can_be_thrown_away_by_its_workspace_only(det_store):
    info, _ = detector.inspect_upload(_yolox_file(det_store), {"workspace_id": WS})
    assert not detector.cancel_upload(info["pending_id"], "other")
    assert detector.cancel_upload(info["pending_id"], WS)
    assert list((det_store / "pending").iterdir()) == []
    assert not detector.cancel_upload("../../etc/passwd", WS)


# ── Description ──


def test_a_sam2_upload_keeps_its_description_and_its_workspace_may_change_it(tmp_path, sam2_store):
    code, body = _upload(_sam2_file(tmp_path, 4), "small", description="  Anatomy only  ")
    assert code == 201, body
    model_id = body["model"]["model_id"]
    assert body["model"]["description"] == "Anatomy only"
    client = app.app.test_client()
    url = f"/finetune/models/{model_id}/description"
    resp = client.post(url, json={"workspace_id": WS, "description": "x" * 600})
    assert resp.status_code == 200
    assert resp.get_json()["model"]["description"] == "x" * 500
    assert "training_history" not in resp.get_json()["model"]
    # Another workspace, or none, is told the model does not exist.
    for other in ("99999999-2222-4333-8444-555555555555", None):
        resp = client.post(url, json={"workspace_id": other, "description": "Mine"})
        assert resp.status_code == 404
        assert resp.get_json()["code"] == "model_not_found"
    assert finetune.STORE.meta(model_id)["description"] == "x" * 500
    # Emptied, it is removed.
    resp = client.post(url, json={"workspace_id": WS, "description": "   "})
    assert resp.get_json()["model"]["description"] is None
    assert (
        client.post(
            "/finetune/models/00000000-0000-4000-8000-000000000000/description",
            json={"workspace_id": WS, "description": "Mine"},
        ).status_code
        == 404
    )


def test_a_download_from_annotatehq_keeps_its_description_unless_another_is_given(
    tmp_path, sam2_store
):
    def export(name):
        inner = io.BytesIO()
        torch.save(_Stand(4).state_dict(), inner)
        path = tmp_path / name
        with zipfile.ZipFile(path, "w") as z:
            z.writestr("checkpoint.torch", inner.getvalue())
            z.writestr(
                "training_report.json",
                json.dumps({"model_size": "small", "description": "Anatomy only"}),
            )
        return path

    assert _upload(export("a.zip"), "auto")[1]["model"]["description"] == "Anatomy only"
    code, body = _upload(export("b.zip"), "auto", description="Liver")
    assert code == 201, body
    assert body["model"]["description"] == "Liver"


def test_a_detector_keeps_its_description_and_its_workspace_may_change_it(det_store):
    info, _ = detector.inspect_upload(_yolox_file(det_store), {"workspace_id": WS})
    assert info["description"] is None
    labels = [{"label_id": "lab-b", "label_name": "Scissors"}, None, None]
    body, code = detector.finish_upload(
        info["pending_id"], {"workspace_id": WS, "classes": labels, "description": " Tools "}
    )
    assert code == 201, body
    model_id = body["model"]["model_id"]
    assert body["model"]["description"] == "Tools"
    client = app.app.test_client()
    url = f"/detector/models/{model_id}/description"
    resp = client.post(url, json={"workspace_id": WS, "description": "Scissors only"})
    assert resp.status_code == 200
    assert resp.get_json()["model"]["description"] == "Scissors only"
    resp = client.post(
        url, json={"workspace_id": "99999999-2222-4333-8444-555555555555", "description": "x"}
    )
    assert resp.status_code == 404
    assert detector.STORE.meta(model_id)["description"] == "Scissors only"


def test_a_detector_download_offers_its_description(det_store):
    inner = io.BytesIO()
    torch.save({"model": detector.build("tiny", 3).state_dict()}, inner)
    path = det_store / "export.zip"
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("yolox_model.pth", inner.getvalue())
        z.writestr(
            "training_report.json",
            json.dumps({"kind": "detector", "name": "Tools", "description": "Scissors only"}),
        )
    info, code = detector.inspect_upload(path, {"workspace_id": WS})
    assert code == 200, info
    assert info["description"] == "Scissors only"
    labels = [{"label_id": "lab-b", "label_name": "Scissors"}, None, None]
    body, _ = detector.finish_upload(info["pending_id"], {"workspace_id": WS, "classes": labels})
    assert body["model"]["description"] == "Scissors only"
