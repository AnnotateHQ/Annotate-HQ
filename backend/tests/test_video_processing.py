"""The transcode pipeline's failure and recovery semantics.

This is the path every dataset goes through on the way to being annotatable,
and it runs on a Celery worker where nobody is watching. What matters here is
not that ffmpeg works but what the orchestration does around it: which
failures are caught before minutes are spent encoding, what is left on disk
when one happens, and whether the row ends up somewhere a human can act on.

The collaborators are stubbed rather than run. Driving real ffmpeg would test
ffmpeg; stubbing it tests the decisions this module actually makes.
"""

import asyncio
import contextlib
import os
import uuid

import pytest
from sqlalchemy import select, update

from src.config import settings
from src.db.engine import async_session_factory
from src.models.dataset import Dataset, VideoStatus
from src.routes import media as media_route
from src.services import video_pipeline
from src.workers import video_tasks
from tests.helpers import MP4_HEADER

META = {
    "duration_seconds": 12.0,
    "width": 1920,
    "height": 1080,
    "fps": 30.0,
    "frame_count": 360,
}


@pytest.fixture
def pipeline(monkeypatch):
    """Stub the pipeline's collaborators; each test changes the one it is about.

    Returns a record so a test can assert on what was actually invoked, which is
    how "fails before transcoding" is distinguished from "fails during it".
    """
    calls: dict[str, int] = {"transcode": 0, "verify": 0, "thumbnail": 0}
    behaviour: dict[str, object] = {
        "meta": META,
        "integrity": ([], []),  # (hard errors, soft warnings)
        "hls_errors": [],
    }

    async def fake_meta(_path):
        return behaviour["meta"]

    async def fake_integrity(_path, _meta):
        return behaviour["integrity"]

    async def fake_transcode(*_a, **kw):
        calls["transcode"] += 1
        if kw.get("out_base"):
            os.makedirs(kw["out_base"], exist_ok=True)
            return kw["out_base"]
        return "/hls/somewhere/master.m3u8"

    async def fake_verify(*_a, **_kw):
        calls["verify"] += 1
        errors = behaviour["hls_errors"]
        # A list per call lets a test fail the first verify and pass the second.
        return (
            errors.pop(0)
            if isinstance(errors, list) and errors and isinstance(errors[0], list)
            else errors
        )

    async def fake_thumbnail(*_a, **_kw):
        calls["thumbnail"] += 1

    monkeypatch.setattr(video_pipeline, "extract_video_metadata", fake_meta)
    monkeypatch.setattr(video_pipeline, "analyze_source_integrity", fake_integrity)
    monkeypatch.setattr(video_pipeline, "transcode_to_hls", fake_transcode)
    monkeypatch.setattr(video_pipeline, "verify_hls_output", fake_verify)
    monkeypatch.setattr(video_pipeline, "generate_thumbnail", fake_thumbnail)
    return {"calls": calls, "behaviour": behaviour}


async def _stamp_run(dataset_id: str) -> str:
    """What the upload and reprocess routes do before dispatching: stamp a new
    run on the row and give its id to the job."""
    run = uuid.uuid4()
    async with async_session_factory() as db:
        await db.execute(
            update(Dataset)
            .where(Dataset.id == dataset_id)
            .values(processing_run=run, video_status=VideoStatus.uploading)
        )
        await db.commit()
    return str(run)


async def _run(dataset_id: str, **kw):
    run_id = await _stamp_run(dataset_id)
    await video_pipeline.process_video(dataset_id, "/tmp/source.mp4", run_id=run_id, **kw)


async def _row(db_session, dataset_id) -> Dataset:
    row = (await db_session.execute(select(Dataset).where(Dataset.id == dataset_id))).scalar_one()
    await db_session.refresh(row)
    return row


# ── The happy path, so the failures below mean something ──


async def test_a_clean_run_ends_ready_with_a_thumbnail(project, db_session, pipeline):
    await _run(project["ds"]["id"])
    row = await _row(db_session, project["ds"]["id"])
    assert row.video_status == VideoStatus.ready
    assert row.hls_path
    assert row.video_error is None
    assert pipeline["calls"]["thumbnail"] == 1
    # Stream metadata is recorded, since annotations are keyed to it.
    assert (row.width, row.height, row.source_fps) == (1920, 1080, 30.0)


