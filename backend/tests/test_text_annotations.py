"""Text written on a frame or a stretch of frames, under a label of type text: for
training language models, or to say what a picture alone does not."""

from types import SimpleNamespace

import pytest_asyncio

from src.schemas.annotation import MAX_TEXT_LENGTH
from src.services.export_formats import build_coco_annotation
from tests.helpers import final_annotations, to_review, two_annotators


@pytest_asyncio.fixture
async def scene(project, set_dataset_row):
    await set_dataset_row(project["ds"]["id"], video_status="ready", frame_count=1000, fps=30.0)
    label = (
        await project["owner"].post(
            "/api/labels",
            {
                "workspace_id": project["ws"]["id"],
                "name": "Blood",
                "color": "#ff0000",
                "label_type": "text",
            },
        )
    ).json()
    return {**project, "label": label, "sid": project["sample"]["id"]}


def entry(scene, frame=10, words="Moderate bleeding", **geometry):
    return {
        "sample_id": scene["sid"],
        "label_id": scene["label"]["id"],
        "frame_number": frame,
        "annotation_type": "text",
        "geometry": {"points": [], **({"text": words} if words else {}), **geometry},
    }


async def test_a_label_can_be_of_type_text(scene):
    assert scene["label"]["label_type"] == "text"


async def test_text_is_kept_with_its_frame(scene):
    r = await scene["owner"].post("/api/annotations", entry(scene))
    assert r.status_code == 201, r.text
    assert r.json()["annotation_type"] == "text"
    assert r.json()["geometry"]["text"] == "Moderate bleeding"
    saved = (await scene["owner"].get(f"/api/annotations?sample_id={scene['sid']}")).json()
    rows = saved["items"] if isinstance(saved, dict) else saved
    assert [a["geometry"]["text"] for a in rows] == ["Moderate bleeding"]


async def test_text_may_cover_a_stretch_of_frames(scene):
    r = await scene["owner"].post(
        "/api/annotations", entry(scene, frame=10, frame_start=10, frame_end=40)
    )
    assert r.status_code == 201, r.text
    assert (r.json()["geometry"]["frame_start"], r.json()["geometry"]["frame_end"]) == (10, 40)


async def test_text_keeps_its_lines_and_loses_only_what_cannot_be_seen(scene):
    r = await scene["owner"].post(
        "/api/annotations", entry(scene, words="  Good plane​.\nLittle blood.  ")
    )
    assert r.status_code == 201, r.text
    assert r.json()["geometry"]["text"] == "Good plane.\nLittle blood."


async def test_a_label_on_its_own_is_a_text(scene):
    r = await scene["owner"].post("/api/annotations", entry(scene, words=None))
    assert r.status_code == 201, r.text
    assert r.json()["geometry"] == {"points": []}


async def test_nothing_but_spaces_is_no_words(scene):
    r = await scene["owner"].post("/api/annotations", entry(scene, words="   "))
    assert r.status_code == 201, r.text
    assert "text" not in r.json()["geometry"]


async def test_an_event_has_no_text(scene):
    body = {**entry(scene), "annotation_type": "tag"}
    assert (await scene["owner"].post("/api/annotations", body)).status_code == 422


async def test_there_is_a_limit_to_what_goes_on_a_frame(scene):
    ok = await scene["owner"].post("/api/annotations", entry(scene, words="x" * MAX_TEXT_LENGTH))
    assert ok.status_code == 201, ok.text
    over = await scene["owner"].post(
        "/api/annotations", entry(scene, words="x" * (MAX_TEXT_LENGTH + 1))
    )
    assert over.status_code == 422


