"""An event tag's frame span survives a save.

Some event tags are one row covering a span of frames: tags stored in the
older one-row format, and any tag whose "Frame Range" was set in the editor's
sidebar. The span is kept in the geometry as ``frame_start`` and
``frame_end``. The typed geometry schema declares both keys, so a save keeps
them. If a save dropped them silently, the editor would keep showing the span
until the page was reloaded, and a tag that covered thousands of frames would
then cover one.
"""

import pytest_asyncio
from sqlalchemy import select

from src.models.annotation import Annotation
from tests.helpers import saved_annotations


def _tag(sample_id, label_id, frame=0, **geometry):
    return {
        "sample_id": sample_id,
        "label_id": label_id,
        "frame_number": frame,
        "annotation_type": "tag",
        "geometry": {"points": [], **geometry},
    }


@pytest_asyncio.fixture
async def scene(project, make_label):
    label = await make_label(project["owner"], project["ws"]["id"])
    return {**project, "sid": project["sample"]["id"], "label": label}


async def test_a_span_set_in_the_editor_is_stored(scene):
    owner, sid, label = scene["owner"], scene["sid"], scene["label"]
    saved = await saved_annotations(
        owner, sid, [_tag(sid, label["id"], 200, frame_start=200, frame_end=400)]
    )
    assert saved[0]["geometry"] == {"points": [], "frame_start": 200, "frame_end": 400}

    listed = (await owner.get(f"/api/annotations?sample_id={sid}")).json()
    assert listed[0]["geometry"] == {"points": [], "frame_start": 200, "frame_end": 400}


async def test_an_existing_span_survives_an_unchanged_save(scene, db_session):
    """The legacy case: a span already in the database, saved back untouched."""
    owner, sid, label = scene["owner"], scene["sid"], scene["label"]
    first = await saved_annotations(
        owner, sid, [_tag(sid, label["id"], 9146, frame_start=9146, frame_end=24118)]
    )
    again = await saved_annotations(
        owner,
        sid,
        [{**_tag(sid, label["id"], 9146, frame_start=9146, frame_end=24118), "id": first[0]["id"]}],
    )
    assert again[0]["id"] == first[0]["id"]
    row = (
        await db_session.execute(select(Annotation).where(Annotation.id == first[0]["id"]))
    ).scalar_one()
    await db_session.refresh(row)
    assert row.geometry == {"points": [], "frame_start": 9146, "frame_end": 24118}


async def test_a_shape_without_a_span_gets_no_span_keys(scene):
    """No null keys appear on the thousands of rows that never had a span."""
    owner, sid, label = scene["owner"], scene["sid"], scene["label"]
    box = {
        **_tag(sid, label["id"], 3),
        "annotation_type": "bounding_box",
        "geometry": {"points": [[1, 2], [3, 2], [3, 4], [1, 4]]},
    }
    saved = await saved_annotations(owner, sid, [box])
    assert saved[0]["geometry"] == {"points": [[1.0, 2.0], [3.0, 2.0], [3.0, 4.0], [1.0, 4.0]]}


async def test_a_span_typed_end_first_is_put_in_order(scene):
    owner, sid, label = scene["owner"], scene["sid"], scene["label"]
    saved = await saved_annotations(
        owner, sid, [_tag(sid, label["id"], 50, frame_start=90, frame_end=50)]
    )
    assert saved[0]["geometry"]["frame_start"] == 50
    assert saved[0]["geometry"]["frame_end"] == 90


async def test_a_negative_frame_is_refused(scene):
    owner, sid, label = scene["owner"], scene["sid"], scene["label"]
    r = await owner.put(
        f"/api/annotations/save/{sid}",
        {"annotations": [_tag(sid, label["id"], 0, frame_start=-1, frame_end=5)]},
    )
    assert r.status_code == 422


async def test_editing_a_single_annotation_keeps_its_span(scene):
    owner, sid, label = scene["owner"], scene["sid"], scene["label"]
    created = await owner.post("/api/annotations", _tag(sid, label["id"], 10, frame_end=20))
    assert created.status_code == 201, created.text
    assert created.json()["geometry"] == {"points": [], "frame_end": 20}
    patched = await owner.patch(
        f"/api/annotations/{created.json()['id']}",
        {"geometry": {"points": [], "frame_start": 10, "frame_end": 30}},
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["geometry"] == {"points": [], "frame_start": 10, "frame_end": 30}


async def test_a_span_is_stored_on_its_first_frame(scene):
    """A start moved in the editor moves the row with it: the exports place the
    row on the picture of its frame, and the previous and next event keys go
    there."""
    owner, sid, label = scene["owner"], scene["sid"], scene["label"]
    saved = await saved_annotations(
        owner, sid, [_tag(sid, label["id"], 200, frame_start=300, frame_end=400)]
    )
    assert saved[0]["frame_number"] == 300
    patched = await owner.patch(
        f"/api/annotations/{saved[0]['id']}",
        {"geometry": {"points": [], "frame_start": 150, "frame_end": 400}},
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["frame_number"] == 150


async def test_a_one_frame_event_keeps_its_frame(scene):
    owner, sid, label = scene["owner"], scene["sid"], scene["label"]
    saved = await saved_annotations(owner, sid, [_tag(sid, label["id"], 42)])
    assert saved[0]["frame_number"] == 42
