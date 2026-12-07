"""The media services' small helpers: running ffmpeg, reading frames for the
workers, the uploads folder, and the API's record of thumbnails asked for."""

import asyncio
import os
import sys
import tempfile
import time
from fractions import Fraction

import pytest

from src.config import settings
from src.routes import media as media_route
from src.services import media_service, stored_upload, stream_frames, video_pipeline
from src.services.stream_frames import Segment, StreamInfo, StreamUnreadable

SLEEPER = [sys.executable, "-c", "import time; time.sleep(30)"]


@pytest.fixture
def started(monkeypatch) -> list:
    """Every process the media services start, kept for the test to look at."""
    procs: list = []
    real = asyncio.create_subprocess_exec

    async def recording(*args, **kwargs):
        proc = await real(*args, **kwargs)
        procs.append(proc)
        return proc

    monkeypatch.setattr(media_service.asyncio, "create_subprocess_exec", recording)
    return procs


async def test_a_command_past_its_time_is_killed(started):
    began = time.monotonic()
    with pytest.raises(TimeoutError):
        await media_service.run_command(SLEEPER, timeout=0.5)
    assert time.monotonic() - began < 10
    assert started[0].returncode is not None, "the process was left running"


async def test_a_cancelled_command_is_killed(started):
    task = asyncio.create_task(media_service.run_command(SLEEPER, timeout=60))
    while not started:
        await asyncio.sleep(0.05)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert started[0].returncode is not None, "the process was left running"


async def test_a_stuck_frame_read_is_stopped_with_an_error(started, monkeypatch, tmp_path):
    """A decode that never ends is stopped after a time limit, with an error,
    so it cannot keep the tracker waiting forever while renewing its run's lease."""
    monkeypatch.setattr(stream_frames, "READ_SECONDS", 0.5)
    monkeypatch.setattr(stream_frames, "READ_SECONDS_PER_FRAME", 0.0)
    monkeypatch.setattr(stream_frames, "frames_command", lambda *_a: SLEEPER)
    folders: list[str] = []
    real_mkdtemp = tempfile.mkdtemp

    def mkdtemp(**kwargs):
        folders.append(real_mkdtemp(dir=str(tmp_path), **kwargs))
        return folders[-1]

    monkeypatch.setattr(stream_frames.tempfile, "mkdtemp", mkdtemp)
    info = StreamInfo(str(tmp_path), Fraction(30), 64, 48, (Segment("seg_0000.ts", 0, 30),))
    with pytest.raises(StreamUnreadable, match="took too long"):
        await stream_frames.read_frames(info, 0, 3)
    assert started[0].returncode is not None, "ffmpeg was left running"
    assert folders, "the frames folder was left behind"
    assert not os.path.exists(folders[0]), "the frames folder was left behind"


def test_the_uploads_folder_is_read_newest_first(tmp_path, monkeypatch):
    ds = "11111111-2222-3333-4444-555555555555"
    monkeypatch.setattr(settings, "upload_dir", str(tmp_path))
    assert stored_upload.upload_paths(ds) == []
    assert stored_upload.newest_upload(ds) is None
    assert stored_upload.video_version(ds) is None
    old = tmp_path / f"{ds}_aaaa1111_old.mp4"
    new = tmp_path / f"{ds}_bbbb2222_new.mp4"
    other = tmp_path / "99999999-2222-3333-4444-555555555555_cccc3333_x.mp4"
    incoming = tmp_path / ".incoming-0123"
    for path in (old, new, other, incoming):
        path.write_bytes(b"x")
    os.utime(old, (1_000_000, 1_000_000))
    assert stored_upload.upload_paths(ds) == [str(new), str(old)]
    assert stored_upload.video_version(ds) == "bbbb2222"
    stored_upload.delete_uploads(ds)
    assert sorted(p.name for p in tmp_path.iterdir()) == [incoming.name, other.name]


