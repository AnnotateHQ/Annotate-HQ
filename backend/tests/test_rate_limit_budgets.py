"""The rate limiter's budgets: which requests count against which budget, and the
limits themselves."""

import uuid

from starlette.requests import Request

from src.config import settings


class _CountingRedis:
    """Enough of Redis for the rate limiter: one sorted set per key."""

    def __init__(self):
        self.sets: dict[str, dict[str, int]] = {}

    def pipeline(self):
        outer = self

        class _Pipe:
            def __init__(self):
                self.ops = []

            def zremrangebyscore(self, key, lo, hi):
                self.ops.append(lambda: 0)

            def zcard(self, key):
                self.ops.append(lambda: len(outer.sets.get(key, {})))

            def zadd(self, key, mapping):
                self.ops.append(lambda: outer.sets.setdefault(key, {}).update(mapping) or 1)

            def expire(self, *a):
                self.ops.append(lambda: True)

            async def execute(self):
                return [op() for op in self.ops]

        return _Pipe()

    async def zrem(self, key, member):
        self.sets.get(key, {}).pop(member, None)


async def test_adding_members_has_a_budget_of_its_own(monkeypatch):
    """Sharing the heavy budget, a manager adding a team would delay exports
    and uploads, and the other way round."""
    from src.middleware import RateLimitMiddleware

    monkeypatch.setattr(settings, "rate_limit_enabled", True)
    keys: list[str] = []

    class _Pipe:
        def zremrangebyscore(self, *a):
            pass

        def zcard(self, key):
            keys.append(key)

        def zadd(self, *a):
            pass

        def expire(self, *a):
            pass

        async def execute(self):
            return [0, 0, 1, True]

    class _Redis:
        def pipeline(self):
            return _Pipe()

    rl = RateLimitMiddleware(app=None)
    rl._redis = _Redis()

    async def _ok(_request):
        from starlette.responses import Response

        return Response("ok")

    def req(method, path):
        return Request(
            {
                "type": "http",
                "method": method,
                "path": path,
                "headers": [],
                "client": ("203.0.113.7", 1234),
            }
        )

    await rl.dispatch(req("POST", f"/api/organizations/{uuid.uuid4()}/members"), _ok)
    await rl.dispatch(req("GET", "/api/exports/x"), _ok)
    await rl.dispatch(req("POST", f"/api/media/{uuid.uuid4()}/upload"), _ok)
    await rl.dispatch(req("GET", f"/api/exports/sample/{uuid.uuid4()}/coco"), _ok)
    await rl.dispatch(req("GET", f"/api/tracking/samples/{uuid.uuid4()}/export"), _ok)
    await rl.dispatch(req("POST", f"/api/media/{uuid.uuid4()}/reprocess"), _ok)
    assert keys[0].endswith(":members")
    assert rl.member_add_rpm == 20
    # Exports have a budget of their own too: a manager downloading a few
    # exports must not delay an upload, nor the other way round.
    assert keys[1].endswith(":exports")
    assert rl.export_rpm == 30
    # Uploads too: a folder of videos uploads one file after the other.
    assert keys[2].endswith(":uploads")
    assert rl.upload_rpm == 30
    assert keys[5].endswith(":heavy")
    assert rl.heavy_rpm == 6
    # One sample's COCO is cheap: it uses the general budget.
    assert keys[3] == "rl:203.0.113.7"
    # A whole video's tracked shapes are not.
    assert keys[4].endswith(":exports")


def test_a_refresh_is_counted_against_the_person_not_the_office():
    """Every page load and new tab refreshes. Keyed by address, an office
    behind one address would share sixty a minute between everyone."""
    from starlette.requests import Request as StarletteRequest

    from src.middleware import RateLimitMiddleware
    from src.services.auth_service import create_refresh_token

    limiter = RateLimitMiddleware(app=None)
    sub = str(uuid.uuid4())
    token = create_refresh_token(sub)

    def request_with(cookie: str | None) -> StarletteRequest:
        headers = [(b"cookie", cookie.encode())] if cookie else []
        return StarletteRequest({"type": "http", "headers": headers, "path": "/api/auth/refresh"})

    assert limiter._refresh_principal(request_with(f"annotatehq_refresh={token}"), "1.2.3.4") == (
        f"u:{sub}"
    )
    assert (
        limiter._refresh_principal(request_with(f"__Host-annotatehq_refresh={token}"), "1.2.3.4")
        == f"u:{sub}"
    )
    # A forged or missing cookie stays on the address's budget.
    assert (
        limiter._refresh_principal(request_with("annotatehq_refresh=forged"), "1.2.3.4")
        == "1.2.3.4"
    )
    assert limiter._refresh_principal(request_with(None), "1.2.3.4") == "1.2.3.4"


