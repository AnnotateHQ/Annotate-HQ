"""The cap on wrong re-entered passwords (services/reauth.py).

Destructive actions ask for the caller's password so that a borrowed session
is not enough. The cap stops that session from guessing the password instead;
it is kept per sign-in session, so a stolen session cannot spend it to lock
the real owner out.
"""

import asyncio
import uuid

from src.config import settings
from tests.helpers import Actor

WRONG = {"password": "not-the-password-1A"}


async def _workspace(owner: Actor, org_id: str, slug: str) -> str:
    r = await owner.post(f"/api/workspaces?organization_id={org_id}", {"name": slug, "slug": slug})
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def test_the_sixth_attempt_is_refused_even_with_the_right_password(project, password):
    owner, ws = project["owner"], project["ws"]
    for _ in range(5):
        r = await owner.delete(f"/api/workspaces/{ws['id']}", WRONG)
        assert r.status_code == 403, r.text
    r = await owner.delete(f"/api/workspaces/{ws['id']}", {"password": password})
    assert r.status_code == 429, r.text
    assert r.headers.get("retry-after")
    assert (await owner.get(f"/api/workspaces/{ws['id']}")).status_code == 200


async def test_another_session_of_the_same_person_is_not_locked(project, client, password):
    """Counted per account, a stolen session could lock the owner out of
    changing the password, the one self-service way to end that stolen session."""
    owner, ws = project["owner"], project["ws"]
    for _ in range(6):
        await owner.delete(f"/api/workspaces/{ws['id']}", WRONG)
    r = await client.post("/api/auth/login", json={"email": owner.email, "password": password})
    assert r.status_code == 200, r.text
    second = Actor(client, owner.id, owner.email, r.json()["access_token"])
    r = await second.delete(f"/api/workspaces/{ws['id']}", {"password": password})
    assert r.status_code == 204, r.text


async def test_a_refresh_does_not_reset_the_count(project, client, password):
    """The session id is kept across a refresh, and so is the count."""
    owner, ws = project["owner"], project["ws"]
    r = await client.post("/api/auth/login", json={"email": owner.email, "password": password})
    assert r.status_code == 200, r.text
    session = Actor(client, owner.id, owner.email, r.json()["access_token"])
    for _ in range(5):
        await session.delete(f"/api/workspaces/{ws['id']}", WRONG)
    r = await client.post("/api/auth/refresh")
    assert r.status_code == 200, r.text
    refreshed = Actor(client, owner.id, owner.email, r.json()["access_token"])
    r = await refreshed.delete(f"/api/workspaces/{ws['id']}", {"password": password})
    assert r.status_code == 429, r.text


async def test_a_right_answer_clears_the_count(project, password):
    owner, org_id = project["owner"], project["org"]["id"]
    first = await _workspace(owner, org_id, f"cap-a-{owner.id[:6]}")
    second = await _workspace(owner, org_id, f"cap-b-{owner.id[:6]}")
    for _ in range(4):
        await owner.delete(f"/api/workspaces/{first}", WRONG)
    assert (
        await owner.delete(f"/api/workspaces/{first}", {"password": password})
    ).status_code == 204
    for _ in range(4):
        await owner.delete(f"/api/workspaces/{second}", WRONG)
    r = await owner.delete(f"/api/workspaces/{second}", {"password": password})
    assert r.status_code == 204, r.text


async def test_a_burst_of_guesses_gets_no_more_than_the_cap(project):
    """Simultaneous guesses cannot all read the count as "under the cap"
    before the first of them is recorded."""
    owner, ws = project["owner"], project["ws"]
    replies = await asyncio.gather(
        *(owner.delete(f"/api/workspaces/{ws['id']}", WRONG) for _ in range(12))
    )
    checked = [r for r in replies if r.status_code == 403]
    refused = [r for r in replies if r.status_code == 429]
    assert len(checked) <= 5
    assert len(checked) + len(refused) == 12


async def test_with_redis_down_production_refuses_the_check(project, password, monkeypatch):
    """Without the count there is no cap; production refuses rather than let
    a borrowed session guess without limit."""
    from src.config import settings
    from src.services import reauth

    class _Down:
        def pipeline(self, *a, **k):
            raise ConnectionError("redis down")

        async def delete(self, *a, **k):
            raise ConnectionError("redis down")

    monkeypatch.setattr(reauth, "_redis", lambda: _Down())
    owner, ws = project["owner"], project["ws"]
    monkeypatch.setattr(settings, "debug", False)
    r = await owner.delete(f"/api/workspaces/{ws['id']}", {"password": password})
    assert r.status_code == 503, r.text
    assert r.headers.get("retry-after")
    assert (await owner.get(f"/api/workspaces/{ws['id']}")).status_code == 200
    # A developer's machine without Redis still works.
    monkeypatch.setattr(settings, "debug", True)
    r = await owner.delete(f"/api/workspaces/{ws['id']}", {"password": password})
    assert r.status_code == 204, r.text


# ── A request without a password is not a wrong password ──


async def test_no_password_is_not_counted_as_a_wrong_one(monkeypatch):
    """A page that asks for the password only once the server says it is
    needed sends a first request without one, and that request must not use up
    one of the session's five tries."""
    from types import SimpleNamespace

    from src.services import reauth

    def no_redis():
        raise AssertionError("an empty answer must not be counted")

    monkeypatch.setattr(reauth, "_redis", no_redis)
    # In production a store that cannot count refuses the check (503): with
    # debug on (as tests run) the failure above would be swallowed, and the
    # test would pass whether the answer was counted or not.
    monkeypatch.setattr(settings, "debug", False)
    user = SimpleNamespace(id=uuid.uuid4(), hashed_password="x")
    assert await reauth.confirm_password(user, None) is False
    assert await reauth.confirm_password(user, "") is False