async def test_a_superseded_run_cannot_paint_the_progress_bar(
    project, db_session, pipeline, monkeypatch
):
    """The progress writer is fenced on video_status == processing.

    Nothing kills a live transcode when the row is reset or re-uploaded, so a
    superseded "zombie" run keeps reporting. Its writes must stop with its
    status: without the fence they would repaint the bar that the reset just
    cleared, and then write over the next run's numbers.
    """
    from sqlalchemy import update as sa_update

    dataset_id = project["ds"]["id"]

    async def hijack_transcode(*_a, **kw):
        # Mid-transcode, someone resets the dataset out from under this run...
        async with async_session_factory() as other:
            await other.execute(
                sa_update(Dataset)
                .where(Dataset.id == dataset_id)
                .values(video_status=VideoStatus.error, processing_progress=None)
            )
            await other.commit()
        # ...and the still-running worker publishes progress anyway, which
        # is refused and stops the run.
        try:
            await kw["on_progress"](0.5)
        except video_pipeline.Superseded:
            seen["stopped"] = True
        async with async_session_factory() as check:
            row = (
                await check.execute(select(Dataset).where(Dataset.id == dataset_id))
            ).scalar_one()
            seen["progress"] = row.processing_progress
        raise RuntimeError("stop here; the run was superseded")

    # Recorded and asserted out here: an assert inside the stub would be caught
    # by the pipeline's own error handling, and the test could never fail.
    seen: dict = {"progress": "never observed", "stopped": False}
    monkeypatch.setattr(video_pipeline, "transcode_to_hls", hijack_transcode)
    await _run(dataset_id)
    assert seen["progress"] is None, f"a superseded run painted the bar: {seen['progress']}"
    assert seen["stopped"], "the refused progress write did not stop the run"


async def test_progress_is_non_null_only_while_processing(project, db_session, pipeline):
    """processing_progress means "how far the current run has got" and nothing
    else. Left in place after a run, it would mislead the next one: a re-upload
    would show the old 100% bar (and an estimate computed from it) for the
    whole time the new file is still arriving.
    """
    await _run(project["ds"]["id"])
    row = await _row(db_session, project["ds"]["id"])
    assert row.video_status == VideoStatus.ready
    assert row.processing_progress is None

    # And a failing run clears it just the same: a dead job must not keep a
    # half-full bar that suggests it is still moving.
    pipeline["behaviour"]["integrity"] = (["moov atom not found"], [])
    await _run(project["ds"]["id"])
    row = await _row(db_session, project["ds"]["id"])
    assert row.video_status == VideoStatus.error
    assert row.processing_progress is None


# ── Failing before the expensive part ──


async def test_a_corrupt_source_fails_before_transcoding(project, db_session, pipeline):
    """Hard defects are caught up front, which is the point of checking at all.

    Transcoding a truncated file can burn minutes of worker time before failing,
    so the integrity check exists to spend a second instead. If this regressed,
    the only visible symptom would be a slower failure.
    """
    pipeline["behaviour"]["integrity"] = (["moov atom not found"], [])
    await _run(project["ds"]["id"])

    row = await _row(db_session, project["ds"]["id"])
    assert row.video_status == VideoStatus.error
    assert "moov atom" in row.video_error
    assert pipeline["calls"]["transcode"] == 0, "spent an encode on a file known to be broken"


async def test_a_video_that_can_never_be_read_offers_no_reprocess(
    project, db_session, pipeline, monkeypatch
):
    """A file cut short, or no video at all, fails the same way on every
    Reprocess, so the error is marked as permanent and Reprocess is not
    offered, as for a scan that can never be read. A failure that may not
    happen again is not marked so."""
    pipeline["behaviour"]["integrity"] = (["moov atom not found"], [])
    await _run(project["ds"]["id"])
    row = await _row(db_session, project["ds"]["id"])
    assert row.video_status == VideoStatus.error
    assert row.video_error_retryable is False

    # Streams that did not come out right: the encoder may do better next time.
    pipeline["behaviour"]["integrity"] = ([], [])
    pipeline["behaviour"]["hls_errors"] = ["720p rung is truncated"]
    await _run(project["ds"]["id"])
    row = await _row(db_session, project["ds"]["id"])
    assert row.video_status == VideoStatus.error
    assert row.video_error_retryable is True

    # A file ffprobe cannot open at all.
    async def unreadable(_path):
        raise video_pipeline.UnreadableVideo("This file is not a video Annotate HQ can read.")

    monkeypatch.setattr(video_pipeline, "extract_video_metadata", unreadable)
    await _run(project["ds"]["id"])
    row = await _row(db_session, project["ds"]["id"])
    assert row.video_error_retryable is False


