"""The refresh token lives in an HttpOnly cookie, and only there.

Any script that runs on the page can read localStorage, and the refresh token
is the credential that matters: a three-day pass that renews itself on every
use. An HttpOnly cookie is the one place a browser keeps that JavaScript cannot
read. The access token stays a Bearer header. It lives fifteen minutes, and
keeping it out of cookies means every data route stays immune to CSRF, because
the cookie only ever authenticates /auth/refresh and /auth/logout.

The attributes on the Set-Cookie line are the security property. A missing
HttpOnly, a Path of "/" or a forgotten SameSite would fail no other test and
would quietly undo the protection, so they are checked here.
"""

import pytest
from fastapi import HTTPException
from starlette.requests import Request

from src.config import settings
from src.dependencies import require_same_site
from src.routes.auth import HOST_REFRESH_COOKIE, REFRESH_COOKIE
from src.services import token_revocation
from tests.helpers import PASSWORD, sign_in


async def _login(client, email: str, password: str):
    r = await sign_in(client, email, password)
    assert r.status_code == 200, r.text
    return r


def _set_cookie_line(response, name: str = REFRESH_COOKIE) -> str:
    lines = [h for h in response.headers.get_list("set-cookie") if h.startswith(f"{name}=")]
    assert len(lines) == 1, response.headers.get_list("set-cookie")
    return lines[0]


def _attributes(set_cookie_line: str) -> set[str]:
    """The attributes after the name=value pair, lower-cased: {"httponly", ...}."""
    return {part.strip().lower() for part in set_cookie_line.split(";")[1:]}


def _cookie(value: str) -> dict:
    """Present a refresh token the way a browser would. Explicit on every call,
    so no test depends on what the client's cookie jar picked up earlier."""
    return {"Cookie": f"{REFRESH_COOKIE}={value}"}


async def _refresh(client, value: str, **extra_headers):
    return await client.post("/api/auth/refresh", headers={**_cookie(value), **extra_headers})


# ── Where the token goes ──


async def test_the_refresh_token_is_in_the_cookie_and_not_in_the_body(client, make_user, password):
    user = await make_user("Cookie")
    r = await _login(client, user.email, password)
    assert r.json()["access_token"]
    assert "refresh_token" not in r.json()
    assert r.cookies.get(REFRESH_COOKIE)


async def test_the_cookie_is_httponly_same_site_strict_and_scoped_to_the_auth_routes(
    client, make_user, password
):
    user = await make_user("Attrs")
    attrs = _attributes(_set_cookie_line(await _login(client, user.email, password)))
    assert "httponly" in attrs  # no script can read it
    assert "samesite=strict" in attrs  # no other site can make the browser send it
    assert "path=/api/auth" in attrs  # not attached to every video segment and API call
    assert f"max-age={settings.refresh_token_expire_days * 24 * 60 * 60}" in attrs


async def test_the_cookie_is_secure_outside_dev(client, make_user, password, monkeypatch):
    """HTTPS-only in production. Over plain http a browser drops a Secure
    cookie, so a production deploy without TLS signs everyone out at their
    first refresh, which beats running sessions in the clear."""
    user = await make_user("Secure")
    assert "secure" not in _attributes(_set_cookie_line(await _login(client, user.email, password)))
    monkeypatch.setattr(settings, "debug", False)
    line = _set_cookie_line(await _login(client, user.email, password), HOST_REFRESH_COOKIE)
    assert "secure" in _attributes(line)


# The production name: __Host-. A browser accepts a cookie of that name only
# from this exact host, over HTTPS, with Path=/ and no Domain, so no sibling
# subdomain can plant or overwrite it. The rules are the browser's; what is
# checked here is that every attribute it demands is present (one missing and
# the browser drops the cookie, signing everyone out at once).


async def test_production_sets_a_host_prefixed_cookie(client, make_user, password, monkeypatch):
    user = await make_user("Host")
    monkeypatch.setattr(settings, "debug", False)
    r = await _login(client, user.email, password)
    attrs = _attributes(_set_cookie_line(r, HOST_REFRESH_COOKIE))
    assert {"secure", "httponly", "samesite=strict", "path=/"} <= attrs
    assert not any(a.startswith("domain=") for a in attrs)
    # The cookie under the previous production name is cleared from the browser.
    legacy = _attributes(_set_cookie_line(r, REFRESH_COOKIE))
    assert "max-age=0" in legacy
    assert "path=/api/auth" in legacy


