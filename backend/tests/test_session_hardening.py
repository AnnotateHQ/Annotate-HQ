"""Sessions end when they are supposed to, and nothing is read from a stranger.

Each test here covers a way a session could outlive the event meant to end it,
or a way the server could do work for a caller who has not signed in:

- an administrator's password reset ends the account's existing sessions,
  which is the moment they most need to end;
- a deactivated account cannot sign in and obtain a refresh cookie;
- two requests presenting the same refresh token at once cannot both rotate it;
- a write is not read, however large, before the caller is asked who they are.
"""

import asyncio
import time
import uuid

import pytest

from src.config import Settings, assert_production_ready
from src.middleware import EarlyAuthMiddleware
from src.routes.auth import REFRESH_COOKIE
from src.services import token_revocation
from src.services.auth_service import create_access_token, create_refresh_token
from tests.helpers import sign_in


async def _refresh(client, cookie: str):
    return await client.post("/api/auth/refresh", headers={"Cookie": f"{REFRESH_COOKIE}={cookie}"})


def _bearer(token: str) -> dict:
    return {"Authorization": f"Bearer {token}"}


# ── An administrative reset ends the sessions it is meant to end ──


@pytest.mark.parametrize(
    "change",
    [{"new_password": "Reset!passw0rd999"}, {"email": "moved@example.com"}],
    ids=["password reset", "email change"],
)
async def test_an_admin_reset_ends_the_users_existing_sessions(
    client, superuser, make_user, password, change
):
    """The reset is what an administrator reaches for when an account has been
    taken over. Whoever has the old refresh cookie must lose it, or they could
    keep rotating it indefinitely without needing the new password."""
    user = await make_user("Hijacked")
    hijacker = (await sign_in(client, user.email, password)).cookies[REFRESH_COOKIE]
    # No wait: a token contains the account's password stamp, so one issued in
    # the same second as the reset is refused too.

    r = await superuser.patch(f"/api/admin/users/{user.id}", {**change, "admin_password": password})
    assert r.status_code == 200, r.text

    assert (await client.get("/api/auth/me", headers=_bearer(user.token))).status_code == 401
    assert (await _refresh(client, hijacker)).status_code == 401


async def test_reactivating_an_account_does_not_bring_back_its_old_sessions(
    client, superuser, make_user, password
):
    user = await make_user("Paused")
    old = (await sign_in(client, user.email, password)).cookies[REFRESH_COOKIE]

    assert (
        await superuser.patch(
            f"/api/admin/users/{user.id}", {"is_active": False, "admin_password": password}
        )
    ).status_code == 200
    assert (
        await superuser.patch(
            f"/api/admin/users/{user.id}", {"is_active": True, "admin_password": password}
        )
    ).status_code == 200

    assert (await _refresh(client, old)).status_code == 401
    # The account itself works again: a fresh sign-in is a fresh session.
    assert (await sign_in(client, user.email, password)).status_code == 200


async def test_a_deactivated_account_cannot_sign_in(client, superuser, make_user, password):
    """Answering 200 here would confirm the password and hand out a refresh
    cookie that would come alive the day the account was reactivated."""
    user = await make_user("Disabled")
    await superuser.patch(
        f"/api/admin/users/{user.id}", {"is_active": False, "admin_password": password}
    )
    client.cookies.clear()

    r = await sign_in(client, user.email, password)
    assert r.status_code == 401
    assert r.json()["detail"] == "Invalid email or password"  # same answer as a wrong password
    assert not r.cookies.get(REFRESH_COOKIE)


# ── Rotation is one atomic step ──


async def test_two_simultaneous_refreshes_with_one_token_yield_one_session(
    client, make_user, password
):
    """A lookup followed by a separate write would let both through, so one
    copied cookie would become two live sessions. Recording the successor is
    the atomic step: the request that loses it hands out the token the winner
    issued (two tabs renewing at once), so there is still one token, one
    session."""
    user = await make_user("Racer")
    cookie = (await sign_in(client, user.email, password)).cookies[REFRESH_COOKIE]
    first, second = await asyncio.gather(_refresh(client, cookie), _refresh(client, cookie))
    assert first.status_code == second.status_code == 200
    assert first.cookies[REFRESH_COOKIE] == second.cookies[REFRESH_COOKIE] != cookie


async def test_revoking_reports_whether_this_call_did_it():
    # A fresh id and a short life: the store is the real Redis, shared across
    # runs, so a fixed id would already be revoked the second time this ran.
    payload = {"jti": uuid.uuid4().hex, "exp": time.time() + 60}
    assert await token_revocation.revoke_jti(payload) is True
    assert await token_revocation.revoke_jti(payload) is False


# ── No body is read for a caller who is not signed in ──


