"""A workspace is for video or for CT scans (workspaces.kind).

Video and CT scans are kept apart, and after signing in a person
chooses one. The tests check that a workspace states its kind and keeps it
once it has datasets; that its datasets take only files of that kind, refused
as the file's name arrives; and that the lists the page after sign-in reads
(the organizations, My Assignments) show which kinds there are.
"""

import pytest

from src.config import settings
from tests.helpers import create_project, upload_file

MP4_HEAD = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 200
NIFTI_HEAD = b"\x5c\x01\x00\x00" + b"\x00" * 340 + b"n+1\x00" + b"\x00" * 200


async def _workspace(owner, org_id: str, slug: str, kind: str | None = None):
    body = {"name": slug.title(), "slug": slug}
    if kind is not None:
        body["kind"] = kind
    return await owner.post(f"/api/workspaces?organization_id={org_id}", body)


async def test_a_workspace_is_for_video_unless_ct_is_asked_for(project):
    owner, org = project["owner"], project["org"]
    assert project["ws"]["kind"] == "video"

    r = await _workspace(owner, org["id"], "radiology", "ct")
    assert r.status_code == 201, r.text
    assert r.json()["kind"] == "ct"
    r = await _workspace(owner, org["id"], "plain")
    assert r.json()["kind"] == "video"
    r = await _workspace(owner, org["id"], "odd", "mri")
    assert r.status_code == 422

    listed = await owner.get(f"/api/workspaces?organization_id={org['id']}")
    assert sorted(w["kind"] for w in listed.json()) == ["ct", "video", "video"]


async def test_a_workspace_changes_kind_only_while_it_has_no_datasets(project):
    owner, org = project["owner"], project["org"]
    r = await owner.patch(f"/api/workspaces/{project['ws']['id']}", {"kind": "ct"})
    assert r.status_code == 409
    assert "stays a video workspace" in r.json()["detail"]

    empty = (await _workspace(owner, org["id"], "empty")).json()
    r = await owner.patch(f"/api/workspaces/{empty['id']}", {"kind": "ct"})
    assert r.status_code == 200
    assert r.json()["kind"] == "ct"
    # The same kind again is not a change.
    r = await owner.patch(f"/api/workspaces/{project['ws']['id']}", {"kind": "video"})
    assert r.status_code == 200
    r = await owner.patch(f"/api/workspaces/{empty['id']}", {"kind": None})
    assert r.status_code == 422


@pytest.mark.parametrize(
    ("kind", "filename", "content", "said"),
    [
        ("video", "Chest CT.nii.gz", NIFTI_HEAD, "This is a video workspace"),
        (
            "video",
            "series.zip",
            b"PK\x03\x04" + b"\x00" * 200,
            "This is a video workspace",
        ),
        ("ct", "case.mp4", MP4_HEAD, "This is a CT scans workspace"),
        ("ct", "notes.txt", b"hello" * 50, "This is a CT scans workspace"),
    ],
)
async def test_a_workspace_takes_only_files_of_its_kind(
    make_user, kind, filename, content, said, tmp_path, monkeypatch
):
    monkeypatch.setattr(settings, "upload_dir", str(tmp_path / "uploads"))
    project = await create_project(make_user, kind)
    r = await upload_file(project["owner"], project["ds"]["id"], content, filename)
    assert r.status_code == 400, r.text
    assert said in r.json()["detail"]
    ds = await project["owner"].get(f"/api/datasets/{project['ds']['id']}")
    assert ds.json()["video_status"] == "pending"


async def test_the_organizations_show_how_many_workspaces_of_each_kind(project):
    owner, org = project["owner"], project["org"]
    await _workspace(owner, org["id"], "radiology", "ct")
    await _workspace(owner, org["id"], "radiology-two", "ct")

    r = await owner.get("/api/organizations")
    mine = next(o for o in r.json() if o["id"] == org["id"])
    assert mine["workspace_kinds"] == {"video": 1, "ct": 2}

    other = await owner.post("/api/organizations", {"name": "Empty", "slug": "empty-org"})
    r = await owner.get("/api/organizations")
    empty = next(o for o in r.json() if o["id"] == other.json()["id"])
    assert empty["workspace_kinds"] == {}


async def test_my_assignments_show_the_kind_of_workspace(project, ct_project):
    for p, kind in ((project, "video"), (ct_project, "ct")):
        owner = p["owner"]
        r = await owner.put(
            f"/api/samples/{p['sample']['id']}/assignments",
            {"annotator_ids": [owner.id], "reviewer_ids": []},
        )
        assert r.status_code == 200, r.text
        mine = (await owner.get("/api/samples/mine/enriched")).json()
        assert [s["workspace_kind"] for s in mine] == [kind]