async def test_details_can_be_changed_and_taken_away(scene):
    aid = (await scene["owner"].post("/api/annotations", entry(scene))).json()["id"]
    r = await scene["owner"].patch(
        f"/api/annotations/{aid}", {"geometry": {"points": [], "text": "Heavy bleeding"}}
    )
    assert r.status_code == 200
    assert r.json()["geometry"]["text"] == "Heavy bleeding"
    r = await scene["owner"].patch(f"/api/annotations/{aid}", {"geometry": {"points": []}})
    assert r.status_code == 200
    assert "text" not in r.json()["geometry"]


async def test_a_save_changes_text_in_place_and_keeps_its_row(scene):
    url = f"/api/annotations/save/{scene['sid']}"
    first = (await scene["owner"].put(url, {"annotations": [entry(scene)]})).json()
    aid = first[0]["id"]
    again = (
        await scene["owner"].put(
            url, {"annotations": [{**entry(scene, words="Less now"), "id": aid}]}
        )
    ).json()
    assert [a["id"] for a in again] == [aid]
    assert again[0]["geometry"]["text"] == "Less now"


async def test_a_lot_of_text_is_not_counted_as_shapes(scene):
    from src.schemas.annotation import AnnotationCreate
    from src.services import annotation_service as svc

    one = AnnotationCreate(**entry(scene))
    assert svc.save_too_large([one] * (svc.MAX_SAVE_ENTRIES + 1)) is None


async def test_free_text_is_there_with_nothing_set_up(project):
    url = f"/api/labels/free-text?workspace_id={project['ws']['id']}"
    made = await project["owner"].post(url, {})
    assert made.status_code == 200, made.text
    assert (made.json()["name"], made.json()["label_type"]) == ("Free text", "text")
    again = await project["owner"].post(url, {})
    assert again.json()["id"] == made.json()["id"]
    listed = (await project["owner"].get(f"/api/labels?workspace_id={project['ws']['id']}")).json()
    assert [label["name"] for label in listed if label["label_type"] == "text"] == ["Free text"]


async def test_an_annotator_needs_no_manager_to_write_freely(project, make_user, add_member):
    annotator = await make_user("Ann")
    await add_member(project["owner"], project["org"]["slug"], annotator, "annotator")
    r = await annotator.post(f"/api/labels/free-text?workspace_id={project['ws']['id']}", {})
    assert r.status_code == 200, r.text


async def test_someone_from_elsewhere_gets_no_free_text_here(project, make_user):
    stranger = await make_user("Stranger")
    r = await stranger.post(f"/api/labels/free-text?workspace_id={project['ws']['id']}", {})
    assert r.status_code in (403, 404)


async def test_free_text_cannot_be_deleted_or_change_type(project):
    """It is always there, and texts unsaved in someone's editor are under it."""
    url = f"/api/labels/free-text?workspace_id={project['ws']['id']}"
    free = (await project["owner"].post(url, {})).json()
    assert free["free_text"] is True
    r = await project["owner"].delete(f"/api/labels/{free['id']}")
    assert r.status_code == 409
    assert "cannot be deleted" in r.text
    r = await project["owner"].patch(f"/api/labels/{free['id']}", {"label_type": "shape"})
    assert r.status_code == 409, r.text


async def test_free_text_renamed_is_still_the_one(project):
    """The Free text label is known by its flag, not its name. Known by name,
    a renamed Free text would get a second Free text beside it, and become an
    ordinary label with all the Free texts written so far."""
    url = f"/api/labels/free-text?workspace_id={project['ws']['id']}"
    free = (await project["owner"].post(url, {})).json()
    r = await project["owner"].patch(f"/api/labels/{free['id']}", {"name": "Notes"})
    assert r.status_code == 200, r.text
    again = (await project["owner"].post(url, {})).json()
    assert (again["id"], again["name"], again["free_text"]) == (free["id"], "Notes", True)


async def test_a_text_label_of_that_name_becomes_free_text(project):
    made = await project["owner"].post(
        "/api/labels",
        {
            "workspace_id": project["ws"]["id"],
            "name": "Free text",
            "color": "#000000",
            "label_type": "text",
        },
    )
    assert made.status_code == 201, made.text
    r = await project["owner"].post(f"/api/labels/free-text?workspace_id={project['ws']['id']}", {})
    assert r.status_code == 200, r.text
    assert (r.json()["id"], r.json()["free_text"]) == (made.json()["id"], True)


