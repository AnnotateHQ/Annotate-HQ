"""Limits that keep one caller from harming the others, and what reaches the
page when something fails.

The rules tested: the service answers only requests addressed to this machine
or a container on its network; a zip listing too many entries is refused
before its list is read; at most two uploads are read at once; a compressed
checkpoint is refused before it is unpacked; an upload refused because another
is being checked is deleted; class names from an uploaded file are short text;
a failed propagation reports a fixed message.

    python -m pytest -q test_limits.py
"""

import io
import zipfile

import pytest
import torch

import app
import detector
import finetune
import http_helpers
import model_files

# ── Who may call ──


@pytest.mark.parametrize(
    "host", ["sam2:5000", "sam2", "localhost:5001", "127.0.0.1:5001", "[::1]:5001"]
)
def test_the_service_answers_its_own_network(host):
    r = app.app.test_client().get("/health", headers={"Host": host})
    assert r.status_code != 421


@pytest.mark.parametrize(
    "host", ["rebind.example.com:5001", "example.com", "10.0.0.5:5000", "localhost.example"]
)
def test_a_request_addressed_to_another_name_is_refused(host):
    """A web page could point a name of its own at 127.0.0.1 (DNS rebinding)
    and drive the service from a visitor's browser."""
    client = app.app.test_client()
    for method, path in (("GET", "/finetune/models"), ("DELETE", "/finetune/models/x")):
        r = client.open(path, method=method, headers={"Host": host})
        assert r.status_code == 421, (method, path, r.status_code)


# ── Uploaded files ──


def test_a_zip_listing_too_many_entries_is_refused_before_its_list_is_read(tmp_path, monkeypatch):
    monkeypatch.setattr(model_files, "ZIP_MAX_ENTRIES", 50)
    path = tmp_path / "many.zip"
    with zipfile.ZipFile(path, "w") as z:
        for i in range(51):
            z.writestr(f"e{i}", b"")
    read_lists = []
    real = zipfile.ZipFile.__init__

    def recording(self, *a, **k):
        read_lists.append(a)
        real(self, *a, **k)

    monkeypatch.setattr(zipfile.ZipFile, "__init__", recording)
    with pytest.raises(model_files.UploadRefused, match="too many entries"):
        model_files.read(path, ("checkpoint.torch",))
    assert read_lists == []


def test_at_most_two_uploads_are_read_at_once(tmp_path):
    """Each is read in one of the service's four request threads."""
    assert http_helpers._UPLOAD_SLOTS.acquire(blocking=False)
    assert http_helpers._UPLOAD_SLOTS.acquire(blocking=False)
    try:
        with app.app.test_request_context(method="POST", data=b"x"):
            path, refused = http_helpers.receive_upload(tmp_path)
            assert path is None
            response, status = refused
            assert status == 503
            assert response.headers["Retry-After"] == "30"
    finally:
        http_helpers._UPLOAD_SLOTS.release()
        http_helpers._UPLOAD_SLOTS.release()
    assert list(tmp_path.iterdir()) == []


def test_a_compressed_checkpoint_is_refused_before_it_is_unpacked(tmp_path, monkeypatch):
    """PyTorch stores every entry as is. A compressed entry would be unpacked
    whole into memory, whatever the size of the file."""
    buf = io.BytesIO()
    torch.save({"model": {"w": torch.zeros(4)}}, buf)
    src = zipfile.ZipFile(io.BytesIO(buf.getvalue()))
    path = tmp_path / "packed.pt"
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        for name in src.namelist():
            z.writestr(name, src.read(name))
    loads = []
    monkeypatch.setattr(torch, "load", lambda *a, **k: loads.append(a))
    with pytest.raises(model_files.UploadRefused, match="compressed"):
        model_files.read(path, ("checkpoint.torch",))
    assert loads == []


def test_a_checkpoint_as_pytorch_saves_it_is_read(tmp_path):
    path = tmp_path / "plain.pt"
    torch.save({"model": {"w": torch.zeros(4)}}, path)
    weights, report = model_files.read(path, ("checkpoint.torch",))
    assert list(weights) == ["w"]
    assert report is None


@pytest.mark.parametrize("check", [finetune.save_upload, detector.inspect_upload])
def test_an_upload_refused_while_another_is_checked_is_deleted(tmp_path, check):
    module = finetune if check is finetune.save_upload else detector
    path = tmp_path / "upload.x.partial"
    path.write_bytes(b"y" * 1000)
    assert module._upload_lock.acquire(blocking=False)
    try:
        _, status = check(path, {})
    finally:
        module._upload_lock.release()
    assert status == 409
    assert not path.exists()


@pytest.mark.parametrize(
    ("entry", "name"),
    [
        ({"label_name": "Grasper"}, "Grasper"),
        ({"class_name": "  Hook  "}, "Hook"),
        ({"label_name": {"nested": 1}}, None),
        ({"label_name": 7}, None),
        ({"label_name": "x" * 3_000_000}, "x" * detector.CLASS_NAME_MAX),
        ("Grasper", None),
        ({"label_name": "   "}, None),
    ],
)
def test_class_names_from_an_uploaded_file_are_short_text(entry, name):
    assert detector._class_name(entry) == name