async def _call_middleware(headers: dict, path: str = "/api/media/x/upload", method: str = "POST"):
    """Drive EarlyAuthMiddleware directly, counting reads of the request body."""
    body_reads = 0
    reached_app = False
    sent: list[dict] = []

    async def inner(scope, receive, send):
        nonlocal reached_app
        reached_app = True
        await receive()
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"ok"})

    async def receive():
        nonlocal body_reads
        body_reads += 1
        return {"type": "http.request", "body": b"x" * 1024, "more_body": False}

    async def send(message):
        sent.append(message)

    scope = {
        "type": "http",
        "method": method,
        "path": path,
        "raw_path": path.encode(),
        "query_string": b"",
        "headers": [(k.lower().encode(), v.encode()) for k, v in headers.items()],
        "client": ("203.0.113.7", 1234),
        "server": ("test", 80),
        "scheme": "http",
        "http_version": "1.1",
    }
    await EarlyAuthMiddleware(inner)(scope, receive, send)
    status = next(m["status"] for m in sent if m["type"] == "http.response.start")
    return status, reached_app, body_reads


async def test_an_unauthenticated_write_is_refused_before_its_body_is_read():
    """The framework reads a body before it runs the route's auth check, so
    without this middleware a stranger's ten-gigabyte upload would be received
    in full and only then refused. The refusal comes first and the body is
    never touched."""
    status, reached_app, body_reads = await _call_middleware({})
    assert status == 401
    assert reached_app is False
    assert body_reads == 0


@pytest.mark.parametrize(
    "token",
    ["not.a.jwt", create_refresh_token("11111111-2222-3333-4444-555555555555")],
    ids=["garbage", "a refresh token"],
)
async def test_a_bad_token_is_refused_before_the_body_is_read(token):
    status, reached_app, body_reads = await _call_middleware(_bearer(token))
    assert (status, reached_app, body_reads) == (401, False, 0)


async def test_a_valid_access_token_is_let_through():
    token = create_access_token("11111111-2222-3333-4444-555555555555")
    status, reached_app, _ = await _call_middleware(_bearer(token))
    assert (status, reached_app) == (200, True)


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("POST", "/api/auth/login"),
        ("POST", "/api/auth/register"),
        ("POST", "/api/auth/refresh"),
        ("POST", "/api/auth/logout"),
        ("GET", "/api/samples"),
    ],
)
async def test_sign_in_routes_and_reads_are_not_gated_here(method, path):
    """A signed-out browser has to be able to sign in; reads have no body, and
    their authentication is the route's own."""
    status, reached_app, _ = await _call_middleware({}, path=path, method=method)
    assert (status, reached_app) == (200, True)


async def test_the_gate_is_installed_on_the_real_app(client):
    """A malformed body from a stranger is a 401, not a parse error: the body
    was never looked at."""
    client.cookies.clear()
    r = await client.post(
        "/api/ai/video/init", content=b"{not json", headers={"Content-Type": "application/json"}
    )
    assert r.status_code == 401


# ── Profile and startup guard ──


@pytest.mark.parametrize("name", ["", "x" * 201])
async def test_a_profile_name_has_the_bounds_its_column_has(make_user, name):
    user = await make_user("Named")
    r = await user.patch("/api/auth/me", {"full_name": name})
    assert r.status_code == 422


def _production(**over) -> Settings:
    values = {
        "debug": False,
        "jwt_secret_key": "x" * 64,
        "database_url": "postgresql+asyncpg://annotatehq_app:a-real-password@postgres:5432/annotatehq",
        "redis_url": "redis://:a-real-redis-password@redis:6379/0",
        "broker_url": "redis://:a-real-queue-password@broker:6379/0",
        **over,
    }
    return Settings(**values)


@pytest.mark.parametrize(
    "secret",
    [
        "CHANGE-ME-IN-PRODUCTION",
        "dev-only-change-in-production",
        "ci-only-secret-not-used-anywhere-else-0123456789",
        "short",
    ],
)
async def test_production_refuses_every_signing_secret_the_repository_publishes(secret):
    """Anyone can read these, so a server signing with one lets anyone forge a
    superuser session. The CI secret is long enough to pass a length check."""
    with pytest.raises(RuntimeError):
        assert_production_ready(_production(jwt_secret_key=secret))


async def test_production_refuses_the_templates_database_password():
    with pytest.raises(RuntimeError):
        assert_production_ready(
            _production(
                database_url="postgresql+asyncpg://annotatehq:CHANGE_ME_STRONG_DB_PASSWORD@postgres:5432/annotatehq"
            )
        )
    assert_production_ready(_production())  # real values pass


async def test_production_refuses_the_published_redis_password():
    """The bundled Redis ships with a password anyone can read in the compose
    file. Redis keeps the revocation list, the job queue and the rate limiter."""
    with pytest.raises(RuntimeError):
        assert_production_ready(_production(redis_url="redis://:annotatehq_dev_redis@redis:6379/0"))
    # An external Redis reached without a password is the operator's decision.
    assert_production_ready(_production(redis_url="redis://my-elasticache.internal:6379/0"))


