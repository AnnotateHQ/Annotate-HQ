"""Rolling back a deployment has to leave a database you can deploy onto again.

The scenario: a release goes out, something is wrong, you downgrade, you fix
it, you upgrade again. DROP TABLE leaves enum types behind, so the downgrades
must drop the types the migrations created; otherwise the upgrade fails with
'type "member_role" already exists', and the fixed release cannot be deployed
onto the database.

Slow by nature (it walks the whole chain three times), but this is the only test
that runs a downgrade at all, and a rollback path nobody runs is a rollback
path that does not work.
"""

import asyncio

import asyncpg
import pytest

from tests.database import asyncpg_dsn, drop_database, migrate, recreate_database, sibling_database

# A throwaway database of its own on the same server, named after the main
# test database (see tests/database.py).
ROLLBACK_DB, ROLLBACK_URL = sibling_database("rollback")


async def _inspect() -> tuple[list[str], list[str]]:
    """(tables, enum types) currently in the throwaway database."""
    conn = await asyncpg.connect(asyncpg_dsn(ROLLBACK_URL))
    try:
        tables = [
            r["tablename"]
            for r in await conn.fetch(
                "select tablename from pg_tables where schemaname='public' order by 1"
            )
        ]
        types = [
            r["typname"]
            for r in await conn.fetch("select typname from pg_type where typtype='e' order by 1")
        ]
        return tables, types
    finally:
        await conn.close()


@pytest.fixture(scope="module")
def rollback_db():
    asyncio.run(recreate_database(ROLLBACK_DB))
    yield
    asyncio.run(drop_database(ROLLBACK_DB))


def test_downgrade_to_base_leaves_nothing_behind(rollback_db):
    """A full rollback should empty the database, types included."""
    migrate(ROLLBACK_URL)
    tables_at_head, types_at_head = asyncio.run(_inspect())
    assert "annotations" in tables_at_head  # the chain really did build a schema
    assert types_at_head  # and really did create enum types

    migrate(ROLLBACK_URL, "base", down=True)
    tables, types = asyncio.run(_inspect())
    # alembic_version is alembic's own bookkeeping and is expected to remain.
    assert tables == ["alembic_version"], f"tables left after rollback: {tables}"
    assert types == [], f"enum types left after rollback: {types}"


def test_upgrade_downgrade_upgrade_round_trips(rollback_db):
    """Roll back, then deploy again."""
    migrate(ROLLBACK_URL)
    migrate(ROLLBACK_URL, "base", down=True)
    migrate(ROLLBACK_URL)  # raises DuplicateObjectError if a type survived
    tables, _ = asyncio.run(_inspect())
    assert "annotations" in tables
    assert "adjudications" in tables