async def test_soft_anomalies_do_not_block_the_video(project, db_session, pipeline):
    """A warning is not a failure: the video still becomes annotatable.

    Variable frame rate and the like are worth telling someone about, but a
    dataset that refused to open over them would be worse than one that opens
    with a caveat attached.
    """
    pipeline["behaviour"]["integrity"] = ([], ["variable frame rate detected"])
    await _run(project["ds"]["id"])

    row = await _row(db_session, project["ds"]["id"])
    assert row.video_status == VideoStatus.ready
    assert "variable frame rate" in row.video_warning


# ── Failing during, and what is left behind ──


async def test_an_unverifiable_stream_is_an_error_not_a_ready_video(project, db_session, pipeline):
    """A half-written ladder must never be published as ready.

    The editor would load it and freeze partway through, which reads as the app
    being broken rather than the video being broken.
    """
    pipeline["behaviour"]["hls_errors"] = ["720p rung is truncated"]
    await _run(project["ds"]["id"])

    row = await _row(db_session, project["ds"]["id"])
    assert row.video_status == VideoStatus.error
    assert "truncated" in row.video_error


async def test_a_failed_run_stops_claiming_an_hls_path(project, db_session, pipeline):
    """The pointer is cleared because the directory it named has been removed.

    A row that still has hls_path after the files are gone sends the player to
    a 404 forever, and looks to a manager like a working video that will not play.
    """
    pipeline["behaviour"]["hls_errors"] = ["master playlist missing"]
    await _run(project["ds"]["id"])

    row = await _row(db_session, project["ds"]["id"])
    assert row.hls_path is None


async def test_the_error_reaches_the_person_who_has_to_act_on_it(project, db_session, pipeline):
    """Whatever went wrong is recorded on the row, not only in worker logs.

    Nobody is reading Celery output; the manager sees the dataset card.
    """
    pipeline["behaviour"]["integrity"] = (["stream 0 has no decodable frames"], [])
    await _run(project["ds"]["id"])

    ds = (await project["owner"].get(f"/api/datasets/{project['ds']['id']}")).json()
    assert ds["video_status"] == "error"
    assert "decodable" in ds["video_error"]


async def test_a_failure_message_cannot_grow_without_bound(project, db_session, pipeline):
    """ffmpeg can emit a great deal; the column stores a bounded slice of it."""
    pipeline["behaviour"]["integrity"] = ([("x" * 5000)], [])
    await _run(project["ds"]["id"])

    row = await _row(db_session, project["ds"]["id"])
    assert row.video_error is not None
    assert len(row.video_error) <= 2000


async def test_an_unexpected_error_shows_a_fixed_message(
    project, db_session, pipeline, monkeypatch
):
    """Only failures the pipeline describes itself reach the dataset card in
    their own words: any other exception's text can name the server's files,
    so the card shows a fixed sentence and the text goes to the log."""

    async def _boom(_path):
        raise KeyError("/srv/annotatehq/uploads/secret-name.mp4")

    monkeypatch.setattr(video_pipeline, "extract_video_metadata", _boom)
    await _run(project["ds"]["id"])

    row = await _row(db_session, project["ds"]["id"])
    assert row.video_status == VideoStatus.error
    assert row.video_error == video_pipeline.UNEXPECTED_FAILURE
    assert row.video_error_retryable is True


async def test_an_unexpected_error_in_a_reprocess_names_no_server_file(
    project, db_session, pipeline, monkeypatch, tmp_path, set_dataset_row
):
    """A reprocess that fails with an exception the pipeline did not raise
    keeps the video, and its warning gives no exception text."""
    dataset_id = project["ds"]["id"]
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path))
    _servable_on_disk(tmp_path, dataset_id)
    await set_dataset_row(dataset_id, video_status="uploading", hls_path=str(tmp_path / dataset_id))

    async def failing_upgrade(*_a, **_kw):
        raise ValueError(f"bad value in {tmp_path}/{dataset_id}/720p/playlist.m3u8")

    monkeypatch.setattr(video_pipeline, "transcode_to_hls", failing_upgrade)
    await _run(dataset_id, reuse_rungs=True)

    row = await _row(db_session, dataset_id)
    assert row.video_status == VideoStatus.ready
    assert "unexpected error" in (row.video_warning or "")
    assert str(tmp_path) not in (row.video_warning or "")


# ── The fast path is never allowed to be less reliable than the slow one ──


