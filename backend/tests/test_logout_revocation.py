"""Signing out, and whether it actually revokes anything.

Refresh rotation is covered elsewhere; logout makes a promise of its own: the
person leaving a shared machine expects the session to be over, not merely
closed in their browser. A refresh token is a bearer credential good for days,
so if logout does not genuinely revoke it, "sign out" means nothing to anyone
with a copy.

The refresh token is sent as an HttpOnly cookie (test_refresh_cookie.py checks
the cookie itself). These tests present it explicitly, as a browser would, so
none of them depends on what the client's cookie jar picked up earlier.

The revocation store also fails in opposite directions by design, and only one
of those directions is ever exercised by running the app locally. Production
treats an unreachable Redis as "assume revoked", refusing tokens it cannot vouch
for; development treats it as "assume fine" so nobody is locked out of their own
laptop. That split is right, but it needs tests, because the production half is
the one developers never run.
"""

import pytest

from src.config import settings
from src.routes.auth import REFRESH_COOKIE, refresh_cookie_name
from src.services import token_revocation
from tests.helpers import sign_in


async def _login(client, email: str, password: str) -> dict:
    """The access token from the body and the refresh token from the cookie."""
    r = await sign_in(client, email, password)
    assert r.status_code == 200, r.text
    return {"access_token": r.json()["access_token"], "refresh_token": r.cookies[REFRESH_COOKIE]}


def _cookie(refresh_token: str) -> dict:
    # The cookie name in effect now: the tests below switch to production mode,
    # where the cookie is the __Host- one.
    return {"Cookie": f"{refresh_cookie_name()}={refresh_token}"}


async def _refresh(client, refresh_token: str):
    return await client.post("/api/auth/refresh", headers=_cookie(refresh_token))


async def _logout(client, refresh_token: str):
    return await client.post("/api/auth/logout", headers=_cookie(refresh_token))


# ── What logging out is for ──


async def test_logging_out_stops_the_refresh_token_working(client, make_user, password):
    """After logout the refresh token cannot get a new session.

    Access tokens expire in minutes, so the refresh token is what actually keeps
    someone signed in. If it survives logout, walking away from a shared machine
    leaves a working credential behind for days.
    """
    user = await make_user("Leaver")
    tokens = await _login(client, user.email, password)

    # Deliberately NOT refreshed first to prove it was working. Refreshing
    # rotates, which revokes the presented token, so the refusal below would
    # then prove rotation rather than logout. A token straight from login is
    # valid by construction.
    out = await _logout(client, tokens["refresh_token"])
    assert out.status_code == 204, out.text

    after = await _refresh(client, tokens["refresh_token"])
    assert after.status_code == 401, "the refresh token still worked after signing out"


async def test_logging_out_ends_a_copy_that_rotated_on_elsewhere(client, make_user, password):
    """Someone who copied the cookie and refreshed first has the newer token,
    and the person's own sign-out presents the older one. Revoking only that
    one would leave the copy rotating indefinitely, so the whole session ends."""
    user = await make_user("Copied")
    tokens = await _login(client, user.email, password)
    r = await _refresh(client, tokens["refresh_token"])  # the copy, used first
    assert r.status_code == 200, r.text
    copy = r.cookies[REFRESH_COOKIE]
    assert (await _logout(client, tokens["refresh_token"])).status_code == 204
    assert (await _refresh(client, copy)).status_code == 401


async def test_logging_out_leaves_other_sessions_alone(client, make_user, password):
    """Signing out of one device is not signing out of all of them.

    Someone closing a session on a shared machine should not be logged out on
    their phone; that is what the password-change path is for, and conflating
    the two would make logout quietly destructive.
    """
    user = await make_user("TwoDevices")
    laptop = await _login(client, user.email, password)
    phone = await _login(client, user.email, password)

    out = await _logout(client, laptop["refresh_token"])
    assert out.status_code == 204, out.text

    assert (await _refresh(client, laptop["refresh_token"])).status_code == 401
    assert (await _refresh(client, phone["refresh_token"])).status_code == 200


async def test_logging_out_twice_is_not_an_error(client, make_user, password):
    """Deliberately idempotent: a retried or duplicated sign-out is not a failure.

    The client fires this on tab close, so it can easily arrive twice or after
    the token has already expired.
    """
    user = await make_user("DoubleOut")
    tokens = await _login(client, user.email, password)
    first = await _logout(client, tokens["refresh_token"])
    second = await _logout(client, tokens["refresh_token"])
    assert first.status_code == 204
    assert second.status_code == 204


async def test_logging_out_with_rubbish_is_not_an_error(client):
    """A malformed token is not a session anyway, so logging out with one is not an error."""
    r = await _logout(client, "not-a-token")
    assert r.status_code == 204


async def test_an_access_token_cannot_be_passed_off_as_a_refresh_token(client, make_user, password):
    """Logout decodes with expected_type='refresh', so the wrong kind is ignored.

    Revoking on the strength of an access token would let anyone who sniffed one
    invalidate a session that is not theirs.
    """
    user = await make_user("Confused")
    tokens = await _login(client, user.email, password)
    r = await _logout(client, tokens["access_token"])
    assert r.status_code == 204  # accepted quietly...
    # ...but the real refresh token is untouched, because nothing was revoked.
    assert (await _refresh(client, tokens["refresh_token"])).status_code == 200


