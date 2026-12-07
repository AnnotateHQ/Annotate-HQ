"""Which address the rate limiter believes, and when.

This is the anti-spoofing half of brute-force protection. The auth bucket allows
ten attempts a minute per caller, so if a caller could choose their own identity
they would simply rotate it and the limit would mean nothing: put a fresh
X-Forwarded-For on each request and every one lands in an empty bucket.

The rule is therefore that a forwarded header is evidence only when the machine
handing it over is one we trust, and even then only the first hop that is not
itself ours counts. Getting it wrong in the other direction is not harmless
either: trust nothing and everyone behind the frontend container shares one
bucket, so a single person hitting the login limit locks out the whole team.
"""

import ipaddress

import pytest
import pytest_asyncio
from starlette.requests import Request

from src.config import settings
from src.middleware import RateLimitMiddleware, _bucketed

ATTACKER = "203.0.113.7"  # the machine actually opening the connection
REAL_CLIENT = "198.51.100.42"
PROXY_NET = "10.0.0.0/8"
PROXY_A = "10.0.0.1"
PROXY_B = "10.0.0.2"


def _limiter(trusted: list[str]) -> RateLimitMiddleware:
    """A limiter built with the given trusted-proxy list.

    The CIDRs are parsed once in __init__, so the setting has to be in place
    before construction rather than patched afterwards.
    """
    original = settings.trusted_proxies
    settings.trusted_proxies = trusted
    try:
        return RateLimitMiddleware(app=None)  # dispatch unused; helper under test
    finally:
        settings.trusted_proxies = original


def _request(peer: str, xff: str | None = None) -> Request:
    headers = [(b"x-forwarded-for", xff.encode())] if xff is not None else []
    return Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/api/auth/login",
            "headers": headers,
            "client": (peer, 1234),
        }
    )


# ── With no proxy configured, the header is worthless ──


def test_a_forged_header_is_ignored_when_nothing_is_trusted():
    """The default posture: no proxies configured, so only the socket counts.

    Without this, anyone could hand themselves a clean rate-limit bucket per
    request and walk past the login limiter.
    """
    rl = _limiter([])
    assert rl._client_ip(_request(ATTACKER, xff="1.2.3.4")) == ATTACKER


def test_a_header_from_an_untrusted_peer_is_ignored():
    """A proxy list exists, but this caller is not on it."""
    rl = _limiter([PROXY_NET])
    assert rl._client_ip(_request(ATTACKER, xff=REAL_CLIENT)) == ATTACKER


# ── Behind a proxy we do trust ──


def test_a_trusted_proxy_can_name_its_client():
    """The case the setting exists for: browser traffic arrives via the frontend
    container, so without this the whole team shares one bucket."""
    rl = _limiter([PROXY_NET])
    assert rl._client_ip(_request(PROXY_A, xff=REAL_CLIENT)) == REAL_CLIENT


def test_the_first_hop_that_is_not_ours_is_the_client():
    """A chain through several of our own proxies resolves to the real caller.

    Read right to left, skipping addresses inside the trusted range, because
    everything to the right was appended by infrastructure we control.
    """
    rl = _limiter([PROXY_NET])
    chain = f"{REAL_CLIENT}, {PROXY_B}, {PROXY_A}"
    assert rl._client_ip(_request(PROXY_A, xff=chain)) == REAL_CLIENT


def test_a_client_cannot_hide_behind_forged_hops():
    """Prepending junk does not help: the rightmost untrusted hop still wins.

    An attacker controls what they send, so they can put anything at the left of
    the chain. Whatever they prepend, the address their own connection
    contributed is further right and is the one taken.
    """
    rl = _limiter([PROXY_NET])
    chain = f"1.1.1.1, 2.2.2.2, {REAL_CLIENT}, {PROXY_A}"
    assert rl._client_ip(_request(PROXY_A, xff=chain)) == REAL_CLIENT


def test_a_chain_of_nothing_but_our_own_proxies_falls_back_to_the_peer():
    """No untrusted hop means no client to name, so use the connection itself."""
    rl = _limiter([PROXY_NET])
    assert rl._client_ip(_request(PROXY_A, xff=f"{PROXY_B}, {PROXY_A}")) == PROXY_A


def test_a_trusted_proxy_with_no_header_is_just_itself():
    rl = _limiter([PROXY_NET])
    assert rl._client_ip(_request(PROXY_A)) == PROXY_A


# ── Malformed input must not become a bucket of its own ──


@pytest.mark.parametrize("junk", ["", "   ", "not-an-ip", "999.999.999.999", ",,,"])
def test_unparseable_forwarded_values_fall_back_to_the_peer(junk):
    """Garbage must not be adopted as an identity.

    A limiter that keyed on the raw string would hand out a fresh bucket for
    every distinct piece of nonsense, which is the same bypass in another form.
    """
    rl = _limiter([PROXY_NET])
    assert rl._client_ip(_request(PROXY_A, xff=junk)) == PROXY_A


def test_a_valid_address_is_still_found_among_junk():
    """One unparseable hop should not discard the rest of the chain."""
    rl = _limiter([PROXY_NET])
    chain = f"{REAL_CLIENT}, not-an-ip, {PROXY_A}"
    assert rl._client_ip(_request(PROXY_A, xff=chain)) == REAL_CLIENT


def test_an_invalid_cidr_in_the_setting_does_not_trust_everything():
    """A typo in ANNOTATEHQ_TRUSTED_PROXIES must fail closed, not open.

    Ignoring the bad entry is right; treating an unparseable range as "matches
    anything" would silently make every forwarded header authoritative.
    """
    rl = _limiter(["not-a-cidr"])
    assert rl._client_ip(_request(ATTACKER, xff=REAL_CLIENT)) == ATTACKER


