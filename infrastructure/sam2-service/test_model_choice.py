"""Which SAM2 model a workspace uses: one model for every label, and a label's
own choice (a model, or plain SAM2) in its place. The model store is a
temporary directory.

    python -m pytest -q test_model_choice.py
"""

import json
import uuid

import pytest
import torch

import app
import finetune
import model_store

WS = "11111111-2222-4333-8444-555555555555"
OTHER_WS = "99999999-2222-4333-8444-555555555555"


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setattr(finetune, "STORE", model_store.ModelStore(tmp_path, ".torch"))
    return finetune.STORE


def _model(store, label_id=None, workspace_id=WS, active=False, created_at=0):
    model_id = str(uuid.uuid4())
    store.write_meta(
        {
            "model_id": model_id,
            "workspace_id": workspace_id,
            "label_id": label_id,
            "name": model_id[:8],
            "active": active,
            "created_at": created_at,
        }
    )
    return model_id


def _uses(model_id):
    m = next(m for m in finetune.list_models() if m["model_id"] == model_id)
    return m["active"], m["used_for_all"], m["used_for_labels"]


def test_without_a_choice_each_label_uses_its_active_model(store):
    """Models paired before the choice existed keep being used."""
    liver = _model(store, "liver", active=True)
    spare = _model(store, "liver")
    tools = _model(store, "tools", active=True)
    assert finetune.model_choice(WS) == {
        "all": None,
        "labels": {"liver": liver, "tools": tools},
        "sizes": {},
    }
    assert _uses(liver) == (True, False, ["liver"])
    assert _uses(spare) == (False, False, [])


def test_one_model_for_every_label_and_a_label_on_plain_sam2(store):
    general = _model(store)
    liver = _model(store, "liver")
    assert finetune.set_model_choice(WS, None, general) == {
        "all": general,
        "labels": {},
        "sizes": {},
    }
    finetune.set_model_choice(WS, "tools", None)
    choice = finetune.set_model_choice(WS, "liver", liver)
    assert choice == {"all": general, "labels": {"tools": None, "liver": liver}, "sizes": {}}
    assert finetune.model_choice(WS) == choice
    assert _uses(general) == (False, True, [])
    assert _uses(liver) == (True, False, ["liver"])
    # Back to the model for every label.
    assert finetune.set_model_choice(WS, "tools", None, same_as_all=True)["labels"] == {
        "liver": liver
    }


def test_a_model_can_be_chosen_for_a_label_it_was_not_trained_on(store):
    general = _model(store, "blood")
    finetune.set_model_choice(WS, "liver", general)
    assert _uses(general) == (False, False, ["liver"])


def test_stop_using_makes_the_label_use_the_model_for_every_label(store):
    general = _model(store)
    liver = _model(store, "liver")
    finetune.set_model_choice(WS, None, general)
    assert finetune.set_model_active(liver, WS, True)["active"] is True
    assert finetune.set_model_active(liver, WS, False)["active"] is False
    assert finetune.model_choice(WS) == {"all": general, "labels": {}, "sizes": {}}


def test_stop_using_leaves_another_models_choice_alone(store):
    first = _model(store, "liver")
    second = _model(store, "liver")
    finetune.set_model_active(second, WS, True)
    finetune.set_model_active(first, WS, False)
    assert finetune.model_choice(WS)["labels"] == {"liver": second}


def test_a_model_without_a_label_cannot_be_paired(store):
    general = _model(store)
    with pytest.raises(finetune.NoLabel):
        finetune.set_model_active(general, WS, True)


def test_another_workspaces_model_or_a_bad_id_is_refused(store):
    theirs = _model(store, "liver", workspace_id=OTHER_WS)
    assert finetune.set_model_choice(WS, None, theirs) is False
    assert finetune.set_model_choice(WS, "liver", str(uuid.uuid4())) is None
    assert finetune.set_model_choice("../x", None, None) is False
    assert finetune.set_model_choice(WS, "../x", None) is False
    assert finetune.model_choice("../x") is None
    assert finetune.model_choice(None) is None
    assert not (store.directory / "choices").exists()


def test_a_deleted_model_is_no_longer_chosen(store):
    general = _model(store)
    liver = _model(store, "liver")
    finetune.set_model_choice(WS, None, general)
    finetune.set_model_choice(WS, "liver", liver)
    finetune.set_model_choice(WS, "tools", None)
    assert finetune.delete_model(liver, WS) is True
    assert finetune.model_choice(WS) == {"all": general, "labels": {"tools": None}, "sizes": {}}
    assert finetune.delete_model(general, WS) is True
    # The workspace's last model: its choice file goes with it.
    assert not (store.directory / "choices" / f"{WS}.json").exists()


