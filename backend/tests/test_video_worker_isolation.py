"""The video worker is kept apart from the API: its database account, its own
signing secret, and what happens to uploads when the job queue is down."""

import os
import uuid

import pytest
from sqlalchemy import select, text

from src.config import settings
from src.models.dataset import Dataset
from src.routes import media as media_route
from src.services import video_pipeline
from tests.helpers import MP4_HEADER


def _queue_down(monkeypatch):
    """The job queue does not answer: every publish raises."""
    from src.workers import video_tasks

    def refuse(*_a, **_k):
        raise ConnectionError("broker unreachable")

    monkeypatch.setattr(video_tasks.process_video_task, "apply_async", refuse)


async def test_the_video_worker_starts_without_the_signing_secret():
    """The worker opens uploaded files with ffmpeg; it is not given the key
    that signs every sign-in, and makes up one of its own."""
    import subprocess
    import sys

    env = {k: v for k, v in os.environ.items() if not k.startswith("ANNOTATEHQ_")} | {
        "ANNOTATEHQ_DEBUG": "false",
        "ANNOTATEHQ_VIDEO_WORKER": "true",
        "ANNOTATEHQ_DATABASE_URL": "postgresql+asyncpg://app:secret-pw@db:5432/annotatehq",
        # As compose gives them: the queue's worker account for both.
        "ANNOTATEHQ_REDIS_URL": "redis://worker:secret-pw@broker:6379/0",
        "ANNOTATEHQ_BROKER_URL": "redis://worker:secret-pw@broker:6379/0",
    }
    out = subprocess.run(
        [sys.executable, "-c", "from src.config import settings; print(settings.jwt_secret_key)"],
        env=env,
        capture_output=True,
        text=True,
        cwd=os.path.dirname(os.path.dirname(__file__)),
    )
    assert out.returncode == 0, out.stderr
    key = out.stdout.strip()
    assert len(key) >= 64
    assert key != "CHANGE-ME-IN-PRODUCTION"
    # Without the flag, the same environment is refused.
    env.pop("ANNOTATEHQ_VIDEO_WORKER")
    out = subprocess.run(
        [sys.executable, "-c", "import src.config"],
        env=env,
        capture_output=True,
        text=True,
        cwd=os.path.dirname(os.path.dirname(__file__)),
    )
    assert out.returncode != 0
    assert "JWT_SECRET_KEY" in out.stderr


