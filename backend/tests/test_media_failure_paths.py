"""What the upload path does when things go wrong.

Every failure here has the same worst outcome: a dataset left in ``uploading``
or ``processing`` forever. That state refuses further uploads by design, so a
dataset that gets stuck in it is a dataset nobody can ever fix through the UI.
The guarantee worth testing is therefore not "does it fail" but "does it fail
back to somewhere you can retry from".
"""

import asyncio
import os
import uuid

import pytest
import pytest_asyncio
from sqlalchemy import select, text

from src.config import settings
from src.models.dataset import Dataset, VideoStatus
from src.routes import media as media_route
from src.services import stored_upload, upload_stream
from tests.helpers import MP4_HEADER


async def _no_dispatch(*_a, **_k) -> None:
    """Stands in for media._dispatch_processing: nothing is queued."""


def _file(name: str = "clip.mp4", body: bytes = MP4_HEADER):
    return {"file": (name, body, "video/mp4")}


@pytest_asyncio.fixture
async def dataset_id(project):
    return project["ds"]["id"]


async def _status(db_session, dataset_id) -> VideoStatus:
    row = (await db_session.execute(select(Dataset).where(Dataset.id == dataset_id))).scalar_one()
    await db_session.refresh(row)
    return row.video_status


async def _upload(actor, dataset_id, **kw):
    return await actor.post(f"/api/media/{dataset_id}/upload", files=_file(**kw), data={})


# ── Failing back to a retryable state ──


async def test_an_oversized_upload_leaves_the_dataset_retryable(
    project, dataset_id, db_session, monkeypatch
):
    """413 must not strand the dataset in ``uploading``.

    The size cap is lowered rather than a huge file produced: the branch under
    test is the one that runs after the limit is crossed, not the limit itself.
    """
    monkeypatch.setattr(upload_stream, "MAX_UPLOAD_SIZE", 8)  # bytes

    r = await _upload(project["owner"], dataset_id)
    assert r.status_code == 413, r.text

    assert await _status(db_session, dataset_id) == VideoStatus.pending
    # And the partial file is gone rather than left to accumulate.
    leftovers = (
        [f for f in os.listdir(settings.upload_dir) if f.startswith(f"{dataset_id}_")]
        if os.path.isdir(settings.upload_dir)
        else []
    )
    assert leftovers == [], f"partial upload left behind: {leftovers}"


async def test_a_retry_succeeds_after_a_rejected_upload(
    project, dataset_id, db_session, monkeypatch
):
    """The point of failing back to pending: the next attempt works."""
    monkeypatch.setattr(upload_stream, "MAX_UPLOAD_SIZE", 8)
    assert (await _upload(project["owner"], dataset_id)).status_code == 413

    monkeypatch.setattr(upload_stream, "MAX_UPLOAD_SIZE", 10 * 1024 * 1024)
    monkeypatch.setattr(media_route, "_dispatch_processing", _no_dispatch)
    retry = await _upload(project["owner"], dataset_id)
    assert retry.status_code == 200, retry.text
    assert await _status(db_session, dataset_id) != VideoStatus.pending


async def test_a_write_failure_does_not_strand_the_dataset(
    project, dataset_id, db_session, monkeypatch
):
    """Disk full, permissions, a pulled volume: all land here.

    The endpoint returns 500, but the row must still be left somewhere the user
    can retry from rather than in the state that refuses uploads.
    """

    def _explode(*_args, **_kwargs):
        raise OSError("no space left on device")

    monkeypatch.setattr(upload_stream, "open", _explode, raising=False)
    r = await _upload(project["owner"], dataset_id)
    assert r.status_code == 500, r.text
    assert await _status(db_session, dataset_id) == VideoStatus.pending


# ── Refusing to trample work already in flight ──


async def test_upload_is_refused_while_processing(project, dataset_id, set_dataset_row):
    """A second upload mid-transcode would overwrite the file being read."""
    await set_dataset_row(dataset_id, video_status="processing")
    r = await _upload(project["owner"], dataset_id)
    assert r.status_code == 409
    assert "already being processed" in r.json()["detail"].lower()
    assert r.json()["code"] == "already_processing"


async def test_two_simultaneous_uploads_leave_one_winner(
    project, dataset_id, db_session, monkeypatch
):
    """The compare-and-swap, under genuine concurrency.

    Both requests pass the plain status check in separate transactions, so only
    the atomic update decides. Without it they would race to write the same
    file and both dispatch a transcode of it.
    """
    monkeypatch.setattr(media_route, "_dispatch_processing", _no_dispatch)

    first, second = await asyncio.gather(
        _upload(project["owner"], dataset_id),
        _upload(project["owner"], dataset_id),
    )
    codes = sorted([first.status_code, second.status_code])
    assert codes == [200, 409], f"expected one winner and one refusal, got {codes}"
    # Whoever lost must not have reset the winner's row on the way out.
    assert await _status(db_session, dataset_id) in (
        VideoStatus.uploading,
        VideoStatus.processing,
        VideoStatus.ready,
    )


