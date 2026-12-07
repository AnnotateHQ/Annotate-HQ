"""SQL statements in the log only when asked for (ANNOTATEHQ_SQL_ECHO).

The README install runs with debug on. If debug wrote every SQL statement
with its values, every new account's password hash would go to the log, and
each line would be written twice (SQLAlchemy's own handler and the app's), so
the log would keep only the last ten minutes. So the statements have a
setting of their own, off by default, and are written once.
"""

import os
import pathlib
import subprocess
import sys

_BACKEND_ROOT = pathlib.Path(__file__).resolve().parent.parent

_SCRIPT = """
import asyncio
import src.main  # sets up logging as the server does
from sqlalchemy import text
from src.db.engine import engine

async def go():
    async with engine.connect() as conn:
        await conn.execute(
            text("SELECT 'marker-7731' AS x WHERE :a = :a"), {"a": "secret-value-1234"}
        )
    await engine.dispose()

asyncio.run(go())
"""


def _log_of(test_db_url: str, **env: str) -> str:
    run_env = {k: v for k, v in os.environ.items() if not k.startswith("ANNOTATEHQ_SQL")}
    run_env |= {"ANNOTATEHQ_DEBUG": "true", "ANNOTATEHQ_DATABASE_URL": test_db_url, **env}
    out = subprocess.run(
        [sys.executable, "-c", _SCRIPT],
        env=run_env,
        capture_output=True,
        text=True,
        cwd=_BACKEND_ROOT,
        timeout=120,
    )
    assert out.returncode == 0, out.stderr
    return out.stdout + out.stderr


def test_debug_alone_writes_no_sql(test_db_url):
    log = _log_of(test_db_url)
    assert "marker-7731" not in log
    assert "secret-value-1234" not in log


def test_sql_echo_writes_each_statement_once_with_its_values(test_db_url):
    log = _log_of(test_db_url, ANNOTATEHQ_SQL_ECHO="true")
    assert len([line for line in log.splitlines() if "marker-7731" in line]) == 1, log
    assert "secret-value-1234" in log


def test_a_database_error_hides_the_values_unless_sql_echo_is_on():
    run_env = {k: v for k, v in os.environ.items() if not k.startswith("ANNOTATEHQ_SQL")}
    script = (
        "from src.db.engine import engine; "
        "print(bool(engine.echo), engine.sync_engine.hide_parameters)"
    )
    for extra, said in (({}, "False True"), ({"ANNOTATEHQ_SQL_ECHO": "true"}, "False False")):
        out = subprocess.run(
            [sys.executable, "-c", script],
            env=run_env | {"ANNOTATEHQ_DEBUG": "true", **extra},
            capture_output=True,
            text=True,
            cwd=_BACKEND_ROOT,
            timeout=60,
        )
        assert out.returncode == 0, out.stderr
        assert out.stdout.strip() == said
