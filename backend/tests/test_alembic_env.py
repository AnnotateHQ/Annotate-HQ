"""alembic/env.py reads the database URL from the settings."""

import io
import pathlib

from alembic.config import Config

from alembic import command
from src.config import settings

_BACKEND_ROOT = pathlib.Path(__file__).resolve().parent.parent


def test_database_url_with_a_percent_sign(monkeypatch):
    """A password URL-encoded with "%" reaches the engine unchanged. Offline
    mode writes the SQL instead of connecting, so no database is needed."""
    url = "postgresql+asyncpg://user:p%40ss%25word@localhost:5432/annotatehq"
    monkeypatch.setattr(settings, "database_url", url)
    out = io.StringIO()
    cfg = Config(str(_BACKEND_ROOT / "alembic.ini"), output_buffer=out)
    cfg.set_main_option("script_location", str(_BACKEND_ROOT / "alembic"))

    command.upgrade(cfg, "510fb0532a65", sql=True)

    assert "CREATE TABLE users" in out.getvalue()
    assert cfg.get_main_option("sqlalchemy.url") == url
