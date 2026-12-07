"""Pure-logic tests for the HLS quality-ladder builder (no database, no ffmpeg).

The ladder rules are correctness-critical: the 720p rung is the annotation
coordinate space and must ALWAYS exist, and an opt-in high rung must never
upscale a smaller source.
"""

import asyncio
import os

import pytest

from src.services.annotation_space import even_scaled_width
from src.services.media_service import (
    BASE_QUALITIES,
    _remove_stale_rungs,
    build_hls_ladder,
    rung_timeout_seconds,
)


def heights(ladder):
    return [q["height"] for q in ladder]


# ── build_hls_ladder ──


def test_default_quality_is_the_unchanged_base_ladder():
    assert heights(build_hls_ladder(None, 2160)) == [360, 720]
    assert heights(build_hls_ladder("720p", 2160)) == [360, 720]


def test_base_ladder_always_present_even_for_tiny_sources():
    # Sources below 720p still get both base rungs: the 720 rung is the
    # annotation space and is upscaled if needed.
    assert heights(build_hls_ladder(None, 480)) == [360, 720]
    assert heights(build_hls_ladder("2160p", 480)) == [360, 720]


def test_1080_added_for_a_tall_enough_source():
    assert heights(build_hls_ladder("1080p", 2160)) == [360, 720, 1080]
    assert heights(build_hls_ladder("1080p", 1080)) == [360, 720, 1080]


def test_1080_not_added_when_source_is_too_small():
    # 800-tall source: a 1080 rung would upscale, so base rungs only.
    assert heights(build_hls_ladder("1080p", 800)) == [360, 720]


def test_2160_added_for_a_4k_source():
    assert heights(build_hls_ladder("2160p", 2160)) == [360, 720, 2160]


def test_2160_falls_back_to_1080_for_a_1440_source():
    # The requested rung would upscale; the tallest supported extra rung wins.
    assert heights(build_hls_ladder("2160p", 1440)) == [360, 720, 1080]


def test_unknown_source_height_is_conservative():
    assert heights(build_hls_ladder("2160p", None)) == [360, 720]
    assert heights(build_hls_ladder("1080p", 0)) == [360, 720]


def test_unknown_quality_string_is_ignored():
    assert heights(build_hls_ladder("4k", 2160)) == [360, 720]
    assert heights(build_hls_ladder("original", 2160)) == [360, 720]


def test_bitrates_stay_monotonic_with_height():
    # The editor pins to the highest-BITRATE level and treats it as the top
    # rendition; a taller rung with a lower bitrate would mispin.
    for quality, source in [("1080p", 2160), ("2160p", 2160)]:
        ladder = build_hls_ladder(quality, source)
        rates = [int(q["bitrate"].replace("k", "")) for q in ladder]
        assert rates == sorted(rates)
        assert heights(ladder) == sorted(heights(ladder))


def test_ladder_entries_are_copies():
    # Mutating a returned rung must not corrupt the module-level tables.
    ladder = build_hls_ladder("1080p", 2160)
    ladder[0]["height"] = 999
    assert BASE_QUALITIES[0]["height"] == 360


# ── even_scaled_width ──


def test_even_scaled_width_matches_ffmpeg_scale_minus_2():
    # Exact-division cases.
    assert even_scaled_width(720, 3840, 2160) == 1280
    assert even_scaled_width(720, 1920, 1080) == 1280
    # ffmpeg rounds half the width to the nearest integer, then doubles it
    # (av_rescale), which can round up. These expected values are verified
    # against ffmpeg 8.0.
    assert even_scaled_width(720, 1080, 1920) == 406  # portrait; naive gives 404
    assert even_scaled_width(720, 1439, 1080) == 960  # naive gives 958
    assert even_scaled_width(720, 1437, 1080) == 958


def test_even_scaled_width_unknown_dims():
    assert even_scaled_width(720, None, 1080) is None
    assert even_scaled_width(720, 1920, None) is None
    assert even_scaled_width(720, 0, 0) is None


# ── _remove_stale_rungs ──


def _mk_rung(base, name):
    d = os.path.join(base, name)
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, "playlist.m3u8"), "w") as f:
        f.write("#EXTM3U\n")
    return d


def test_stale_high_rung_is_removed_on_downgrade(tmp_path):
    # Previous transcode produced a 2160p rung; new ladder is base-only. The
    # stale rung (with the old video) must be deleted, or verification would
    # fail the new upload against the old rung's duration.
    base = str(tmp_path)
    for name in ("360p", "720p", "2160p"):
        _mk_rung(base, name)
    _remove_stale_rungs(base, {"360p", "720p"})
    assert sorted(os.listdir(base)) == ["360p", "720p"]


def test_current_rungs_and_files_survive(tmp_path):
    base = str(tmp_path)
    for name in ("360p", "720p", "1080p"):
        _mk_rung(base, name)
    # Root-level files (master.m3u8, thumbnail) are never touched.
    with open(os.path.join(base, "master.m3u8"), "w") as f:
        f.write("#EXTM3U\n")
    _remove_stale_rungs(base, {"360p", "720p", "1080p"})
    assert sorted(os.listdir(base)) == ["1080p", "360p", "720p", "master.m3u8"]


