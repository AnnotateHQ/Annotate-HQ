"""Workspace + dataset CRUD and manager-gating."""

import pytest
import pytest_asyncio

from tests.helpers import PASSWORD


@pytest_asyncio.fixture
async def member(project, make_user, add_member):
    """A plain annotator-role member of the project org."""
    m = await make_user("Member")
    await add_member(project["owner"], project["org"]["slug"], m, "annotator")
    return m


# ── Workspaces ──


async def test_member_can_list_and_get_workspace(project, member):
    org_id, ws_id = project["org"]["id"], project["ws"]["id"]
    assert (await member.get(f"/api/workspaces?organization_id={org_id}")).status_code == 200
    assert (await member.get(f"/api/workspaces/{ws_id}")).status_code == 200


async def test_non_member_cannot_get_workspace(project, make_user):
    outsider = await make_user("Outsider")
    assert (await outsider.get(f"/api/workspaces/{project['ws']['id']}")).status_code == 403


async def test_plain_member_cannot_create_workspace(project, member):
    r = await member.post(
        f"/api/workspaces?organization_id={project['org']['id']}", {"name": "Nope", "slug": "nope"}
    )
    assert r.status_code == 403


async def test_a_superuser_creates_a_workspace_in_any_organization(project, superuser, monkeypatch):
    """A superuser who is not a member creates one, as every other
    organization route lets them act."""
    from src.services import sam2_gateway

    async def no_gpu():
        return {"available": True, "device": "cpu"}

    monkeypatch.setattr(sam2_gateway, "get_status", no_gpu)
    r = await superuser.post(
        f"/api/workspaces?organization_id={project['org']['id']}", {"name": "Ops", "slug": "ops"}
    )
    assert r.status_code == 201, r.text


@pytest.mark.parametrize(
    ("status", "model"),
    [
        ({"available": True, "device": "cpu"}, "small"),
        ({"available": True, "device": "cuda"}, "large"),
        ({"available": False, "error": "SAM2 service not reachable"}, "large"),
    ],
)
async def test_a_new_workspace_runs_the_small_sam2_without_a_gpu(
    project, monkeypatch, status, model
):
    """Large takes 7 to 11 s a frame on a CPU and Small 2 s, with the same
    accuracy, so a new workspace on a computer with no GPU starts on Small."""
    from src.services import sam2_gateway

    async def fake_status():
        return status

    monkeypatch.setattr(sam2_gateway, "get_status", fake_status)
    owner, org_id = project["owner"], project["org"]["id"]
    r = await owner.post(
        f"/api/workspaces?organization_id={org_id}",
        {"name": "New", "slug": f"new-{owner.id[:8]}"},
    )
    assert r.status_code == 201, r.text
    assert r.json()["default_base_model"] == model
    # Existing workspaces keep their model.
    old = (await owner.get(f"/api/workspaces/{project['ws']['id']}")).json()
    assert old["default_base_model"] == "large"


async def test_owner_can_create_update_delete_workspace(project, password):
    owner, org_id = project["owner"], project["org"]["id"]
    r = await owner.post(
        f"/api/workspaces?organization_id={org_id}",
        {"name": "Extra", "slug": f"extra-{owner.id[:8]}"},
    )
    assert r.status_code == 201
    wid = r.json()["id"]
    assert (await owner.patch(f"/api/workspaces/{wid}", {"name": "Renamed"})).status_code == 200
    assert (await owner.delete(f"/api/workspaces/{wid}", {"password": password})).status_code == 204


async def test_workspace_default_base_model(project):
    owner, ws_id = project["owner"], project["ws"]["id"]
    # Defaults to the large base model.
    assert (await owner.get(f"/api/workspaces/{ws_id}")).json()["default_base_model"] == "large"
    # Can switch to small, and it persists.
    r = await owner.patch(f"/api/workspaces/{ws_id}", {"default_base_model": "small"})
    assert r.status_code == 200
    assert r.json()["default_base_model"] == "small"
    assert (await owner.get(f"/api/workspaces/{ws_id}")).json()["default_base_model"] == "small"
    # Unknown values are rejected.
    bad = await owner.patch(f"/api/workspaces/{ws_id}", {"default_base_model": "huge"})
    assert bad.status_code == 422


