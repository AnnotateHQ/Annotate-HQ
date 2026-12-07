from collections.abc import AsyncGenerator

from sqlalchemy.ext.asyncio import AsyncSession

from src.db.engine import async_session_factory


async def get_db() -> AsyncGenerator[AsyncSession, None]:
    """One session per request, committed when the route returns cleanly and
    rolled back when it raises.

    Every route declares it as ``Depends(get_db, scope="function")``. The scope
    is what makes the commit happen BEFORE the reply is sent. Without it
    FastAPI ends a dependency like this one after the reply has gone, so a
    client could act on a success the database had not stored yet (a second
    request on another worker could then fail, or read the old state), and a
    commit that failed afterwards would leave the client believing in a change
    that never happened. tests/test_saved_before_reply.py checks both the
    timing and that every declaration uses the scope.
    """
    async with async_session_factory() as session:
        try:
            yield session
            await session.commit()
        except Exception:
            await session.rollback()
            raise