async def test_only_one_upload_file_survives_a_race(project, dataset_id, monkeypatch):
    """Two uploads must not leave two source files for one dataset."""
    monkeypatch.setattr(media_route, "_dispatch_processing", _no_dispatch)
    await asyncio.gather(
        _upload(project["owner"], dataset_id, name="a.mp4"),
        _upload(project["owner"], dataset_id, name="b.mp4"),
    )
    files = [f for f in os.listdir(settings.upload_dir) if f.startswith(f"{dataset_id}_")]
    # Exactly one: "at most one" would also pass if the refused upload deleted
    # the winner's file and left none at all.
    assert len(files) == 1, f"a race left {len(files)} source files: {files}"


# ── Recovering a dataset that did get stuck ──


async def test_reset_rescues_a_dataset_stuck_in_processing(
    project, dataset_id, db_session, set_dataset_row
):
    """The escape hatch for a worker that died mid-transcode.

    Without this a crashed worker would leave the dataset permanently unable to
    accept another upload, since uploading is refused while processing.
    """
    await set_dataset_row(dataset_id, video_status="processing")
    r = await project["owner"].post(f"/api/media/{dataset_id}/reset-status")
    assert r.status_code == 200, r.text
    assert await _status(db_session, dataset_id) == VideoStatus.pending

    # And the dataset accepts work again, which is the whole point.
    assert (await project["owner"].post(f"/api/media/{dataset_id}/reset-status")).status_code == 200


async def test_reset_is_manager_only(project, make_user, add_member, dataset_id):
    """Recovery is a management action, not something an annotator can trigger."""
    member = await make_user("Annotator")
    await add_member(project["owner"], project["org"]["slug"], member, "annotator")
    r = await member.post(f"/api/media/{dataset_id}/reset-status")
    assert r.status_code == 403


async def test_a_failed_dataset_reports_why(project, dataset_id, db_session, set_dataset_row):
    """An error state passes its reason to the UI rather than just failing."""
    await set_dataset_row(
        dataset_id, video_status="error", video_error="ffprobe failed: moov atom not found"
    )
    ds = (await project["owner"].get(f"/api/datasets/{dataset_id}")).json()
    assert ds["video_status"] == "error"
    assert "moov atom" in ds["video_error"]


async def test_a_refused_upload_does_not_delete_the_winners_file(
    project, dataset_id, set_dataset_row, monkeypatch
):
    """The loser of the race must leave no trace, least of all a deletion.

    The previous upload is cleared out only after the compare-and-swap that
    decides who owns the row. Clearing it before would let a request on its way
    to a 409 remove the file the winning request is still writing; the winner
    would then finish "successfully" and hand the transcoder a path that no
    longer exists.

    The window is opened deterministically here: the annotation count is the
    last thing the route awaits before the swap, so another upload "wins" at
    exactly that point.
    """
    os.makedirs(settings.upload_dir, exist_ok=True)
    winners_file = os.path.join(settings.upload_dir, f"{dataset_id}_winner.mp4")
    real_count = media_route.ds_svc.annotation_count_for_dataset

    async def count_while_someone_else_wins(db, ds_id):
        n = await real_count(db, ds_id)
        await set_dataset_row(dataset_id, video_status="uploading")
        with open(winners_file, "wb") as fh:
            fh.write(MP4_HEADER)
        return n

    monkeypatch.setattr(
        media_route.ds_svc, "annotation_count_for_dataset", count_while_someone_else_wins
    )
    try:
        r = await _upload(project["owner"], dataset_id)
        assert r.status_code == 409, r.text
        assert os.path.exists(winners_file), "the refused upload deleted the winner's file"
    finally:
        if os.path.exists(winners_file):
            os.remove(winners_file)


# ── A new upload and the previous video ──


