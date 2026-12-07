"""Cross-cutting security behavior: token handling, password change, headers.

These pin the properties an attacker probes first: can a refresh token act as
an access token, does a password change really log out other sessions, do
responses include the protective headers.
"""

import pytest

from tests.helpers import issued_earlier

# ── Token handling ───────────────────────────────────────────────────────────


async def _register_and_login(client, password, email="tok@example.com"):
    r = await client.post(
        "/api/auth/register",
        json={"email": email, "password": password, "full_name": "Tok"},
    )
    assert r.status_code == 201
    r = await client.post("/api/auth/login", json={"email": email, "password": password})
    assert r.status_code == 200
    # The access token is in the body; the refresh token only ever in the cookie.
    return {
        "access_token": r.json()["access_token"],
        "refresh_token": r.cookies["annotatehq_refresh"],
    }


async def test_refresh_token_cannot_be_used_as_access_token(client, password):
    tokens = await _register_and_login(client, password)
    r = await client.get(
        "/api/auth/me", headers={"Authorization": f"Bearer {tokens['refresh_token']}"}
    )
    assert r.status_code == 401


async def test_access_token_cannot_be_used_as_refresh_token(client, password):
    tokens = await _register_and_login(client, password, email="tok2@example.com")
    r = await client.post(
        "/api/auth/refresh", headers={"Cookie": f"annotatehq_refresh={tokens['access_token']}"}
    )
    assert r.status_code == 401


async def test_garbage_token_rejected(client):
    r = await client.get("/api/auth/me", headers={"Authorization": "Bearer not.a.jwt"})
    assert r.status_code == 401


async def test_wrong_auth_scheme_rejected(client, password):
    tokens = await _register_and_login(client, password, email="tok3@example.com")
    r = await client.get(
        "/api/auth/me", headers={"Authorization": f"Basic {tokens['access_token']}"}
    )
    assert r.status_code == 401


async def test_empty_bearer_rejected(client):
    r = await client.get("/api/auth/me", headers={"Authorization": "Bearer "})
    assert r.status_code == 401


async def test_token_signed_with_wrong_secret_rejected(client, make_user):
    import jwt as pyjwt

    user = await make_user()
    forged = pyjwt.encode({"sub": user.id, "type": "access"}, "wrong-secret", algorithm="HS256")
    r = await client.get("/api/auth/me", headers={"Authorization": f"Bearer {forged}"})
    assert r.status_code == 401


async def test_expired_token_rejected(client, make_user):
    import datetime

    import jwt as pyjwt

    from src.config import settings

    user = await make_user()
    expired = pyjwt.encode(
        {
            "sub": user.id,
            "type": "access",
            "exp": datetime.datetime.now(datetime.UTC) - datetime.timedelta(minutes=1),
        },
        settings.jwt_secret_key,
        algorithm=settings.jwt_algorithm,
    )
    r = await client.get("/api/auth/me", headers={"Authorization": f"Bearer {expired}"})
    assert r.status_code == 401


async def test_a_token_that_does_not_name_this_platform_is_refused(client, make_user):
    """Every token names the platform that issued it. One signed with the right
    secret but without that claim, or naming another platform, is refused; the
    same claims naming this platform are accepted."""
    import jwt as pyjwt

    from src.config import settings

    user = await make_user()
    claims = pyjwt.decode(user.token, options={"verify_signature": False})
    assert claims["iss"] == "annotatehq"

    def signed(extra: dict) -> str:
        body = {k: v for k, v in claims.items() if k != "iss"} | extra
        return pyjwt.encode(body, settings.jwt_secret_key, algorithm=settings.jwt_algorithm)

    for extra, expected in (({}, 401), ({"iss": "elsewhere"}, 401), ({"iss": "annotatehq"}, 200)):
        r = await client.get("/api/auth/me", headers={"Authorization": f"Bearer {signed(extra)}"})
        assert r.status_code == expected, extra


@pytest.mark.parametrize("claim", ["exp", "iat", "sub", "jti", "type"])
async def test_a_token_missing_a_claim_every_token_has_is_refused(client, make_user, claim):
    """A token without an expiry would never expire, one without an id could
    never be revoked: every claim the platform puts in its tokens is required."""
    import jwt as pyjwt

    from src.config import settings

    user = await make_user()
    claims = pyjwt.decode(user.token, options={"verify_signature": False})
    del claims[claim]
    token = pyjwt.encode(claims, settings.jwt_secret_key, algorithm=settings.jwt_algorithm)
    r = await client.get("/api/auth/me", headers={"Authorization": f"Bearer {token}"})
    assert r.status_code == 401, r.text


# ── Password change ──────────────────────────────────────────────────────────


async def test_password_change_wrong_current_rejected(make_user):
    user = await make_user()
    r = await user.post(
        "/api/auth/me/password",
        {"current_password": "not-my-password", "new_password": "New!passw0rd456"},
    )
    assert r.status_code == 403  # as for every other password re-entry


async def test_password_change_weak_new_rejected(make_user, password):
    user = await make_user()
    # Too short is caught by schema validation (422); a long-but-weak one by the
    # strength validator (400). Either way it must not go through.
    r = await user.post(
        "/api/auth/me/password", {"current_password": password, "new_password": "short"}
    )
    assert r.status_code in (400, 422)


