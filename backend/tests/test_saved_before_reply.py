"""A write is saved before the client is told it succeeded.

FastAPI ends a dependency with ``yield`` once the reply is on its way, unless
the dependency is declared with ``scope="function"``, so every route's
database session is declared that way. Otherwise the commit could come after
the response: a client that acted on a success at once could be served by
another worker before the commit had landed (create an organization, then a
workspace in it, and the second request answers "not a member"), and a commit
that failed after the reply would leave the client believing in a change that
never happened.

These tests watch the reply go out and look, from a separate database
connection, at whether the row is already there.
"""

import asyncio

from httpx import ASGITransport, AsyncClient
from sqlalchemy import text
from sqlalchemy.ext.asyncio import async_sessionmaker

from src.db.session import get_db
from src.main import app


def _spying_app(on_reply_start):
    """The real app, with a hook at the moment its reply starts."""

    async def wrapped(scope, receive, send):
        async def spy(message):
            if message["type"] == "http.response.start":
                await on_reply_start(scope)
            await send(message)

        await app(scope, receive, spy)

    return wrapped


async def test_a_new_organization_is_saved_before_the_reply_starts(client, make_user, db_session):
    """The commit is delayed by half a second, as on a busy database. If the
    commit came after the reply, the reply would always win that race here; in
    production it would win whenever the database was a little slow."""
    user = await make_user("Fast Client")
    factory = async_sessionmaker(db_session.bind, expire_on_commit=False)

    async def slow_commit_db():
        async with factory() as session:
            try:
                yield session
                await asyncio.sleep(0.5)
                await session.commit()
            except Exception:
                await session.rollback()
                raise

    app.dependency_overrides[get_db] = slow_commit_db
    slug = f"saved-first-{user.id[:8]}"
    seen: dict[str, int] = {}

    async def look(scope):
        if scope["method"] == "POST" and scope["path"] == "/api/organizations":
            row = await db_session.execute(
                text("SELECT count(*) FROM organizations WHERE slug = :s"), {"s": slug}
            )
            seen["rows"] = row.scalar_one()
            await db_session.rollback()

    async with AsyncClient(
        transport=ASGITransport(app=_spying_app(look)), base_url="http://test"
    ) as ac:
        r = await ac.post(
            "/api/organizations",
            json={"name": "Saved First", "slug": slug},
            headers={"Authorization": f"Bearer {user.token}"},
        )
    assert r.status_code == 201, r.text
    assert seen == {"rows": 1}, "the client was told 201 before the organization was saved"


async def test_every_route_opens_its_session_the_same_way():
    """One session per request depends on every declaration agreeing: FastAPI
    keys its per-request cache on the scope too, so a single route declared
    differently would get a second session, and its own commit timing."""
    import pathlib

    src = pathlib.Path(__file__).resolve().parents[1] / "src"
    stragglers = [
        f"{p.relative_to(src)}:{n}"
        for p in src.rglob("*.py")
        for n, line in enumerate(p.read_text(encoding="utf-8").splitlines(), 1)
        if "Depends(get_db)" in line
    ]
    assert stragglers == [], f'declare Depends(get_db, scope="function"): {stragglers}'


async def test_signing_a_request_in_does_not_keep_a_database_connection(make_user, db_session):
    """Reading the signed-in user must not leave a transaction open: it would
    keep its pooled connection for the whole request, through waits of up to
    ten minutes on the AI service, and a few of those could leave nobody else
    a connection."""
    from fastapi.security import HTTPAuthorizationCredentials

    from src.dependencies import get_current_user

    user = await make_user("Pooled")
    factory = async_sessionmaker(db_session.bind, expire_on_commit=False)
    async with factory() as session:
        creds = HTTPAuthorizationCredentials(scheme="Bearer", credentials=user.token)
        signed_in = await get_current_user(creds, session)
        assert str(signed_in.id) == user.id
        assert not session.in_transaction()


async def test_a_sample_busy_with_another_change_answers_503(project, make_label, db_session):
    """A save waits at most five seconds for the sample's lock, then answers
    503 ("busy, try again") rather than 500, which would suggest something broke."""
    import uuid as _uuid

    owner, sid = project["owner"], project["sample"]["id"]
    label = await make_label(owner, project["ws"]["id"])
    key = _uuid.UUID(sid).int
    hi = ((key >> 64) & 0x7FFFFFFFFFFFFFFF) % 2147483647
    lo = (key & 0x7FFFFFFFFFFFFFFF) % 2147483647
    await db_session.execute(text("SELECT pg_advisory_xact_lock(:hi, :lo)"), {"hi": hi, "lo": lo})
    try:
        r = await owner.put(
            f"/api/annotations/save/{sid}",
            {
                "annotations": [
                    {
                        "sample_id": sid,
                        "label_id": label["id"],
                        "frame_number": 0,
                        "annotation_type": "tag",
                        "geometry": {"points": []},
                    }
                ]
            },
        )
        assert r.status_code == 503, r.text
        assert r.headers.get("retry-after")
    finally:
        await db_session.rollback()
