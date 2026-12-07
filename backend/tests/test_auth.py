"""Auth + account endpoints."""

import pytest

from tests.helpers import issued_earlier


async def test_register_and_login(client, password):
    r = await client.post(
        "/api/auth/register",
        json={"email": "a@example.com", "password": password, "full_name": "A"},
    )
    assert r.status_code == 201
    body = r.json()
    assert body["email"] == "a@example.com"
    assert body["is_superuser"] is False

    r = await client.post("/api/auth/login", json={"email": "a@example.com", "password": password})
    assert r.status_code == 200
    assert "access_token" in r.json()
    # The refresh token is not in the body. It travels only as an HttpOnly
    # cookie, which is the point: a script on the page cannot read it.
    assert "refresh_token" not in r.json()
    assert r.cookies.get("annotatehq_refresh")


async def test_duplicate_email_rejected(client, password):
    payload = {"email": "dup@example.com", "password": password, "full_name": "D"}
    assert (await client.post("/api/auth/register", json=payload)).status_code == 201
    assert (await client.post("/api/auth/register", json=payload)).status_code == 409


async def test_weak_password_rejected(client):
    r = await client.post(
        "/api/auth/register", json={"email": "w@example.com", "password": "short", "full_name": "W"}
    )
    assert r.status_code == 422  # min_length on the schema


async def test_login_wrong_password(client, password):
    await client.post(
        "/api/auth/register",
        json={"email": "b@example.com", "password": password, "full_name": "B"},
    )
    r = await client.post("/api/auth/login", json={"email": "b@example.com", "password": "nope!"})
    assert r.status_code == 401


async def test_me_requires_auth(client):
    assert (await client.get("/api/auth/me")).status_code == 401  # no bearer token


async def test_me_returns_current_user(make_user):
    user = await make_user("Me")
    r = await user.get("/api/auth/me")
    assert r.status_code == 200
    assert r.json()["email"] == user.email


async def test_refresh_rotates_and_revokes(client, password):
    await client.post(
        "/api/auth/register",
        json={"email": "r@example.com", "password": password, "full_name": "R"},
    )
    login = await client.post(
        "/api/auth/login", json={"email": "r@example.com", "password": password}
    )
    refresh = login.cookies["annotatehq_refresh"]
    cookie = {"Cookie": f"annotatehq_refresh={refresh}"}
    r1 = await client.post("/api/auth/refresh", headers=cookie)
    assert r1.status_code == 200
    successor = r1.cookies["annotatehq_refresh"]
    assert successor != refresh  # rotated
    # Presented again before its successor is used, the old token is taken as
    # a retry after a lost reply, and the same successor comes back (no new token).
    r2 = await client.post("/api/auth/refresh", headers=cookie)
    assert r2.status_code == 200
    assert r2.cookies["annotatehq_refresh"] == successor
    # Once the successor is used, the old one is a replay.
    r3 = await client.post(
        "/api/auth/refresh", headers={"Cookie": f"annotatehq_refresh={successor}"}
    )
    assert r3.status_code == 200
    assert (await client.post("/api/auth/refresh", headers=cookie)).status_code == 401


async def test_register_rejected_when_registration_closed(client, password, monkeypatch):
    from src.config import settings

    monkeypatch.setattr(settings, "allow_registration", False)
    r = await client.post(
        "/api/auth/register",
        json={"email": "stranger@example.com", "password": password, "full_name": "Stranger"},
    )
    assert r.status_code == 403
    # And the public flag the login page reads shows registration as closed.
    flag = await client.get("/api/auth/status")
    assert flag.json()["registration_open"] is False


async def test_signing_in_right_after_a_password_change_works(client, make_user, password):
    """The new session must survive the change that created it.

    A JWT's iat is whole seconds, truncated down, while password_changed_at
    keeps microseconds. Compared directly, every token issued during the rest
    of that second would look older than the change, and signing straight back
    in after changing the password would be refused. The re-login here is
    deliberately immediate, in the same wall-clock second as the change.
    """
    user = await make_user("Rotator")
    new_password = "Rotated!passw0rd456"
    changed = await client.post(
        "/api/auth/me/password",
        json={"current_password": password, "new_password": new_password},
        headers={"Authorization": f"Bearer {user.token}"},
    )
    assert changed.status_code == 204, changed.text

    login = await client.post(
        "/api/auth/login", json={"email": user.email, "password": new_password}
    )
    assert login.status_code == 200, login.text
    fresh = login.json()["access_token"]

    me = await client.get("/api/auth/me", headers={"Authorization": f"Bearer {fresh}"})
    assert me.status_code == 200, me.text