def test_a_new_upload_path_has_a_token_of_its_own(tmp_path, monkeypatch):
    ds = "11111111-2222-3333-4444-555555555555"
    monkeypatch.setattr(settings, "upload_dir", str(tmp_path / "made"))
    first = stored_upload.new_upload_path(ds, "clip.mp4")
    second = stored_upload.new_upload_path(ds, "clip.mp4")
    assert os.path.isdir(tmp_path / "made")
    assert first != second
    assert os.path.basename(first).startswith(f"{ds}_")
    assert first.endswith("_clip.mp4")


async def test_thumbnail_asks_older_than_the_wait_are_forgotten(monkeypatch):
    """Entries older than the wait are dropped, so the record of thumbnails
    asked for does not grow by one entry per dataset for as long as the API
    process runs."""
    from src.workers import video_tasks

    class _Task:
        @staticmethod
        def apply_async(args, retry):
            pass

    monkeypatch.setattr(video_tasks, "make_thumbnail_task", _Task)
    long_ago = time.monotonic() - media_route._THUMBNAIL_RETRY_SECONDS - 1
    monkeypatch.setattr(media_route, "_thumbnail_requested", {"a": long_ago})
    await media_route._request_thumbnail("b")
    assert set(media_route._thumbnail_requested) == {"b"}
    await media_route._request_thumbnail("c")
    assert set(media_route._thumbnail_requested) == {"b", "c"}


# ── Thumbnails asked of the worker, and frame timing ──


async def test_a_missing_thumbnail_is_asked_of_the_worker_not_decoded_here(
    project, monkeypatch, tmp_path, set_dataset_row
):
    """The API has the sign-in key and the main database account, so it does
    not decode uploaded files. A missing thumbnail is asked of the video
    worker, at most once per ten minutes, and the request answers 404 meanwhile."""
    from src.workers import video_tasks

    dataset_id = project["ds"]["id"]
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path / "hls"))
    await set_dataset_row(dataset_id, video_status="ready")
    monkeypatch.setattr(media_route, "_thumbnail_requested", {})
    queued, decoded = [], []

    class _Task:
        @staticmethod
        def apply_async(args, retry):
            queued.append(args)

    async def _decode(*_a):
        decoded.append(1)
        return True

    monkeypatch.setattr(video_tasks, "make_thumbnail_task", _Task)
    monkeypatch.setattr(video_pipeline, "generate_thumbnail", _decode)
    for _ in range(3):
        r = await project["owner"].get(f"/api/media/{dataset_id}/thumbnail")
        assert r.status_code == 404
    assert queued == [(dataset_id,)]
    assert decoded == []


def test_an_avi_missing_one_slot_is_not_variable_rate():
    """An ffmpeg AVI leaves an empty chunk for a skipped frame, which ffprobe
    does not list: 120 pictures over 121 slots read as a variable 29.752 fps."""
    from src.services import media_service
    from src.services.media_service import PacketScan, _stream_timing

    thirty = media_service.parse_rate("30/1")
    scan = PacketScan(120, 0, 0, 0.0, 121 / 30, 2 / 30, 0.0, 1 / 30, 0.0)
    t = _stream_timing(scan, [thirty], 121, None, None)
    assert (t["rate"], t["vfr"], t["frame_count"]) == ("30/1", False, 120), t
    # A phone dropping one frame in 25 is still variable.
    phone = PacketScan(1728, 0, 0, 0.0, 60.0, 2 / 30, 0.0, 1 / 30, 0.0)
    assert _stream_timing(phone, [thirty], 0, None, None)["vfr"] is True


@pytest.mark.parametrize("name", ["../other/seg.ts", "a|b.ts", "/etc/passwd", "file:x.ts", ".x.ts"])
def test_a_playlist_naming_a_file_outside_its_folder_is_refused(name):
    """Segment names are joined for ffmpeg's concat input: each must be a
    plain file name of the rung's folder."""
    playlist = f"#EXTM3U\n#EXTINF:1.0,\n{name}\n#EXT-X-ENDLIST\n"
    with pytest.raises(StreamUnreadable):
        stream_frames.parse_playlist(playlist, Fraction(30))
    stream_frames.parse_playlist(playlist.replace(name, "seg_0000.ts"), Fraction(30))
