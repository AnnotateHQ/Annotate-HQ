"""Production hardening middleware and utilities."""

import asyncio
import ipaddress
import json
import logging
import re
import time
import uuid
from typing import ClassVar

import redis.asyncio as aioredis
from fastapi import Request, Response
from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint
from starlette.types import ASGIApp

from src import error_codes
from src.audit import request_context
from src.config import settings

# configure_logging is re-exported for main.py and cli.py, which import it from here.
from src.logging_config import configure_logging as configure_logging
from src.logging_config import request_id_ctx
from src.redis_client import REDIS_ERRORS, get_redis
from src.services.auth_service import decode_token

logger = logging.getLogger("annotatehq")


def bearer_token(header: str) -> str:
    """Return the token of an ``Authorization: Bearer <token>`` header, else "".

    The scheme may be in any case and the token may have spaces around it, as
    FastAPI's HTTPBearer (used by the routes) accepts both. This middleware
    and the routes must agree on what a token is, or a header such as
    "bearer x" would pass one check and fail the other."""
    scheme, _, token = header.strip().partition(" ")
    return token.strip() if scheme.lower() == "bearer" else ""


class RequestIdMiddleware(BaseHTTPMiddleware):
    """Assign a unique request ID to each request and add it to response headers.

    Also records the client's address for the request's log lines (the access
    log and the audit events, src/audit.py). In production nginx sets the
    request ID, so its own log line and the API's have the same one.
    """

    def __init__(self, app: ASGIApp) -> None:
        super().__init__(app)
        self._trusted_nets = trusted_networks()

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        rid = request.headers.get("X-Request-ID", "")
        # Sanitize client-supplied request ID to prevent header injection
        rid = re.sub(r"[^a-zA-Z0-9_\-]", "", rid)[:40] if rid else uuid.uuid4().hex[:12]
        if not rid:
            rid = uuid.uuid4().hex[:12]
        request_id_ctx.set(rid)
        request_context.set({"ip": client_address(request, self._trusted_nets, bucket=False)})
        response = await call_next(request)
        response.headers["X-Request-ID"] = rid
        return response


class AccessLogMiddleware(BaseHTTPMiddleware):
    """Log each request with timing information.

    Successful video stream reads (playlists and segments) are left out:
    playback fetches a segment every few seconds per viewer, which would fill
    the capped log files in hours rather than days. A failed one is still
    logged, and opening a video still shows in the log through the dataset and
    sample requests around it.
    """

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        start = time.perf_counter()
        response = await call_next(request)
        if response.status_code < 400 and (
            _HLS_PATH.match(request.url.path) or request.url.path == _TOKEN_CHECK_PATH
        ):
            return response
        elapsed_ms = (time.perf_counter() - start) * 1000
        # Who and from where (set by RequestIdMiddleware and get_current_user).
        ctx = request_context.get() or {}
        # Address and user first, and the path last and quoted: it is the
        # caller's own text, and a path containing " ip=... user=..." must not
        # be mistaken for the fields that identify who made the request.
        logger.info(
            "ip=%s user=%s %d %.1fms %s %r",
            ctx.get("ip", "-"),
            ctx.get("user", "-"),
            response.status_code,
            elapsed_ms,
            request.method,
            request.url.path,
        )
        return response


class SecurityHeadersMiddleware(BaseHTTPMiddleware):
    """Add standard security headers to all responses."""

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["X-XSS-Protection"] = "0"
        response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
        response.headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()"
        # API responses reflect live server state (feature flags, queue positions,
        # session status). A browser is free to reuse an uncached-but-unmarked
        # response on soft reload, which shows users stale state until a hard
        # refresh. Routes that WANT caching (media segments, thumbnails) set
        # their own Cache-Control and are left alone.
        if "Cache-Control" not in response.headers:
            response.headers["Cache-Control"] = "no-store"
        if not settings.debug:
            # No "preload": that asks browsers to hard-code HTTPS for the whole
            # domain, a decision for whoever owns the domain, not for an app
            # installed on it. (Behind nginx this header is nginx's; see
            # frontend/nginx/security-headers.conf.)
            response.headers["Strict-Transport-Security"] = "max-age=63072000; includeSubDomains"
        # CSP: allow self, inline styles for Tailwind, and data: for images
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; "
            "script-src 'self'; "
            "style-src 'self' 'unsafe-inline'; "
            "img-src 'self' data: blob:; "
            "media-src 'self' blob:; "
            "connect-src 'self'; "
            "font-src 'self'; "
            "frame-ancestors 'none'"
        )
        return response