async def test_password_change_logs_out_other_sessions(client, make_user, password):
    """Tokens issued before the change must stop working: this is how a stolen laptop or
    leaked token is cut off by changing the password.

    The old token is dated a few seconds back: revocation is judged in whole
    seconds (a JWT's iat), and a token from the same second as the change
    counts as issued after it.
    """
    user = await make_user()
    old_token_header = {"Authorization": f"Bearer {issued_earlier(user.token)}"}
    new_password = "New!passw0rd456"
    r = await user.post(
        "/api/auth/me/password", {"current_password": password, "new_password": new_password}
    )
    assert r.status_code == 204
    # The pre-change token is now refused everywhere.
    assert (await client.get("/api/auth/me", headers=old_token_header)).status_code == 401
    # Old password no longer logs in; the new one does.
    r = await client.post("/api/auth/login", json={"email": user.email, "password": password})
    assert r.status_code == 401
    r = await client.post("/api/auth/login", json={"email": user.email, "password": new_password})
    assert r.status_code == 200


# ── Security headers ─────────────────────────────────────────────────────────


async def test_responses_include_protective_headers(client):
    r = await client.get("/api/health")
    assert r.headers.get("X-Frame-Options") == "DENY"
    assert r.headers.get("X-Content-Type-Options") == "nosniff"
    assert "Content-Security-Policy" in r.headers


async def test_api_responses_default_to_no_store(client):
    """Config flags like registration_open change on the server, and a cached
    copy would make users hard-refresh to see the new state. Every JSON
    response must forbid caching unless the route opted into it."""
    r = await client.get("/api/auth/status")
    assert r.headers.get("Cache-Control") == "no-store"


async def test_route_supplied_cache_header_survives():
    """Routes that set their own Cache-Control keep it: the middleware only
    fills the default; it must not override deliberate caching decisions (media
    segments and thumbnails rely on max-age to stay seek-fast)."""
    import httpx
    from starlette.applications import Starlette
    from starlette.responses import PlainTextResponse
    from starlette.routing import Route

    from src.middleware import SecurityHeadersMiddleware

    async def cached(request):
        return PlainTextResponse("x", headers={"Cache-Control": "private, max-age=3600"})

    async def plain(request):
        return PlainTextResponse("y")

    mini = Starlette(routes=[Route("/cached", cached), Route("/plain", plain)])
    mini.add_middleware(SecurityHeadersMiddleware)
    transport = httpx.ASGITransport(app=mini)
    async with httpx.AsyncClient(transport=transport, base_url="http://t") as c:
        assert (await c.get("/cached")).headers["Cache-Control"] == "private, max-age=3600"
        assert (await c.get("/plain")).headers["Cache-Control"] == "no-store"


async def test_responses_include_request_id(client):
    r = await client.get("/api/health")
    assert r.headers.get("X-Request-ID")


async def test_unhandled_errors_return_generic_body_with_request_id():
    """A crash must yield a clean 500 whose body quotes the request id, so a
    user can hand support a reference that matches the server-side traceback."""
    import httpx
    from starlette.applications import Starlette
    from starlette.routing import Route

    from src.middleware import ErrorHandlerMiddleware, RequestIdMiddleware

    async def boom(request):
        raise RuntimeError("internal detail that must not leak")

    mini = Starlette(routes=[Route("/boom", boom)])
    mini.add_middleware(ErrorHandlerMiddleware)
    mini.add_middleware(RequestIdMiddleware)

    transport = httpx.ASGITransport(app=mini)
    async with httpx.AsyncClient(transport=transport, base_url="http://t") as c:
        r = await c.get("/boom")

    assert r.status_code == 500
    body = r.json()
    assert body["detail"] == "Internal server error"
    assert "internal detail" not in r.text
    assert body["request_id"] == r.headers["X-Request-ID"]


def test_rate_limit_principal_keys_by_verified_user():
    """General/heavy rate buckets key on the VERIFIED token subject (so an
    office NAT doesn't pool a team into one budget), and fall back to the
    client IP for anonymous, forged, or refresh-token traffic."""
    from starlette.requests import Request

    from src.middleware import RateLimitMiddleware
    from src.services.auth_service import create_access_token, create_refresh_token

    rl = RateLimitMiddleware(app=None)  # dispatch never called; helpers only

    def req(headers: dict) -> Request:
        scope = {
            "type": "http",
            "method": "GET",
            "path": "/api/x",
            "headers": [(k.lower().encode(), v.encode()) for k, v in headers.items()],
            "client": ("203.0.113.7", 1234),
        }
        return Request(scope)

    uid = "11111111-2222-3333-4444-555555555555"
    good = create_access_token(uid)
    assert rl._principal(req({"Authorization": f"Bearer {good}"}), "1.2.3.4") == f"u:{uid}"
    # Anonymous and garbage fall back to IP.
    assert rl._principal(req({}), "1.2.3.4") == "1.2.3.4"
    assert rl._principal(req({"Authorization": "Bearer not.a.jwt"}), "1.2.3.4") == "1.2.3.4"
    # A refresh token is not an access credential, so it gets no per-user bucket.
    refresh = create_refresh_token(uid)
    assert rl._principal(req({"Authorization": f"Bearer {refresh}"}), "1.2.3.4") == "1.2.3.4"
