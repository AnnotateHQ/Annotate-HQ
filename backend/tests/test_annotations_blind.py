"""Blind annotation: visibility and edit rights per sample role."""

import pytest_asyncio


@pytest_asyncio.fixture
async def scene(project, make_user, add_member, make_label):
    """a1+a2 annotators, rev reviewer, bystander = member but unassigned.
    a1 has one annotation on the sample."""
    a1 = await make_user("Ann1")
    a2 = await make_user("Ann2")
    rev = await make_user("Rev")
    bystander = await make_user("Bystander")
    for u in (a1, a2, rev, bystander):
        await add_member(project["owner"], project["org"]["slug"], u, "annotator")
    sid = project["sample"]["id"]
    await project["owner"].put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a1.id, a2.id], "reviewer_ids": [rev.id]},
    )
    label = await make_label(project["owner"], project["ws"]["id"])

    async def create_ann(actor, frame=0):
        r = await actor.post(
            "/api/annotations",
            {
                "sample_id": sid,
                "label_id": label["id"],
                "frame_number": frame,
                "annotation_type": "point",
                "geometry": {"points": [[1, 1]]},
            },
        )
        assert r.status_code == 201, r.text
        return r.json()

    a1_ann = await create_ann(a1)
    return {
        **project,
        "a1": a1,
        "a2": a2,
        "rev": rev,
        "bystander": bystander,
        "label": label,
        "sid": sid,
        "a1_ann": a1_ann,
        "create_ann": create_ann,
    }


async def test_annotator_sees_only_own(scene):
    # a2 has no annotations and must not see a1's (blind annotation)
    r = await scene["a2"].get(f"/api/annotations?sample_id={scene['sid']}")
    assert r.status_code == 200
    assert r.json() == []


async def test_annotator_sees_own_after_creating(scene):
    await scene["create_ann"](scene["a2"], frame=2)
    r = await scene["a2"].get(f"/api/annotations?sample_id={scene['sid']}")
    ids_owners = {a["created_by_id"] for a in r.json()}
    assert ids_owners == {scene["a2"].id}  # only a2's own


async def test_reviewer_sees_all_layers(scene):
    await scene["create_ann"](scene["a2"], frame=2)
    r = await scene["rev"].get(f"/api/annotations?sample_id={scene['sid']}")
    owners = {a["created_by_id"] for a in r.json()}
    assert owners == {scene["a1"].id, scene["a2"].id}


async def test_owner_manager_sees_all_layers(scene):
    r = await scene["owner"].get(f"/api/annotations?sample_id={scene['sid']}")
    assert len(r.json()) == 1  # a1's annotation visible to the manager


async def test_unassigned_member_is_denied(scene):
    # An org member not assigned to the sample has no access to its annotations,
    # consistent with GET /samples/{id} and the create/save endpoints. "Blind"
    # visibility (seeing only your own layers) applies to assigned annotators above.
    r = await scene["bystander"].get(f"/api/annotations?sample_id={scene['sid']}")
    assert r.status_code == 403


async def test_superuser_assigned_as_annotator_is_blind(project, superuser, make_label, add_member):
    # A superuser explicitly assigned to annotate works blind despite privilege.
    sid = project["sample"]["id"]
    # the superuser must be an org member to be assignable; add then assign as annotator
    await add_member(project["owner"], project["org"]["slug"], superuser, "annotator")
    r = await project["owner"].put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [superuser.id], "reviewer_ids": []},
    )
    assert r.status_code == 200, r.text
    label = await make_label(project["owner"], project["ws"]["id"])
    # owner (manager) creates an annotation; superuser-as-annotator must not see it
    r = await project["owner"].post(
        "/api/annotations",
        {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": 0,
            "annotation_type": "point",
            "geometry": {"points": [[0, 0]]},
        },
    )
    assert r.status_code == 201
    seen = await superuser.get(f"/api/annotations?sample_id={sid}")
    assert seen.json() == []  # blind, even though superuser


async def test_other_annotator_cannot_edit_or_delete(scene):
    aid = scene["a1_ann"]["id"]
    # a2 cannot see it (404 on read) and cannot edit/delete it
    assert (await scene["a2"].get(f"/api/annotations/{aid}")).status_code == 404
    assert (
        await scene["a2"].patch(f"/api/annotations/{aid}", {"frame_number": 9})
    ).status_code in (403, 404)
    assert (await scene["a2"].delete(f"/api/annotations/{aid}")).status_code in (403, 404)


async def test_reviewer_can_read_but_owner_keeps_edit(scene):
    aid = scene["a1_ann"]["id"]
    # reviewer can read the annotator's annotation
    assert (await scene["rev"].get(f"/api/annotations/{aid}")).status_code == 200
    # the creator can edit and delete it
    assert (
        await scene["a1"].patch(f"/api/annotations/{aid}", {"frame_number": 7})
    ).status_code == 200
    assert (await scene["a1"].delete(f"/api/annotations/{aid}")).status_code == 204


async def test_save_all_is_scoped_to_caller(scene):
    sid = scene["sid"]
    # a2 saves their own set; must not delete a1's annotation
    payload = [
        {
            "sample_id": sid,
            "label_id": scene["label"]["id"],
            "frame_number": 3,
            "annotation_type": "point",
            "geometry": {"points": [[2, 2]]},
        }
    ]
    r = await scene["a2"].put(f"/api/annotations/save/{sid}", json={"annotations": payload})
    assert r.status_code == 200
    # a1's annotation still present (visible to the reviewer)
    rev_view = await scene["rev"].get(f"/api/annotations?sample_id={sid}")
    owners = {a["created_by_id"] for a in rev_view.json()}
    assert scene["a1"].id in owners
    assert scene["a2"].id in owners