@pytest.mark.usefixtures("_database")
async def test_the_worker_account_gets_exactly_its_rights(monkeypatch, project, set_dataset_row):
    """grant_worker_role gives the worker's account its columns and nothing
    else, and the worker's own check (cli worker-check) reads them back: a
    missing right is named, and the user accounts stay out of reach."""
    from sqlalchemy.engine import make_url
    from sqlalchemy.ext.asyncio import create_async_engine
    from sqlalchemy.pool import NullPool

    from src.db import worker_role
    from tests.database import TEST_SA_URL

    role = f"annotatehq_worker_t{uuid.uuid4().hex[:8]}"
    password = uuid.uuid4().hex
    monkeypatch.setattr(worker_role, "WORKER_ROLE", role)
    admin = create_async_engine(TEST_SA_URL, poolclass=NullPool)
    url = make_url(TEST_SA_URL).set(username=role, password=password)
    worker = create_async_engine(url, poolclass=NullPool)
    async with admin.begin() as conn:
        await conn.execute(text(f"CREATE ROLE {role} LOGIN PASSWORD '{password}'"))
    try:
        assert await worker_role.grant_worker_role(admin)
        user, missing, overreach = await worker_role.inspect_worker_account(worker)
        assert (user, missing, overreach) == (role, [], [])

        # Rows: only a dataset being uploaded or processed can be written.
        ds = project["ds"]["id"]
        write = text("UPDATE datasets SET fps = 1 WHERE id = :id")
        await set_dataset_row(ds, video_status="ready")
        async with worker.begin() as conn:
            assert (await conn.execute(write, {"id": ds})).rowcount == 0
        await set_dataset_row(ds, video_status="processing")
        async with worker.begin() as conn:
            assert (await conn.execute(write, {"id": ds})).rowcount == 1
        async with worker.connect() as conn:
            seen = await conn.execute(text("SELECT count(*) FROM datasets"))
            assert seen.scalar_one() >= 1, "the worker must still read every dataset"

        # Samples: only those of a dataset being processed are seen or moved,
        # and only their frames (routes/media.py _fit_samples_to_video).
        from sqlalchemy.exc import DBAPIError

        smp = project["sample"]["id"]
        move = text("UPDATE samples SET end_frame = 1 WHERE id = :id")
        seen_sample = text("SELECT count(*) FROM samples WHERE id = :id")
        await set_dataset_row(ds, video_status="ready")
        async with worker.begin() as conn:
            assert (await conn.execute(move, {"id": smp})).rowcount == 0
            assert (await conn.execute(seen_sample, {"id": smp})).scalar_one() == 0
        await set_dataset_row(ds, video_status="processing")
        async with worker.begin() as conn:
            assert (await conn.execute(seen_sample, {"id": smp})).scalar_one() == 1
            assert (await conn.execute(move, {"id": smp})).rowcount == 1
        with pytest.raises(DBAPIError):
            async with worker.begin() as conn:
                await conn.execute(
                    text("UPDATE samples SET name = 'x' WHERE id = :id"), {"id": smp}
                )

        # A column of another table, and more than its columns on datasets.
        async with admin.begin() as conn:
            await conn.execute(text(f"GRANT SELECT (email) ON users TO {role}"))
        _, _, overreach = await worker_role.inspect_worker_account(worker)
        assert overreach == ["rights on users"]
        async with admin.begin() as conn:
            await conn.execute(text(f"REVOKE SELECT (email) ON users FROM {role}"))
            await conn.execute(text(f"GRANT DELETE ON datasets TO {role}"))
        _, _, overreach = await worker_role.inspect_worker_account(worker)
        assert overreach == ["rights on datasets"]
        async with admin.begin() as conn:
            await conn.execute(text(f"REVOKE DELETE ON datasets FROM {role}"))

        async with admin.begin() as conn:
            await conn.execute(text(f"REVOKE UPDATE (hls_path) ON datasets FROM {role}"))
        _, missing, _ = await worker_role.inspect_worker_account(worker)
        assert missing == ["UPDATE of datasets.hls_path"]

        # A right on another table is seen, and so is a membership.
        async with admin.begin() as conn:
            await conn.execute(text(f"GRANT INSERT ON annotations TO {role}"))
        _, _, overreach = await worker_role.inspect_worker_account(worker)
        assert overreach == ["rights on annotations"]
        async with admin.begin() as conn:
            await conn.execute(text(f"REVOKE INSERT ON annotations FROM {role}"))
            await conn.execute(text(f"GRANT pg_read_all_data TO {role}"))
        _, _, overreach = await worker_role.inspect_worker_account(worker)
        assert "member of another account" in overreach
        assert any(reason.startswith("rights on ") for reason in overreach)

        # The app's own account (here the test database's superuser).
        _, _, overreach = await worker_role.inspect_worker_account(admin)
        assert "superuser" in overreach
    finally:
        await worker.dispose()
        async with admin.begin() as conn:
            await conn.execute(text(f"DROP OWNED BY {role}"))
            await conn.execute(text(f"DROP ROLE {role}"))
        await admin.dispose()


@pytest.mark.parametrize(
    ("missing", "overreach", "debug", "exits"),
    [
        ([], [], False, False),
        (["UPDATE of datasets.hls_path"], [], True, True),
        ([], ["rights on users"], False, True),  # production: refused
        ([], ["rights on users"], True, False),  # development: only a warning
    ],
)
def test_the_worker_check_stops_an_unfit_worker(monkeypatch, missing, overreach, debug, exits):
    from src import cli
    from src.db import worker_role

    async def fake_inspect(_engine):
        return "annotatehq_worker", missing, overreach

    class _Engine:
        async def dispose(self):
            pass

    monkeypatch.setattr(worker_role, "inspect_worker_account", fake_inspect)
    monkeypatch.setattr(cli, "engine", _Engine())
    monkeypatch.setattr(settings, "debug", debug)
    if exits:
        with pytest.raises(SystemExit) as stopped:
            cli._worker_check()
        assert stopped.value.code == 1
    else:
        cli._worker_check()


