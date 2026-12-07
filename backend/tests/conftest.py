"""Test harness.

Runs the real FastAPI app in-process (ASGITransport) against a dedicated test
Postgres database, created once per session and truncated between tests for
isolation. tests/database.py points the whole app at that database before any
of it is imported, so routes, workers and background tasks that open their
own sessions reach it too; everything (routing, auth, services) runs for
real.

Requires a reachable Postgres server: the one configured in the settings,
normally the Docker stack's (Documentation/10-running-the-tests.md has the
command). The test database is created and dropped automatically.
"""

# Imported before any other module of the app, because it points the app at
# the test database.
from tests.database import (
    TEST_DB_NAME,
    TEST_SA_URL,
    async_session_factory,
    drop_database,
    engine,
    migrate,
    recreate_database,
)

# isort: split

import asyncio
import os
import shutil
import tempfile

import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient
from sqlalchemy import text

from src.config import settings
from src.main import app
from src.models import Base
from tests.helpers import PASSWORD, Actor, create_project

# Tests create many users quickly, and the per-IP auth rate limiter would
# otherwise answer 429 to the suite. The limiter has tests of its own.
settings.rate_limit_enabled = False

# Media goes to a throwaway directory, never the configured one. In development
# settings.upload_dir resolves to backend/uploads, which is where the running
# app keeps real videos: a test that uploads would otherwise drop files among
# them, and anything that cleans up by dataset-id prefix would be operating in
# the same directory as production data. Paths are read from settings at call
# time, so redirecting here is enough to cover every writer.
_MEDIA_ROOT = tempfile.mkdtemp(prefix="annotatehq-test-media-")
settings.upload_dir = os.path.join(_MEDIA_ROOT, "uploads")
settings.hls_dir = os.path.join(_MEDIA_ROOT, "hls")
os.makedirs(settings.upload_dir, exist_ok=True)
os.makedirs(settings.hls_dir, exist_ok=True)

_ALL_TABLES = ", ".join(f'"{t.name}"' for t in Base.metadata.sorted_tables)


@pytest.fixture(scope="session")
def _database():
    """Create the test DB + schema once for the whole session (sync wrapper so
    its short-lived event loop never collides with per-test loops).

    The schema comes from the real migrations, not Base.metadata, so the suite
    exercises the schema that gets deployed (alembic check in CI compares the
    two).

    Requested by the fixtures that need a schema rather than applied to
    everything: a third of this suite is pure functions (the ladder maths, the
    blind-visibility rule, magic-byte validation, the COCO converter), which
    then run anywhere, instantly, without Postgres."""
    asyncio.run(recreate_database(TEST_DB_NAME))
    migrate(TEST_SA_URL)
    yield
    asyncio.run(drop_database(TEST_DB_NAME))
    shutil.rmtree(_MEDIA_ROOT, ignore_errors=True)


@pytest.fixture
def set_dataset_row(_database):
    """Directly update a dataset row, for states unreachable through the API
    (processing/error mid-pipeline)."""

    async def _set(ds_id: str, **cols):
        sets = ", ".join(f"{k} = :{k}" for k in cols)
        async with engine.begin() as conn:
            await conn.execute(
                text(f"UPDATE datasets SET {sets} WHERE id = :_id"),
                {**cols, "_id": ds_id},
            )

    return _set


@pytest_asyncio.fixture
async def client(_database):
    """An HTTP client bound to the app. Truncates every table after the test
    so each test starts clean, and drops any dependency override a test set."""
    try:
        transport = ASGITransport(app=app)
        async with AsyncClient(transport=transport, base_url="http://test") as ac:
            yield ac
    finally:
        app.dependency_overrides.clear()
        async with engine.begin() as conn:
            await conn.execute(text(f"TRUNCATE {_ALL_TABLES} RESTART IDENTITY CASCADE"))


