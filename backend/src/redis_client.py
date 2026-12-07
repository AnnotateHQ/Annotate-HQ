"""The Redis client of this process, shared by everything that uses Redis:
the sign-in revocation list, the re-entered password count, the AI session
owners, the rate limiter and the readiness probe."""

import asyncio

import redis.asyncio as aioredis
from redis.exceptions import RedisError

from src.config import settings

#: The errors a failed Redis command raises: RedisError for everything the
#: client reports (Redis down, stalled or refusing the command), and OSError
#: (the built-in ConnectionError and TimeoutError) for a socket error that
#: reaches the caller unwrapped.
REDIS_ERRORS = (RedisError, OSError)

_client: aioredis.Redis | None = None
_loop: asyncio.AbstractEventLoop | None = None
_queue_client: aioredis.Redis | None = None
_queue_loop: asyncio.AbstractEventLoop | None = None


def _running_loop() -> asyncio.AbstractEventLoop | None:
    try:
        return asyncio.get_running_loop()
    except RuntimeError:
        return None


# How long a new connection may take. A Redis busy for a moment (a burst of
# requests) makes a request slower instead of failing it; a Redis that is down
# fails each request after this long.
CONNECT_SECONDS = 3


def get_redis() -> aioredis.Redis:
    """Return the shared client. It connects on first use, and a Redis that
    accepts connections but stalls fails a command within two seconds, which
    callers treat as Redis being down.

    One client per event loop, since a client works only in the loop it was
    made in: a server process has one loop, the test suite one per test.
    """
    global _client, _loop
    loop = _running_loop()
    if _client is None or _loop is not loop:
        _client = aioredis.from_url(
            settings.redis_url,
            socket_connect_timeout=CONNECT_SECONDS,
            socket_timeout=2,
            decode_responses=True,
        )
        _loop = loop
    return _client


def get_queue_redis() -> aioredis.Redis:
    """Return the client of the job queue's Redis (the main one when there is
    no separate queue), for what the API and the workers both read: the
    workers cannot reach the main Redis."""
    global _queue_client, _queue_loop
    loop = _running_loop()
    if _queue_client is None or _queue_loop is not loop:
        _queue_client = aioredis.from_url(
            settings.broker_url or settings.redis_url,
            socket_connect_timeout=CONNECT_SECONDS,
            socket_timeout=2,
            decode_responses=True,
        )
        _queue_loop = loop
    return _queue_client


async def redis_ok() -> None:
    """Raise unless Redis answers a ping."""
    await get_redis().ping()


async def close_redis() -> None:
    """Close the shared clients (at shutdown). A client made in another event
    loop cannot be closed from this one, and is only dropped."""
    global _client, _loop, _queue_client, _queue_loop
    loop = _running_loop()
    if _client is not None and _loop is loop:
        await _client.aclose()
    if _queue_client is not None and _queue_loop is loop:
        await _queue_client.aclose()
    _client = _queue_client = None
    _loop = _queue_loop = None
