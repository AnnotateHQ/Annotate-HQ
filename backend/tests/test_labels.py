"""Label CRUD, validation, and cross-workspace ownership enforcement."""


async def test_create_label_requires_manage(project, make_user, add_member):
    member = await make_user("Member")
    await add_member(project["owner"], project["org"]["slug"], member, "annotator")
    r = await member.post(
        "/api/labels", {"workspace_id": project["ws"]["id"], "name": "x", "color": "#fff"}
    )
    assert r.status_code == 403


async def test_label_crud(project):
    owner, ws_id = project["owner"], project["ws"]["id"]
    r = await owner.post("/api/labels", {"workspace_id": ws_id, "name": "car", "color": "#00ff00"})
    assert r.status_code == 201
    lid = r.json()["id"]
    assert (await owner.get(f"/api/labels?workspace_id={ws_id}")).status_code == 200
    assert (await owner.patch(f"/api/labels/{lid}", {"name": "truck"})).status_code == 200
    assert (await owner.get(f"/api/labels/{lid}")).json()["name"] == "truck"
    assert (await owner.delete(f"/api/labels/{lid}")).status_code == 204


async def test_invalid_color_rejected(project):
    r = await project["owner"].post(
        "/api/labels", {"workspace_id": project["ws"]["id"], "name": "x", "color": "notacolor"}
    )
    assert r.status_code == 422


async def test_annotation_rejects_label_from_other_workspace(project, make_label):
    """A label belongs to a workspace; using it on a sample in a different
    workspace must be rejected (cross-workspace integrity)."""
    owner = project["owner"]
    # Second workspace + dataset + sample under the same org
    r = await owner.post(
        f"/api/workspaces?organization_id={project['org']['id']}",
        {"name": "WS2", "slug": f"ws2-{owner.id[:8]}"},
    )
    ws2 = r.json()
    ds2 = (await owner.post(f"/api/datasets?workspace_id={ws2['id']}", {"name": "DS2"})).json()
    sample2 = (await owner.post(f"/api/samples?dataset_id={ds2['id']}", {"name": "S2"})).json()
    # Label created in workspace 1
    label_ws1 = await make_label(owner, project["ws"]["id"])
    # Using the WS1 label on a WS2 sample -> rejected
    r = await owner.post(
        "/api/annotations",
        {
            "sample_id": sample2["id"],
            "label_id": label_ws1["id"],
            "frame_number": 0,
            "annotation_type": "point",
            "geometry": {"points": [[1, 1]]},
        },
    )
    assert r.status_code == 400


async def test_label_in_use_cannot_be_deleted(project, make_label):
    """The only thing standing between a label deletion and its annotations.

    The database cascades annotations when a label goes, because a workspace
    delete needs that to work. So the protection against destroying annotations
    by removing a label they use is in the service: the delete is refused with
    a 409, and the annotation is still there afterwards.
    """
    owner = project["owner"]
    label = await make_label(owner, project["ws"]["id"])
    ann = await owner.post(
        "/api/annotations",
        {
            "sample_id": project["sample"]["id"],
            "label_id": label["id"],
            "frame_number": 0,
            "annotation_type": "point",
            "geometry": {"points": [[1, 1]]},
        },
    )
    assert ann.status_code == 201, ann.text

    r = await owner.delete(f"/api/labels/{label['id']}")
    assert r.status_code == 409
    assert "still reference" in r.text
    assert (await owner.get(f"/api/annotations/{ann.json()['id']}")).status_code == 200

    # Once the annotation is gone the label deletes normally.
    assert (await owner.delete(f"/api/annotations/{ann.json()['id']}")).status_code == 204
    assert (await owner.delete(f"/api/labels/{label['id']}")).status_code == 204


async def test_label_usage_lists_where_a_label_is_used(project, make_label, make_user, add_member):
    """The Labels page asks this before offering a delete: an unused label is
    safe to remove, and for a used one the samples that use it are listed."""
    owner, ws_id = project["owner"], project["ws"]["id"]
    label = await make_label(owner, ws_id)

    r = await owner.get(f"/api/labels/{label['id']}/usage")
    assert r.status_code == 200, r.text
    assert r.json() == {"annotation_count": 0, "sample_count": 0, "samples": []}

    for frame in (0, 1):
        ann = await owner.post(
            "/api/annotations",
            {
                "sample_id": project["sample"]["id"],
                "label_id": label["id"],
                "frame_number": frame,
                "annotation_type": "point",
                "geometry": {"points": [[1, 1]]},
            },
        )
        assert ann.status_code == 201, ann.text

    usage = (await owner.get(f"/api/labels/{label['id']}/usage")).json()
    assert usage["annotation_count"] == 2
    assert usage["sample_count"] == 1
    assert usage["samples"][0]["sample_id"] == project["sample"]["id"]
    assert usage["samples"][0]["sample_name"] == project["sample"]["name"]
    assert usage["samples"][0]["annotation_count"] == 2

    # Counts span every annotator's work: managers only.
    member = await make_user("Usage Annotator")
    await add_member(owner, project["org"]["slug"], member, "annotator")
    assert (await member.get(f"/api/labels/{label['id']}/usage")).status_code == 403


