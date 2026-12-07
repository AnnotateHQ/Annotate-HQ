"""Statistics export endpoint: a manager-only ZIP of CSV tables."""

import io
import zipfile

EXPECTED_FILES = {
    "samples.csv",
    "time_per_user_sample.csv",
    "members.csv",
    "agreement_per_frame.csv",
    "agreement_pairs.csv",
    "status_transitions.csv",
}


async def test_statistics_export_is_a_zip_of_tables(project):
    owner, org = project["owner"], project["org"]
    r = await owner.get(f"/api/exports/statistics?organization_id={org['id']}")
    assert r.status_code == 200, r.text
    assert r.headers["content-type"] == "application/zip"
    assert r.headers.get("cache-control") == "no-store"
    z = zipfile.ZipFile(io.BytesIO(r.content))
    names = set(z.namelist())
    assert EXPECTED_FILES <= names
    # samples.csv has a header row and the project's one sample.
    body = z.read("samples.csv").decode()
    assert "cohens_kappa" in body
    assert "mean_iou" in body
    assert project["sample"]["name"] in body


async def test_statistics_export_requires_manager(project, make_user, add_member):
    annotator = await make_user("Annie")
    await add_member(project["owner"], project["org"]["slug"], annotator, role="annotator")
    r = await annotator.get(f"/api/exports/statistics?organization_id={project['org']['id']}")
    assert r.status_code == 403


async def test_statistics_export_rejects_non_member(project, make_user):
    outsider = await make_user("Outsider")
    r = await outsider.get(f"/api/exports/statistics?organization_id={project['org']['id']}")
    assert r.status_code == 403


async def test_statistics_export_of_one_workspace_has_only_its_samples(project):
    owner, org = project["owner"], project["org"]
    ws2 = (
        await owner.post(
            f"/api/workspaces?organization_id={org['id']}",
            {"name": "WS2", "slug": f"ws2-{owner.id[:8]}", "kind": "video"},
        )
    ).json()
    ds2 = (await owner.post(f"/api/datasets?workspace_id={ws2['id']}", {"name": "DS2"})).json()
    await owner.post(f"/api/samples?dataset_id={ds2['id']}", {"name": "Elsewhere"})
    url = f"/api/exports/statistics?organization_id={org['id']}"
    r = await owner.get(f"{url}&workspace_id={project['ws']['id']}")
    assert r.status_code == 200, r.text
    z = zipfile.ZipFile(io.BytesIO(r.content))
    body = z.read("samples.csv").decode("utf-8-sig")
    assert project["sample"]["name"] in body
    assert "Elsewhere" not in body
    assert f"for workspace {project['ws']['name']} of organization" in z.read("README.txt").decode()
    # The whole organization still has both.
    whole = zipfile.ZipFile(io.BytesIO((await owner.get(url)).content))
    assert "Elsewhere" in whole.read("samples.csv").decode("utf-8-sig")