async def test_reused_rungs_that_fail_verification_trigger_a_full_rebuild(
    project, db_session, pipeline
):
    """A quality change reuses rungs already on disk to save an encode.

    If those turn out to be unusable, the pipeline rebuilds the whole ladder
    once before giving up, so opting into the shortcut can never leave a dataset
    worse off than not taking it.
    """
    # First verify fails, the rebuild's verify passes.
    pipeline["behaviour"]["hls_errors"] = [["reused 720p rung is stale"], []]
    await _run(project["ds"]["id"], reuse_rungs=True)

    row = await _row(db_session, project["ds"]["id"])
    assert row.video_status == VideoStatus.ready, "gave up instead of rebuilding"
    assert pipeline["calls"]["transcode"] == 2, "did not re-encode after the failed reuse"


# ── Odd inputs the worker can genuinely receive ──


async def test_a_dataset_deleted_mid_flight_is_not_an_error(pipeline):
    """The row can vanish between enqueue and execution.

    Someone deletes the dataset while its transcode is queued. The task should
    notice and stop, not raise and land in the retry queue forever.
    """
    await _run("00000000-0000-0000-0000-000000000000")  # no exception


async def test_metadata_failure_is_reported_like_any_other(
    project, db_session, pipeline, monkeypatch
):
    """ffprobe itself failing must land on the row, not escape the task."""

    async def _boom(_path):
        raise video_pipeline.ProcessingError("ffprobe: Invalid data found when processing input")

    monkeypatch.setattr(video_pipeline, "extract_video_metadata", _boom)
    await _run(project["ds"]["id"])

    row = await _row(db_session, project["ds"]["id"])
    assert row.video_status == VideoStatus.error
    assert "Invalid data" in row.video_error
    assert pipeline["calls"]["transcode"] == 0


async def test_processing_leaves_no_hls_directory_behind_on_failure(project, db_session, pipeline):
    """Whatever the pipeline wrote is cleaned up when it decides to fail."""
    dataset_id = project["ds"]["id"]
    hls_dir = os.path.join(settings.hls_dir, dataset_id)
    os.makedirs(hls_dir, exist_ok=True)
    with open(os.path.join(hls_dir, "master.m3u8"), "w") as fh:
        fh.write("#EXTM3U")

    pipeline["behaviour"]["hls_errors"] = ["720p rung is truncated"]
    await _run(dataset_id)

    assert not os.path.exists(hls_dir), "a failed transcode left its output on disk"


# ── A failed reprocess keeps the video it started from ──


def _servable_on_disk(hls_dir, dataset_id):
    base = hls_dir / dataset_id
    for rung in ("360p", "720p"):
        (base / rung).mkdir(parents=True)
        (base / rung / "playlist.m3u8").write_text("#EXTM3U\n#EXT-X-ENDLIST\n")
        (base / rung / "seg_0000.ts").write_bytes(b"\x47" * 188)
    (base / "master.m3u8").write_text("#EXTM3U\n")


@pytest.mark.parametrize("reuse_rungs", [True, False], ids=["reprocess", "rebuild"])
async def test_a_failed_reprocess_leaves_a_working_video_playable(
    project, db_session, pipeline, monkeypatch, tmp_path, reuse_rungs, set_dataset_row
):
    """A quality upgrade that fails keeps the dataset's stream, since the rungs
    it started from are complete on disk, rather than marking the dataset
    "error". Only a reprocess of the same source keeps them (a full rebuild
    re-times every rung, so its leftovers are not a consistent video)."""
    dataset_id = project["ds"]["id"]
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path))
    _servable_on_disk(tmp_path, dataset_id)
    # As the reprocess route leaves the row: a working stream, and the status
    # already set to `uploading`. Starting from `ready` instead would not test
    # the fallback, which applies from `uploading`.
    await set_dataset_row(dataset_id, video_status="uploading", hls_path=str(tmp_path / dataset_id))

    async def failing_upgrade(*_a, **_kw):
        raise video_pipeline.ProcessingError("FFmpeg timed out transcoding 2160p")

    monkeypatch.setattr(video_pipeline, "transcode_to_hls", failing_upgrade)
    await _run(dataset_id, reuse_rungs=reuse_rungs)

    row = await _row(db_session, dataset_id)
    if reuse_rungs:
        assert row.video_status == VideoStatus.ready
        assert row.stream_quality == "720p"
        assert row.hls_path
        assert row.video_error is None
        assert "2160p" in (row.video_warning or "")
    else:
        assert row.video_status == VideoStatus.error
        assert "2160p" in (row.video_error or "")


