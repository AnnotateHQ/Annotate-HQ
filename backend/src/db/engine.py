from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from src.config import settings

engine = create_async_engine(
    settings.database_url,
    # echo=True is not used: it adds a log handler of its own, so each statement
    # would be written twice, once by it and once by the app's handler.
    # ANNOTATEHQ_SQL_ECHO raises the level of SQLAlchemy's logger instead
    # (logging_config.configure_logging).
    pool_size=settings.db_pool_size,
    max_overflow=settings.db_max_overflow,
    pool_pre_ping=True,
    pool_recycle=1800,  # recycle connections after 30 min to prevent stale TCP
    pool_timeout=30,  # raise after 30 s if no connection is available
    pool_use_lifo=True,  # reuse recently-returned connections (better for CPU cache)
    # A database error names the statement but not the values it was given:
    # those can be an email, a password hash or someone's annotation, and the
    # error goes to the log. They are shown only when SQL echo is on.
    hide_parameters=not settings.sql_echo,
)

async_session_factory = async_sessionmaker(
    engine,
    class_=AsyncSession,
    expire_on_commit=False,
)