# ── The two ways the store can be missing ──


@pytest.fixture
def no_revocation_store(monkeypatch):
    """Simulate Redis being unreachable at the point of the lookup."""
    monkeypatch.setattr(token_revocation, "_get_redis", lambda: None)


async def test_production_refuses_a_token_it_cannot_vouch_for(no_revocation_store, monkeypatch):
    """Fail closed: without the store there is no way to know it was not revoked.

    Accepting would mean every revoked token quietly works again for as long as
    Redis is down, which is exactly when an attacker with one would benefit.
    The refusal is an error of its own rather than "revoked", so the route can
    answer "try again" instead of ending the person's session.
    """
    monkeypatch.setattr(settings, "debug", False)
    with pytest.raises(token_revocation.RevocationStoreUnavailable):
        await token_revocation.is_revoked({"jti": "anything"})


async def test_an_outage_refuses_a_refresh_without_ending_the_session(
    client, make_user, password, no_revocation_store, monkeypatch
):
    """503 and no new token, and the browser's cookie left alone.

    The browser takes a 401 here as "your session is over", which would sign
    out everyone at work, losing unsaved annotations, each time Redis restarts.
    The refresh token is still refused, which is the security half.
    """
    user = await make_user()
    tokens = await _login(client, user.email, password)
    monkeypatch.setattr(settings, "debug", False)
    r = await _refresh(client, tokens["refresh_token"])
    assert r.status_code == 503, r.text
    assert r.headers.get("retry-after")
    assert "access_token" not in r.text
    assert REFRESH_COOKIE not in r.headers.get("set-cookie", "")


async def test_development_continues_without_the_store(no_revocation_store, monkeypatch):
    """Fail open locally, so a developer without Redis is not locked out."""
    monkeypatch.setattr(settings, "debug", True)
    assert await token_revocation.is_revoked({"jti": "anything"}) is False


async def test_production_refuses_to_pretend_a_logout_happened(no_revocation_store, monkeypatch):
    """Revoking must not silently succeed when nothing was written.

    Returning 204 on a logout that recorded nothing would tell the person their
    session was over while the credential still worked.
    """
    monkeypatch.setattr(settings, "debug", False)
    with pytest.raises(RuntimeError):
        await token_revocation.revoke_jti({"jti": "abc", "exp": 9_999_999_999})


async def test_development_lets_a_logout_pass_without_the_store(no_revocation_store, monkeypatch):
    monkeypatch.setattr(settings, "debug", True)
    await token_revocation.revoke_jti({"jti": "abc", "exp": 9_999_999_999})  # no raise


# ── Tokens without an id ──


@pytest.mark.parametrize("debug", [False, True])
async def test_a_token_without_a_jti_is_treated_as_revoked(monkeypatch, debug):
    """A token with no id is a token that could never be revoked.

    Every token issued has an id, so one without is refused.
    """
    monkeypatch.setattr(settings, "debug", debug)
    assert await token_revocation.is_revoked({}) is True


async def test_revoking_a_token_without_a_jti_does_nothing_quietly(monkeypatch):
    """Nothing to revoke, and no store consulted, so no failure to report."""
    monkeypatch.setattr(settings, "debug", False)

    def _boom():
        raise AssertionError("the store should not be consulted")

    monkeypatch.setattr(token_revocation, "_get_redis", _boom)
    await token_revocation.revoke_jti({})  # no raise


# ── The access tokens of an ended session ──


def _bearer(access_token: str) -> dict:
    return {"Authorization": f"Bearer {access_token}"}


async def test_signing_out_also_stops_the_access_token_at_once(client, make_user, password):
    """Not only when it expires (15 minutes): someone with a copy of the page's
    token could otherwise keep reading and writing after the sign-out."""
    user = await make_user("Leaver")
    t = await _login(client, user.email, password)
    assert (await client.get("/api/auth/me", headers=_bearer(t["access_token"]))).status_code == 200
    client.cookies.clear()
    assert (await _logout(client, t["refresh_token"])).status_code == 204
    r = await client.get("/api/auth/me", headers=_bearer(t["access_token"]))
    assert r.status_code == 401
    assert r.json()["detail"] == "Session ended. Sign in again."
    r = await client.patch(
        "/api/auth/me", json={"full_name": "Still here"}, headers=_bearer(t["access_token"])
    )
    assert r.status_code == 401
    # Another session of the same person is not affected.
    other = await _login(client, user.email, password)
    assert (
        await client.get("/api/auth/me", headers=_bearer(other["access_token"]))
    ).status_code == 200


async def test_access_tokens_still_work_when_the_store_cannot_be_read(
    client, make_user, password, monkeypatch
):
    """An unreachable store does not stop every request: the token still
    expires on its own."""
    user = await make_user("Stays")
    t = await _login(client, user.email, password)

    class _Down:
        async def get(self, key):
            raise ConnectionError("redis down")

    monkeypatch.setattr(token_revocation, "_get_redis", lambda: _Down())
    monkeypatch.setattr(settings, "debug", False)
    assert (await client.get("/api/auth/me", headers=_bearer(t["access_token"]))).status_code == 200
