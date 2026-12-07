"""The editor's save sends only what changed (``changes_only``).

A save names what was added or changed, and the rows to delete in
``known_ids``; every other row stays as it is, unread. Sending the person's
whole layer with every save would cap a layer at the 5,000 shapes one request
may contain, and an object detector run on every frame could not be saved.
The rules are those of a whole-layer save: a stale tab still cannot undo
another tab's work, and only known rows are deleted.
"""

import uuid
from datetime import datetime

import pytest_asyncio
from sqlalchemy import func, insert, select

from src.models.annotation import Annotation, AnnotationSource, AnnotationType
from tests.helpers import point_annotation


@pytest_asyncio.fixture
async def scene(project, make_label):
    owner, sid = project["owner"], project["sample"]["id"]
    label = (await make_label(owner, project["ws"]["id"]))["id"]
    r = await owner.put(
        f"/api/annotations/save/{sid}",
        {"annotations": [point_annotation(sid, label, f) for f in range(5)]},
    )
    assert r.status_code == 200, r.text
    rows = r.json()
    return {
        "owner": owner,
        "sid": sid,
        "label": label,
        "ids": [x["id"] for x in rows],
        "versions": {x["id"]: x["updated_at"] for x in rows},
    }


async def save(scene, annotations, known=(), **extra):
    return await scene["owner"].put(
        f"/api/annotations/save/{scene['sid']}",
        {
            "annotations": annotations,
            "known_ids": list(known),
            "changes_only": True,
            **extra,
        },
    )


async def frames_on_server(db_session, sid):
    rows = await db_session.execute(
        select(Annotation.frame_number).where(Annotation.sample_id == uuid.UUID(sid))
    )
    return sorted(rows.scalars())


async def test_a_new_row_is_added_and_nothing_else_is_touched(scene, db_session):
    r = await save(scene, [point_annotation(scene["sid"], scene["label"], 9)])
    assert r.status_code == 200, r.text
    assert [x["frame_number"] for x in r.json()] == [9]
    assert await frames_on_server(db_session, scene["sid"]) == [0, 1, 2, 3, 4, 9]


async def test_a_changed_row_is_updated_in_place(scene, db_session):
    a = scene["ids"][2]
    r = await save(
        scene,
        [
            point_annotation(
                scene["sid"], scene["label"], 7, id=a, base_updated_at=scene["versions"][a]
            )
        ],
        known=[a],
    )
    assert r.status_code == 200, r.text
    assert r.json()[0]["id"] == a
    assert await frames_on_server(db_session, scene["sid"]) == [0, 1, 3, 4, 7]


async def test_only_the_rows_named_to_delete_are_deleted(scene, db_session):
    gone = scene["ids"][:2]
    r = await save(
        scene,
        [],
        known=gone,
        known_versions={i: scene["versions"][i] for i in gone},
    )
    assert r.status_code == 200, r.text
    assert r.json() == []
    assert await frames_on_server(db_session, scene["sid"]) == [2, 3, 4]


async def test_an_edit_of_a_row_deleted_elsewhere_is_refused_as_stale(scene):
    a = scene["ids"][0]
    r = await save(scene, [], known=[a])
    assert r.status_code == 200
    r = await save(
        scene,
        [
            point_annotation(
                scene["sid"], scene["label"], 8, id=a, base_updated_at=scene["versions"][a]
            )
        ],
        known=[a],
    )
    assert r.status_code == 409
    assert r.json()["detail"]["code"] == "stale_save"


async def test_deleting_a_row_changed_elsewhere_is_refused_unless_forced(scene, db_session):
    a = scene["ids"][1]
    other_tab = await save(
        scene,
        [
            point_annotation(
                scene["sid"], scene["label"], 6, id=a, base_updated_at=scene["versions"][a]
            )
        ],
        known=[a],
    )
    assert other_tab.status_code == 200
    r = await save(scene, [], known=[a], known_versions={a: scene["versions"][a]})
    assert r.status_code == 409
    r = await save(scene, [], known=[a], known_versions={a: scene["versions"][a]}, force=True)
    assert r.status_code == 200
    assert 6 not in await frames_on_server(db_session, scene["sid"])


