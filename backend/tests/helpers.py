"""Helpers shared by the test modules; the fixtures are in conftest.py.

Test modules import what they share from here (and from tests/database.py),
never from conftest.py or from one another.
"""

import os
import shutil

import jwt
import pytest
from httpx import AsyncClient
from sqlalchemy import text

from src.config import settings
from tests.database import engine

PASSWORD = "Test!passw0rd123"

# The first bytes of an MP4 file: enough for the upload's file-type check.
MP4_HEADER = b"\x00\x00\x00\x20ftypisom" + b"\x00" * 64

_BOUNDARY = "annotatehqtestboundary"

# For the tests that encode real videos: skipped where ffmpeg is not
# installed, except in CI (where CI is set), which installs it and must not
# skip them without notice.
needs_ffmpeg = pytest.mark.skipif(
    shutil.which("ffmpeg") is None and not os.environ.get("CI"),
    reason="ffmpeg not installed here",
)


class Actor:
    """A registered, logged-in user plus a token-bearing request helper."""

    def __init__(self, client: AsyncClient, user_id: str, email: str, token: str):
        self._client = client
        self.id = user_id
        self.email = email
        self.token = token

    @property
    def _h(self) -> dict:
        return {"Authorization": f"Bearer {self.token}"}

    async def get(self, path, **kw):
        return await self._client.get(path, headers=self._h, **kw)

    async def post(self, path, json=None, **kw):
        return await self._client.post(path, json=json, headers=self._h, **kw)

    async def put(self, path, json=None, **kw):
        return await self._client.put(path, json=json, headers=self._h, **kw)

    async def patch(self, path, json=None, **kw):
        return await self._client.patch(path, json=json, headers=self._h, **kw)

    async def delete(self, path, json=None, **kw):
        # httpx's delete() shorthand takes no body; routes that re-authenticate
        # the caller (deleting an organization) need one.
        if json is not None:
            return await self._client.request("DELETE", path, json=json, headers=self._h, **kw)
        return await self._client.delete(path, headers=self._h, **kw)


async def create_project(make_user, kind: str = "video") -> dict:
    """Create an owner with an organization, a workspace of `kind`, a dataset
    and a sample; return the actors and the created objects in a dict."""
    owner = await make_user("Owner")
    r = await owner.post("/api/organizations", {"name": "Org", "slug": f"org-{owner.id[:8]}"})
    assert r.status_code == 201, r.text
    org = r.json()
    r = await owner.post(
        f"/api/workspaces?organization_id={org['id']}",
        {"name": "WS", "slug": f"ws-{owner.id[:8]}", "kind": kind},
    )
    assert r.status_code == 201, r.text
    ws = r.json()
    r = await owner.post(f"/api/datasets?workspace_id={ws['id']}", {"name": "DS"})
    assert r.status_code == 201, r.text
    ds = r.json()
    r = await owner.post(f"/api/samples?dataset_id={ds['id']}", {"name": "S1"})
    assert r.status_code == 201, r.text
    sample = r.json()
    return {"owner": owner, "org": org, "ws": ws, "ds": ds, "sample": sample}


async def finish_annotating(sample_id: str) -> None:
    """Mark every annotator of a sample as done, as if each pressed Mark Complete.

    A sample is completed only once all of its annotators are done. This is for
    tests that are not about that step."""
    async with engine.begin() as conn:
        await conn.execute(
            text(
                "UPDATE sample_assignments SET completed_at = now() "
                "WHERE sample_id = :s AND role = 'annotator'"
            ),
            {"s": str(sample_id)},
        )


async def two_annotators(project, make_user, add_member, make_label, *, reviewer=True):
    """Two annotators (and a reviewer unless told otherwise) assigned to the
    project's sample, and a label: (owner, a1, a2, reviewer, sample id, label)."""
    owner = project["owner"]
    a1, a2 = await make_user("Ann One"), await make_user("Ann Two")
    for u in (a1, a2):
        await add_member(owner, project["org"]["slug"], u, "annotator")
    rev = None
    reviewers = []
    if reviewer:
        rev = await make_user("Rev")
        await add_member(owner, project["org"]["slug"], rev, "annotator")
        reviewers = [rev.id]
    sid = project["sample"]["id"]
    r = await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a1.id, a2.id], "reviewer_ids": reviewers},
    )
    assert r.status_code == 200, r.text
    label = await make_label(owner, project["ws"]["id"])
    return owner, a1, a2, rev, sid, label