async def test_sign_in_budget_counts_failed_attempts_only(monkeypatch):
    """If refused requests were counted, pressing "Sign in" again and again
    would keep a whole address refused; and if successful sign-ins used the
    budget, an office behind one address could wait minutes to get in after an
    upgrade."""
    from starlette.responses import Response

    from src.middleware import RateLimitMiddleware

    monkeypatch.setattr(settings, "rate_limit_enabled", True)
    rl = RateLimitMiddleware(app=None, auth_rpm=3)
    rl._redis = _CountingRedis()

    def login():
        return Request(
            {
                "type": "http",
                "method": "POST",
                "path": "/api/auth/login",
                "headers": [],
                "client": ("203.0.113.9", 1234),
            }
        )

    async def ok(_request):
        return Response("{}", status_code=200)

    async def wrong(_request):
        return Response("{}", status_code=401)

    # Thirty colleagues signing in: none of them is refused.
    for _ in range(30):
        assert (await rl.dispatch(login(), ok)).status_code == 200
    # Wrong passwords count against the budget...
    for _ in range(3):
        assert (await rl.dispatch(login(), wrong)).status_code == 401
    assert (await rl.dispatch(login(), wrong)).status_code == 429
    # ...and the refusals themselves are not counted.
    assert len(rl._redis.sets["rl:203.0.113.9:auth"]) == 3


async def test_registrations_that_succeed_are_not_counted(monkeypatch):
    """Several people behind one address (an office, a class) may register in
    the same minute. A new account is not a guess, so it does not use the
    budget, which would then refuse every sign-in from the address."""
    from starlette.responses import Response

    from src.middleware import RateLimitMiddleware

    monkeypatch.setattr(settings, "rate_limit_enabled", True)
    rl = RateLimitMiddleware(app=None, auth_rpm=3)
    rl._redis = _CountingRedis()

    def register():
        return Request(
            {
                "type": "http",
                "method": "POST",
                "path": "/api/auth/register",
                "headers": [],
                "client": ("203.0.113.9", 1234),
            }
        )

    async def made(_request):
        return Response("{}", status_code=201)

    async def weak(_request):
        return Response("{}", status_code=400)

    for _ in range(30):
        assert (await rl.dispatch(register(), made)).status_code == 201
    # A refused registration counts against the budget, as a wrong password does.
    for _ in range(3):
        assert (await rl.dispatch(register(), weak)).status_code == 400
    assert (await rl.dispatch(register(), weak)).status_code == 429


async def test_the_limits_are_sixty_failed_sign_ins_and_three_hundred_requests():
    """60 sign-in attempts a minute per address, 300 requests a minute per
    person. The Statistics page alone can make more than 120."""
    from src.main import app
    from src.middleware import RateLimitMiddleware

    rl = RateLimitMiddleware(app=None)
    assert (rl.auth_rpm, rl.rpm) == (60, 300)
    added = next(m for m in app.user_middleware if m.cls is RateLimitMiddleware)
    assert added.kwargs.get("requests_per_minute", 300) == 300


async def test_a_refused_upload_says_how_long_to_wait(monkeypatch):
    """A refused upload says what and how long to wait (the browser waits that
    long and sends the file again), and does not take from the reprocessing
    budget."""
    import json

    from starlette.responses import Response

    from src.middleware import RateLimitMiddleware

    monkeypatch.setattr(settings, "rate_limit_enabled", True)
    rl = RateLimitMiddleware(app=None, upload_rpm=2, heavy_rpm=1)
    rl._redis = _CountingRedis()

    def upload():
        return Request(
            {
                "type": "http",
                "method": "POST",
                "path": f"/api/media/{uuid.uuid4()}/upload",
                "headers": [],
                "client": ("203.0.113.9", 1234),
            }
        )

    async def ok(_request):
        return Response("{}", status_code=200)

    for _ in range(2):
        assert (await rl.dispatch(upload(), ok)).status_code == 200
    refused = await rl.dispatch(upload(), ok)
    assert refused.status_code == 429
    assert json.loads(bytes(refused.body))["detail"] == (
        "Too many uploads in the last minute. Try again in a minute."
    )
    assert refused.headers["Retry-After"] == "60"
    reprocess = Request(
        {
            "type": "http",
            "method": "POST",
            "path": f"/api/media/{uuid.uuid4()}/reprocess",
            "headers": [],
            "client": ("203.0.113.9", 1234),
        }
    )
    assert (await rl.dispatch(reprocess, ok)).status_code == 200