def test_remove_stale_rungs_missing_dir_is_noop(tmp_path):
    _remove_stale_rungs(str(tmp_path / "does-not-exist"), {"360p"})


# ── Rung reuse (incremental quality change) ──────────────────────────────────


def test_rung_is_complete_requires_endlist_and_segments(tmp_path):
    """A rung is reusable only when ffmpeg finished it: playlist closed with
    ENDLIST plus at least one segment. Partial output must never be reused."""
    from src.services.media_service import rung_is_complete

    rung = tmp_path / "720p"
    rung.mkdir()
    # No playlist at all.
    assert rung_is_complete(str(rung)) is False
    # Playlist without ENDLIST (interrupted encode).
    (rung / "playlist.m3u8").write_text("#EXTM3U\n#EXTINF:4.0,\nseg_0000.ts\n")
    (rung / "seg_0000.ts").write_bytes(b"x")
    assert rung_is_complete(str(rung)) is False
    # Finished playlist + segment: reusable.
    (rung / "playlist.m3u8").write_text("#EXTM3U\n#EXTINF:4.0,\nseg_0000.ts\n#EXT-X-ENDLIST\n")
    assert rung_is_complete(str(rung)) is True
    # Finished playlist but segments deleted: not reusable.
    (rung / "seg_0000.ts").unlink()
    assert rung_is_complete(str(rung)) is False


def test_rung_timeout_follows_the_configured_budget(monkeypatch):
    """One budget, scaled per rung, so raising the upload limit can raise the
    encode budget with it instead of keeping a 1 h limit behind a 50 GB allowance."""
    from src.config import settings as app_settings

    monkeypatch.setattr(app_settings, "transcode_timeout_seconds", 1800)
    assert rung_timeout_seconds({"name": "720p"}) == 1800.0
    # 4K is far slower per second of video, so it asks for double.
    assert rung_timeout_seconds({"name": "2160p", "timeout_scale": 2.0}) == 3600.0


def test_a_long_video_gets_time_in_proportion_to_its_length(monkeypatch):
    """A long video gets time in proportion to its length. A flat hour would
    fail a several-hour recording after the whole wait, however large the
    upload limit."""
    from src.config import settings as app_settings

    monkeypatch.setattr(app_settings, "transcode_timeout_seconds", 3600)
    # Up to ten minutes of video, the configured floor is the larger.
    assert rung_timeout_seconds({"name": "720p"}, 300) == 3600.0
    # A three-hour recording: six seconds per second of video.
    assert rung_timeout_seconds({"name": "720p"}, 3 * 3600) == 3 * 3600 * 6.0
    # 4K still asks for double.
    assert rung_timeout_seconds({"name": "2160p", "timeout_scale": 2.0}, 3 * 3600) == (
        3 * 3600 * 12.0
    )
    # No usable length: the floor.
    assert rung_timeout_seconds({"name": "720p"}, None) == 3600.0
    assert rung_timeout_seconds({"name": "720p"}, 0) == 3600.0


def test_a_length_the_file_claims_cannot_lift_the_limit_without_end(monkeypatch):
    """The length is read from the uploaded file's own header, which can
    contain any value, so the limit has a ceiling: an encode that hangs must
    still be stopped eventually."""
    from src.config import settings as app_settings

    monkeypatch.setattr(app_settings, "transcode_timeout_seconds", 3600)
    assert rung_timeout_seconds({"name": "720p"}, 10**9) == 24 * 3600.0
    # The operator's own floor still goes higher, being a setting, not a header.
    monkeypatch.setattr(app_settings, "transcode_timeout_seconds", 30 * 3600)
    assert rung_timeout_seconds({"name": "720p"}, 10**9) == 30 * 3600.0


async def test_the_encoder_is_given_the_videos_length(tmp_path, monkeypatch):
    """The rule above only helps if the transcode passes the length on."""
    from src.config import settings as app_settings
    from src.services import media_service

    monkeypatch.setattr(app_settings, "hls_dir", str(tmp_path))
    asked: list[float | None] = []

    def recording_timeout(q, duration_seconds=None):
        asked.append(duration_seconds)
        return 60.0

    class _StoppedFfmpeg:
        def __init__(self):
            self.stdout = asyncio.StreamReader()
            self.stdout.feed_eof()
            self.stderr = asyncio.StreamReader()
            self.stderr.feed_data(b"Invalid data found when processing input\n")
            self.stderr.feed_eof()
            self.returncode = None

        async def wait(self):
            self.returncode = 1
            return 1

        def kill(self):
            pass

    async def fake_exec(*_cmd, **_kw):
        return _StoppedFfmpeg()

    monkeypatch.setattr(media_service, "rung_timeout_seconds", recording_timeout)
    monkeypatch.setattr(media_service.asyncio, "create_subprocess_exec", fake_exec)
    with pytest.raises(RuntimeError):
        await media_service.transcode_to_hls(
            "/tmp/source.mp4",
            "aaaaaaaa-0000-4000-8000-0000000000aa",
            source_width=1920,
            source_height=1080,
            duration_seconds=4 * 3600.0,
        )
    assert asked == [4 * 3600.0]