async def test_get_missing_workspace_404(project):
    missing = "00000000-0000-0000-0000-000000000000"
    assert (await project["owner"].get(f"/api/workspaces/{missing}")).status_code == 404


# ── Datasets ──


async def test_plain_member_cannot_create_dataset(project, member):
    r = await member.post(f"/api/datasets?workspace_id={project['ws']['id']}", {"name": "X"})
    assert r.status_code == 403


async def test_member_can_read_dataset(project, member):
    assert (await member.get(f"/api/datasets/{project['ds']['id']}")).status_code == 200


async def test_owner_dataset_crud(project):
    owner, ws_id = project["owner"], project["ws"]["id"]
    r = await owner.post(f"/api/datasets?workspace_id={ws_id}", {"name": "D2"})
    assert r.status_code == 201
    did = r.json()["id"]
    assert (await owner.patch(f"/api/datasets/{did}", {"description": "hi"})).status_code == 200
    assert (await owner.get(f"/api/datasets/{did}")).json()["description"] == "hi"
    assert (await owner.delete(f"/api/datasets/{did}", {"password": PASSWORD})).status_code == 204
    assert (await owner.get(f"/api/datasets/{did}")).status_code == 404


async def test_delete_dataset_is_hard_and_cascades(project):
    """Deleting a dataset is a real (hard) delete: the dataset row AND its samples
    are gone, not soft-hidden."""
    owner, ds, sample = project["owner"], project["ds"], project["sample"]
    assert (
        await owner.delete(f"/api/datasets/{ds['id']}", {"password": PASSWORD})
    ).status_code == 204
    assert (await owner.get(f"/api/datasets/{ds['id']}")).status_code == 404
    # The sample cascaded away with its parent dataset.
    assert (await owner.get(f"/api/samples/{sample['id']}")).status_code == 404


async def test_delete_workspace_is_hard_and_cascades(project, password):
    """Deleting a workspace hard-deletes its datasets and samples too."""
    owner, ws, ds, sample = project["owner"], project["ws"], project["ds"], project["sample"]
    assert (
        await owner.delete(f"/api/workspaces/{ws['id']}", {"password": password})
    ).status_code == 204
    assert (await owner.get(f"/api/datasets/{ds['id']}")).status_code == 404
    assert (await owner.get(f"/api/samples/{sample['id']}")).status_code == 404


async def test_delete_workspace_cascades_past_labels_and_annotations(project, make_label, password):
    """The cascade has two branches out of a workspace, and they interact.

    A workspace owns both its labels and its datasets, and an annotation points
    at both a sample and a label. Deleting the workspace therefore has to get rid
    of the annotations before the labels they reference, or the annotation->label
    rule refuses. Nothing else in the suite deletes a workspace that has
    annotations in it, so without this test the database's rule could drift
    from the model's unnoticed.
    """
    owner, ws, ds = project["owner"], project["ws"], project["ds"]
    label = await make_label(owner, ws["id"])
    r = await owner.post(
        "/api/annotations",
        {
            "sample_id": project["sample"]["id"],
            "label_id": label["id"],
            "frame_number": 0,
            "annotation_type": "point",
            "geometry": {"points": [[1, 1]]},
        },
    )
    assert r.status_code == 201, r.text
    assert (
        await owner.delete(f"/api/workspaces/{ws['id']}", {"password": password})
    ).status_code == 204
    assert (await owner.get(f"/api/datasets/{ds['id']}")).status_code == 404


