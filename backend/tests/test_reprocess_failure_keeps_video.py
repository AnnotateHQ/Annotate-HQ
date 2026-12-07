"""A failed reprocess must not take a working video away.

Reprocessing re-encodes the stored source, usually to add a taller view-only
rung (1080p/2160p) to a dataset people are already annotating. When that one
encode fails (out of time, out of disk), the finished 360p and 720p rungs stay
and the dataset keeps its video. Deleting the whole stream directory would
leave it in "error" with no video until someone rebuilt it from scratch. The
reason shown is taken from the end of ffmpeg's output, where the error is,
not from its start, which is the version and build banner.
"""

import asyncio
import os

import pytest

from src.config import settings
from src.services import media_service, video_pipeline

BANNER = b"ffmpeg version 6.1 Copyright (c) the FFmpeg developers\n" * 40


def _finished_rung(base, name):
    d = base / name
    d.mkdir(parents=True)
    (d / "playlist.m3u8").write_text("#EXTM3U\n#EXTINF:4,\nseg_0000.ts\n#EXT-X-ENDLIST\n")
    (d / "seg_0000.ts").write_bytes(b"\x47" * 188)


def _servable_set(hls_dir, dataset_id):
    base = hls_dir / dataset_id
    for rung in ("360p", "720p"):
        _finished_rung(base, rung)
    (base / "master.m3u8").write_text("#EXTM3U\n")
    return base


class _FailingFfmpeg:
    """Stands in for an ffmpeg that dies: no progress, an error at the end of a
    long stderr, exit status 1."""

    def __init__(self, stderr: bytes):
        self.stdout = asyncio.StreamReader()
        self.stdout.feed_eof()
        self.stderr = asyncio.StreamReader()
        self.stderr.feed_data(stderr)
        self.stderr.feed_eof()
        self.returncode = None

    async def wait(self):
        self.returncode = 1
        return 1

    def kill(self):
        pass


@pytest.fixture
def hls_dir(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path))
    return tmp_path


async def test_a_failed_upgrade_removes_only_the_rung_it_was_building(hls_dir, monkeypatch):
    ds = "aaaaaaaa-0000-4000-8000-000000000001"
    base = _servable_set(hls_dir, ds)

    async def fake_exec(*_cmd, **_kw):
        return _FailingFfmpeg(BANNER + b"Error writing trailer: No space left on device\n")

    monkeypatch.setattr(media_service.asyncio, "create_subprocess_exec", fake_exec)
    with pytest.raises(RuntimeError) as exc:
        await media_service.transcode_to_hls(
            "/tmp/source.mp4",
            ds,
            stream_quality="1080p",
            source_width=1920,
            source_height=1080,
            reuse_existing=True,
        )
    message = str(exc.value)
    # The reason is at the end of ffmpeg's output, and that end is kept.
    assert message.rstrip().endswith("No space left on device"), message
    assert media_service.rung_is_complete(str(base / "360p"))
    assert media_service.rung_is_complete(str(base / "720p"))
    assert not (base / "1080p").exists()


async def test_a_failed_full_rebuild_still_clears_the_directory(hls_dir, monkeypatch):
    """Without reuse every rung is being rewritten, so a half-done mix of old
    and new rungs must not be left behind."""
    ds = "aaaaaaaa-0000-4000-8000-000000000002"
    base = _servable_set(hls_dir, ds)

    async def fake_exec(*_cmd, **_kw):
        return _FailingFfmpeg(b"Invalid data found when processing input\n")

    monkeypatch.setattr(media_service.asyncio, "create_subprocess_exec", fake_exec)
    with pytest.raises(RuntimeError):
        await media_service.transcode_to_hls(
            "/tmp/source.mp4", ds, source_width=1920, source_height=1080
        )
    assert not base.exists()


async def test_a_failed_upgrade_keeps_the_level_it_was_replacing(hls_dir, monkeypatch):
    """Switching 1080p to 2160p: 1080p leaves the ladder, but only once the
    2160p encode has worked. Removed first, a failed upgrade would leave a
    master playlist naming a level that no longer exists."""
    ds = "aaaaaaaa-0000-4000-8000-000000000003"
    base = _servable_set(hls_dir, ds)
    _finished_rung(base, "1080p")

    async def fake_exec(*_cmd, **_kw):
        return _FailingFfmpeg(b"Conversion failed!\n")

    monkeypatch.setattr(media_service.asyncio, "create_subprocess_exec", fake_exec)
    with pytest.raises(RuntimeError):
        await media_service.transcode_to_hls(
            "/tmp/source.mp4",
            ds,
            stream_quality="2160p",
            source_width=3840,
            source_height=2160,
            reuse_existing=True,
        )
    assert media_service.rung_is_complete(str(base / "1080p"))
    assert not (base / "2160p").exists()


