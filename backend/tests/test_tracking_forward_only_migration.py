"""The migration that ends the two phases of Track runs (forward, then
backward): a run whose phase is backward goes on forward, from where it got to."""

import asyncio
import os
import pathlib
import uuid

import asyncpg
import pytest
from alembic.config import Config

from alembic import command
from src.config import settings

_PREFIX, _ = settings.database_url.rsplit("/", 1)
_ADMIN_DSN = f"{_PREFIX}/postgres".replace("postgresql+asyncpg", "postgresql")
# A throwaway database of its own on the same server, named after the main test
# database (the naming rule is explained in tests/database.py).
MIGRATION_DB = os.environ.get("ANNOTATEHQ_TEST_DB_NAME", "annotatehq_test") + "_forward"
MIGRATION_URL = f"{_PREFIX}/{MIGRATION_DB}"
_DSN = MIGRATION_URL.replace("postgresql+asyncpg", "postgresql")
_BACKEND_ROOT = pathlib.Path(__file__).resolve().parent.parent
BEFORE = "f3b7d1a9c5e2"


def _upgrade(revision: str) -> None:
    cfg = Config(str(_BACKEND_ROOT / "alembic.ini"))
    cfg.set_main_option("script_location", str(_BACKEND_ROOT / "alembic"))
    original = settings.database_url
    settings.database_url = MIGRATION_URL  # env.py reads the URL from here
    try:
        command.upgrade(cfg, revision)
    finally:
        settings.database_url = original


async def _admin(sql: str) -> None:
    conn = await asyncpg.connect(_ADMIN_DSN)
    try:
        await conn.execute(sql)
    finally:
        await conn.close()


@pytest.fixture
def migration_db():
    asyncio.run(_admin(f'DROP DATABASE IF EXISTS "{MIGRATION_DB}" WITH (FORCE)'))
    asyncio.run(_admin(f'CREATE DATABASE "{MIGRATION_DB}"'))
    yield
    asyncio.run(_admin(f'DROP DATABASE IF EXISTS "{MIGRATION_DB}" WITH (FORCE)'))


async def _add_run(phase: str) -> uuid.UUID:
    """A run row alone: its sample is not there, so foreign keys are off for
    this connection."""
    run_id = uuid.uuid4()
    conn = await asyncpg.connect(_DSN)
    try:
        await conn.execute("SET session_replication_role = replica")
        await conn.execute(
            """
            INSERT INTO tracking_runs (
                id, sample_id, status, start_frame, end_frame, step, phase, frontier,
                checkpoint, chunk_frames, frames_total, frames_done, seconds_tracking
            ) VALUES ($1, $2, 'stopped', 0, 99, 1, $3, 40, $4::jsonb, 50, 100, 60, 1.0)
            """,
            run_id,
            uuid.uuid4(),
            phase,
            '{"live": {"a": {"frame": 41}}, "first": {}, "base": 99}',
        )
    finally:
        await conn.close()
    return run_id


async def _run(run_id: uuid.UUID) -> tuple[str, str, int]:
    conn = await asyncpg.connect(_DSN)
    try:
        row = await conn.fetchrow(
            "SELECT phase, checkpoint::text, frontier FROM tracking_runs WHERE id = $1", run_id
        )
    finally:
        await conn.close()
    assert row is not None
    return row["phase"], row["checkpoint"], row["frontier"]


def test_a_run_going_back_goes_on_forward_from_its_frontier(migration_db):
    _upgrade(BEFORE)
    back = asyncio.run(_add_run("backward"))
    tidying = asyncio.run(_add_run("tidying"))
    _upgrade("head")
    assert asyncio.run(_run(back)) == ("forward", "{}", 40)
    phase, checkpoint, _ = asyncio.run(_run(tidying))
    assert phase == "tidying"
    assert '"live"' in checkpoint