async def test_on_a_server_an_upload_is_not_processed_inside_the_api(
    project, monkeypatch, db_session, tmp_path
):
    """With the queue down, processing in the API would make ffmpeg open the
    file in the process that has the sign-in key. On a server that does not
    happen: the upload is kept, the dataset shows why, and the caller is told."""
    owner, ds = project["owner"], project["ds"]["id"]
    monkeypatch.setattr(settings, "inprocess_fallback", False)
    _queue_down(monkeypatch)
    ran: list = []
    monkeypatch.setattr(media_route, "_run_processing", lambda *a, **k: ran.append(a))
    r = await owner.post(
        f"/api/media/{ds}/upload", files={"file": ("clip.mp4", MP4_HEADER, "video/mp4")}, data={}
    )
    assert r.status_code == 503, r.text
    assert "Reprocess" in r.text
    assert ran == []
    row = (
        await db_session.execute(select(Dataset).where(Dataset.id == uuid.UUID(ds)))
    ).scalar_one()
    await db_session.refresh(row)
    assert row.video_status.value == "error"
    assert "queue" in (row.video_error or "")
    assert any(n.startswith(f"{ds}_") for n in os.listdir(settings.upload_dir)), "file kept"


async def test_on_a_server_a_reprocess_that_cannot_be_queued_keeps_the_video_playing(
    project, monkeypatch, db_session, tmp_path, set_dataset_row
):
    owner, ds = project["owner"], project["ds"]["id"]
    monkeypatch.setattr(settings, "inprocess_fallback", False)
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path))
    for rung in ("360p", "720p"):
        (tmp_path / ds / rung).mkdir(parents=True)
        (tmp_path / ds / rung / "playlist.m3u8").write_text("#EXTM3U\n#EXT-X-ENDLIST\n")
        (tmp_path / ds / rung / "seg_0000.ts").write_bytes(b"\x47" * 188)
    (tmp_path / ds / "master.m3u8").write_text("#EXTM3U\n")
    os.makedirs(settings.upload_dir, exist_ok=True)
    with open(os.path.join(settings.upload_dir, f"{ds}_abcd1234_clip.mp4"), "wb") as f:
        f.write(MP4_HEADER)
    await set_dataset_row(ds, video_status="ready", hls_path=str(tmp_path / ds))
    _queue_down(monkeypatch)
    r = await owner.post(f"/api/media/{ds}/reprocess", {"stream_quality": "720p"})
    assert r.status_code == 503, r.text
    # The message goes to the person who asked, about the change they asked
    # for: the video keeps playing and the change can be tried again. It is not
    # the upload's "Use Reprocess", nor a stored warning that would read
    # "processed with warnings" until a later run.
    assert "did not start" in r.json()["detail"]
    assert "stays as it was" in r.json()["detail"]
    row = (
        await db_session.execute(select(Dataset).where(Dataset.id == uuid.UUID(ds)))
    ).scalar_one()
    await db_session.refresh(row)
    assert row.video_status.value == "ready"
    assert row.video_warning is None


async def test_in_development_the_job_runs_inside_the_api_when_the_queue_is_down(monkeypatch):
    from fastapi import BackgroundTasks

    monkeypatch.setattr(settings, "inprocess_fallback", True)
    _queue_down(monkeypatch)
    tasks = BackgroundTasks()
    await media_route._dispatch_processing(
        tasks, str(uuid.uuid4()), "/tmp/x.mp4", run_id=str(uuid.uuid4()), db=None
    )
    assert [t.func for t in tasks.tasks] == [media_route._run_processing]


def test_the_fallback_follows_the_mode_unless_set():
    from src.config import Settings

    assert Settings(debug=True).processes_without_queue
    assert not Settings(debug=False, jwt_secret_key="x" * 64).processes_without_queue
    assert Settings(debug=False, inprocess_fallback=True).processes_without_queue


def test_the_worker_account_may_write_every_column_a_run_writes():
    """Every dataset column a processing run writes through fenced_update is
    one the worker's account may write. A missing one (for a CT scan's run,
    scan_meta or target_fps) would make every such upload fail with
    "permission denied for table datasets" on a server where the worker signs
    in as its own account."""
    import ast
    import inspect

    from src.db.worker_role import WORKER_UPDATE_COLUMNS

    written: set[str] = set()
    for module in (video_pipeline, media_route):
        for node in ast.walk(ast.parse(inspect.getsource(module))):
            if (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Name)
                and node.func.id == "fenced_update"
            ):
                written |= {k.arg for k in node.keywords if k.arg}
    assert {"scan_meta", "target_fps", "frame_count"} <= written
    assert written - set(WORKER_UPDATE_COLUMNS) == set()
