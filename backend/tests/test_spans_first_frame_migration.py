"""The migration that puts each event or text with a span back on the span's
first frame, where a start moved in the editor had left it on its old frame."""

import asyncio
import json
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
MIGRATION_DB = os.environ.get("ANNOTATEHQ_TEST_DB_NAME", "annotatehq_test") + "_spans"
MIGRATION_URL = f"{_PREFIX}/{MIGRATION_DB}"
_DSN = MIGRATION_URL.replace("postgresql+asyncpg", "postgresql")
_BACKEND_ROOT = pathlib.Path(__file__).resolve().parent.parent
BEFORE = "c4e8a2f6b1d3"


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


async def _add(frame: int, geometry: dict, kind: str = "tag") -> uuid.UUID:
    """An annotation row alone: its sample and label are not there, so foreign
    keys are off for this connection."""
    row_id = uuid.uuid4()
    conn = await asyncpg.connect(_DSN)
    try:
        await conn.execute("SET session_replication_role = replica")
        await conn.execute(
            """
            INSERT INTO annotations (id, sample_id, label_id, frame_number, annotation_type,
                                     geometry, source)
            VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'manual')
            """,
            row_id,
            uuid.uuid4(),
            uuid.uuid4(),
            frame,
            kind,
            json.dumps(geometry),
        )
    finally:
        await conn.close()
    return row_id


async def _frame(row_id: uuid.UUID) -> int:
    conn = await asyncpg.connect(_DSN)
    try:
        frame = await conn.fetchval("SELECT frame_number FROM annotations WHERE id = $1", row_id)
    finally:
        await conn.close()
    assert frame is not None
    return int(frame)


def test_rows_with_a_span_move_to_its_first_frame_and_others_stay(migration_db):
    _upgrade(BEFORE)
    moved = asyncio.run(_add(44250, {"points": [], "frame_start": 43625, "frame_end": 49875}))
    text = asyncio.run(
        _add(100, {"points": [], "frame_start": 120, "frame_end": 140, "text": "a note"}, "text")
    )
    backwards = asyncio.run(_add(90, {"points": [], "frame_start": 90, "frame_end": 50}))
    right = asyncio.run(_add(300, {"points": [], "frame_start": 300, "frame_end": 400}))
    one_frame = asyncio.run(_add(42, {"points": []}))
    shape = asyncio.run(_add(7, {"points": [[1, 2], [3, 4], [5, 6]]}, "polygon"))
    _upgrade("head")
    assert asyncio.run(_frame(moved)) == 43625
    assert asyncio.run(_frame(text)) == 120
    assert asyncio.run(_frame(backwards)) == 50
    assert asyncio.run(_frame(right)) == 300
    assert asyncio.run(_frame(one_frame)) == 42
    assert asyncio.run(_frame(shape)) == 7