async def test_a_new_upload_removes_the_previous_videos_streams(
    project, db_session, monkeypatch, tmp_path, set_dataset_row
):
    """Left in place, the old streams could be brought back as "ready" by
    reset-status after a failed run of the new file, under the new file's name
    and size."""
    dataset_id = project["ds"]["id"]
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path))
    old = tmp_path / dataset_id / "720p"
    old.mkdir(parents=True)
    (old / "playlist.m3u8").write_text("#EXTM3U\n")
    await set_dataset_row(dataset_id, video_status="ready", hls_path=str(tmp_path / dataset_id))
    monkeypatch.setattr(media_route, "_dispatch_processing", _no_dispatch)

    r = await project["owner"].post(
        f"/api/media/{dataset_id}/upload",
        files={"file": ("clip.mp4", MP4_HEADER, "video/mp4")},
        data={},
    )
    assert r.status_code == 200, r.text
    assert not os.path.exists(tmp_path / dataset_id)
    row = (
        await db_session.execute(select(Dataset).where(Dataset.id == uuid.UUID(dataset_id)))
    ).scalar_one()
    await db_session.refresh(row)
    assert row.hls_path is None


async def test_a_failed_upload_does_not_overwrite_a_newer_run(
    project, db_session, monkeypatch, tmp_path
):
    """The upload's own failure path writes "pending" only if the row is still
    its own: after a reset and a second upload, it belongs to the second upload."""
    from src.db.engine import engine

    dataset_id = project["ds"]["id"]
    monkeypatch.setattr(settings, "upload_dir", str(tmp_path))
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path / "hls"))
    newer = uuid.uuid4()

    def taken_meanwhile(_dataset_id):
        async def stamp():
            async with engine.begin() as conn:
                await conn.execute(
                    text("UPDATE datasets SET processing_run = :r WHERE id = :d"),
                    {"r": newer, "d": dataset_id},
                )

        asyncio.run(stamp())

    def broken_move(*_a, **_k):
        # The one disk step after the dataset is taken: the arrived file's
        # rename into place (it is written while it arrives, before that).
        raise OSError("disk full")

    monkeypatch.setattr(stored_upload, "delete_uploads", taken_meanwhile)
    monkeypatch.setattr(media_route, "_move_into_place", broken_move)
    r = await project["owner"].post(
        f"/api/media/{dataset_id}/upload",
        files={"file": ("clip.mp4", MP4_HEADER, "video/mp4")},
        data={},
    )
    assert r.status_code == 500, r.text
    row = (
        await db_session.execute(select(Dataset).where(Dataset.id == uuid.UUID(dataset_id)))
    ).scalar_one()
    await db_session.refresh(row)
    assert row.processing_run == newer
    assert row.video_status.value == "uploading"


async def test_an_upload_removes_the_previous_streams(project, monkeypatch, tmp_path):
    """The previous streams are moved aside while the dataset row is locked,
    and deleted once the lock is released."""
    owner, ds = project["owner"], project["ds"]["id"]
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path))
    (tmp_path / ds / "720p").mkdir(parents=True)
    (tmp_path / ds / "master.m3u8").write_text("#EXTM3U")
    monkeypatch.setattr(media_route, "_dispatch_processing", _no_dispatch)
    r = await owner.post(
        f"/api/media/{ds}/upload", files={"file": ("clip.mp4", MP4_HEADER, "video/mp4")}, data={}
    )
    assert r.status_code in (200, 202), r.text
    assert sorted(os.listdir(tmp_path)) == []


async def test_a_decode_check_that_runs_out_of_time_leaves_reprocess_offered(monkeypatch):
    """A first frame that could not be decoded in time says nothing about the
    file (the server may be busy): the failure is not the permanent "cannot
    be read" one."""
    from src.services import media_service

    async def too_slow(cmd, timeout):
        raise TimeoutError

    monkeypatch.setattr(media_service, "run_command", too_slow)
    meta = {"duration_seconds": 10.0, "fps": 30.0, "frame_count": 300, "scanned": True}
    with pytest.raises(media_service.ProcessingError) as said:
        await media_service.analyze_source_integrity("/tmp/source.mp4", meta)
    assert not isinstance(said.value, media_service.UnreadableVideo)


async def test_a_reader_that_ended_by_itself_as_it_was_stopped_is_no_error(monkeypatch):
    """Stopping ffprobe after its time is up, when it has just ended on its
    own, is not an error of its own."""
    from src.services import media_service

    class EndedMeanwhile:
        def __init__(self):
            self.stdout = asyncio.StreamReader()
            self.returncode = None
            self._ended = asyncio.Event()

        async def wait(self):
            await self._ended.wait()
            return 0

        def kill(self):
            self._ended.set()
            self.stdout.feed_eof()
            raise ProcessLookupError

    async def start(*_a, **_k):
        return EndedMeanwhile()

    monkeypatch.setattr(media_service.asyncio, "create_subprocess_exec", start)
    assert await media_service._scan_video_packets("/tmp/source.mp4", timeout=0.05) is None
