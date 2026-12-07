"""The Celery wrapper's terminal-failure path must actually reach the database.

The marker uses the async engine (asyncpg, which the image ships), not a sync
engine that would need psycopg2; otherwise a dataset whose transcode failed
would stay "processing" forever while the marker crashed silently.
"""

from src.config import settings
from src.services import stored_upload
from src.workers import video_tasks
from src.workers.video_tasks import _mark_dataset_failed_async


async def test_mark_dataset_failed_flips_status(project, set_dataset_row):
    ds = project["ds"]
    await set_dataset_row(ds["id"], video_status="processing")
    await _mark_dataset_failed_async(ds["id"], "boom: the pipeline did not start")

    r = await project["owner"].get(f"/api/datasets/{ds['id']}")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["video_status"] == "error"
    assert "did not start" in (body["video_error"] or "")


async def test_a_late_failure_does_not_overwrite_a_ready_dataset(project, set_dataset_row):
    """An out-of-date task (its upload replaced, its dataset reset and finished
    by a later run) must not write "error" over the state the row has reached."""
    ds = project["ds"]
    await set_dataset_row(ds["id"], video_status="ready", hls_path="/app/hls/x")
    await _mark_dataset_failed_async(ds["id"], "stale task")

    body = (await project["owner"].get(f"/api/datasets/{ds['id']}")).json()
    assert body["video_status"] == "ready"
    assert body["video_error"] is None


def test_a_task_whose_file_was_replaced_sees_the_newer_upload(tmp_path, monkeypatch):
    ds = "11111111-2222-3333-4444-555555555555"
    monkeypatch.setattr(settings, "upload_dir", str(tmp_path))
    assert stored_upload.has_upload(ds) is False
    (tmp_path / f"{ds}_abcd1234_new.mp4").write_bytes(b"x")
    assert stored_upload.has_upload(ds) is True
    assert stored_upload.has_upload("99999999-2222-3333-4444-555555555555") is False
    monkeypatch.setattr(settings, "upload_dir", str(tmp_path / "missing"))
    assert stored_upload.has_upload(ds) is False


def test_a_pipeline_that_cannot_start_reports_it_without_the_servers_details(tmp_path, monkeypatch):
    """The exception's text can name the server's files and settings, and the
    dataset's error is shown to everyone who can see the dataset, so the error
    is a fixed sentence and the exception goes to the log."""
    source = tmp_path / "clip.mp4"
    source.write_bytes(b"x")
    marked: list[tuple] = []

    async def cannot_start(*_a, **_k):
        raise RuntimeError("could not connect to postgres://app:secret@db/annotatehq")

    monkeypatch.setattr(video_tasks, "_run_pipeline", cannot_start)
    monkeypatch.setattr(video_tasks, "_mark_dataset_failed", lambda *a: marked.append(a))
    video_tasks.process_video_task("11111111-2222-3333-4444-555555555555", str(source), run_id=None)
    assert [m[1] for m in marked] == [video_tasks.NOT_STARTED]
    assert "secret" not in marked[0][1]


async def test_only_the_run_that_owns_the_dataset_can_fail_it(project, set_dataset_row):
    import uuid

    ds = project["ds"]
    mine, theirs = uuid.uuid4(), uuid.uuid4()
    await set_dataset_row(ds["id"], video_status="processing", processing_run=theirs)
    await _mark_dataset_failed_async(ds["id"], "old run", str(mine))
    await _mark_dataset_failed_async(ds["id"], "message from before run ids")
    body = (await project["owner"].get(f"/api/datasets/{ds['id']}")).json()
    assert body["video_status"] == "processing"
    await _mark_dataset_failed_async(ds["id"], "this run", str(theirs))
    body = (await project["owner"].get(f"/api/datasets/{ds['id']}")).json()
    assert body["video_status"] == "error"