async def test_delete_sample_is_hard(project):
    """Deleting a sample removes the row (no soft-hide)."""
    owner, sample = project["owner"], project["sample"]
    assert (
        await owner.delete(f"/api/samples/{sample['id']}", {"password": PASSWORD})
    ).status_code == 204
    assert (await owner.get(f"/api/samples/{sample['id']}")).status_code == 404


async def test_workspace_delete_goes_through_with_work_in_progress(
    project, make_user, add_member, password
):
    """A sample mid-annotation does not block deleting its workspace, as it
    does not block deleting an organization or a dataset: the owner-or-admin
    rule and the password guard it."""
    owner, sid = project["owner"], project["sample"]["id"]
    a1 = await make_user("Ann1")
    await add_member(owner, project["org"]["slug"], a1, "annotator")
    r = await owner.put(
        f"/api/samples/{sid}/assignments", {"annotator_ids": [a1.id], "reviewer_ids": []}
    )
    assert r.status_code == 200
    assert (
        await a1.put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    ).status_code == 200
    r = await owner.delete(f"/api/workspaces/{project['ws']['id']}", {"password": password})
    assert r.status_code == 204, r.text
    assert (await owner.get(f"/api/samples/{sid}")).status_code == 404


async def test_duplicate_workspace_slug_in_same_org_rejected(project):
    owner, org_id = project["owner"], project["org"]["id"]
    taken = project["ws"]["slug"]
    r = await owner.post(
        f"/api/workspaces?organization_id={org_id}", {"name": "Dup", "slug": taken}
    )
    assert r.status_code in (400, 409)


async def test_same_workspace_slug_allowed_across_orgs(project, make_user):
    other = await make_user("OtherOwner")
    r = await other.post("/api/organizations", {"name": "Org2", "slug": f"org2-{other.id[:8]}"})
    assert r.status_code == 201
    r = await other.post(
        f"/api/workspaces?organization_id={r.json()['id']}",
        {"name": "WS", "slug": project["ws"]["slug"]},
    )
    assert r.status_code == 201


async def test_plain_member_cannot_update_workspace(project, make_user, add_member):
    member = await make_user("Member")
    await add_member(project["owner"], project["org"]["slug"], member, "annotator")
    r = await member.patch(f"/api/workspaces/{project['ws']['id']}", {"name": "Hijacked"})
    assert r.status_code == 403


async def test_outsider_cannot_read_dataset(project, make_user):
    outsider = await make_user("Outsider")
    assert (await outsider.get(f"/api/datasets/{project['ds']['id']}")).status_code == 403


# ── Deleting a workspace needs more than a managing role ──


async def test_a_manager_cannot_delete_a_workspace(project, make_user, add_member):
    """Running the work inside a workspace is not the same as ending it.

    A manager creates datasets, assigns people and reviews output all day. That
    is a different kind of authority from destroying every dataset, sample and
    annotation beneath the workspace in one click, so the two are separated.
    """
    manager = await make_user("Manager")
    await add_member(project["owner"], project["org"]["slug"], manager, "manager")
    r = await manager.delete(f"/api/workspaces/{project['ws']['id']}")
    assert r.status_code == 403
    assert "owner" in r.json()["detail"].lower()
    # And it really is still there, not merely refused.
    assert (await project["owner"].get(f"/api/workspaces/{project['ws']['id']}")).status_code == 200


async def test_an_admin_can_delete_a_workspace(project, make_user, add_member, password):
    admin = await make_user("Admin")
    await add_member(project["owner"], project["org"]["slug"], admin, "admin")
    r = await admin.delete(f"/api/workspaces/{project['ws']['id']}", {"password": password})
    assert r.status_code == 204, r.text


async def test_an_annotator_still_cannot_delete_a_workspace(
    project, make_user, add_member, password
):
    member = await make_user("Annotator")
    await add_member(project["owner"], project["org"]["slug"], member, "annotator")
    # With their own right password, so it is the role that refuses, not a
    # missing password.
    r = await member.delete(f"/api/workspaces/{project['ws']['id']}", {"password": password})
    assert r.status_code == 403
    assert "password" not in r.json()["detail"].lower()