async def to_review(owner, sid) -> None:
    """Mark the sample's annotators done and move the sample to review."""
    await finish_annotating(sid)
    for status in ("in_progress", "completed", "review"):
        r = await owner.put(f"/api/samples/{sid}/status", {"status": status})
        assert r.status_code == 200, r.text


async def final_annotations(actor, sid) -> list[dict]:
    """The sample's annotations that belong to its final set."""
    return [
        a for a in (await actor.get(f"/api/annotations?sample_id={sid}")).json() if a["is_final"]
    ]


def square(x: float, y: float, side: float = 100) -> list[list[float]]:
    """The corners of a square with its top-left corner at (x, y)."""
    return [[x, y], [x + side, y], [x + side, y + side], [x, y + side]]


def polygon_annotation(sample_id, label_id, points, frame=0, **over) -> dict:
    """The body of one polygon annotation; `over` replaces or adds fields."""
    return {
        "sample_id": sample_id,
        "label_id": label_id,
        "frame_number": frame,
        "annotation_type": "polygon",
        "geometry": {"points": points},
        **over,
    }


def point_annotation(sample_id, label_id, frame=0, **over) -> dict:
    """The body of one point annotation; `over` replaces or adds fields."""
    return {
        "sample_id": sample_id,
        "label_id": label_id,
        "frame_number": frame,
        "annotation_type": "point",
        "geometry": {"points": [[1, 1]]},
        **over,
    }


async def save_annotations(actor, sample_id, items, known_ids=()):
    """Save a sample's annotations the way the editor does and return the response.

    ``items`` are the annotations to keep and ``known_ids`` the ids of the
    annotations the editor loaded from the server. Known annotations that are
    left out of ``items`` are deleted."""
    return await actor.put(
        f"/api/annotations/save/{sample_id}",
        {"annotations": list(items), "known_ids": [str(i) for i in known_ids]},
    )


async def saved_annotations(actor, sample_id, items, known_ids=()) -> list[dict]:
    """Call save_annotations, check that it succeeded and return what it stored."""
    r = await save_annotations(actor, sample_id, items, known_ids)
    assert r.status_code == 200, r.text
    return r.json()


async def save_whole_set(actor, sample_id, items):
    """Save ``items`` as the caller's whole set on the sample; return the response.

    Every annotation of the caller's is passed as known, so the ones left out
    of ``items`` are deleted."""
    seen = (await actor.get(f"/api/annotations?sample_id={sample_id}")).json()
    mine = [a["id"] for a in seen if a["created_by_id"] == actor.id]
    return await save_annotations(actor, sample_id, items, mine)


async def sign_in(client: AsyncClient, email: str, password: str):
    """Sign in through the API and return the response, whatever its status."""
    return await client.post("/api/auth/login", json={"email": email, "password": password})


def issued_earlier(token: str, seconds: int = 5) -> str:
    """The same token, signed as if issued `seconds` earlier.

    A password change revokes the tokens issued before it. The comparison is in
    whole seconds, because a JWT's iat claim has a resolution of one second, so
    a token issued in the same second as the change counts as issued after it.
    A test about revocation needs a token that is clearly older, without
    waiting a second for it.
    """
    claims = jwt.decode(token, settings.jwt_secret_key, algorithms=[settings.jwt_algorithm])
    claims["iat"] -= seconds
    return jwt.encode(claims, settings.jwt_secret_key, algorithm=settings.jwt_algorithm)


async def upload_file(actor: Actor, dataset_id: str, content: bytes, filename: str):
    """Upload `content` as a file of the dataset in one multipart request; return the response."""
    body = (
        (
            f"--{_BOUNDARY}\r\n"
            f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'
            "Content-Type: application/octet-stream\r\n\r\n"
        ).encode()
        + content
        + f"\r\n--{_BOUNDARY}--\r\n".encode()
    )
    return await actor._client.post(
        f"/api/media/{dataset_id}/upload",
        content=body,
        headers={
            **actor._h,
            "Content-Type": f"multipart/form-data; boundary={_BOUNDARY}",
            "Content-Length": str(len(body)),
        },
    )