class EarlyAuthMiddleware(BaseHTTPMiddleware):
    """Refuse an unauthenticated write before its body is read.

    FastAPI parses a request's body before it runs the route's dependencies,
    get_current_user among them. Without this check, the 401 for a missing
    token would come only after the whole body had been received: a
    ten-gigabyte upload spooled to the server's disk, or half a gigabyte of
    JSON parsed into memory on the AI routes, for a caller with no account.
    Checking the token's signature and expiry here costs no database call and
    means such a body is never read.

    This is a gate, not the authentication: the route still runs
    get_current_user, which also checks that the user exists, is active, and
    has not changed their password since the token was issued.
    """

    _WRITE_METHODS = frozenset({"POST", "PUT", "PATCH", "DELETE"})
    # The routes a signed-out browser has to be able to write to.
    _PUBLIC_WRITES = frozenset(
        {
            "/api/auth/login",
            "/api/auth/register",
            "/api/auth/refresh",
            "/api/auth/logout",
        }
    )

    # A sign-in, registration, refresh or sign-out body is a few hundred bytes.
    # These routes take writes from anyone, so their bodies are capped here,
    # before FastAPI parses them; a larger allowance would let a stranger make
    # the server build hundreds of megabytes of Python objects per request.
    _PUBLIC_BODY_LIMIT = 16 * 1024

    # Every other write is capped by route, here as well as in nginx (the API
    # can be reached without it). FastAPI reads and parses a body before the
    # route's own checks run, so the cap is the only thing that stops any
    # signed-in account from having a huge body parsed into memory at three
    # times its size.
    _MB = 1024 * 1024
    _ROUTE_LIMITS: tuple[tuple[re.Pattern[str], int | None], ...] = (
        # The video upload reads its own body, after checking the caller.
        (re.compile(r"^/api/media/[^/]+/upload$"), None),
        (re.compile(r"^/api/media/"), 1 * _MB),
        # Training sets and propagation clips: many frames. The largest the
        # editor sends is about 130 MB (500 training frames, or 1,000 clip
        # frames); 256 MB leaves room without letting one body cost gigabytes.
        (re.compile(r"^/api/ai/(finetune/start|detector/start|video/init)$"), 256 * _MB),
        # A model file (up to 2 GB): passed on to the AI service as it arrives,
        # never parsed here; the route checks its stated size itself.
        (re.compile(r"^/api/ai/(finetune|detector)/models/upload$"), None),
        # One frame.
        (re.compile(r"^/api/ai/segment/"), 64 * _MB),
        (re.compile(r"^/api/ai/"), 1 * _MB),
        # The largest real save measured was under 1 MB (2,241 annotations),
        # but a COCO import keeps its source's full-precision coordinates:
        # 5,000 detailed polygons (the per-save cap) need about 40 MB.
        (re.compile(r"^/api/annotations/save/"), 48 * _MB),
        (re.compile(r"^/api/"), 8 * _MB),
    )
    # Requests with a body above this are served a few at a time per process:
    # each body costs several times its size in memory while it is parsed, and
    # nothing else stops one account from sending a dozen at once. A request
    # keeps its slot until it ends, so the AI routes, which may then wait
    # minutes on the AI service, have slots of their own; otherwise two slow
    # propagations would delay everyone's large saves.
    _LARGE_BODY = 1 * _MB
    _large_body_slots = asyncio.Semaphore(2)
    _ai_body_slots = asyncio.Semaphore(2)
    # A body over 64 MB (a training set, a clip) costs about four times its
    # size in memory while it is parsed and forwarded: one at a time per
    # process on top of an AI slot, so the four production processes stay
    # inside the container's memory ceiling (mem_limit) together.
    _HUGE_BODY = 64 * _MB
    _huge_body_slots = asyncio.Semaphore(1)
    _LARGE_BODY_WAIT_SECONDS = 30
    # A request holds its slot while its body arrives, and nginx passes the
    # bodies of the general /api/ routes on as they arrive, as slowly as the
    # sender wants. So outside the AI routes each account has one large body at
    # a time per process: a slow sender then delays only their own requests,
    # not everyone's saves. (nginx collects the bodies of the AI routes before
    # passing them on, so these arrive at once; there one account may need two
    # at a time, a propagation starting and a click.) Each entry goes when no
    # request of that account uses it.
    _account_slots: ClassVar[dict[str, asyncio.Semaphore]] = {}
    _account_requests: ClassVar[dict[str, int]] = {}

    @classmethod
    def _account_slot(cls, account: str) -> asyncio.Semaphore:
        cls._account_requests[account] = cls._account_requests.get(account, 0) + 1
        return cls._account_slots.setdefault(account, asyncio.Semaphore(1))

    @classmethod
    def _account_slot_done(cls, account: str) -> None:
        cls._account_requests[account] -= 1
        if cls._account_requests[account] == 0:
            del cls._account_requests[account]
            del cls._account_slots[account]

    # A request keeps its AI slot while the AI service starts a propagation,
    # which for a long clip takes a minute or more. A request queued behind one
    # therefore waits longer than other large bodies before it is told "busy"
    # (after which the browser would send the whole clip again). Its body is
    # already uploaded (nginx buffers it), so waiting is cheap; nginx waits up
    # to 300 s for an answer on these routes.
    _AI_BODY_WAIT_SECONDS = 120

    @classmethod
    def _route_limit(cls, path: str) -> int | None:
        for pattern, limit in cls._ROUTE_LIMITS:
            if pattern.match(path):
                return limit
        return None

    @staticmethod
    def _too_large() -> Response:
        return Response(
            content='{"detail":"Request body too large"}',
            status_code=413,
            media_type="application/json",
        )

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        path = request.url.path
        # With Transfer-Encoding the body is as long as its chunks say, not as
        # Content-Length says (RFC 9112, 6.3): its length counts as unstated.
        unstated = "transfer-encoding" in request.headers
        length = None if unstated else request.headers.get("content-length")
        if request.method in self._WRITE_METHODS and path in self._PUBLIC_WRITES:
            too_big = unstated or (
                length is not None
                and (not length.isdigit() or int(length) > self._PUBLIC_BODY_LIMIT)
            )
            if too_big:
                return self._too_large()
        if (
            request.method in self._WRITE_METHODS
            and path.startswith("/api/")
            and path not in self._PUBLIC_WRITES
        ):
            token = bearer_token(request.headers.get("Authorization", ""))
            claims = decode_token(token, expected_type="access") if token else None
            if claims is None:
                return Response(
                    content=json.dumps(
                        {"detail": "Not authenticated", "code": error_codes.NOT_AUTHENTICATED}
                    ),
                    status_code=401,
                    media_type="application/json",
                    headers={"WWW-Authenticate": "Bearer"},
                )
            limit = self._route_limit(path)
            if limit is not None:
                # A body of unstated length (chunked) cannot be checked before
                # it is read, and no client of this API sends one.
                if unstated:
                    return self._too_large()
                if length is not None and (not length.isdigit() or int(length) > limit):
                    return self._too_large()
                if length is not None and int(length) > self._LARGE_BODY:
                    ai = path.startswith("/api/ai/")
                    pools = [self._ai_body_slots if ai else self._large_body_slots]
                    if int(length) > self._HUGE_BODY:
                        pools.append(self._huge_body_slots)
                    # The account's own slot first, so that a request waiting
                    # behind the same account's earlier one holds no shared slot.
                    account = None if ai else str(claims["sub"])
                    if account is not None:
                        pools.insert(0, self._account_slot(account))
                    try:
                        return await self._with_slots(
                            request,
                            call_next,
                            pools,
                            self._AI_BODY_WAIT_SECONDS if ai else self._LARGE_BODY_WAIT_SECONDS,
                        )
                    finally:
                        if account is not None:
                            self._account_slot_done(account)
        return await call_next(request)

    @staticmethod
    async def _with_slots(
        request: Request,
        call_next: RequestResponseEndpoint,
        pools: list[asyncio.Semaphore],
        wait: float,
    ) -> Response:
        """Serve the request once it holds a slot in each pool, in order, or
        answer "busy" if one does not come free within ``wait`` seconds."""
        held: list[asyncio.Semaphore] = []
        try:
            for pool in pools:
                await asyncio.wait_for(pool.acquire(), wait)
                held.append(pool)
        except TimeoutError:
            for pool in held:
                pool.release()
            return Response(
                content='{"detail":"Server busy, please retry"}',
                status_code=503,
                media_type="application/json",
                headers={"Retry-After": "5"},
            )
        try:
            return await call_next(request)
        finally:
            for pool in held:
                pool.release()