async def test_free_text_makes_way_for_a_label_of_that_name(project):
    await project["owner"].post(
        "/api/labels",
        {"workspace_id": project["ws"]["id"], "name": "Free text", "color": "#000000"},
    )
    made = await project["owner"].post(
        f"/api/labels/free-text?workspace_id={project['ws']['id']}", {}
    )
    assert (made.json()["name"], made.json()["label_type"]) == ("Free text 2", "text")
    assert made.json()["free_text"] is True


async def test_a_text_goes_under_a_text_label_only(scene, make_label):
    """A page that loaded a label before its type changed still offers it as it
    was, so the server checks the label's type. Otherwise texts would go under a
    shape label, be exported as shapes, and be dropped by an import."""
    shape = await make_label(scene["owner"], scene["ws"]["id"], name="Tool")
    r = await scene["owner"].post("/api/annotations", {**entry(scene), "label_id": shape["id"]})
    assert r.status_code in (400, 409, 422)
    assert "Text" in r.text
    assert r.json()["code"] == "label_kind_changed"
    polygon = {
        **entry(scene, words=None),
        "annotation_type": "polygon",
        "geometry": {"points": [[0, 0], [10, 0], [10, 10]]},
    }
    r = await scene["owner"].put(
        f"/api/annotations/save/{scene['sid']}", {"annotations": [polygon]}
    )
    assert r.status_code in (400, 409, 422)
    assert "Text" in r.text
    assert r.json()["code"] == "label_kind_changed"


async def test_a_row_stored_before_the_check_does_not_block_saves(scene, db_session):
    """Such rows (a polygon under what became a text label) can exist in the
    database. Saved again as they are, they pass, or the layer could never be
    saved."""
    import uuid

    from src.models.annotation import Annotation, AnnotationType

    old = Annotation(
        id=uuid.uuid4(),
        sample_id=uuid.UUID(scene["sid"]),
        label_id=uuid.UUID(scene["label"]["id"]),
        frame_number=3,
        annotation_type=AnnotationType.polygon,
        geometry={"points": [[0, 0], [10, 0], [10, 10]]},
        created_by_id=uuid.UUID(scene["owner"].id),
    )
    db_session.add(old)
    await db_session.commit()
    rows = (await scene["owner"].get(f"/api/annotations?sample_id={scene['sid']}")).json()
    kept = {
        k: rows[0][k] for k in ("id", "sample_id", "label_id", "frame_number", "annotation_type")
    }
    kept["geometry"] = rows[0]["geometry"]
    r = await scene["owner"].put(
        f"/api/annotations/save/{scene['sid']}", {"annotations": [kept, entry(scene)]}
    )
    assert r.status_code == 200, r.text
    # Once only: the same id again is a new row, and is checked.
    r = await scene["owner"].put(
        f"/api/annotations/save/{scene['sid']}", {"annotations": [kept, dict(kept)]}
    )
    assert r.status_code in (400, 409, 422)
    assert "Text" in r.text


async def test_the_same_text_from_two_tabs_is_stored_once(scene):
    import uuid

    url = f"/api/annotations/save/{scene['sid']}"
    first = {**entry(scene), "id": str(uuid.uuid4())}
    r = await scene["owner"].put(url, {"annotations": [first], "known_ids": []})
    assert r.status_code == 200, r.text
    other = {**entry(scene), "id": str(uuid.uuid4())}
    r = await scene["owner"].put(url, {"annotations": [other], "known_ids": []})
    assert r.status_code == 200, r.text
    assert r.json()[0]["id"] == first["id"]
    rows = (await scene["owner"].get(f"/api/annotations?sample_id={scene['sid']}")).json()
    assert len(rows) == 1
    # Different words are another text.
    third = {**entry(scene, words="Heavy bleeding"), "id": str(uuid.uuid4())}
    r = await scene["owner"].put(url, {"annotations": [third], "known_ids": []})
    rows = (await scene["owner"].get(f"/api/annotations?sample_id={scene['sid']}")).json()
    assert len(rows) == 2