@pytest.fixture(autouse=True)
def _nobody_uses_ai(monkeypatch):
    """Each test starts with nobody using AI from the editor: tests share one
    Redis, and an AI Segment call noted by one test would otherwise make the
    tracking runs of the next one wait (services/ai_use.py)."""
    from src.services import ai_use

    monkeypatch.setattr(ai_use, "_KEY", f"annotatehq:test:ai:people:{os.urandom(8).hex()}")


@pytest.fixture(autouse=True)
def _fresh_redis_clients():
    """Drop the model-store scan task between tests: it is bound to the event
    loop it was started in, and every test runs in a new loop. (The Redis
    client makes one per loop by itself: src/redis_client.py.)"""
    from src.services import sam2_gateway

    sam2_gateway._scan_task = None
    yield
    sam2_gateway._scan_task = None


@pytest_asyncio.fixture
async def db_session(_database):
    """A read session on the test database, for facts the API does not expose.

    Separate from the session the app runs on, so it sees committed state only.
    Use it to assert on rows the product writes but never serves: an endpoint
    that exists solely to let a test look at something is API surface nobody
    maintains.
    """
    async with async_session_factory() as session:
        yield session


@pytest_asyncio.fixture
async def make_user(client):
    """Factory: register + login a fresh user, returning an Actor."""
    counter = {"n": 0}

    async def _make(full_name: str = "User") -> Actor:
        counter["n"] += 1
        email = f"u{counter['n']}_{id(counter)}@example.com"
        r = await client.post(
            "/api/auth/register",
            json={"email": email, "password": PASSWORD, "full_name": full_name},
        )
        assert r.status_code == 201, r.text
        uid = r.json()["id"]
        r = await client.post("/api/auth/login", json={"email": email, "password": PASSWORD})
        assert r.status_code == 200, r.text
        return Actor(client, uid, email, r.json()["access_token"])

    return _make


@pytest_asyncio.fixture
async def superuser(client):
    """A superuser created directly in the DB (registration only makes regular users)."""
    from src.models.user import User
    from src.services.auth_service import hash_password

    email = f"super_{id(client)}@example.com"
    async with async_session_factory() as s:
        u = User(
            email=email,
            full_name="Super",
            hashed_password=hash_password(PASSWORD),
            is_active=True,
            is_superuser=True,
        )
        s.add(u)
        await s.commit()
        uid = str(u.id)
    r = await client.post("/api/auth/login", json={"email": email, "password": PASSWORD})
    assert r.status_code == 200, r.text
    return Actor(client, uid, email, r.json()["access_token"])


@pytest_asyncio.fixture
async def project(make_user):
    """Owner with org → workspace → dataset → sample. Returns a dict of ids/actors."""
    return await create_project(make_user)


@pytest_asyncio.fixture
async def ct_project(make_user):
    """The same in a CT scans workspace."""
    return await create_project(make_user, "ct")


@pytest.fixture
def password() -> str:
    return PASSWORD


@pytest.fixture
def test_db_url(_database) -> str:  # noqa: PT019 fixtures cannot use usefixtures
    """SQLAlchemy URL of the per-session test database, for code under test
    that opens its own engine (e.g. the Celery failure marker).

    Requests the database so the URL it hands out points at something that
    exists, rather than relying on every caller also asking for a fixture that
    happens to create it."""
    return TEST_SA_URL


@pytest.fixture
def add_member():
    async def _add(owner: Actor, org_slug: str, actor: Actor, role: str = "annotator"):
        # Giving someone a managing role asks for the owner's password.
        r = await owner.post(
            f"/api/organizations/{org_slug}/members",
            {"email": actor.email, "role": role, "password": PASSWORD},
        )
        assert r.status_code == 201, r.text

    return _add


@pytest.fixture
def make_label():
    async def _make(owner: Actor, workspace_id: str, name: str = "obj", color: str = "#ff0000"):
        r = await owner.post(
            "/api/labels", {"workspace_id": workspace_id, "name": name, "color": color}
        )
        assert r.status_code == 201, r.text
        return r.json()

    return _make