async def test_a_failed_run_after_a_failed_upload_does_not_revive_the_old_video(
    project, db_session, pipeline, monkeypatch, tmp_path, set_dataset_row
):
    """A new file was uploaded and failed, leaving the previous video's
    complete streams on disk. A reprocess of the new file that fails too must
    not bring those back as "ready": they are another video, and the row now
    has the new file's frame count and size."""
    dataset_id = project["ds"]["id"]
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path))
    _servable_on_disk(tmp_path, dataset_id)
    await set_dataset_row(dataset_id, video_status="error", hls_path=None)

    async def failing(*_a, **_kw):
        raise RuntimeError("Invalid data found when processing input")

    monkeypatch.setattr(video_pipeline, "transcode_to_hls", failing)
    await _run(dataset_id, reuse_rungs=True)
    row = await _row(db_session, dataset_id)
    assert row.video_status == VideoStatus.error
    assert row.hls_path is None


async def test_a_rebuild_that_fails_too_leaves_the_playing_video_alone(
    project, db_session, pipeline, monkeypatch, tmp_path, set_dataset_row
):
    """The full rebuild after a failed reuse builds beside the streams being
    played. Deleting them before it started would leave nothing to fall back to
    when it failed as well, and the dataset would go to error."""
    dataset_id = project["ds"]["id"]
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path))
    _servable_on_disk(tmp_path, dataset_id)
    await set_dataset_row(dataset_id, video_status="uploading", hls_path=str(tmp_path / dataset_id))
    pipeline["behaviour"]["hls_errors"] = [["reused rung is stale"], ["rebuild is short"]]
    await _run(dataset_id, reuse_rungs=True)

    row = await _row(db_session, dataset_id)
    assert row.video_status == VideoStatus.ready
    assert row.hls_path
    assert (tmp_path / dataset_id / "master.m3u8").exists()
    assert not (tmp_path / f"{dataset_id}.rebuild").exists()


# ── Run fencing: a superseded run writes nothing and removes nothing ──


async def test_a_run_superseded_mid_transcode_leaves_the_newer_run_alone(
    project, db_session, pipeline, monkeypatch, tmp_path
):
    """Nothing kills a live transcode when the dataset is uploaded again or
    reprocessed. An older run that finishes later must not write its result
    over the newer one's, nor, failing, delete the directory the newer one is
    writing."""
    dataset_id = project["ds"]["id"]
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path))
    newer = tmp_path / dataset_id / "720p"

    async def superseded_then_fails(*_a, **_kw):
        # A newer run takes the dataset and starts writing its streams...
        await _stamp_run(dataset_id)
        newer.mkdir(parents=True)
        (newer / "seg_0000.ts").write_bytes(b"\x47" * 188)
        # ...and this older one fails afterwards.
        raise RuntimeError("FFmpeg failed for 720p")

    monkeypatch.setattr(video_pipeline, "transcode_to_hls", superseded_then_fails)
    await _run(dataset_id)
    row = await _row(db_session, dataset_id)
    # The newer run's state, waiting for its job to start: not "error".
    assert row.video_status == VideoStatus.uploading
    assert row.video_error is None
    assert (newer / "seg_0000.ts").exists(), "the older run deleted the newer run's files"


async def test_a_superseded_run_does_not_mark_the_dataset_ready(project, db_session, pipeline):
    dataset_id = project["ds"]["id"]

    async def superseded_then_succeeds(*_a, **kw):
        await _stamp_run(dataset_id)
        return "/hls/somewhere"

    pipeline_transcode = video_pipeline.transcode_to_hls
    try:
        video_pipeline.transcode_to_hls = superseded_then_succeeds
        await _run(dataset_id)
    finally:
        video_pipeline.transcode_to_hls = pipeline_transcode
    row = await _row(db_session, dataset_id)
    assert row.video_status != VideoStatus.ready
    assert row.hls_path is None


async def test_a_message_for_an_older_run_does_nothing(project, db_session, pipeline):
    dataset_id = project["ds"]["id"]
    await _stamp_run(dataset_id)
    await video_pipeline.process_video(dataset_id, "/tmp/source.mp4", run_id=str(uuid.uuid4()))
    assert pipeline["calls"]["transcode"] == 0
    assert (await _row(db_session, dataset_id)).video_status == VideoStatus.uploading


async def test_a_message_from_before_run_ids_takes_only_a_row_no_run_owns(
    project, db_session, pipeline, set_dataset_row
):
    """Jobs queued before run ids existed have no run id. Such a job may take a
    dataset that no run owns (every dataset, right after the migration); once
    a run owns it, the message is out of date."""
    dataset_id = project["ds"]["id"]
    await set_dataset_row(dataset_id, video_status="uploading")
    await video_pipeline.process_video(dataset_id, "/tmp/source.mp4")
    assert (await _row(db_session, dataset_id)).video_status == VideoStatus.ready
    assert pipeline["calls"]["transcode"] == 1
    await set_dataset_row(dataset_id, video_status="uploading")
    await video_pipeline.process_video(dataset_id, "/tmp/source.mp4")
    assert pipeline["calls"]["transcode"] == 1