async def test_a_token_from_before_the_change_is_still_rejected(client, make_user, password):
    """Tokens issued before the change are still revoked."""
    user = await make_user("Rotator2")
    stale = issued_earlier(user.token)
    r = await client.post(
        "/api/auth/me/password",
        json={"current_password": password, "new_password": "Rotated!passw0rd789"},
        headers={"Authorization": f"Bearer {stale}"},
    )
    assert r.status_code == 204, r.text

    used = await client.get("/api/auth/me", headers={"Authorization": f"Bearer {stale}"})
    assert used.status_code == 401


async def test_refreshing_right_after_a_password_change_works(client, make_user, password):
    """The refresh route applies the same whole-second rule as access tokens.

    Compared at full precision, a session started in the same second as the
    change would pass every /auth/me call and then be thrown out at its first
    token refresh, minutes later. As above, the re-login is deliberately
    immediate.
    """
    user = await make_user("Rotator3")
    new_password = "Rotated!passw0rd321"
    changed = await client.post(
        "/api/auth/me/password",
        json={"current_password": password, "new_password": new_password},
        headers={"Authorization": f"Bearer {user.token}"},
    )
    assert changed.status_code == 204, changed.text

    login = await client.post(
        "/api/auth/login", json={"email": user.email, "password": new_password}
    )
    assert login.status_code == 200, login.text

    refreshed = await client.post(
        "/api/auth/refresh",
        headers={"Cookie": f"annotatehq_refresh={login.cookies['annotatehq_refresh']}"},
    )
    assert refreshed.status_code == 200, refreshed.text
    # And the pair it hands back is a working session, not merely a 200.
    me = await client.get(
        "/api/auth/me", headers={"Authorization": f"Bearer {refreshed.json()['access_token']}"}
    )
    assert me.status_code == 200, me.text


# ── Changing the sign-in email asks for the password ──


async def test_changing_your_email_requires_your_password(make_user, client, password):
    """Someone with a borrowed session could otherwise point the account at an
    address of their own, and the real owner could no longer sign in."""
    user = await make_user("Mover")
    for body in (
        {"email": "elsewhere@example.com"},
        {"email": "elsewhere@example.com", "current_password": "not-my-password"},
    ):
        r = await user.patch("/api/auth/me", body)
        assert r.status_code == 403, r.text
    assert (await user.get("/api/auth/me")).json()["email"] == user.email

    r = await user.patch(
        "/api/auth/me", {"email": "elsewhere@example.com", "current_password": password}
    )
    assert r.status_code == 200, r.text
    assert r.json()["email"] == "elsewhere@example.com"


async def test_a_name_change_needs_no_password(make_user):
    user = await make_user("Renamer")
    r = await user.patch("/api/auth/me", {"full_name": "New Name"})
    assert r.status_code == 200
    # Sending the address you already have is not a change either.
    r = await user.patch("/api/auth/me", {"email": user.email, "full_name": "Newer Name"})
    assert r.status_code == 200


async def test_a_long_but_weak_password_is_a_bad_request_not_a_conflict(client):
    """Twelve characters pass the schema, and the strength rule then refuses
    with 400, as every other route that sets a password does. This route
    answers 409 Conflict for a taken email, so a client can tell the two apart
    by status."""
    r = await client.post(
        "/api/auth/register",
        json={"email": "weak@example.com", "password": "alllowercase", "full_name": "W"},
    )
    assert r.status_code == 400, r.text


# ── The token scheme, and the email change's password messages ──


@pytest.mark.parametrize("scheme", ["bearer", "BEARER", "Bearer "])
async def test_writes_take_the_token_however_reads_do(make_user, scheme):
    """ "bearer <token>" is accepted on writes as it is on reads."""
    owner = await make_user("Owner")
    headers = {"Authorization": f"{scheme} {owner.token}"}
    r = await owner._client.post(
        "/api/organizations",
        json={"name": "Scheme", "slug": f"scheme-{scheme.strip().lower()}-{owner.id[:6]}"},
        headers=headers,
    )
    assert r.status_code == 201, r.text


async def test_a_wrong_password_on_an_email_change_is_reported_as_such(make_user):
    user = await make_user("Mover")
    r = await user.patch(
        "/api/auth/me", {"email": "moved@example.com", "current_password": "not-my-password"}
    )
    assert r.status_code == 403
    assert r.json()["detail"] == "Incorrect password. Your email was not changed."
    r = await user.patch("/api/auth/me", {"email": "moved@example.com"})
    assert r.status_code == 403
    assert r.json()["detail"] == "Changing your email requires your current password"


async def test_your_own_email_in_other_capitals_is_not_a_change(make_user):
    user = await make_user("Same")
    r = await user.patch("/api/auth/me", {"email": f"  {user.email.upper()}  "})
    assert r.status_code == 200, r.text
    assert r.json()["email"] == user.email
    # Not a change, so the session was not ended as an email change ends it.
    assert (await user.get("/api/auth/me")).status_code == 200