async def test_a_repeated_save_after_a_lost_reply_adds_nothing(scene, db_session):
    new = str(uuid.uuid4())
    entry = point_annotation(scene["sid"], scene["label"], 11, id=new)
    assert (await save(scene, [entry])).status_code == 200
    r = await save(scene, [entry])
    assert r.status_code == 200
    assert r.json()[0]["id"] == new
    assert (await frames_on_server(db_session, scene["sid"])).count(11) == 1


async def test_a_tag_twin_from_another_tab_is_adopted(scene, project):
    """The same frame tagged in another tab, which this page never saw, is that
    same tag, not a second one."""
    r = await scene["owner"].post(
        "/api/labels",
        {
            "workspace_id": project["ws"]["id"],
            "name": "Bleed",
            "color": "#00f",
            "label_type": "event",
        },
    )
    assert r.status_code == 201, r.text
    tag = {
        "sample_id": scene["sid"],
        "label_id": r.json()["id"],
        "frame_number": 3,
        "annotation_type": "tag",
        "geometry": {"points": []},
    }
    first = await save(scene, [tag])
    assert first.status_code == 200
    again = await save(scene, [{**tag, "id": str(uuid.uuid4())}])
    assert again.status_code == 200
    assert again.json()[0]["id"] == first.json()[0]["id"]


async def _fill(scene, db_session, n):
    """Write ``n`` of the owner's boxes straight to the table; return their ids."""
    now = datetime.now().astimezone()
    owner_id = uuid.UUID(scene["owner"].id)
    rows = [
        {
            "id": uuid.uuid4(),
            "sample_id": uuid.UUID(scene["sid"]),
            "label_id": uuid.UUID(scene["label"]),
            "frame_number": f % 1000,
            "annotation_type": AnnotationType.bounding_box,
            "geometry": {"points": [[1, 1], [9, 1], [9, 9], [1, 9]]},
            "source": AnnotationSource.detected,
            "created_by_id": owner_id,
            "attributes": {},
            "is_final": False,
            "created_at": now,
            "updated_at": now,
        }
        for f in range(n)
    ]
    await db_session.execute(insert(Annotation), rows)
    await db_session.commit()
    return [str(row["id"]) for row in rows]


async def count_on_server(db_session, sid):
    count = await db_session.execute(
        select(func.count()).select_from(Annotation).where(Annotation.sample_id == uuid.UUID(sid))
    )
    return count.scalar_one()


async def test_a_layer_far_past_5000_shapes_takes_a_one_box_save(scene, db_session, project):
    """The person's layer is not sent, so its size is not limited by what one
    request may contain."""
    await _fill(scene, db_session, 12_000)
    r = await save(scene, [point_annotation(scene["sid"], scene["label"], 999)])
    assert r.status_code == 200, r.text
    assert await count_on_server(db_session, scene["sid"]) == 12_000 + 5 + 1


async def test_a_save_deleting_40000_boxes_goes_through(scene, db_session):
    """Delete across frames on 59,700 boxes, or an import replacing a big
    layer, removes more rows than one query can name: an IN list takes one
    query argument per id, and the database driver refuses more than 32,767."""
    ids = await _fill(scene, db_session, 40_000)
    r = await save(scene, [], known=ids)
    assert r.status_code == 200, r.text
    assert await count_on_server(db_session, scene["sid"]) == 5


async def test_a_whole_layer_save_deleting_40000_boxes_goes_through(scene, db_session):
    ids = await _fill(scene, db_session, 40_000)
    r = await scene["owner"].put(
        f"/api/annotations/save/{scene['sid']}",
        {"annotations": [], "known_ids": [*scene["ids"], *ids]},
    )
    assert r.status_code == 200, r.text
    assert await count_on_server(db_session, scene["sid"]) == 0


async def test_a_request_still_has_at_most_5000_shapes(scene):
    r = await save(scene, [point_annotation(scene["sid"], scene["label"], f) for f in range(5001)])
    assert r.status_code == 400
    assert "in one save request" in r.json()["detail"]