async def test_a_failed_transcode_cleans_up_only_while_its_run_owns_the_dataset(
    tmp_path, monkeypatch
):
    """Its directory is the newer run's once the dataset changed hands."""
    from src.services import media_service

    monkeypatch.setattr(settings, "hls_dir", str(tmp_path))
    base = tmp_path / "ds1"
    base.mkdir()
    (base / "newer-run.txt").write_text("written by the run that holds the dataset")
    missing = str(tmp_path / "no-such-source.mp4")

    async def not_ours() -> bool:
        return False

    async def ours() -> bool:
        return True

    common = {"stream_quality": "720p", "source_width": 640, "source_height": 360}
    with pytest.raises(RuntimeError):
        await media_service.transcode_to_hls(missing, "ds1", still_current=not_ours, **common)
    assert (base / "newer-run.txt").exists()
    with pytest.raises(RuntimeError):
        await media_service.transcode_to_hls(missing, "ds1", still_current=ours, **common)
    assert not base.exists()


async def test_the_same_job_delivered_twice_runs_once(project, db_session, pipeline):
    """A broker can hand a message to a second worker, and a publish that
    timed out after it landed also runs the job in the API. The second start
    finds the row already taken."""
    dataset_id = project["ds"]["id"]
    run_id = await _stamp_run(dataset_id)
    for _ in range(2):
        await video_pipeline.process_video(dataset_id, "/tmp/source.mp4", run_id=run_id)
    assert pipeline["calls"]["transcode"] == 1
    assert (await _row(db_session, dataset_id)).video_status == VideoStatus.ready


async def test_a_rate_change_reprocess_builds_beside_the_playing_streams(
    project, db_session, pipeline, monkeypatch, tmp_path, set_dataset_row
):
    """A rate change re-times every rung, so nothing is reused, but it still
    builds in a directory of its own: built in place, it would rewrite the
    files being played, and a reset during it would bring back a mixed set."""
    dataset_id = project["ds"]["id"]
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path))
    _servable_on_disk(tmp_path, dataset_id)
    await set_dataset_row(dataset_id, video_status="uploading", hls_path=str(tmp_path / dataset_id))
    seen: list = []

    async def record(*_a, **kw):
        seen.append((kw.get("out_base"), kw.get("reuse_existing")))
        os.makedirs(kw["out_base"], exist_ok=True)
        return kw["out_base"]

    monkeypatch.setattr(video_pipeline, "transcode_to_hls", record)
    await _run(dataset_id, reuse_rungs=False, reprocess=True)
    assert len(seen) == 1
    out_base, reused = seen[0]
    assert out_base != str(tmp_path / dataset_id)
    assert ".rebuild-" in out_base
    assert reused is False
    assert (await _row(db_session, dataset_id)).video_status == VideoStatus.ready


async def test_a_failed_rate_change_keeps_the_old_streams_and_their_rate(
    project, db_session, pipeline, monkeypatch, tmp_path, set_dataset_row
):
    """The rate is not written at the start: a failed or reset rate change
    would leave the row at the new rate over the old streams."""
    dataset_id = project["ds"]["id"]
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path))
    _servable_on_disk(tmp_path, dataset_id)
    await set_dataset_row(
        dataset_id,
        video_status="uploading",
        hls_path=str(tmp_path / dataset_id),
        fps=30.0,
        frame_count=360,
        target_fps=15.0,
    )

    async def failing(*_a, **_kw):
        raise RuntimeError("FFmpeg failed for 720p")

    monkeypatch.setattr(video_pipeline, "transcode_to_hls", failing)
    await _run(dataset_id, reuse_rungs=False, reprocess=True)
    row = await _row(db_session, dataset_id)
    assert row.video_status == VideoStatus.ready
    assert (row.fps, row.frame_count) == (30.0, 360)


async def test_a_rate_change_writes_the_new_rate_when_it_swaps_in(
    project, db_session, pipeline, monkeypatch, tmp_path, set_dataset_row
):
    dataset_id = project["ds"]["id"]
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path))
    _servable_on_disk(tmp_path, dataset_id)
    await set_dataset_row(
        dataset_id, video_status="uploading", fps=30.0, frame_count=360, target_fps=15.0
    )
    await _run(dataset_id, reuse_rungs=False, reprocess=True)
    row = await _row(db_session, dataset_id)
    assert row.video_status == VideoStatus.ready
    assert (row.fps, row.frame_count) == (15.0, 180)


