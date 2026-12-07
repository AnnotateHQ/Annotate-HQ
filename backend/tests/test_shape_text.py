"""Words on a shape, such as "left hand" or "right hand": kept with the shape,
changed or taken off, exported, and never on an event."""

from types import SimpleNamespace

import pytest_asyncio

from src.services.export_formats import build_coco_annotation
from tests.helpers import final_annotations, to_review, two_annotators

SQUARE = [[0, 0], [10, 0], [10, 10], [0, 10]]


@pytest_asyncio.fixture
async def scene(project, make_label, set_dataset_row):
    await set_dataset_row(project["ds"]["id"], video_status="ready", frame_count=1000, fps=30.0)
    hand = await make_label(project["owner"], project["ws"]["id"], name="Hand")
    return {**project, "label": hand, "sid": project["sample"]["id"]}


def shape(scene, words="left hand", kind="polygon", frame=10):
    return {
        "sample_id": scene["sid"],
        "label_id": scene["label"]["id"],
        "frame_number": frame,
        "annotation_type": kind,
        "geometry": {"points": SQUARE, **({"text": words} if words else {})},
    }


async def test_a_shape_keeps_its_words(scene):
    for kind in ("polygon", "bounding_box", "point"):
        body = shape(scene, kind=kind)
        if kind == "point":
            body["geometry"]["points"] = [[5, 5]]
        r = await scene["owner"].post("/api/annotations", body)
        assert r.status_code == 201, r.text
        assert r.json()["geometry"]["text"] == "left hand"


async def test_words_on_a_shape_can_be_changed_and_taken_off(scene):
    aid = (await scene["owner"].post("/api/annotations", shape(scene))).json()["id"]
    r = await scene["owner"].patch(
        f"/api/annotations/{aid}", {"geometry": {"points": SQUARE, "text": "right hand"}}
    )
    assert r.status_code == 200
    assert r.json()["geometry"]["text"] == "right hand"
    r = await scene["owner"].patch(f"/api/annotations/{aid}", {"geometry": {"points": SQUARE}})
    assert r.status_code == 200
    assert "text" not in r.json()["geometry"]


async def test_a_save_keeps_the_words_and_the_row(scene):
    url = f"/api/annotations/save/{scene['sid']}"
    first = (await scene["owner"].put(url, {"annotations": [shape(scene)]})).json()
    aid = first[0]["id"]
    again = (
        await scene["owner"].put(url, {"annotations": [{**shape(scene, "right hand"), "id": aid}]})
    ).json()
    assert [a["id"] for a in again] == [aid]
    assert again[0]["geometry"]["text"] == "right hand"


async def test_blank_words_are_none(scene):
    r = await scene["owner"].post("/api/annotations", shape(scene, words="   "))
    assert r.status_code == 201
    assert "text" not in r.json()["geometry"]


async def test_an_event_has_no_words(scene, make_label):
    event = await make_label(scene["owner"], scene["ws"]["id"], name="Cut")
    r = await scene["owner"].patch(f"/api/labels/{event['id']}", {"label_type": "event"})
    assert r.status_code == 200, r.text
    body = {
        **shape(scene),
        "label_id": event["id"],
        "annotation_type": "tag",
        "geometry": {"points": [], "text": "left hand"},
    }
    r = await scene["owner"].post("/api/annotations", body)
    assert r.status_code == 422
    assert "event has no text" in r.text
    aid = (
        await scene["owner"].post("/api/annotations", {**body, "geometry": {"points": []}})
    ).json()["id"]
    r = await scene["owner"].patch(
        f"/api/annotations/{aid}", {"geometry": {"points": [], "text": "left hand"}}
    )
    assert r.status_code in (400, 422)
    assert "event has no text" in r.text


def test_the_export_includes_the_words_of_a_shape():
    ann = SimpleNamespace(
        id="a",
        label_id="l",
        frame_number=3,
        annotation_type=SimpleNamespace(value="polygon"),
        geometry={"points": SQUARE, "text": "left hand"},
        group_id=1,
        instance_id=1,
        track_id=None,
        source=SimpleNamespace(value="manual"),
        confidence=None,
    )
    coco = build_coco_annotation(ann, {"l": 1}, 1, 1)
    assert coco["text"] == "left hand"
    assert coco["segmentation"]


async def test_the_final_set_keeps_the_words_of_the_shapes_it_is_made_of(
    project, make_user, add_member, make_label
):
    owner, a1, a2, rev, sid, label = await two_annotators(
        project, make_user, add_member, make_label
    )
    for actor, x in ((a1, 0), (a2, 5)):
        r = await actor.post(
            "/api/annotations",
            {
                "sample_id": sid,
                "label_id": label["id"],
                "frame_number": 0,
                "annotation_type": "bounding_box",
                "geometry": {
                    "points": [[x, 0], [x + 100, 0], [x + 100, 100], [x, 100]],
                    "text": "left hand",
                },
            },
        )
        assert r.status_code == 201, r.text
    await to_review(owner, sid)
    r = await rev.post(f"/api/samples/{sid}/final/build", {})
    assert r.status_code == 200, r.text
    (final,) = await final_annotations(rev, sid)
    assert final["geometry"]["text"] == "left hand"