@pytest.mark.parametrize(
    "broker_url",
    [
        "redis://:annotatehq_dev_broker@broker:6379/0",
        "redis://broker:6379/0",
        "",  # unset: the job queue would be the main Redis
        "redis://:a-real-redis-password@redis:6379/1",  # another database of the same server
    ],
)
async def test_production_refuses_the_job_queue_without_a_real_password(broker_url):
    """The job queue is a Redis of its own, with a compose default that is
    public like the main one's."""
    with pytest.raises(RuntimeError):
        assert_production_ready(_production(broker_url=broker_url))


async def test_production_accepts_a_real_job_queue_password():
    assert_production_ready(_production(broker_url="redis://:a-real-queue-password@broker:6379/0"))
    # The worker's only Redis is the queue, under its own account.
    worker_url = "redis://worker:a-real-worker-password@broker:6379/0"
    assert_production_ready(
        _production(video_worker=True, broker_url=worker_url, redis_url=worker_url)
    )


# ── A reset leaves no window, however close the timing ──


async def test_a_session_refreshed_in_the_same_second_as_a_reset_does_not_survive_it(
    client, superuser, make_user, password
):
    """Deliberately no sleep. Issue times are whole seconds, so comparing them
    would let a refresh token issued earlier in the second of a reset survive
    it, and rotation would turn that into a permanent session."""
    user = await make_user("Same Second")
    hijacker = (await sign_in(client, user.email, password)).cookies[REFRESH_COOKIE]
    r = await superuser.patch(
        f"/api/admin/users/{user.id}",
        {"new_password": "Reset!passw0rd999", "admin_password": password},
    )
    assert r.status_code == 200, r.text
    assert (await _refresh(client, hijacker)).status_code == 401
    assert (await client.get("/api/auth/me", headers=_bearer(user.token))).status_code == 401


async def test_a_token_minted_under_the_old_stamp_is_refused_even_if_newer(
    client, superuser, make_user, password
):
    """The race inside a refresh: it reads the account, a reset is saved, and
    only then does it issue the token. That token is issued after the reset,
    so no comparison of times can catch it; the stamp inside it does."""
    user = await make_user("Racing")
    r = await superuser.patch(
        f"/api/admin/users/{user.id}",
        {"new_password": "Reset!passw0rd999", "admin_password": password},
    )
    assert r.status_code == 200, r.text
    stale_access = create_access_token(user.id, None)  # the stamp before the reset
    stale_refresh = create_refresh_token(user.id, None)
    assert (await client.get("/api/auth/me", headers=_bearer(stale_access))).status_code == 401
    assert (await _refresh(client, stale_refresh)).status_code == 401


async def test_signing_straight_back_in_after_a_change_works(client, make_user, password):
    """A session started right after a password change, in the same second,
    must be accepted."""
    user = await make_user("Changer")
    new = "Changed!passw0rd777"
    r = await client.post(
        "/api/auth/me/password",
        json={"current_password": password, "new_password": new},
        headers=_bearer(user.token),
    )
    assert r.status_code in (200, 204), r.text
    fresh = await sign_in(client, user.email, new)
    token = fresh.json()["access_token"]
    assert (await client.get("/api/auth/me", headers=_bearer(token))).status_code == 200
    assert (await _refresh(client, fresh.cookies[REFRESH_COOKIE])).status_code == 200


# ── Password re-entry cannot be guessed through a borrowed session ──


async def test_wrong_password_confirmations_are_capped(client, make_user, password, project):
    """Deleting a workspace asks for the password. Without a cap, a borrowed
    fifteen-minute token could try about 1,800 guesses at the general rate."""
    owner, wid = project["owner"], project["ws"]["id"]
    for _ in range(5):
        r = await owner.delete(f"/api/workspaces/{wid}", {"password": "guess"})
        assert r.status_code == 403
    r = await owner.delete(f"/api/workspaces/{wid}", {"password": "guess"})
    assert r.status_code == 429, r.text
    # Even the right password waits until the window ends.
    r = await owner.delete(f"/api/workspaces/{wid}", {"password": password})
    assert r.status_code == 429
    assert (await owner.get(f"/api/workspaces/{wid}")).status_code == 200


async def test_production_refuses_the_bundled_redis_without_its_password():
    """Older settings templates offered redis://redis:6379/0. The bundled Redis
    requires a password, so with that URL the app would start and then refuse
    every sign-in without saying why."""
    with pytest.raises(RuntimeError, match="without its password"):
        assert_production_ready(_production(redis_url="redis://redis:6379/0"))


# ── Redis addresses in production ──


async def test_production_takes_an_implicit_port_as_redis_s_own():
    from src.config import Settings, assert_production_ready

    s = Settings(
        debug=False,
        jwt_secret_key="x" * 64,
        database_url="postgresql+asyncpg://annotatehq_app:a-real-password@postgres:5432/annotatehq",
        redis_url="redis://:a-real-redis-password@redis/0",
        broker_url="redis://:a-real-redis-password@redis:6379/1",
    )
    with pytest.raises(RuntimeError):
        assert_production_ready(s)