def test_an_ipv6_peer_is_counted_per_64():
    """The socket address can be IPv6 whether or not the proxy list mentions it.
    It is counted per /64: a client can usually pick any address in its /64,
    and counted per address, each one would come with a fresh budget."""
    rl = _limiter([PROXY_NET])
    assert rl._client_ip(_request("2001:db8::1", xff=REAL_CLIENT)) == "2001:db8::/64"
    assert rl._client_ip(_request("2001:db8::ffff", xff=REAL_CLIENT)) == "2001:db8::/64"


def test_a_trusted_ipv6_proxy_with_no_header_is_counted_per_64_too():
    """With no forwarded address, the proxy's own address is counted per /64."""
    rl = _limiter(["2001:db8::/32"])
    assert rl._client_ip(_request("2001:db8::7")) == "2001:db8::/64"
    only_ours = _request("2001:db8::7", xff="2001:db8::8")
    assert rl._client_ip(only_ours) == "2001:db8::/64"


# ── Does it actually stop anything? ──
#
# Everything above decides WHO a request is billed to. None of it shows the
# limiter refusing anybody, which is the part the deployment actually depends
# on: the auth bucket is the brute-force defence on a public login form. These
# go through the real middleware and a real Redis, because the counting and the
# expiry are Redis's behaviour, not ours, and a fake would only prove the fake.


@pytest_asyncio.fixture
async def limiting_on(monkeypatch):
    """Turn the limiter on for one test and leave no counters behind.

    The suite disables it globally so that creating users in a loop does not
    429; these tests need the opposite, and must not leak a spent bucket into
    whatever runs next.

    This touches the same Redis the running app uses, unlike the database, which
    is a throwaway. Only rl:* counters are cleared: they are ephemeral, rebuild
    within the sixty-second window, and contain nothing but request tallies. In
    CI the Redis service is this job's own, so the question does not arise.
    """
    import redis.asyncio as aioredis

    conn = aioredis.from_url(settings.redis_url, decode_responses=True)
    try:
        await conn.ping()
    except Exception:
        await conn.aclose()
        pytest.skip("rate limiting needs Redis; it is not reachable")

    async def _clear():
        keys = await conn.keys("rl:*")
        if keys:
            await conn.delete(*keys)

    await _clear()
    monkeypatch.setattr(settings, "rate_limit_enabled", True)
    yield
    await _clear()
    await conn.aclose()


async def _login_attempt(client):
    return await client.post(
        "/api/auth/login", json={"email": "nobody@example.com", "password": "Wrong!passw0rd1"}
    )


async def test_a_guessing_run_against_the_login_form_is_cut_off(client, limiting_on):
    """The defence itself: wrong passwords stop being answered.

    Sixty failed attempts a minute is the budget, so a run of sixty-five has to
    be refused before it finishes. Without this nothing in the suite would
    notice the limiter being disabled, misconfigured, or failing open against a
    Redis that is up.
    """
    codes = [(await _login_attempt(client)).status_code for _ in range(65)]

    assert 429 in codes, f"a 65-attempt run was never refused: {codes}"
    first_refusal = codes.index(429)
    assert first_refusal >= 60, f"refused after only {first_refusal} attempts"
    # And once refused it stays refused for the rest of the window.
    assert all(c == 429 for c in codes[first_refusal:])


async def test_ordinary_browsing_is_not_charged_to_the_login_budget(client, limiting_on):
    """The buckets are separate, so reading pages cannot lock you out of signing in.

    Sixty-five ordinary requests exceed the auth budget but sit well inside the
    general one; if they shared a counter, normal use of the app would spend the
    allowance that exists to stop password guessing.
    """
    for _ in range(65):
        r = await client.get("/api/health")
        assert r.status_code != 429, "ordinary traffic hit the credential budget"

    # The login budget is untouched by that browsing.
    assert (await _login_attempt(client)).status_code != 429


async def test_a_redis_failure_while_counting_is_logged_and_lets_the_request_through(
    monkeypatch, caplog
):
    """The request goes through, the failure is logged, and the limiter is
    permissive until it tries Redis again."""
    from starlette.responses import Response

    class _BrokenPipe:
        def __getattr__(self, name):
            return lambda *a, **k: None

        async def execute(self):
            raise ConnectionError("Connection reset by peer")

    class _BrokenRedis:
        def pipeline(self):
            return _BrokenPipe()

    monkeypatch.setattr(settings, "rate_limit_enabled", True)
    caplog.set_level("WARNING")
    rl = RateLimitMiddleware(app=None)
    rl._redis = _BrokenRedis()
    request = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/api/samples",
            "headers": [],
            "client": ("203.0.113.9", 1234),
        }
    )

    async def ok(_request):
        return Response("{}", status_code=200)

    assert (await rl.dispatch(request, ok)).status_code == 200
    assert any("failed while counting" in m for m in caplog.messages)
    assert rl._redis is None
    assert await rl._get_redis() is None  # permissive until the retry time


# ── IPv6 clients ──


async def test_an_ipv6_client_is_counted_per_64_not_per_address():
    """An IPv6 client can usually pick any address in its /64; counted per
    address, every request could come with a fresh sign-in budget."""
    a = _bucketed(ipaddress.ip_address("2001:db8:1:2::1"))
    b = _bucketed(ipaddress.ip_address("2001:db8:1:2:ffff:ffff:ffff:ffff"))
    other = _bucketed(ipaddress.ip_address("2001:db8:1:3::1"))
    assert a == b != other
    assert _bucketed(ipaddress.ip_address("203.0.113.7")) == "203.0.113.7"
    assert _bucketed(ipaddress.ip_address("::ffff:203.0.113.7")) == "203.0.113.7"