async def test_a_thumbnail_made_for_a_video_that_changed_meanwhile_is_removed(
    project, pipeline, monkeypatch, tmp_path, set_dataset_row
):
    """The worker made it from the old file; a new upload (or a delete)
    arrived during the decode."""

    dataset_id = project["ds"]["id"]
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path / "hls"))
    monkeypatch.setattr(settings, "upload_dir", str(tmp_path / "up"))
    (tmp_path / "up").mkdir()
    (tmp_path / "up" / f"{dataset_id}_abcd1234_old.mp4").write_bytes(b"x")
    await set_dataset_row(dataset_id, video_status="ready", video_filename="old.mp4")
    thumb = tmp_path / "hls" / dataset_id / "thumbnail.jpg"

    async def decode_while_replaced(ds_id, _src, _duration):
        thumb.parent.mkdir(parents=True, exist_ok=True)
        thumb.write_bytes(b"jpg")
        await set_dataset_row(ds_id, video_status="uploading", video_filename="new.mp4")
        return True

    monkeypatch.setattr(video_tasks, "generate_thumbnail", decode_while_replaced)
    await video_tasks._make_thumbnail(dataset_id)
    assert not thumb.exists()


async def test_a_rate_change_whose_streams_do_not_verify_keeps_the_old_ones(
    project, db_session, pipeline, monkeypatch, tmp_path, set_dataset_row
):
    """A full build (a rate change) is verified before the swap, as a reused
    build is; otherwise the dataset could go ready on broken streams."""
    dataset_id = project["ds"]["id"]
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path))
    _servable_on_disk(tmp_path, dataset_id)
    await set_dataset_row(
        dataset_id,
        video_status="uploading",
        hls_path=str(tmp_path / dataset_id),
        fps=30.0,
        frame_count=360,
        target_fps=15.0,
    )
    pipeline["behaviour"]["hls_errors"] = ["the stream is too short"]
    await _run(dataset_id, reuse_rungs=False, reprocess=True)
    row = await _row(db_session, dataset_id)
    assert row.video_status == VideoStatus.ready
    assert (row.fps, row.frame_count) == (30.0, 360)
    assert (tmp_path / dataset_id / "master.m3u8").exists(), "the playing streams were replaced"
    assert "too short" in (row.video_warning or "")


async def test_the_new_rate_is_written_in_the_same_step_as_the_swap(
    project, db_session, pipeline, monkeypatch, tmp_path, set_dataset_row
):
    """Written only at the end, the rate would stay the old one on the new
    streams after a reset or a failure between the swap and the end."""
    dataset_id = project["ds"]["id"]
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path))
    _servable_on_disk(tmp_path, dataset_id)
    await set_dataset_row(
        dataset_id, video_status="uploading", fps=30.0, frame_count=360, target_fps=15.0
    )
    seen: dict = {}

    async def look_after_the_swap(*_a, **_k):
        async with async_session_factory() as s:
            seen["row"] = (
                await s.execute(
                    select(Dataset.fps, Dataset.frame_count, Dataset.video_status).where(
                        Dataset.id == dataset_id
                    )
                )
            ).first()

    monkeypatch.setattr(video_pipeline, "generate_thumbnail", look_after_the_swap)
    await _run(dataset_id, reuse_rungs=False, reprocess=True)
    assert tuple(seen["row"]) == (15.0, 180, VideoStatus.processing)
    # And the old streams are gone once the swap has released the row.
    assert not (tmp_path / f"{dataset_id}.old").exists()


async def test_a_thumbnail_made_while_the_same_file_name_was_uploaded_again_is_removed(
    project, pipeline, monkeypatch, tmp_path, set_dataset_row
):
    """The check compares the run as well as the file name, since a new upload
    of "video.mp4" over "video.mp4" has the same name."""

    dataset_id = project["ds"]["id"]
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path / "hls"))
    monkeypatch.setattr(settings, "upload_dir", str(tmp_path / "up"))
    (tmp_path / "up").mkdir()
    (tmp_path / "up" / f"{dataset_id}_abcd1234_video.mp4").write_bytes(b"x")
    await set_dataset_row(
        dataset_id, video_status="ready", video_filename="video.mp4", processing_run=uuid.uuid4()
    )
    thumb = tmp_path / "hls" / dataset_id / "thumbnail.jpg"

    async def decode_while_replaced(ds_id, _src, _duration):
        thumb.parent.mkdir(parents=True, exist_ok=True)
        thumb.write_bytes(b"jpg")
        # A whole new run of the same file name, finished during the decode.
        await set_dataset_row(ds_id, video_status="ready", processing_run=uuid.uuid4())
        return True

    monkeypatch.setattr(video_tasks, "generate_thumbnail", decode_while_replaced)
    await video_tasks._make_thumbnail(dataset_id)
    assert not thumb.exists()


