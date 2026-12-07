"""Client-supplied model ids must never escape the finetuned-model store.

Every id-derived path goes through ModelStore.file, which only accepts the
uuid4 shape this service generates.
"""

import uuid

import finetune
import model_store


def test_traversal_and_garbage_ids_resolve_to_none():
    bad_ids = [
        "../evil",
        "..\\evil",
        "a/b",
        "a\\b",
        "",
        "MODEL",
        "00000000-0000-4000-8000-00000000000g",  # non-hex tail
        "00000000-0000-4000-8000-0000000000000",  # wrong length
        str(uuid.uuid4()).upper(),  # the service generates lowercase only
    ]
    for bad in bad_ids:
        assert finetune.STORE.file(bad, ".torch") is None, bad
        assert finetune.STORE.meta(bad) is None, bad
        assert finetune.STORE.checkpoint_path(bad) is None, bad
        assert finetune.delete_model(bad, None) is None, bad


def test_non_string_ids_resolve_to_none():
    for bad in (None, 42, ["a"], {"id": "x"}):
        assert finetune.STORE.file(bad, ".torch") is None


def test_service_minted_ids_resolve_inside_the_store():
    mid = str(uuid.uuid4())
    p = finetune.STORE.file(mid, ".torch")
    assert p is not None
    assert p.parent == finetune.STORE.directory
    assert p.name == f"{mid}.torch"


def test_decode_image_rejects_oversized_dimensions():
    """A tiny compressed file that parses to a huge canvas must be refused
    before the RGB ndarray (3 bytes/pixel) is materialised."""
    import base64
    import io

    import pytest
    from PIL import Image

    from image_utils import decode_image

    # 1x1 stays fine.
    buf = io.BytesIO()
    Image.new("RGB", (1, 1)).save(buf, format="PNG")
    ok = base64.b64encode(buf.getvalue()).decode()
    assert decode_image(ok).shape == (1, 1, 3)

    # A 9000x9000 all-black PNG compresses to a few KB but is 243 MB as RGB.
    buf = io.BytesIO()
    Image.new("1", (9000, 9000)).save(buf, format="PNG")
    bomb = base64.b64encode(buf.getvalue()).decode()
    with pytest.raises(ValueError, match="too large"):
        decode_image(bomb)


def test_concurrent_activations_neither_fail_nor_leave_two_active(tmp_path, monkeypatch):
    """Activating a model rewrites its workspace's choice. Concurrent
    activations must neither fail (on a temporary file another thread has
    already moved) nor leave more than one model active."""
    import json
    import threading

    monkeypatch.setattr(finetune, "STORE", model_store.ModelStore(tmp_path, ".torch"))
    ids = [str(uuid.uuid4()) for _ in range(4)]
    for i, mid in enumerate(ids):
        (tmp_path / f"{mid}.json").write_text(
            json.dumps(
                {
                    "model_id": mid,
                    "workspace_id": "ws",
                    "label_id": "lab",
                    "active": False,
                    "created_at": i,
                }
            )
        )
    errors = []

    def activate_repeatedly(mid):
        try:
            for _ in range(25):
                finetune.set_model_active(mid, "ws", True)
        except Exception as exc:
            errors.append(exc)

    threads = [threading.Thread(target=activate_repeatedly, args=(m,)) for m in ids]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert errors == []
    assert sum(1 for m in finetune.list_models() if m["active"]) == 1
    assert finetune.model_choice("ws")["labels"]["lab"] in ids
    assert not list(tmp_path.glob("**/*.partial"))


def test_a_model_operation_always_names_its_workspace(tmp_path, monkeypatch):
    import json

    monkeypatch.setattr(finetune, "STORE", model_store.ModelStore(tmp_path, ".torch"))
    model_id = str(uuid.uuid4())
    meta_path = tmp_path / f"{model_id}.json"
    meta_path.write_text(
        json.dumps(
            {"model_id": model_id, "workspace_id": "ws-a", "label_id": "lab", "active": False}
        )
    )
    assert finetune.delete_model(model_id, None) is False
    assert finetune.delete_model(model_id, "ws-b") is False
    assert meta_path.exists()
    assert finetune.set_model_active(model_id, None, True) is False
    activated = finetune.set_model_active(model_id, "ws-a", True)
    assert isinstance(activated, dict)
    assert activated["active"] is True
    assert finetune.delete_model(model_id, "ws-a") is True
    assert not meta_path.exists()


def test_activating_a_model_leaves_the_replaced_models_file_as_it_was(tmp_path, monkeypatch):
    """The choice is kept in a file of its own, so the replaced model's
    metadata, with its per-epoch curve, is not written again."""
    import json

    monkeypatch.setattr(finetune, "STORE", model_store.ModelStore(tmp_path, ".torch"))
    old, new = str(uuid.uuid4()), str(uuid.uuid4())
    for mid, active in ((old, True), (new, False)):
        (tmp_path / f"{mid}.json").write_text(
            json.dumps(
                {
                    "model_id": mid,
                    "workspace_id": "ws",
                    "label_id": "lab",
                    "active": active,
                    "training_history": [{"epoch": 1, "iou": 0.5}],
                }
            )
        )
    before = (tmp_path / f"{old}.json").read_text()
    finetune.set_model_active(new, "ws", True)
    assert (tmp_path / f"{old}.json").read_text() == before
    active = {m["model_id"]: m["active"] for m in finetune.list_models()}
    assert active == {old: False, new: True}
