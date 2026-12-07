"""Malformed values that used to reach the database or the disk: a NUL in the
path, a non-ASCII link signature, NaN in attributes, paging numbers past the
database's integers, and control characters in names."""

import json
import time
import uuid

import pytest

from src.schemas.common import clean_text
from tests.helpers import point_annotation


async def test_a_nul_in_an_organizations_slug_is_a_422(project):
    r = await project["owner"].get("/api/organizations/a%00b")
    assert r.status_code == 422
    assert "NUL" in r.json()["detail"]


async def test_a_nul_in_a_stream_file_name_is_a_422(project, set_dataset_row):
    ds = project["ds"]["id"]
    await set_dataset_row(ds, hls_path=f"{ds}/master.m3u8")
    r = await project["owner"].get(f"/api/media/{ds}/hls/720p/seg%00.ts")
    assert r.status_code == 422


async def test_a_download_link_with_a_non_ascii_signature_has_expired(client):
    r = await client.get(
        f"/api/training-exports/{uuid.uuid4()}/file",
        params={"user": str(uuid.uuid4()), "expires": int(time.time()) + 60, "sig": "é"},
    )
    assert r.status_code == 403
    assert r.json()["detail"] == "This download link has expired."


@pytest.mark.parametrize("token", ["NaN", "Infinity", "-Infinity"])
async def test_attributes_with_nan_or_infinity_are_a_422(project, make_label, token):
    owner = project["owner"]
    label = await make_label(owner, project["ws"]["id"])
    body = point_annotation(project["sample"]["id"], label["id"], attributes={"k": "__X__"})
    r = await owner._client.post(
        "/api/annotations",
        content=json.dumps(body).replace('"__X__"', token),
        headers={**owner._h, "content-type": "application/json"},
    )
    assert r.status_code == 422
    assert "NaN or Infinity" in r.text


@pytest.mark.parametrize(
    "path", ["/api/datasets?workspace_id={ws}", "/api/samples?dataset_id={ds}", "/api/samples/mine"]
)
async def test_skipping_past_the_largest_integer_is_a_422(project, path):
    url = path.format(ws=project["ws"]["id"], ds=project["ds"]["id"])
    sep = "&" if "?" in url else "?"
    r = await project["owner"].get(f"{url}{sep}skip={2**63}")
    assert r.status_code == 422


@pytest.mark.parametrize("path", ["/api/admin/users", "/api/admin/organizations"])
async def test_an_admin_offset_past_the_largest_integer_is_a_422(superuser, path):
    r = await superuser.get(f"{path}?offset={2**63}")
    assert r.status_code == 422


@pytest.mark.parametrize(
    ("sent", "kept"),
    [
        ("\x1b[2J\x1b[31mred", "[2J[31mred"),
        ("a\x07b\x7fc\x85d", "abcd"),
        ("soft­hyphen", "softhyphen"),
        ("x⁢y⁪z￹", "xyz"),
        ("tag\U000e0041\U000e0042s", "tags"),
        ("tab\tand\nline", "tab\tand\nline"),
        # A subdivision flag (England) keeps its tag characters.
        ("\U0001f3f4\U000e0067\U000e0062\U000e0065\U000e006e\U000e0067\U000e007f", None),
    ],
)
def test_control_and_invisible_format_characters_are_dropped(sent, kept):
    assert clean_text(sent) == (sent if kept is None else kept)


async def test_a_name_made_of_control_characters_is_refused_as_empty(project):
    owner, ws = project["owner"], project["ws"]
    r = await owner.post(f"/api/datasets?workspace_id={ws['id']}", {"name": "\x01\x02"})
    assert r.status_code == 422


async def test_control_characters_are_not_stored_in_a_name(project):
    owner, ws = project["owner"], project["ws"]
    r = await owner.post(f"/api/datasets?workspace_id={ws['id']}", {"name": "\x1bclean\x07"})
    assert r.status_code == 201, r.text
    assert r.json()["name"] == "clean"