# ── Label names, kinds and required fields ──


async def test_a_null_for_a_required_field_is_a_422_not_a_500(project, make_label):
    owner = project["owner"]
    label = await make_label(owner, project["ws"]["id"])
    r = await owner.patch(f"/api/labels/{label['id']}", {"name": None})
    assert r.status_code == 422, r.text
    assert "name" in r.text
    r = await owner.patch(f"/api/datasets/{project['ds']['id']}", {"name": None})
    assert r.status_code == 422, r.text
    # Leaving a field out still means "unchanged"; a nullable one may be cleared.
    r = await owner.patch(f"/api/labels/{label['id']}", {"color": "#00ff00"})
    assert r.status_code == 200, r.text


async def test_a_workspace_has_one_label_per_name(project, make_label):
    owner, ws = project["owner"], project["ws"]["id"]
    car = await make_label(owner, ws, name="Car")
    r = await owner.post("/api/labels", {"workspace_id": ws, "name": "car", "color": "#00ff00"})
    assert r.status_code == 409, r.text
    other = await make_label(owner, ws, name="Truck")
    r = await owner.patch(f"/api/labels/{other['id']}", {"name": "CAR"})
    assert r.status_code == 409
    # Renaming a label to its own name in another case is fine.
    assert (await owner.patch(f"/api/labels/{car['id']}", {"name": "CAR"})).status_code == 200


async def test_a_label_in_use_keeps_its_kind(project, make_label):
    owner, sid = project["owner"], project["sample"]["id"]
    label = await make_label(owner, project["ws"]["id"], name="Box")
    r = await owner.patch(f"/api/labels/{label['id']}", {"label_type": "event"})
    assert r.status_code == 200
    r = await owner.patch(f"/api/labels/{label['id']}", {"label_type": "shape"})
    assert r.status_code == 200
    r = await owner.post(
        "/api/annotations",
        {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": 0,
            "annotation_type": "polygon",
            "geometry": {"points": [[0, 0], [10, 0], [0, 10]]},
        },
    )
    assert r.status_code == 201, r.text
    r = await owner.patch(f"/api/labels/{label['id']}", {"label_type": "event"})
    assert r.status_code == 409, r.text


async def test_a_change_of_kind_locks_the_label_before_counting(project, make_label):
    """As for a delete: an annotation saved meanwhile is either counted or
    waits for the change, so a shape cannot end up under an event label."""
    from sqlalchemy import event
    from sqlalchemy.engine import Engine

    owner = project["owner"]
    label = await make_label(owner, project["ws"]["id"], name="Box")
    statements: list[str] = []

    def seen(conn, cursor, statement, parameters, context, executemany):
        statements.append(statement)

    event.listen(Engine, "before_cursor_execute", seen)
    try:
        r = await owner.patch(f"/api/labels/{label['id']}", {"label_type": "event"})
    finally:
        event.remove(Engine, "before_cursor_execute", seen)
    assert r.status_code == 200, r.text
    locked = next(i for i, s in enumerate(statements) if "FROM labels" in s and "FOR UPDATE" in s)
    counted = next(i for i, s in enumerate(statements) if "FROM annotations" in s)
    assert locked < counted


async def test_a_new_label_goes_after_the_others(project):
    """Even after a delete, a new label takes its own place at the end, so no
    two labels share a place (which would order them by name)."""
    owner, ws_id = project["owner"], project["ws"]["id"]

    async def create(name):
        r = await owner.post("/api/labels", {"workspace_id": ws_id, "name": name, "color": "#f00"})
        assert r.status_code == 201, r.text
        return r.json()

    first = await create("Bleeding")
    await create("Clip")
    await create("Cut")
    assert (await owner.delete(f"/api/labels/{first['id']}")).status_code == 204
    await create("Burn")
    listed = [
        (lab["name"], lab["sort_order"])
        for lab in (await owner.get(f"/api/labels?workspace_id={ws_id}")).json()
        if not lab.get("free_text")
    ]
    assert listed == [("Clip", 1), ("Cut", 2), ("Burn", 3)]


async def test_a_rename_does_not_move_a_label(project):
    """Labels in the same place are listed by name. Renaming one keeps the
    order shown, and the editor's number keys with it."""
    owner, ws_id = project["owner"], project["ws"]["id"]
    ids = {}
    for name in ("Zeta", "Alpha", "Mid"):
        r = await owner.post(
            "/api/labels", {"workspace_id": ws_id, "name": name, "color": "#f00", "sort_order": 0}
        )
        ids[name] = r.json()["id"]

    async def names():
        labels = (await owner.get(f"/api/labels?workspace_id={ws_id}")).json()
        return [lab["name"] for lab in labels if not lab.get("free_text")]

    assert await names() == ["Alpha", "Mid", "Zeta"]
    r = await owner.patch(f"/api/labels/{ids['Alpha']}", {"name": "Omega"})
    assert r.status_code == 200, r.text
    assert await names() == ["Omega", "Mid", "Zeta"]