def test_the_export_names_the_free_text_category():
    from src.services.export_service import coco_categories

    labels = [
        SimpleNamespace(
            id="a",
            name="Notes",
            label_type=SimpleNamespace(value="text"),
            free_text=True,
            category_id=1,
        ),
        SimpleNamespace(
            id="b",
            name="Blood",
            label_type=SimpleNamespace(value="text"),
            free_text=False,
            category_id=2,
        ),
    ]
    _, categories = coco_categories(labels)
    assert categories[0]["free_text"] is True
    assert "free_text" not in categories[1]


async def test_sam2_learns_only_shape_labels(scene):
    """A model is paired with its label: one of text would be offered for words."""
    r = await scene["owner"].post(
        "/api/ai/finetune/start",
        {
            "images": ["a", "b"],
            "masks": ["a", "b"],
            "name": "Words",
            "label_id": scene["label"]["id"],
            "label_name": "Blood",
            "workspace_id": scene["ws"]["id"],
        },
    )
    assert r.status_code == 422
    assert "Shape" in r.text


def test_the_export_of_a_label_on_its_own_has_no_words():
    row = SimpleNamespace(
        id="a",
        label_id="l",
        frame_number=10,
        geometry={"points": []},
        annotation_type=SimpleNamespace(value="text"),
        track_id=None,
        confidence=None,
    )
    made = build_coco_annotation(row, {"l": 3}, 1, 2)
    assert made["annotation_type"] == "text"
    assert made["category_id"] == 3
    assert "text" not in made


def test_the_export_includes_the_words_and_the_frames():
    row = SimpleNamespace(
        id="a",
        label_id="l",
        frame_number=10,
        geometry={"points": [], "text": "Moderate bleeding", "frame_start": 10, "frame_end": 40},
        annotation_type=SimpleNamespace(value="text"),
        track_id=None,
        confidence=None,
    )
    made = build_coco_annotation(row, {"l": 3}, 1, 2)
    assert made["annotation_type"] == "text"
    assert made["text"] == "Moderate bleeding"
    assert (made["frame_start"], made["frame_end"]) == (10, 40)


async def test_the_final_set_keeps_all_that_was_written_each_text_once(
    project, make_user, add_member, make_label
):
    owner, a1, a2, rev, sid, _ = await two_annotators(project, make_user, add_member, make_label)
    label = (
        await owner.post(
            "/api/labels",
            {
                "workspace_id": project["ws"]["id"],
                "name": "Blood",
                "color": "#f00",
                "label_type": "text",
            },
        )
    ).json()

    async def write(actor, frame, words):
        r = await actor.post(
            "/api/annotations",
            {
                "sample_id": sid,
                "label_id": label["id"],
                "frame_number": frame,
                "annotation_type": "text",
                "geometry": {"points": [], "text": words},
            },
        )
        assert r.status_code == 201, r.text

    await write(a1, 5, "Moderate")
    await write(a2, 5, "Heavy")
    await write(a1, 9, "None")
    await write(a2, 9, "None")
    await to_review(owner, sid)
    r = await rev.post(f"/api/samples/{sid}/final/build", {})
    assert r.status_code == 200, r.text
    assert r.json()["final_texts"] == 3
    finals = await final_annotations(rev, sid)
    assert sorted((a["frame_number"], a["geometry"]["text"]) for a in finals) == [
        (5, "Heavy"),
        (5, "Moderate"),
        (9, "None"),
    ]
    assert all(a["created_by_id"] == rev.id for a in finals)