async def test_a_failure_message_names_no_server_path(hls_dir, monkeypatch):
    """The message is shown on the dataset card to everyone in the workspace."""
    ds = "aaaaaaaa-0000-4000-8000-000000000004"
    source = f"{settings.upload_dir}/{ds}_abcd1234_clip.mp4"

    async def fake_exec(*_cmd, **_kw):
        return _FailingFfmpeg(f"{source}: Invalid data found when processing input\n".encode())

    monkeypatch.setattr(media_service.asyncio, "create_subprocess_exec", fake_exec)
    with pytest.raises(RuntimeError) as exc:
        await media_service.transcode_to_hls(source, ds, source_width=1920, source_height=1080)
    message = str(exc.value)
    assert "Invalid data found" in message
    assert settings.upload_dir not in message
    assert ds not in message


# ── Rebuilds beside the streams being played ──


async def test_a_rebuild_never_writes_into_the_files_being_played(tmp_path):
    """Finished rungs are shared with the rebuild as hard links; a rung that
    is not finished, and the master playlist, are not shared at all, since the
    rebuild writes them again and a link would rewrite the live file."""
    live = tmp_path / "ds"
    done = live / "360p"
    done.mkdir(parents=True)
    (done / "playlist.m3u8").write_text("#EXTM3U\n#EXT-X-ENDLIST\n")
    (done / "seg_0000.ts").write_bytes(b"\x47" * 188)
    half = live / "720p"
    half.mkdir()
    (half / "playlist.m3u8").write_text("#EXTM3U\n")
    (half / "seg_0000.ts").write_bytes(b"\x47" * 188)
    (live / "master.m3u8").write_text("#EXTM3U\n")

    side = tmp_path / "ds.rebuild"
    video_pipeline._link_finished_rungs(str(live), str(side))
    assert (side / "360p" / "seg_0000.ts").exists()
    assert not (side / "720p").exists()
    assert not (side / "master.m3u8").exists()


async def test_a_swap_that_fails_halfway_puts_the_old_streams_back(tmp_path, monkeypatch):
    live = tmp_path / "ds"
    live.mkdir()
    (live / "master.m3u8").write_text("old")
    real_rename = os.rename

    def flaky(src, dst):
        if str(src).endswith(".rebuild"):
            raise OSError("disk went away")
        real_rename(src, dst)

    monkeypatch.setattr(video_pipeline.os, "rename", flaky)
    with pytest.raises(OSError, match="disk went away"):
        video_pipeline._swap_in(str(tmp_path / "ds.rebuild"), str(live))
    assert (live / "master.m3u8").read_text() == "old"


async def test_ffmpeg_messages_keep_words_that_match_a_relative_folder(monkeypatch):
    from src.services import media_service

    monkeypatch.setattr(settings, "hls_dir", "hls")
    monkeypatch.setattr(settings, "upload_dir", "/srv/uploads")
    out = media_service._stderr_tail(b"[hls @ 0x1] /srv/uploads/x.mp4: bad", limit=200)
    assert "[hls @ 0x1]" in out
    assert "/srv/uploads" not in out


async def test_a_rebuild_clears_what_killed_runs_left_beside_the_streams(tmp_path):
    """A worker killed part way (by an upgrade, or the memory ceiling) leaves
    its build folder and a swap's old copy behind, gigabytes each at 4K, so
    the next rebuild clears them."""
    from src.services.video_pipeline import _clear_leftovers

    live = tmp_path / "ds"
    for name in (
        "ds",
        "ds.rebuild-mine",
        "ds.rebuild-dead",
        "ds.old",
        "ds.scan-dead",
        "other.old",
        "ds.rebuild-replaced-abc",
    ):
        (tmp_path / name).mkdir()

    _clear_leftovers(str(live), str(tmp_path / "ds.rebuild-mine"))
    left = sorted(p.name for p in tmp_path.iterdir())
    # The streams, this run's own folder, another dataset's, and a folder an
    # upload may still need to put the previous video back stay; the rest goes.
    assert left == ["ds", "ds.rebuild-mine", "ds.rebuild-replaced-abc", "other.old"]


def test_deleting_a_dataset_removes_every_folder_its_runs_made(tmp_path, monkeypatch):
    from src.config import settings
    from src.services import dataset_service

    monkeypatch.setattr(settings, "hls_dir", str(tmp_path))
    monkeypatch.setattr(settings, "upload_dir", str(tmp_path / "uploads"))
    for name in (
        "ds",
        "ds.old",
        "ds.rebuild-abc",
        "ds.rebuild-replaced-abc",
        "ds.scan-abc",
        "other.scan-abc",
    ):
        (tmp_path / name).mkdir()

    dataset_service.purge_dataset_files("ds")
    assert sorted(p.name for p in tmp_path.iterdir()) == ["other.scan-abc"]
