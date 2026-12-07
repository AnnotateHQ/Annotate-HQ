"""Which detector Detect uses for each label of a workspace. The detector
store is a temporary directory.

    python -m pytest -q test_detector_choice.py
"""

import uuid

import pytest

import app
import detector
import model_store

WS = "11111111-2222-4333-8444-555555555555"
OTHER_WS = "99999999-2222-4333-8444-555555555555"


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setattr(detector, "STORE", model_store.ModelStore(tmp_path, ".pth"))
    return detector.STORE


def _detector(store, *labels, workspace_id=WS):
    model_id = str(uuid.uuid4())
    store.write_meta(
        {
            "model_id": model_id,
            "workspace_id": workspace_id,
            "name": model_id[:8],
            "classes": [{"label_id": label, "label_name": label} for label in labels],
            "created_at": 0,
        }
    )
    return model_id


def _used_for(model_id):
    return next(m for m in detector.list_models() if m["model_id"] == model_id)["used_for_labels"]


def test_no_label_has_a_detector_until_one_is_chosen(store):
    tools = _detector(store, "tools", "liver")
    assert detector.detector_choice(WS) == {"labels": {}}
    assert _used_for(tools) == []


def test_each_label_gets_its_own_detector(store):
    both = _detector(store, "tools", "liver")
    liver = _detector(store, "liver")
    detector.set_detector_choice(WS, "tools", both)
    choice = detector.set_detector_choice(WS, "liver", liver)
    assert choice == {"labels": {"tools": both, "liver": liver}}
    assert detector.detector_choice(WS) == choice
    assert _used_for(both) == ["tools"]
    assert _used_for(liver) == ["liver"]
    # None: the label has no detector chosen again.
    assert detector.set_detector_choice(WS, "liver", None) == {"labels": {"tools": both}}


def test_a_detector_that_does_not_find_the_label_is_refused(store):
    tools = _detector(store, "tools")
    with pytest.raises(detector.DoesNotFind):
        detector.set_detector_choice(WS, "liver", tools)
    assert not detector.STORE.choice_file(WS).exists()


def test_another_workspaces_detector_or_a_bad_id_is_refused(store):
    theirs = _detector(store, "tools", workspace_id=OTHER_WS)
    assert detector.set_detector_choice(WS, "tools", theirs) is False
    assert detector.set_detector_choice(WS, "tools", str(uuid.uuid4())) is None
    assert detector.set_detector_choice("../x", "tools", None) is False
    assert detector.set_detector_choice(WS, "../x", None) is False
    assert detector.set_detector_choice(WS, None, None) is False
    assert detector.detector_choice("../x") is None
    assert detector.detector_choice(None) is None


def test_a_deleted_detector_is_no_longer_chosen(store):
    first = _detector(store, "tools")
    second = _detector(store, "liver")
    detector.set_detector_choice(WS, "tools", first)
    detector.set_detector_choice(WS, "liver", second)
    assert detector.delete_model(first, WS) is True
    assert detector.detector_choice(WS) == {"labels": {"liver": second}}
    assert detector.delete_model(second, WS) is True
    # The workspace's last detector: its choice file goes with it.
    assert not detector.STORE.choice_file(WS).exists()


def test_the_choice_file_is_never_listed_as_a_detector(store):
    tools = _detector(store, "tools")
    detector.set_detector_choice(WS, "tools", tools)
    assert [m["model_id"] for m in detector.list_models()] == [tools]


def test_an_unreadable_choice_has_no_detector(store):
    _detector(store, "tools")
    path = detector.STORE.choice_file(WS)
    path.parent.mkdir()
    path.write_text("{not json")
    assert detector.detector_choice(WS) == {"labels": {}}


def test_the_routes_read_and_set_the_choice(store):
    tools = _detector(store, "tools")
    client = app.app.test_client()
    resp = client.post(
        "/detector/choice", json={"workspace_id": WS, "label_id": "tools", "model_id": tools}
    )
    assert resp.status_code == 200
    assert resp.get_json() == {"labels": {"tools": tools}}
    assert client.get(f"/detector/choice?workspace_id={WS}").get_json() == {
        "labels": {"tools": tools}
    }
    assert client.get("/detector/choice").status_code == 400
    resp = client.post(
        "/detector/choice", json={"workspace_id": WS, "label_id": "liver", "model_id": tools}
    )
    assert resp.status_code == 400
    assert resp.get_json()["error"] == "This detector does not find that label."
    resp = client.post(
        "/detector/choice",
        json={"workspace_id": OTHER_WS, "label_id": "tools", "model_id": tools},
    )
    assert resp.status_code == 404
    assert resp.get_json()["code"] == "model_not_found"
    listed = client.get("/detector/models").get_json()["models"]
    assert [m["used_for_labels"] for m in listed] == [["tools"]]