async def test_production_refreshes_with_the_host_cookie_only(
    client, make_user, password, monkeypatch
):
    """The previous name is not read, so each person signs in again once after
    upgrading. Accepting it would undo the protection the prefix gives."""
    user = await make_user("HostRefresh")
    monkeypatch.setattr(settings, "debug", False)
    token = (await _login(client, user.email, password)).cookies[HOST_REFRESH_COOKIE]
    client.cookies.clear()
    old = await client.post("/api/auth/refresh", headers={"Cookie": f"{REFRESH_COOKIE}={token}"})
    assert old.status_code == 401
    r = await client.post("/api/auth/refresh", headers={"Cookie": f"{HOST_REFRESH_COOKIE}={token}"})
    assert r.status_code == 200, r.text
    assert "path=/" in _attributes(_set_cookie_line(r, HOST_REFRESH_COOKIE))


# ── How the token is presented ──


async def test_refresh_takes_only_the_cookie_and_ignores_a_body(client, make_user, password):
    """A token in a JSON body is not accepted: a token that can be sent from a
    script is a token a script could have stolen."""
    user = await make_user("Body")
    refresh = (await _login(client, user.email, password)).cookies[REFRESH_COOKIE]
    client.cookies.clear()  # the jar picked the cookie up; the body has to stand alone
    r = await client.post("/api/auth/refresh", json={"refresh_token": refresh})
    assert r.status_code == 401
    # The very same token, presented as the cookie, is a session.
    assert (await _refresh(client, refresh)).status_code == 200


async def test_refresh_rotates_the_cookie_and_the_new_access_token_works(
    client, make_user, password
):
    user = await make_user("Rotate")
    first = (await _login(client, user.email, password)).cookies[REFRESH_COOKIE]
    r = await _refresh(client, first)
    assert r.status_code == 200, r.text
    second = r.cookies[REFRESH_COOKIE]
    assert second != first
    assert _attributes(_set_cookie_line(r)) >= {"httponly", "samesite=strict", "path=/api/auth"}
    me = await client.get(
        "/api/auth/me", headers={"Authorization": f"Bearer {r.json()['access_token']}"}
    )
    assert me.status_code == 200
    # The one just issued is live, and rotates in turn.
    r = await _refresh(client, second)
    assert r.status_code == 200, r.text
    third = r.cookies[REFRESH_COOKIE]
    # The first, presented again, is a copy: what a stolen cookie looks like.
    # The whole session ends, the newest token included, whoever has it.
    assert (await _refresh(client, first)).status_code == 401
    assert (await _refresh(client, third)).status_code == 401


async def test_refresh_without_a_cookie_is_refused(client):
    client.cookies.clear()
    assert (await client.post("/api/auth/refresh")).status_code == 401


async def test_refresh_refuses_rubbish_and_the_wrong_kind_of_token(client, make_user, password):
    user = await make_user("Wrong")
    access = (await _login(client, user.email, password)).json()["access_token"]
    assert (await _refresh(client, "not-a-token")).status_code == 401
    assert (await _refresh(client, access)).status_code == 401


# ── The same-site guard ──
#
# SameSite=Strict keeps a browser from attaching the cookie to a request that
# another site started. These check the second safeguard, for a browser that
# attaches it anyway: the request is refused before it rotates or revokes
# anything. A client that sends neither header (curl, this test suite) is not a
# browser and has no ambient cookie, so it passes; every other test here relies
# on that.


async def test_a_cross_site_refresh_is_refused_and_does_not_spend_the_token(
    client, make_user, password
):
    user = await make_user("Cross")
    refresh = (await _login(client, user.email, password)).cookies[REFRESH_COOKIE]
    assert (await _refresh(client, refresh, **{"Sec-Fetch-Site": "cross-site"})).status_code == 403
    # Refused before rotation: the real session is untouched.
    assert (await _refresh(client, refresh)).status_code == 200


@pytest.mark.parametrize("origin", ["https://evil.example", "http://test.evil.example", "null"])
async def test_a_refresh_from_another_origin_is_refused(client, make_user, password, origin):
    user = await make_user("Origin")
    refresh = (await _login(client, user.email, password)).cookies[REFRESH_COOKIE]
    assert (await _refresh(client, refresh, Origin=origin)).status_code == 403


