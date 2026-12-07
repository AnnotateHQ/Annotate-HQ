"""The test database, and the app pointed at it.

conftest.py imports this module before any other module of the app, so no
test can reach the database configured in the settings: the app's engine is
built from the database URL when src.db.engine is first imported, and here
that URL is the test database's. Subprocesses inherit it through the
environment.
"""

import importlib
import os
import pathlib

import asyncpg
from alembic.config import Config
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from alembic import command
from src.config import settings

BACKEND_ROOT = pathlib.Path(__file__).resolve().parent.parent

# The tests use databases of their own on the database server configured in
# the settings. The session fixture drops and recreates this one, so two runs
# at the same time on one server must use different names: set
# ANNOTATEHQ_TEST_DB_NAME for each (the migration tests derive their
# throwaway databases from it too).
_SERVER = settings.database_url.rsplit("/", 1)[0]
TEST_DB_NAME = os.environ.get("ANNOTATEHQ_TEST_DB_NAME", "annotatehq_test")
TEST_SA_URL = f"{_SERVER}/{TEST_DB_NAME}"
# The maintenance database, for CREATE and DROP DATABASE, as an asyncpg DSN.
_ADMIN_DSN = f"{_SERVER}/postgres".replace("postgresql+asyncpg", "postgresql")

os.environ["ANNOTATEHQ_DATABASE_URL"] = TEST_SA_URL
settings.database_url = TEST_SA_URL

# The app's engine and session factory are replaced by ones without a pool
# before any other module binds them: each test runs in an event loop of its
# own, and a pooled connection cannot move from one loop to the next. Importing
# src.db loads the two modules that bind them already (engine and session);
# the package re-exports them too, and its "engine" hides the submodule of
# that name, hence importlib.
engine = create_async_engine(TEST_SA_URL, poolclass=NullPool)
async_session_factory = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)
for _name in ("src.db", "src.db.engine"):
    _module = importlib.import_module(_name)
    _module.engine = engine
    _module.async_session_factory = async_session_factory
importlib.import_module("src.db.session").async_session_factory = async_session_factory


def sibling_database(suffix: str) -> tuple[str, str]:
    """The name and URL of a throwaway database beside the test database."""
    name = f"{TEST_DB_NAME}_{suffix}"
    return name, f"{_SERVER}/{name}"


def asyncpg_dsn(url: str) -> str:
    """A SQLAlchemy URL in the form asyncpg.connect takes."""
    return url.replace("postgresql+asyncpg", "postgresql")


async def admin_execute(sql: str) -> None:
    """Run one statement on the maintenance database (CREATE, DROP DATABASE)."""
    conn = await asyncpg.connect(_ADMIN_DSN)
    try:
        await conn.execute(sql)
    finally:
        await conn.close()


async def recreate_database(name: str) -> None:
    await admin_execute(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')
    await admin_execute(f'CREATE DATABASE "{name}"')


async def drop_database(name: str) -> None:
    await admin_execute(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')


def migrate(url: str, revision: str = "head", *, down: bool = False) -> None:
    """Run the real migration chain on the database at `url`, up (or down)
    to `revision`.

    Call it from sync code: alembic's env.py drives the async engine with
    asyncio.run, which refuses to start inside a running loop. env.py reads
    the URL from the settings, so the settings point at `url` while it runs.
    """
    cfg = Config(str(BACKEND_ROOT / "alembic.ini"))
    # Absolute, so the migrations are found whatever the working directory is.
    cfg.set_main_option("script_location", str(BACKEND_ROOT / "alembic"))
    original = settings.database_url
    settings.database_url = url
    try:
        if down:
            command.downgrade(cfg, revision)
        else:
            command.upgrade(cfg, revision)
    finally:
        settings.database_url = original
