"""A sample's annotations are listed as JSON written by the database.

A layer may contain 200,000 annotations. Building, validating and encoding an
object for each one in Python takes seconds, and the worker answers no other
request meanwhile, so the database writes the JSON instead. It must match,
field for field, what the AnnotationResponse model would produce.
"""

import json
import uuid
from datetime import UTC, datetime

from pydantic import TypeAdapter
from sqlalchemy import insert, select

from src.models.annotation import Annotation, AnnotationSource, AnnotationType
from src.schemas.annotation import AnnotationResponse


async def test_the_listing_matches_the_response_model(project, make_label, db_session):
    owner, sid = project["owner"], project["sample"]["id"]
    label = uuid.UUID((await make_label(owner, project["ws"]["id"]))["id"])
    sample, me = uuid.UUID(sid), uuid.UUID(owner.id)
    first = uuid.uuid4()
    rows = [
        # Every optional field set, odd numbers, a timestamp with microseconds.
        {
            "id": first,
            "sample_id": sample,
            "label_id": label,
            "frame_number": 3,
            "annotation_type": AnnotationType.bounding_box,
            "geometry": {"points": [[1.5, 0.125], [1e-05, 3], [640, 359.99]]},
            "source": AnnotationSource.detected,
            "confidence": 0.8100000023841858,
            "created_by_id": me,
            "attributes": {"note": "é 'quoted' \"double\"", "n": [1, 2.5]},
            "track_id": uuid.uuid4(),
            "group_id": 4,
            "instance_id": 0,
            "is_final": False,
            "created_at": datetime(2026, 11, 5, 2, 21, 44, 123456, tzinfo=UTC),
            "updated_at": datetime(2026, 11, 5, 2, 21, 45, 120000, tzinfo=UTC),
        },
        # Nothing optional, a timestamp on the second (no fraction written).
        {
            "id": uuid.uuid4(),
            "sample_id": sample,
            "label_id": label,
            "frame_number": 0,
            "annotation_type": AnnotationType.polygon,
            "geometry": {"points": [[0, 0], [10, 0], [10, 10]]},
            "source": AnnotationSource.manual,
            "created_by_id": None,
            "attributes": None,
            "is_final": True,
            "adjudicates_id": first,
            "created_at": datetime(2026, 11, 5, 2, 0, 0, tzinfo=UTC),
            "updated_at": datetime(2026, 11, 5, 2, 0, 0, tzinfo=UTC),
        },
    ]
    await db_session.execute(insert(Annotation), rows)
    await db_session.commit()

    r = await owner.get(f"/api/annotations?sample_id={sid}")
    assert r.status_code == 200, r.text
    assert r.headers["content-type"].startswith("application/json")
    stored = (
        (
            await db_session.execute(
                select(Annotation)
                .where(Annotation.sample_id == sample)
                .order_by(Annotation.frame_number)
            )
        )
        .scalars()
        .all()
    )
    before = json.loads(TypeAdapter(list[AnnotationResponse]).dump_json(stored))
    assert r.json() == before
    # The text is identical too, not only equal once parsed.
    assert r.json()[0]["created_at"] == "2026-11-05T02:00:00Z"
    assert r.json()[1]["updated_at"] == "2026-11-05T02:21:45.120000Z"


async def test_an_empty_layer_is_an_empty_list(project):
    r = await project["owner"].get(f"/api/annotations?sample_id={project['sample']['id']}")
    assert r.status_code == 200
    assert r.json() == []