def test_the_choice_file_is_never_listed_as_a_model(store):
    general = _model(store)
    finetune.set_model_choice(WS, None, general)
    assert [m["model_id"] for m in finetune.list_models()] == [general]


def test_an_unreadable_choice_uses_plain_sam2(store):
    _model(store, "liver", active=True)
    path = store.directory / "choices" / f"{WS}.json"
    path.parent.mkdir()
    path.write_text("{not json")
    assert finetune.model_choice(WS) == {"all": None, "labels": {}, "sizes": {}}


def test_the_routes_read_and_set_the_choice(store):
    general = _model(store)
    client = app.app.test_client()
    resp = client.post("/finetune/choice", json={"workspace_id": WS, "model_id": general})
    assert resp.status_code == 200
    assert resp.get_json() == {"all": general, "labels": {}, "sizes": {}}
    resp = client.post(
        "/finetune/choice", json={"workspace_id": WS, "label_id": "tools", "model_id": None}
    )
    assert resp.get_json() == {"all": general, "labels": {"tools": None}, "sizes": {}}
    assert client.get(f"/finetune/choice?workspace_id={WS}").get_json() == {
        "all": general,
        "labels": {"tools": None},
        "sizes": {},
    }
    assert client.get("/finetune/choice").status_code == 400
    resp = client.post("/finetune/choice", json={"workspace_id": OTHER_WS, "model_id": general})
    assert resp.status_code == 404
    assert resp.get_json()["code"] == "model_not_found"
    resp = client.post(f"/finetune/models/{general}/active", json={"workspace_id": WS})
    assert resp.status_code == 400
    listed = client.get("/finetune/models").get_json()["models"]
    assert [(m["used_for_all"], m["active"]) for m in listed] == [(True, False)]


def test_a_deleted_workspace_loses_its_choice_sizes_included(store):
    """With no model, the choice still keeps the sizes of plain SAM2, so the
    deletion of a workspace deletes it apart from its models."""
    finetune.set_model_choice(WS, "liver", None, base_model="small")
    finetune.set_model_choice(OTHER_WS, "liver", None, base_model="small")
    client = app.app.test_client()
    resp = client.delete("/finetune/choice", json={"workspace_id": WS})
    assert resp.status_code == 200
    assert not store.choice_file(WS).exists()
    assert finetune.model_choice(WS) == {"all": None, "labels": {}, "sizes": {}}
    assert store.choice_file(OTHER_WS).exists()
    assert client.delete("/finetune/choice", json={"workspace_id": "../x"}).status_code == 400
    assert client.delete("/finetune/choice").status_code == 400


# ── The size of plain SAM2 for a label ──


def test_a_label_on_plain_sam2_can_have_its_own_size(store):
    general = _model(store)
    finetune.set_model_choice(WS, None, general)
    choice = finetune.set_model_choice(WS, "tools", None, base_model="small")
    assert choice == {"all": general, "labels": {"tools": None}, "sizes": {"tools": "small"}}
    assert finetune.model_choice(WS) == choice
    # Plain SAM2 without a size: the workspace's size.
    assert finetune.set_model_choice(WS, "tools", None)["sizes"] == {}


def test_a_size_needs_no_fine_tuned_model_and_outlives_the_last_one(store):
    assert finetune.set_model_choice(WS, "blood", None, base_model="large")["sizes"] == {
        "blood": "large"
    }
    liver = _model(store, "liver")
    finetune.set_model_choice(WS, "liver", liver)
    assert finetune.delete_model(liver, WS) is True
    # The choice file stays for the size it gives.
    assert finetune.model_choice(WS) == {
        "all": None,
        "labels": {"blood": None},
        "sizes": {"blood": "large"},
    }


def test_a_model_or_same_as_all_drops_the_labels_size(store):
    liver = _model(store, "liver")
    finetune.set_model_choice(WS, "liver", None, base_model="small")
    assert finetune.set_model_choice(WS, "liver", liver)["sizes"] == {}
    finetune.set_model_choice(WS, "liver", None, base_model="small")
    assert finetune.set_model_active(liver, WS, True)["active"] is True
    assert finetune.model_choice(WS)["sizes"] == {}
    finetune.set_model_choice(WS, "liver", None, base_model="small")
    assert finetune.set_model_choice(WS, "liver", None, same_as_all=True) == {
        "all": None,
        "labels": {},
        "sizes": {},
    }


