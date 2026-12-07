"""A label keeps its COCO category id from one export to the next.

Each label has a number of its own (labels.category_id), unique in its
workspace and never given again. Numbering the categories 1, 2, 3... in the
labels' current order would shift every label's category_id whenever a label
is moved or deleted, or Text mode is opened once (which adds Free text in
front), so the same shape could have category 1 in one export and 2 in the
next. The migration gives existing labels the numbers that order-based
numbering gave them, so files already exported stay correct.
"""

import asyncio
import uuid

import asyncpg

from src.models.label import Label
from tests.database import asyncpg_dsn, drop_database, migrate, recreate_database, sibling_database


async def _categories(actor, sample_id) -> dict[str, int]:
    r = await actor.get(f"/api/exports/sample/{sample_id}/coco")
    assert r.status_code == 200, r.text
    return {c["name"]: c["id"] for c in r.json()["categories"]}


async def test_a_label_keeps_its_category_id_whatever_happens_to_the_others(
    project, make_label, set_dataset_row
):
    owner, ws, sid = project["owner"], project["ws"]["id"], project["sample"]["id"]
    await set_dataset_row(project["ds"]["id"], width=1920, height=1080)
    a = await make_label(owner, ws, "A")
    b = await make_label(owner, ws, "B")
    r = await owner.post(
        "/api/annotations",
        {
            "sample_id": sid,
            "label_id": a["id"],
            "frame_number": 0,
            "annotation_type": "point",
            "geometry": {"points": [[1, 1]]},
        },
    )
    assert r.status_code == 201, r.text
    assert await _categories(owner, sid) == {"A": 1, "B": 2}

    # Opening Text mode adds Free text, first in every list.
    assert (await owner.post(f"/api/labels/free-text?workspace_id={ws}")).status_code == 200
    cats = await _categories(owner, sid)
    assert (cats["A"], cats["B"], cats["Free text"]) == (1, 2, 3)
    coco = (await owner.get(f"/api/exports/sample/{sid}/coco")).json()
    assert [x["category_id"] for x in coco["annotations"]] == [1]

    # Moved to the front, B keeps 2; deleted, its number is not given again.
    r = await owner.put(f"/api/labels/reorder?workspace_id={ws}", [b["id"], a["id"]])
    assert r.status_code == 200, r.text
    cats = await _categories(owner, sid)
    assert (cats["A"], cats["B"]) == (1, 2)
    assert (await owner.delete(f"/api/labels/{b['id']}")).status_code == 204
    await make_label(owner, ws, "C")
    cats = await _categories(owner, sid)
    assert (cats["A"], cats["Free text"], cats["C"]) == (1, 3, 4)


async def test_the_labels_list_gives_each_labels_category_id(project, make_label):
    """The labels list includes each label's category id, so an import of a
    file exported from this workspace finds a label by it even after a rename."""
    owner, ws = project["owner"], project["ws"]["id"]
    a = await make_label(owner, ws, "A")
    b = await make_label(owner, ws, "B")
    assert (a["category_id"], b["category_id"]) == (1, 2)
    r = await owner.patch(f"/api/labels/{a['id']}", {"name": "A renamed"})
    assert r.status_code == 200, r.text
    listed = (await owner.get(f"/api/labels?workspace_id={ws}")).json()
    assert {x["name"]: x["category_id"] for x in listed} == {"A renamed": 1, "B": 2}


async def test_each_workspace_counts_its_own(project, make_label, db_session):
    owner, org = project["owner"], project["org"]
    other = (
        await owner.post(
            f"/api/workspaces?organization_id={org['id']}", {"name": "W2", "slug": "w2-cat"}
        )
    ).json()
    await make_label(owner, project["ws"]["id"], "A")
    await make_label(owner, project["ws"]["id"], "B")
    x = await make_label(owner, other["id"], "X")
    row = await db_session.get(Label, uuid.UUID(x["id"]))
    assert row.category_id == 1


# ── The migration numbers existing labels by sort_order, then id ──

# A throwaway database of its own on the same server, named after the main
# test database (see tests/database.py).
_DB, _URL = sibling_database("category_ids")
BEFORE, AFTER = "a3f9c7e1d5b8", "b7d4e2a9c6f1"


async def _seed() -> dict[str, list[str]]:
    """Two workspaces whose labels the migration must number by sort_order,
    then id."""
    conn = await asyncpg.connect(asyncpg_dsn(_URL))
    try:
        org = await conn.fetchval(
            "INSERT INTO organizations (id, name, slug) VALUES (gen_random_uuid(), 'O', 'o')"
            " RETURNING id"
        )
        made: dict[str, list[str]] = {}
        for ws_name, labels in (
            # Hook's id comes before Grasper's, so Hook is numbered first: by id, not by name.
            ("W1", [(-1, "Free text", 4), (0, "Grasper", 3), (0, "Hook", 2), (3, "Smoke", 1)]),
            ("W2", [(0, "Liver", 5)]),
        ):
            ws = await conn.fetchval(
                "INSERT INTO workspaces (id, organization_id, name, slug)"
                " VALUES (gen_random_uuid(), $1, $2, $2) RETURNING id",
                org,
                ws_name,
            )
            # Ids in a known order, so the tie at sort_order 0 is decided by them.
            for order, name, number in labels:
                await conn.execute(
                    "INSERT INTO labels (id, workspace_id, name, color, label_type, sort_order)"
                    " VALUES ($1, $2, $3, '#000000', 'shape', $4)",
                    uuid.UUID(int=number),
                    ws,
                    name,
                    order,
                )
            made[ws_name] = [name for _o, name, _n in labels]
        return made
    finally:
        await conn.close()


async def _numbers() -> tuple[dict[str, int], dict[str, int]]:
    conn = await asyncpg.connect(asyncpg_dsn(_URL))
    try:
        labels = {
            r["name"]: r["category_id"]
            for r in await conn.fetch("SELECT name, category_id FROM labels")
        }
        counters = {
            r["name"]: r["last_category_id"]
            for r in await conn.fetch("SELECT name, last_category_id FROM workspaces")
        }
        return labels, counters
    finally:
        await conn.close()


def test_the_migration_gives_existing_labels_the_ids_exports_gave_them():
    asyncio.run(recreate_database(_DB))
    try:
        migrate(_URL, BEFORE)
        asyncio.run(_seed())
        migrate(_URL, AFTER)
        labels, counters = asyncio.run(_numbers())
        assert labels == {"Free text": 1, "Hook": 2, "Grasper": 3, "Smoke": 4, "Liver": 1}
        assert counters == {"W1": 4, "W2": 1}
    finally:
        asyncio.run(drop_database(_DB))
