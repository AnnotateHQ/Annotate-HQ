"""Resource authorization: org membership, manager-gating, superuser bypass."""


async def test_non_member_cannot_read_sample(project, make_user):
    outsider = await make_user("Outsider")
    r = await outsider.get(f"/api/samples/{project['sample']['id']}")
    assert r.status_code == 403


async def test_assigned_member_can_read_sample(project, make_user, add_member):
    member = await make_user("Member")
    await add_member(project["owner"], project["org"]["slug"], member, "annotator")
    # Reading a sample requires being assigned to it or having a managing role:
    # an org annotator who is not assigned is refused (see below).
    await project["owner"].put(
        f"/api/samples/{project['sample']['id']}/assignments",
        {"annotator_ids": [member.id], "reviewer_ids": []},
    )
    r = await member.get(f"/api/samples/{project['sample']['id']}")
    assert r.status_code == 200


async def test_unassigned_member_cannot_read_sample(project, make_user, add_member):
    member = await make_user("Member")
    await add_member(project["owner"], project["org"]["slug"], member, "annotator")
    # In the org but not assigned to this sample → no access.
    r = await member.get(f"/api/samples/{project['sample']['id']}")
    assert r.status_code == 403


async def test_plain_member_cannot_manage_assignments(project, make_user, add_member):
    member = await make_user("Member")
    await add_member(project["owner"], project["org"]["slug"], member, "annotator")
    r = await member.put(
        f"/api/samples/{project['sample']['id']}/assignments",
        {"annotator_ids": [member.id], "reviewer_ids": []},
    )
    assert r.status_code == 403  # manage role required


async def test_owner_can_manage_assignments(project):
    r = await project["owner"].put(
        f"/api/samples/{project['sample']['id']}/assignments",
        {"annotator_ids": [], "reviewer_ids": []},
    )
    assert r.status_code == 200


async def test_superuser_bypasses_membership(project, superuser):
    # Superuser is not a member of the org but still gets full access.
    sid = project["sample"]["id"]
    assert (await superuser.get(f"/api/samples/{sid}")).status_code == 200
    r = await superuser.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [], "reviewer_ids": []},
    )
    assert r.status_code == 200


async def test_missing_resource_is_404_for_authorized_user(project):
    missing = "00000000-0000-0000-0000-000000000000"
    assert (await project["owner"].get(f"/api/samples/{missing}")).status_code == 404


# PATCH /samples/{id} renames a sample and moves its frame range. The range is
# the definition of the work (shrinking it strands every annotation outside the
# new bounds), so this is a manage action, not something plain org membership
# or even an assignment on the sample should allow.


async def test_unassigned_annotator_cannot_patch_sample(project, make_user, add_member):
    member = await make_user("Member")
    await add_member(project["owner"], project["org"]["slug"], member, "annotator")
    r = await member.patch(f"/api/samples/{project['sample']['id']}", {"name": "Renamed"})
    assert r.status_code == 403


async def test_assigned_annotator_cannot_patch_sample(project, make_user, add_member):
    member = await make_user("Member")
    await add_member(project["owner"], project["org"]["slug"], member, "annotator")
    await project["owner"].put(
        f"/api/samples/{project['sample']['id']}/assignments",
        {"annotator_ids": [member.id], "reviewer_ids": []},
    )
    # Being assigned lets you annotate the sample, not redraw it.
    r = await member.patch(f"/api/samples/{project['sample']['id']}", {"start_frame": 500})
    assert r.status_code == 403


async def test_annotator_cannot_move_sample_frame_range(project, make_user, add_member):
    member = await make_user("Member")
    await add_member(project["owner"], project["org"]["slug"], member, "annotator")
    sid = project["sample"]["id"]
    r = await member.patch(f"/api/samples/{sid}", {"start_frame": 10, "end_frame": 20})
    assert r.status_code == 403
    # And the range really is untouched, not merely reported as refused.
    after = (await project["owner"].get(f"/api/samples/{sid}")).json()
    assert after["start_frame"] == project["sample"]["start_frame"]


async def test_manager_can_patch_sample(project, make_user, add_member):
    manager = await make_user("Manager")
    await add_member(project["owner"], project["org"]["slug"], manager, "manager")
    r = await manager.patch(f"/api/samples/{project['sample']['id']}", {"name": "Renamed"})
    assert r.status_code == 200
    assert r.json()["name"] == "Renamed"


# ── A superuser reads organizations they are not a member of ──


async def test_a_superuser_reads_an_organization_they_are_not_in(superuser, project, make_user):
    """The workspace, dataset and sample routes let them in, and so does the
    organization itself; a 403 there would make its pages say it does not exist."""
    org, owner = project["org"], project["owner"]
    r = await superuser.get(f"/api/organizations/{org['slug']}")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["my_role"] is None
    assert [m.get("email") for m in body["members"]] == [owner.email]
    r = await superuser.get(f"/api/workspaces?organization_id={org['id']}")
    assert r.status_code == 200, r.text
    assert [w["id"] for w in r.json()] == [project["ws"]["id"]]
    # Changing it still goes through the admin routes.
    r = await superuser.patch(f"/api/organizations/{org['slug']}", {"name": "Taken"})
    assert r.status_code == 403
    # Anyone else who is not a member is refused.
    outsider = await make_user("Outsider")
    assert (await outsider.get(f"/api/organizations/{org['slug']}")).status_code == 403
    r = await outsider.get(f"/api/workspaces?organization_id={org['id']}")
    assert r.status_code == 403