def test_a_bad_size_is_refused(store):
    liver = _model(store, "liver")
    assert finetune.set_model_choice(WS, "liver", None, base_model="huge") is False
    assert finetune.set_model_choice(WS, "liver", liver, base_model="small") is False
    assert finetune.set_model_choice(WS, "liver", None, True, base_model="small") is False
    assert not (store.directory / "choices").exists()


def test_a_size_kept_in_the_file_for_a_label_with_a_model_is_ignored(store):
    liver = _model(store, "liver")
    path = store.directory / "choices" / f"{WS}.json"
    path.parent.mkdir()
    path.write_text(
        json.dumps(
            {
                "all": None,
                "labels": {"liver": liver, "tools": None},
                "sizes": {"liver": "small", "tools": "medium", "gone": "small"},
            }
        )
    )
    assert finetune.model_choice(WS) == {
        "all": None,
        "labels": {"liver": liver, "tools": None},
        "sizes": {},
    }


def test_the_route_sets_a_labels_size_and_refuses_a_bad_one(store):
    client = app.app.test_client()
    resp = client.post(
        "/finetune/choice",
        json={"workspace_id": WS, "label_id": "tools", "model_id": None, "base_model": "small"},
    )
    assert resp.status_code == 200
    assert resp.get_json()["sizes"] == {"tools": "small"}
    resp = client.post(
        "/finetune/choice",
        json={"workspace_id": WS, "label_id": "tools", "base_model": "medium"},
    )
    assert resp.status_code == 400
    resp = client.post(
        "/finetune/choice",
        json={"workspace_id": WS, "label_id": "tools", "same_as_all": True, "base_model": "small"},
    )
    assert resp.status_code == 400


# ── Uploads ──


class _Stand(torch.nn.Module):
    def __init__(self, width):
        super().__init__()
        self.layer = torch.nn.Linear(width, width)


@pytest.fixture
def sam2_store(store, monkeypatch):
    widths = {"small": 4, "large": 8, "tiny": 4, "base_plus": 6, "medsam2": 4}
    monkeypatch.setattr(finetune, "RESEARCH_MODELS", False)
    monkeypatch.setattr(finetune, "build_model", lambda size, *_a, **_k: _Stand(widths[size]))
    return store


def _upload(tmp_path, width, **params):
    path = tmp_path / "m.pt"
    torch.save({"model": _Stand(width).state_dict()}, path)
    return finetune.save_upload(path, {"workspace_id": WS, "filename": "m.pt", **params})


def test_an_upload_finds_its_size_from_the_weights(tmp_path, sam2_store, monkeypatch):
    monkeypatch.setattr(finetune, "guess_size", lambda w: "large")
    body, code = _upload(tmp_path, 8, model_size="auto")
    assert code == 201, body
    assert body["model"]["model_size"] == "large"


def test_an_upload_whose_size_cannot_be_found_asks_for_it(tmp_path, sam2_store, monkeypatch):
    monkeypatch.setattr(finetune, "guess_size", lambda w: None)
    body, code = _upload(tmp_path, 8, model_size="auto")
    assert code == 400
    assert body["error"] == "Could not tell which SAM2 the file is. Choose it."
    assert finetune.STORE.list() == []


def test_an_upload_without_a_label_can_be_used_for_every_label(tmp_path, sam2_store):
    body, code = _upload(tmp_path, 4, model_size="small", use="all")
    assert code == 201, body
    model = body["model"]
    assert (model["label_id"], model["used_for_all"], model["active"]) == (None, True, False)
    assert finetune.model_choice(WS) == {"all": model["model_id"], "labels": {}, "sizes": {}}


def test_an_upload_for_one_label(tmp_path, sam2_store):
    body, code = _upload(
        tmp_path, 4, model_size="small", label_id="liver", label_name="Liver", use="label"
    )
    assert code == 201, body
    assert body["model"]["active"] is True
    assert finetune.model_choice(WS) == {
        "all": None,
        "labels": {"liver": body["model"]["model_id"]},
        "sizes": {},
    }


def test_an_upload_used_for_nothing_yet(tmp_path, sam2_store):
    body, code = _upload(tmp_path, 4, model_size="small")
    assert code == 201, body
    assert finetune.model_choice(WS) == {"all": None, "labels": {}, "sizes": {}}
    assert json.loads(next(sam2_store.directory.glob("*.json")).read_text())["active"] is False
