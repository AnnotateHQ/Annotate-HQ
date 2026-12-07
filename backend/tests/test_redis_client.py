"""The process's one Redis client (src/redis_client.py) and the readiness
probe that uses it."""

import asyncio

from src import redis_client
from src.main import _readiness
from src.services import reauth, sam2_gateway, token_revocation


def test_one_client_per_event_loop():
    async def _clients():
        return redis_client.get_redis(), redis_client.get_redis()

    first, again = asyncio.run(_clients())
    assert first is again
    other, _ = asyncio.run(_clients())
    assert other is not first


async def test_every_user_of_redis_shares_it():
    shared = redis_client.get_redis()
    assert token_revocation._get_redis() is shared
    assert reauth._redis() is shared
    assert await sam2_gateway.get_session_redis() is shared


async def test_the_readiness_probe_names_what_is_down(monkeypatch):
    async def _down():
        raise ConnectionError("Connection refused")

    monkeypatch.setattr("src.main.redis_ok", _down)
    checks = await _readiness()
    assert checks["redis"] == "error: Connection refused"


async def test_closing_drops_the_client():
    first = redis_client.get_redis()
    await redis_client.close_redis()
    assert redis_client.get_redis() is not first


async def test_closing_drops_the_job_queue_client_too():
    first = redis_client.get_queue_redis()
    await redis_client.close_redis()
    assert redis_client.get_queue_redis() is not first


def test_a_client_made_in_an_earlier_event_loop_is_dropped_not_closed():
    async def _make():
        redis_client.get_redis()
        redis_client.get_queue_redis()

    async def _close():
        await redis_client.close_redis()

    asyncio.run(_make())
    asyncio.run(_close())
    assert redis_client._client is None
    assert redis_client._queue_client is None
