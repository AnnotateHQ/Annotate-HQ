"""Checkpoints are used only when they are the published files, and the
service reports itself healthy only once its checkpoint has been verified."""

import hashlib
from pathlib import Path

import pytest

import checkpoints


def _source(tmp_path: Path, body: bytes) -> tuple[str, str]:
    src = tmp_path / "published.pt"
    src.write_bytes(body)
    return src.as_uri(), hashlib.sha256(body).hexdigest()


def test_a_download_that_matches_is_kept(tmp_path):
    url, sha = _source(tmp_path, b"weights" * 1000)
    target = tmp_path / "ckpt" / "model.pt"
    assert checkpoints.ensure(url, target, sha) == target
    assert target.read_bytes() == b"weights" * 1000
    assert not target.with_name("model.pt.partial").exists()


def test_a_download_that_does_not_match_is_thrown_away(tmp_path):
    url, _ = _source(tmp_path, b"tampered")
    target = tmp_path / "ckpt" / "model.pt"
    with pytest.raises(checkpoints.ChecksumMismatch):
        checkpoints.ensure(url, target, "0" * 64)
    assert not target.exists()
    assert not target.with_name("model.pt.partial").exists()


def test_a_file_on_disk_that_does_not_match_is_replaced(tmp_path):
    url, sha = _source(tmp_path, b"the real one")
    target = tmp_path / "ckpt" / "model.pt"
    target.parent.mkdir()
    target.write_bytes(b"swapped in on the volume")
    checkpoints.ensure(url, target, sha)
    assert target.read_bytes() == b"the real one"


def test_a_verified_file_is_not_hashed_again(tmp_path, monkeypatch):
    url, sha = _source(tmp_path, b"once")
    target = tmp_path / "ckpt" / "model.pt"
    checkpoints.ensure(url, target, sha)
    calls = []
    monkeypatch.setattr(checkpoints, "sha256_of", lambda p: calls.append(p) or sha)
    checkpoints.ensure(url, target, sha)
    assert calls == []
    # After forget() (called when the file is deleted or replaced), it is
    # hashed again.
    checkpoints.forget(target)
    checkpoints.ensure(url, target, sha)
    assert calls == [target]


def test_one_file_being_fetched_does_not_block_another(tmp_path):
    """Each file has its own lock, so a workspace on the small model never
    waits for the large model's download or hash check (minutes on a fresh
    volume)."""
    url, sha = _source(tmp_path, b"small weights")
    small = tmp_path / "ckpt" / "small.pt"
    with checkpoints._lock_for(tmp_path / "ckpt" / "large.pt"):  # large busy
        assert checkpoints.ensure(url, small, sha) == small


def test_an_unknown_checkpoint_needs_its_hash():
    with pytest.raises(checkpoints.ChecksumMismatch):
        checkpoints.expected_sha256("someone_elses_model.pt", None)
    assert checkpoints.expected_sha256("x.pt", "A" * 64) == "a" * 64
    assert checkpoints.expected_sha256("sam2.1_hiera_large.pt", None).startswith("2647878d")


def test_health_is_503_until_the_checkpoint_is_verified(monkeypatch):
    import app
    import model_loading

    client = app.app.test_client()
    monkeypatch.setitem(model_loading._prep, "state", "starting")
    r = client.get("/health")
    assert r.status_code == 503
    assert r.get_json()["status"] == "starting"
    monkeypatch.setitem(model_loading._prep, "state", "ready")
    monkeypatch.setitem(model_loading._prep, "detail", "")
    r = client.get("/health")
    assert r.status_code == 200
    assert r.get_json()["status"] == "healthy"


def test_a_model_load_waiting_on_the_start_up_fetch_is_refused_at_once(monkeypatch):
    import model_loading

    monkeypatch.setattr(model_loading, "_prep_running", True)
    monkeypatch.setitem(model_loading._prep, "state", "starting")
    monkeypatch.setattr(model_loading, "_loaded", {})
    fetched = []
    monkeypatch.setattr(model_loading, "_fetch_main_checkpoint", lambda: fetched.append(1))
    assert model_loading.load_base("image", "large") is False
    assert fetched == []


def test_a_refusal_during_the_start_up_check_asks_to_retry(monkeypatch):
    """While the checkpoint is being checked, a refusal asks to retry, so the
    page retries instead of failing a propagation whose clip it has sent."""
    import app
    import model_loading
    from http_helpers import model_not_loaded

    with app.app.test_request_context():
        monkeypatch.setitem(model_loading._prep, "state", "starting")
        response, status = model_not_loaded("Video model")
        assert status == 503
        assert response.headers["Retry-After"] == "5"
        assert response.get_json()["retry_after"] == 5
        assert response.get_json()["code"] == "ai_starting"
        monkeypatch.setitem(model_loading._prep, "state", "ready")
        response, status = model_not_loaded("Video model")
        assert status == 503
        assert response.get_json() == {
            "error": "Video model not loaded",
            "code": "model_not_loaded",
        }
