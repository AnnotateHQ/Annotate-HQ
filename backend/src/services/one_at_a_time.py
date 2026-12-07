"""One long transfer at a time for the same thing.

An upload is received in full before it can be checked against the others
under way: two uploads to one dataset, or one person sending many model files
at once, would each be written to disk or passed to the AI service to the
end. A claim in Redis, taken before the transfer starts and kept while it
runs, refuses the second one at once.

Shared by every API process. A claim lasts _TTL_SECONDS unless renewed, so a
process that dies mid-transfer frees it within a minute. Without Redis nothing
is claimed: the checks made after the transfer still apply.
"""

import asyncio
import contextlib
import logging
import secrets
from collections.abc import AsyncIterator

import redis.asyncio as aioredis

from src.redis_client import REDIS_ERRORS, get_redis

logger = logging.getLogger(__name__)

_PREFIX = "annotatehq:one_at_a_time:"
_TTL_SECONDS = 60
_RENEW_SECONDS = 20

# Renew or delete the key only while it is still this transfer's own.
_RENEW = (
    "if redis.call('get', KEYS[1]) == ARGV[1] then "
    "return redis.call('expire', KEYS[1], ARGV[2]) else return 0 end"
)
_RELEASE = (
    "if redis.call('get', KEYS[1]) == ARGV[1] then "
    "return redis.call('del', KEYS[1]) else return 0 end"
)


class Busy(Exception):
    """Another transfer has the claim."""


async def _renew(r: aioredis.Redis, key: str, token: str) -> None:
    while True:
        await asyncio.sleep(_RENEW_SECONDS)
        try:
            await r.eval(_RENEW, 1, key, token, str(_TTL_SECONDS))
        except REDIS_ERRORS:
            logger.warning("Could not renew the claim %s", key)


@contextlib.asynccontextmanager
async def claim(name: str) -> AsyncIterator[None]:
    """Hold the claim ``name`` for the duration of the block; raise Busy at
    once when another transfer holds it."""
    r = get_redis()
    key = _PREFIX + name
    token = secrets.token_hex(16)
    try:
        taken = bool(await r.set(key, token, ex=_TTL_SECONDS, nx=True))
        stored = True
    except REDIS_ERRORS:
        logger.warning("Redis failed: %s is not claimed", key)
        taken, stored = True, False
    if not taken:
        raise Busy()
    renew = asyncio.create_task(_renew(r, key, token)) if stored else None
    try:
        yield
    finally:
        if renew is not None:
            renew.cancel()
            try:
                await r.eval(_RELEASE, 1, key, token)
            except REDIS_ERRORS:
                logger.warning("Could not release the claim %s", key)