async def test_a_same_origin_refresh_passes_the_guard(client, make_user, password):
    """What a real browser sends on a same-origin POST: both headers, our host."""
    user = await make_user("Same")
    refresh = (await _login(client, user.email, password)).cookies[REFRESH_COOKIE]
    r = await _refresh(client, refresh, Origin="http://test", **{"Sec-Fetch-Site": "same-origin"})
    assert r.status_code == 200, r.text


async def test_the_origin_check_compares_the_host_only(client, make_user, password):
    """The proxy in front of the API rewrites the scheme and drops the port on
    the way in, so a browser at https://host reaches the API as http://host.
    Only the host can be compared."""
    user = await make_user("Port")
    refresh = (await _login(client, user.email, password)).cookies[REFRESH_COOKIE]
    assert (await _refresh(client, refresh, Origin="https://test:3000")).status_code == 200


async def test_a_cross_site_logout_is_refused_and_keeps_the_session(client, make_user, password):
    user = await make_user("CrossOut")
    refresh = (await _login(client, user.email, password)).cookies[REFRESH_COOKIE]
    r = await client.post(
        "/api/auth/logout", headers={**_cookie(refresh), "Sec-Fetch-Site": "cross-site"}
    )
    assert r.status_code == 403
    assert (await _refresh(client, refresh)).status_code == 200


async def test_a_cross_site_login_is_refused(client, make_user, password):
    """Login sets the cookie, so it is guarded too. Otherwise another site
    could sign this browser into an account of its own choosing, and whatever
    the person did next would land in that account."""
    user = await make_user("CrossIn")
    r = await client.post(
        "/api/auth/login",
        json={"email": user.email, "password": password},
        headers={"Sec-Fetch-Site": "cross-site"},
    )
    assert r.status_code == 403
    assert not r.cookies.get(REFRESH_COOKIE)


# ── Logout clears the cookie ──


async def test_logout_clears_the_cookie(client, make_user, password):
    """A script cannot delete an HttpOnly cookie: this reply is the browser's
    only way to drop it."""
    user = await make_user("Clear")
    refresh = (await _login(client, user.email, password)).cookies[REFRESH_COOKIE]
    r = await client.post("/api/auth/logout", headers=_cookie(refresh))
    assert r.status_code == 204
    attrs = _attributes(_set_cookie_line(r))
    assert "max-age=0" in attrs
    # Same scope as when it was set, or the browser keeps the original.
    assert "path=/api/auth" in attrs


async def test_logout_clears_the_cookie_even_without_a_session(client):
    client.cookies.clear()
    r = await client.post("/api/auth/logout")
    assert r.status_code == 204
    assert "max-age=0" in _attributes(_set_cookie_line(r))


async def test_production_logout_clears_the_cookie_even_when_the_store_is_down(
    client, make_user, password, monkeypatch
):
    """The device is signed out either way. The token itself outlives it until
    the store returns, and until then every refresh is refused anyway
    (is_revoked fails closed), so the response is a 503 rather than pretending
    the revocation happened."""
    user = await make_user("Down")
    monkeypatch.setattr(settings, "debug", False)
    refresh = (await _login(client, user.email, password)).cookies[HOST_REFRESH_COOKIE]
    monkeypatch.setattr(token_revocation, "_get_redis", lambda: None)
    r = await client.post(
        "/api/auth/logout", headers={"Cookie": f"{HOST_REFRESH_COOKIE}={refresh}"}
    )
    assert r.status_code == 503
    assert "max-age=0" in _attributes(_set_cookie_line(r, HOST_REFRESH_COOKIE))


# ── The same-site guard behind a proxy, and renewals whose reply was lost ──


def _request(host: str, origin: str) -> Request:
    return Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/api/auth/refresh",
            "headers": [(b"host", host.encode()), (b"origin", origin.encode())],
            "scheme": "http",
            "server": (host, 80),
            "query_string": b"",
        }
    )


async def _login_cookie(client, email):
    r = await client.post("/api/auth/login", json={"email": email, "password": PASSWORD})
    assert r.status_code == 200, r.text
    return r.cookies["annotatehq_refresh"]


async def _refresh_with(client, cookie):
    client.cookies.clear()
    return await client.post(
        "/api/auth/refresh", headers={"Cookie": f"annotatehq_refresh={cookie}"}
    )