# ── A run that stopped is visible as one ──


async def test_a_long_silent_run_reports_how_long_it_has_been_silent(project, set_dataset_row):
    """A worker restarted mid-processing leaves the row on `processing` for
    good. The row's age is what tells the page the run stopped: minutes of
    silence where a live run touches it every 15 seconds."""
    from datetime import UTC, datetime, timedelta

    owner, ds_id = project["owner"], project["ds"]["id"]
    assert (await owner.get(f"/api/datasets/{ds_id}")).json()["processing_idle_seconds"] is None

    await set_dataset_row(
        ds_id, video_status="processing", updated_at=datetime.now(UTC) - timedelta(minutes=5)
    )
    idle = (await owner.get(f"/api/datasets/{ds_id}")).json()["processing_idle_seconds"]
    assert 290 <= idle <= 400

    await set_dataset_row(ds_id, video_status="ready")
    assert (await owner.get(f"/api/datasets/{ds_id}")).json()["processing_idle_seconds"] is None


async def test_the_heartbeat_keeps_a_live_run_looking_alive(
    project, set_dataset_row, pipeline, monkeypatch
):
    """Between progress writes (reading the file, checking it, verifying the
    streams) the run's heartbeat touches the row, and only while the run
    still owns it."""
    from datetime import UTC, datetime, timedelta

    owner, ds_id = project["owner"], project["ds"]["id"]
    run = uuid.uuid4()
    long_ago = datetime.now(UTC) - timedelta(minutes=10)
    await set_dataset_row(ds_id, video_status="processing", processing_run=run, updated_at=long_ago)
    monkeypatch.setattr(video_pipeline, "PROCESSING_HEARTBEAT_SECONDS", 0.05)

    beat = asyncio.create_task(video_pipeline._heartbeat(uuid.UUID(ds_id), run))
    await asyncio.sleep(0.5)
    beat.cancel()
    with contextlib.suppress(asyncio.CancelledError):
        await beat
    idle = (await owner.get(f"/api/datasets/{ds_id}")).json()["processing_idle_seconds"]
    assert idle is not None
    assert idle < 5

    # Another run's heartbeat leaves the row alone.
    await set_dataset_row(ds_id, updated_at=long_ago)
    beat = asyncio.create_task(video_pipeline._heartbeat(uuid.UUID(ds_id), uuid.uuid4()))
    await asyncio.sleep(0.3)
    beat.cancel()
    with contextlib.suppress(asyncio.CancelledError):
        await beat
    idle = (await owner.get(f"/api/datasets/{ds_id}")).json()["processing_idle_seconds"]
    assert idle >= 590


# ── Each upload or reset gives the dataset to a new run ──


def _recording(sent: dict):
    async def _dispatch(*_a, **k) -> None:
        sent.update(k)

    return _dispatch


async def test_uploads_and_resets_hand_the_dataset_to_a_run(
    project, db_session, monkeypatch, tmp_path, set_dataset_row
):
    """The upload stamps a run on the row and gives the job the same id; a
    reset takes the dataset from every run."""
    dataset_id = project["ds"]["id"]
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path))
    monkeypatch.setattr(settings, "upload_dir", str(tmp_path / "up"))
    sent: dict = {}
    monkeypatch.setattr(media_route, "_dispatch_processing", _recording(sent))
    r = await project["owner"].post(
        f"/api/media/{dataset_id}/upload",
        files={"file": ("clip.mp4", MP4_HEADER, "video/mp4")},
        data={},
    )
    assert r.status_code == 200, r.text
    row = (
        await db_session.execute(select(Dataset).where(Dataset.id == uuid.UUID(dataset_id)))
    ).scalar_one()
    await db_session.refresh(row)
    assert row.processing_run is not None
    assert sent["run_id"] == str(row.processing_run)

    await set_dataset_row(dataset_id, video_status="processing")
    r = await project["owner"].post(f"/api/media/{dataset_id}/reset-status")
    assert r.status_code == 200, r.text
    await db_session.refresh(row)
    assert row.processing_run is None