# nginx's token check before it reads a large body (routes/internal.py).
_TOKEN_CHECK_PATH = "/api/internal/token-check"

# The video stream route, exactly: /api/media/<dataset id>/hls/...
_HLS_PATH = re.compile(r"^/api/media/[0-9a-fA-F-]{36}/hls/")
# A dataset's card picture: one per dataset on a workspace page, so a
# workspace of forty datasets would spend a third of a person's general
# budget on pictures at every visit. Counted with the video stream instead.
_THUMBNAIL_PATH = re.compile(r"^/api/media/[0-9a-fA-F-]{36}/thumbnail$")
#: A sample's tracked shapes, every frame of a whole video at once.
_TRACKED_EXPORT_PATH = re.compile(r"^/api/tracking/samples/[0-9a-fA-F-]{36}/export$")
_MEMBER_ADD_PATH = re.compile(r"^/api/organizations/[^/]+/members$")


def _bucketed(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> str:
    """Return the rate-limit identity of a client address.

    An IPv6 client is usually given a whole /64 and can pick a fresh address
    in it for every request; counted per address, each one would come with a
    fresh budget, so IPv6 is counted per /64."""
    if isinstance(ip, ipaddress.IPv6Address):
        if ip.ipv4_mapped is not None:
            return str(ip.ipv4_mapped)
        return str(ipaddress.IPv6Network((ip, 64), strict=False))
    return str(ip)


def trusted_networks() -> list[ipaddress.IPv4Network | ipaddress.IPv6Network]:
    """Return the configured proxies (``trusted_proxies``) whose X-Forwarded-For is trusted."""
    nets: list[ipaddress.IPv4Network | ipaddress.IPv6Network] = []
    for entry in settings.trusted_proxies or []:
        try:
            nets.append(ipaddress.ip_network(entry, strict=False))
        except ValueError:
            logger.warning("Ignoring invalid trusted_proxies entry %r", entry)
    return nets


def client_address(
    request: Request,
    trusted_nets: list[ipaddress.IPv4Network | ipaddress.IPv6Network],
    *,
    bucket: bool,
) -> str:
    """Return the client's address: the connecting peer, or, when that peer
    is a trusted proxy, the first address in X-Forwarded-For (read right to
    left) that is not one. ``bucket`` returns the rate limiter's identity for
    it (see _bucketed) instead of the address itself."""

    def _as(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> str:
        return _bucketed(ip) if bucket else str(ip)

    peer = request.client.host if request.client else "unknown"
    try:
        peer_ip = ipaddress.ip_address(peer)
    except ValueError:
        return peer
    if not trusted_nets or not any(peer_ip in net for net in trusted_nets):
        return _as(peer_ip)
    # Trust X-Forwarded-For only when the immediate peer is a known proxy.
    xff = request.headers.get("X-Forwarded-For", "")
    if not xff:
        return _as(peer_ip)
    # Walk right to left, returning the first non-trusted address.
    for hop in reversed([h.strip() for h in xff.split(",") if h.strip()]):
        try:
            hop_ip = ipaddress.ip_address(hop)
        except ValueError:
            continue
        if not any(hop_ip in net for net in trusted_nets):
            return _as(hop_ip)
    return _as(peer_ip)


class RateLimitMiddleware(BaseHTTPMiddleware):
    """Redis-backed sliding window rate limiter per IP address.

    Works correctly across multiple uvicorn workers since state lives in Redis.
    Falls back to permissive (no limiting) if Redis is unavailable.
    """

    def __init__(
        self,
        app: ASGIApp,
        requests_per_minute: int = 300,
        auth_rpm: int = 60,
        heavy_rpm: int = 6,
        upload_rpm: int = 30,
        refresh_rpm: int = 60,
        stream_rpm: int = 1500,
        member_add_rpm: int = 20,
        export_rpm: int = 30,
    ) -> None:
        super().__init__(app)
        self.rpm = requests_per_minute
        # Failed sign-ins (and password changes) per address. Successful
        # sign-ins and registrations are not counted, so an office or a class
        # behind one address can register together without being refused.
        self.auth_rpm = auth_rpm
        # Token refresh has its own, larger budget. Every page load and every
        # fifteen minutes of work refreshes, so on the sign-in budget an office
        # behind one address would use it up, and a refused refresh signs people
        # out, who then could not sign back in from the same exhausted budget.
        # Guessing is no concern here: a refresh needs a signed cookie, which
        # cannot be brute-forced.
        self.refresh_rpm = refresh_rpm
        self.stream_rpm = stream_rpm
        # "Heavy" bucket: dataset re-process. It is CPU/disk-expensive and a
        # logged-in attacker could otherwise DoS the worker pool from a single
        # account.
        self.heavy_rpm = heavy_rpm
        # Uploads have a budget of their own, larger: a folder of videos
        # uploads one file after the other, and on a fast network more than
        # six a minute. Each one still waits for a worker in turn.
        self.upload_rpm = upload_rpm
        # Adding a member by email reveals whether an account exists for that
        # address, so at the general rate it would be a quick way to test many
        # addresses. It has a budget of its own rather than the heavy one, so a
        # manager adding a team does not block exports and uploads, nor the other
        # way round.
        self.member_add_rpm = member_add_rpm
        # Exports (COCO, the statistics ZIP) have a budget of their own: the
        # heavy one (six a minute, shared with uploads) is too small for a
        # reviewer downloading a handful of samples.
        self.export_rpm = export_rpm
        self.window = 60
        self._redis: aioredis.Redis | None = None
        # When Redis is unreachable the limiter lets requests through, but only
        # until this monotonic deadline: a brief failure at startup must not
        # disable rate limiting for the life of the process.
        self._redis_retry_at = 0.0
        # Pre-parse trusted-proxy CIDRs once
        self._trusted_nets = trusted_networks()

    def _client_ip(self, request: Request) -> str:
        return client_address(request, self._trusted_nets, bucket=True)

    def _principal(self, request: Request, client_ip: str) -> str:
        """The rate-limit principal for authenticated traffic: the VERIFIED
        user id when a valid access token is presented, else the client IP.

        Keying by user means a whole team behind one office NAT does not share a
        single budget for normal (general/heavy) usage. The token signature is
        checked, so getting a per-user bucket requires a real token and an
        attacker cannot escape the IP bucket by forging user ids. Auth endpoints
        never use this (there is no trusted principal before sign-in).
        """
        token = bearer_token(request.headers.get("Authorization", ""))
        if token:
            payload = decode_token(token, expected_type="access")
            sub = payload.get("sub") if payload else None
            if sub:
                return f"u:{sub}"
        return client_ip

    def _refresh_principal(self, request: Request, client_ip: str) -> str:
        """Return the rate-limit principal for a token refresh: the user of the
        VERIFIED refresh cookie it presents, else the client address.

        Every page load and every new tab refreshes, so keyed by address alone,
        everyone in an office behind one address would share one budget."""
        for name in ("__Host-annotatehq_refresh", "annotatehq_refresh"):
            cookie = request.cookies.get(name)
            if cookie:
                payload = decode_token(cookie, expected_type="refresh")
                sub = payload.get("sub") if payload else None
                if sub:
                    return f"u:{sub}"
        return client_ip

    async def _get_redis(self) -> aioredis.Redis | None:
        if self._redis is not None:
            return self._redis
        if time.monotonic() < self._redis_retry_at:
            return None
        try:
            # Checked on every request: a Redis that accepts connections but
            # stalls fails fast (redis_client.get_redis), and the request is let
            # through as when Redis is down, rather than waiting until the proxy
            # gives up.
            client = get_redis()
            await client.ping()
            self._redis = client
        except (*REDIS_ERRORS, ValueError):  # ValueError: a malformed ANNOTATEHQ_REDIS_URL
            logger.warning("Rate limiter: Redis unavailable, permissive for 30s before retrying")
            self._redis = None
            self._redis_retry_at = time.monotonic() + 30.0
        return self._redis

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        # Globally disabled (tests / trusted internal deployments)
        if not settings.rate_limit_enabled:
            return await call_next(request)
        # nginx's own token check before a large body (routes/internal.py) is
        # part of a request that is counted when it arrives.
        if request.url.path == _TOKEN_CHECK_PATH:
            return await call_next(request)

        r = await self._get_redis()
        if r is None:
            return await call_next(request)

        client_ip = self._client_ip(request)
        path = request.url.path
        # Tight bucket covers any auth-credential surface: login, register
        # and password change (token refresh has a bucket of its own). Deliberately
        # keyed by IP (there is no trusted principal before authentication);
        # only failed attempts stay counted (below).
        is_refresh = path.endswith("/auth/refresh")
        # Video streams get a budget of their own rather than no limit: a
        # player fetches a segment every second or so, and many while
        # seeking, but each fetch checks the caller against the database, so
        # an unlimited loop of them from one account would be a cheap attack.
        # The path is matched exactly, so other paths containing "/hls/" do
        # not get this budget.
        is_stream = _HLS_PATH.match(path) is not None or (
            request.method == "GET" and _THUMBNAIL_PATH.match(path) is not None
        )
        is_auth = "/auth/login" in path or "/auth/register" in path or "/auth/me/password" in path
        # Heavy ops: budget kept low so a single caller cannot tie up
        # ffmpeg/celery workers. Exports are GETs and have a budget of
        # their own (below).
        is_heavy = request.method == "POST" and path.endswith("/reprocess")
        is_upload = request.method == "POST" and path.endswith("/upload")
        # The whole-dataset and statistics exports: built on request, and
        # costly. One sample's COCO is cheap and stays on the general budget,
        # so a script fetching samples one by one is not refused.
        is_export = request.method == "GET" and (
            (path.startswith("/api/exports/") and not path.startswith("/api/exports/sample/"))
            # A whole video's tracked shapes: as costly as a dataset's export.
            or _TRACKED_EXPORT_PATH.match(path) is not None
        )
        is_member_add = request.method == "POST" and _MEMBER_ADD_PATH.match(path) is not None
        # What the refusal says was done too often: the budget is per minute,
        # so trying again a minute later always works.
        too_many = "requests"
        if is_stream:
            limit = self.stream_rpm
            bucket_key = f"rl:{self._principal(request, client_ip)}:stream"
        elif is_refresh:
            limit = self.refresh_rpm
            bucket_key = f"rl:{self._refresh_principal(request, client_ip)}:refresh"
        elif is_auth:
            limit = self.auth_rpm
            bucket_key = f"rl:{client_ip}:auth"
            too_many = "failed attempts"
        elif is_heavy:
            limit = self.heavy_rpm
            bucket_key = f"rl:{self._principal(request, client_ip)}:heavy"
            too_many = "reprocessing requests"
        elif is_upload:
            limit = self.upload_rpm
            bucket_key = f"rl:{self._principal(request, client_ip)}:uploads"
            too_many = "uploads"
        elif is_export:
            limit = self.export_rpm
            bucket_key = f"rl:{self._principal(request, client_ip)}:exports"
            too_many = "exports"
        elif is_member_add:
            limit = self.member_add_rpm
            bucket_key = f"rl:{self._principal(request, client_ip)}:members"
            too_many = "members added"
        else:
            limit = self.rpm
            bucket_key = f"rl:{self._principal(request, client_ip)}"

        try:
            now = int(time.time())
            # uuid disambiguator: monotonic across processes; avoids the
            # `id(request) % 1000` ZADD collision that under-counts requests.
            member = f"{now}:{uuid.uuid4().hex}"
            pipe = r.pipeline()
            pipe.zremrangebyscore(bucket_key, 0, now - self.window)
            pipe.zcard(bucket_key)
            pipe.zadd(bucket_key, {member: now})
            pipe.expire(bucket_key, self.window + 1)
            results = await pipe.execute()
            count = results[1]
        except Exception:  # any failure of Redis; the limiter stays permissive
            # The request goes through, and the limiter stays permissive for
            # the same 30 s as when Redis cannot be reached at all, rather
            # than waiting on a failing Redis at every request.
            logger.warning(
                "Rate limiter: Redis failed while counting, permissive for 30s", exc_info=True
            )
            self._redis = None
            self._redis_retry_at = time.monotonic() + 30.0
            return await call_next(request)

        async def uncount() -> None:
            try:
                await r.zrem(bucket_key, member)
            except REDIS_ERRORS:
                # The request stays counted: at worst one too many in the window.
                logger.warning("Rate limiter: Redis failed while uncounting a request")

        if count >= limit:
            # A refused request is not counted. Otherwise someone pressing
            # "Sign in" again and again would keep the whole address refused for
            # as long as they kept trying (an office shares one address).
            await uncount()
            # Logged here: a refused request never reaches the access log
            # (the limiter runs before it), and a burst of refused sign-ins is
            # exactly what someone looking at the log wants to see.
            logger.info(
                "ip=%s 429 rate limit (%s) %s %r",
                client_ip,
                bucket_key.rsplit(":", 1)[-1] if bucket_key.count(":") > 1 else "general",
                request.method,
                path,
            )
            return Response(
                content=json.dumps(
                    {"detail": f"Too many {too_many} in the last minute. Try again in a minute."}
                ),
                status_code=429,
                media_type="application/json",
                headers={
                    "Retry-After": str(self.window),
                    "X-RateLimit-Limit": str(limit),
                    "X-RateLimit-Remaining": "0",
                },
            )

        response = await call_next(request)
        if (
            is_auth
            and (path.endswith("/auth/login") or path.endswith("/auth/register"))
            and response.status_code < 400
        ):
            # A successful sign-in is not a guess, and a registration is not
            # one either. Only failed attempts count against the address's
            # budget: after an upgrade everyone signs in again, and an office of
            # thirty behind one address, or a class registering together, must
            # not be refused.
            await uncount()
        response.headers["X-RateLimit-Limit"] = str(limit)
        response.headers["X-RateLimit-Remaining"] = str(max(0, limit - count - 1))
        return response


# The NUL character written in JSON (\u0000), behind an even number of
# backslashes (so not the text "\\u0000"), and as it appears in an address.
_JSON_NUL = re.compile(rb"(?<!\\)(?:\\\\)*\\u0000", re.IGNORECASE)

# Something in the body that may be a surrogate written as an escape
# (\uD800 to \uDFFF), so the careful walk below runs only when it can matter.
_SURROGATE_HINT = re.compile(rb"\\u[dD][89a-fA-F]")
# One JSON escape: a backslash and the character after it, or \u and four hex
# digits. Matched left to right, "\\" is taken as one escape, so the walk keeps
# the backslash parity _JSON_NUL keeps with its look-behind.
_JSON_ESCAPE = re.compile(rb"\\(?:u[0-9a-fA-F]{4}|.)", re.DOTALL)
# A surrogate's own UTF-8 bytes (ED A0 to ED BF), which never appear in valid UTF-8.
# Python's JSON reader takes them all the same (it decodes with surrogatepass).
_RAW_SURROGATE = re.compile(rb"\xed[\xa0-\xbf]")


def _has_unpaired_surrogate(body: bytes) -> bool:
    """Return whether a JSON body contains half of a surrogate pair.

    A character past U+FFFF is written in JSON as two escapes, a high
    surrogate then a low one (an emoji is "\\ud83d\\ude00"). Either half alone
    decodes to a Python string that PostgreSQL cannot store (asyncpg refuses
    it with "surrogates not allowed", which would be a 500 on any route that
    takes text). A pair is left alone; a high one not followed at once by a
    low one, or a low one not just after a high one, is refused."""
    if _RAW_SURROGATE.search(body):
        return True
    if not _SURROGATE_HINT.search(body):
        return False
    pending_high_end = -1  # where an unanswered high surrogate escape ends
    for match in _JSON_ESCAPE.finditer(body):
        token = match.group()
        code = int(token[2:], 16) if len(token) == 6 and token[1:2] == b"u" else -1
        if 0xD800 <= code <= 0xDBFF:
            if pending_high_end != -1:
                return True
            pending_high_end = match.end()
        elif 0xDC00 <= code <= 0xDFFF:
            if pending_high_end != match.start():
                return True
            pending_high_end = -1
        elif pending_high_end != -1:
            return True
    return pending_high_end != -1


def _is_json_type(ctype: bytes) -> bool:
    """Return whether FastAPI reads a body with this Content-Type as JSON.

    That is application/json and any application/...+json (vnd.api+json,
    merge-patch+json). Checking only for "starts with application/json" would
    let a body sent as one of the others take a NUL or half a surrogate pair
    past the check and fail in the database. A body with no Content-Type is
    not read as JSON (FastAPI's strict_content_type, on by default)."""
    mime = ctype.split(b";", 1)[0].strip().lower()
    main, _, sub = mime.partition(b"/")
    return main == b"application" and (sub == b"json" or sub.endswith(b"+json"))


class RejectNulMiddleware:
    """Refuse text containing the NUL character, or half of a surrogate pair,
    with a 422 before any route runs.

    PostgreSQL cannot store either in text, and bcrypt refuses NUL in a
    password, so a name, a comment or a password containing one would fail
    deep inside a route with a 500, on every route that takes text, sign-in
    included. One check here covers them all. It applies to JSON bodies only
    (uploads are multipart and their names are made safe where they are
    stored), to the query string and to the path."""

    _WRITES = frozenset({b"POST", b"PUT", b"PATCH", b"DELETE"})
    _BODY = b'{"detail":"Text cannot contain the NUL character (U+0000). Remove it and try again."}'
    _SURROGATE_BODY = (
        b'{"detail":"Text contains an invalid character (an unpaired surrogate). '
        b'Remove it and try again."}'
    )

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def _refuse(self, send, body: bytes | None = None) -> None:
        body = self._BODY if body is None else body
        await send(
            {
                "type": "http.response.start",
                "status": 422,
                "headers": [
                    (b"content-type", b"application/json"),
                    (b"content-length", str(len(body)).encode()),
                ],
            }
        )
        await send({"type": "http.response.body", "body": body})

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        # The query string, and the path: a name in it (an organization's
        # slug, a stream file) reaches the database or the disk too.
        if (
            b"%00" in scope.get("query_string", b"")
            or b"%00" in (scope.get("raw_path") or b"")
            or "\x00" in scope.get("path", "")
        ):
            await self._refuse(send)
            return
        # Every Content-Type header the request has: dict() would keep the
        # last of two, while FastAPI reads the first, so "application/json"
        # then "text/plain" would take a NUL past this check.
        ctypes = [v for k, v in scope["headers"] if k == b"content-type"]
        if scope["method"].encode() not in self._WRITES or not any(
            _is_json_type(c) for c in ctypes
        ):
            await self.app(scope, receive, send)
            return
        # The streaming uploads (a video, a model file) have no size limit
        # here and read their own body without parsing it as JSON, so it is
        # never stored as text. Reading it here would keep up to gigabytes in
        # memory for anyone who labels such a body as JSON.
        if EarlyAuthMiddleware._route_limit(scope.get("path", "")) is None:
            await self.app(scope, receive, send)
            return
        # Read whole (EarlyAuthMiddleware, which runs before this, has already
        # refused a body too large for its route), then passed on unchanged.
        chunks: list[bytes] = []
        while True:
            message = await receive()
            if message["type"] != "http.request":
                await self.app(scope, receive, send)
                return
            chunks.append(message.get("body", b""))
            if not message.get("more_body", False):
                break
        body = b"".join(chunks)
        if b"\x00" in body or _JSON_NUL.search(body):
            await self._refuse(send)
            return
        if _has_unpaired_surrogate(body):
            await self._refuse(send, self._SURROGATE_BODY)
            return
        given = False

        async def replay():
            nonlocal given
            if not given:
                given = True
                return {"type": "http.request", "body": body, "more_body": False}
            return await receive()

        await self.app(scope, replay, send)


class ErrorHandlerMiddleware(BaseHTTPMiddleware):
    """Catch unhandled exceptions and return a clean JSON error.

    The body contains the request id so a user can quote a support-ready
    reference; the matching server log line has the same id and the traceback.
    """

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        try:
            return await call_next(request)
        except Exception:
            logger.exception("Unhandled error on %s %s", request.method, request.url.path)
            body = {"detail": "Internal server error", "request_id": request_id_ctx.get("")}
            return Response(
                content=json.dumps(body),
                status_code=500,
                media_type="application/json",
            )