async def test_a_proxy_that_rewrites_the_host_does_not_refuse_every_sign_in(monkeypatch):
    monkeypatch.setattr(settings, "cors_origins", ["https://annotatehq.example.org"])
    # The proxy forwarded with its own upstream host name.
    require_same_site(_request("backend.internal", "https://annotatehq.example.org"))
    with pytest.raises(HTTPException):
        require_same_site(_request("backend.internal", "https://evil.example.net"))


async def test_a_reload_during_the_session_renewal_keeps_the_session(client, make_user):
    """Reloading while the page renews its session abandons the request after
    the server has rotated the cookie. The old cookie, presented by the next
    page, is treated as a lost reply rather than a stolen copy, so the session
    goes on and unsaved editor work is kept."""
    user = await make_user("Reloader")
    old = await _login_cookie(client, user.email)
    first = await _refresh_with(client, old)  # its reply is "lost"
    assert first.status_code == 200
    again = await _refresh_with(client, old)
    assert again.status_code == 200, again.text
    successor = again.cookies["annotatehq_refresh"]
    assert successor == first.cookies["annotatehq_refresh"]
    me = await client.get(
        "/api/auth/me", headers={"Authorization": f"Bearer {again.json()['access_token']}"}
    )
    assert me.status_code == 200
    # The session goes on from the successor.
    assert (await _refresh_with(client, successor)).status_code == 200


async def test_a_lost_reply_is_honoured_until_its_successor_is_used(client, make_user):
    """The tab closed or the laptop slept while the page renewed, so the next
    renewal, hours later, presents the old cookie. The successor is kept as
    long as the old token lives, and only its use makes the old one a replay;
    a short grace period would sign that person out of every tab."""
    import jwt

    from src.config import settings
    from src.services import token_revocation

    user = await make_user("Late")
    old = await _login_cookie(client, user.email)
    first = await _refresh_with(client, old)
    assert first.status_code == 200
    successor = first.cookies["annotatehq_refresh"]
    claims = jwt.decode(old, options={"verify_signature": False})
    ttl = await token_revocation._get_redis().ttl(
        f"{token_revocation._SUCCESSOR_PREFIX}{claims['jti']}"
    )
    # As long as the old token itself, not seconds.
    assert ttl > 60 * 60, ttl
    assert ttl <= settings.refresh_token_expire_days * 24 * 60 * 60
    again = await _refresh_with(client, old)
    assert again.status_code == 200
    assert again.cookies["annotatehq_refresh"] == successor
    # Once the successor is used, the old cookie is a replay: the session
    # ends, for every token of it.
    assert (await _refresh_with(client, successor)).status_code == 200
    assert (await _refresh_with(client, old)).status_code == 401
    assert (await _refresh_with(client, successor)).status_code == 401


async def test_a_copied_cookie_renewed_in_turn_is_caught(client, make_user):
    """Two holders of one cookie renew in turn, each presenting the token the
    other has just replaced. Handing each the next successor would let both
    keep renewing indefinitely. A token handed back after a "lost reply" is not
    handed back again, so the second round ends the session (the server cannot
    tell which holder is the person, so the order does not matter)."""
    user = await make_user("Copied")
    old = await _login_cookie(client, user.email)
    # Round one: one holder renews; the other, still with the old cookie, is
    # handed the same successor (it cannot be told from a lost reply).
    first = await _refresh_with(client, old)
    assert first.status_code == 200
    successor = first.cookies["annotatehq_refresh"]
    handed = await _refresh_with(client, old)
    assert handed.status_code == 200
    assert handed.cookies["annotatehq_refresh"] == successor
    # Round two: whichever renews first rotates; the other presents the
    # token just replaced, which was itself handed back: a replay.
    second = await _refresh_with(client, successor)
    assert second.status_code == 200
    assert (await _refresh_with(client, successor)).status_code == 401
    # The session is over for both.
    assert (await _refresh_with(client, second.cookies["annotatehq_refresh"])).status_code == 401


async def test_a_signed_out_cookie_gets_no_grace(client, make_user):
    user = await make_user("Out")
    old = await _login_cookie(client, user.email)
    first = await _refresh_with(client, old)
    successor = first.cookies["annotatehq_refresh"]
    client.cookies.clear()
    r = await client.post(
        "/api/auth/logout",
        headers={"Cookie": f"annotatehq_refresh={successor}"},
    )
    assert r.status_code == 204, r.text
    assert (await _refresh_with(client, old)).status_code == 401
    assert (await _refresh_with(client, successor)).status_code == 401