async def test_deleting_a_workspace_needs_the_password(project, password, superuser):
    """The organization's delete asks for the owner's password; without the
    same here, deleting its workspaces one by one would destroy just as much."""
    owner, wid = project["owner"], project["ws"]["id"]
    for body in (None, {"password": "wrong-password"}):
        r = await owner.delete(f"/api/workspaces/{wid}", body)
        assert r.status_code == 403, r.text
        assert "password" in r.json()["detail"].lower()
    assert (await owner.get(f"/api/workspaces/{wid}")).status_code == 200
    # A superuser is asked too: the password guards against a borrowed session,
    # and a superuser's is the most valuable one to borrow.
    assert (await superuser.delete(f"/api/workspaces/{wid}")).status_code == 403
    r = await superuser.delete(f"/api/workspaces/{wid}", {"password": password})
    assert r.status_code == 204, r.text


async def test_datasets_listed_page_by_page_are_each_listed_once(project, db_session):
    """A workspace past one page of datasets is read page by page (the
    frontend's fetchDatasets), so datasets created at the same moment (in one
    transaction) need a fixed order, or one could be on two pages and another
    on none."""
    from sqlalchemy import text

    owner, ws = project["owner"], project["ws"]["id"]
    for i in range(24):
        r = await owner.post(f"/api/datasets?workspace_id={ws}", {"name": f"ds-{i:03d}"})
        assert r.status_code == 201, r.text
    await db_session.execute(
        text("UPDATE datasets SET created_at = '2026-11-01T00:00:00Z' WHERE workspace_id = :w"),
        {"w": ws},
    )
    await db_session.commit()

    seen: list[str] = []
    for skip in range(0, 25, 5):
        r = await owner.get(f"/api/datasets?workspace_id={ws}&skip={skip}&limit=5")
        assert r.status_code == 200, r.text
        seen += [d["id"] for d in r.json()]
    assert len(seen) == len(set(seen)) == 25


async def test_reading_a_workspace_loads_neither_its_labels_nor_its_datasets(
    project, make_label, db_session
):
    """A workspace is read on almost every request: its labels and datasets
    are queried where they are needed, never loaded with it."""
    import uuid

    from sqlalchemy import inspect

    from src.models.workspace import Workspace

    await make_label(project["owner"], project["ws"]["id"])
    ws = await db_session.get(Workspace, uuid.UUID(project["ws"]["id"]))
    assert ws is not None
    assert {"labels", "datasets"} <= inspect(ws).unloaded


async def test_deleting_an_organization_deletes_its_loaded_workspaces(
    project, make_label, password
):
    """The organization's delete cascades to its workspaces in the session,
    whose labels and datasets the database deletes."""
    owner, org, ws = project["owner"], project["org"], project["ws"]
    await make_label(owner, ws["id"])
    assert (await owner.get(f"/api/workspaces/{ws['id']}")).status_code == 200
    r = await owner.delete(f"/api/organizations/{org['slug']}", {"password": password})
    assert r.status_code == 204, r.text
    assert (await owner.get(f"/api/datasets/{project['ds']['id']}")).status_code == 404


# ── Deleting a dataset asks for the password ──


async def test_deleting_a_dataset_asks_for_the_password(project, password):
    """A dataset contains its video and every annotation on it, and the
    type-the-name prompt exists in the interface only."""
    owner, ds = project["owner"], project["ds"]["id"]
    assert (await owner.delete(f"/api/datasets/{ds}")).status_code == 403
    assert (
        await owner.delete(f"/api/datasets/{ds}", {"password": "Wrong!passw0rd9"})
    ).status_code == 403
    assert (await owner.get(f"/api/datasets/{ds}")).status_code == 200
    assert (await owner.delete(f"/api/datasets/{ds}", {"password": password})).status_code == 204
    assert (await owner.get(f"/api/datasets/{ds}")).status_code == 404
