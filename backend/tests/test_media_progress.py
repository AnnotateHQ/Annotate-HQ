"""Transcode progress reporting: parsing ffmpeg's -progress stream.

No ffmpeg and no database: the pump is fed a canned stdout and the sink is a
list. These tests check that progress is only informational: it may be wrong,
absent, or raise, and none of that may disturb the encode underneath.
"""

import asyncio

import pytest

from src.services.media_service import _pump_ffmpeg_progress, _report


def reader(text: str) -> asyncio.StreamReader:
    """A StreamReader pre-loaded with ffmpeg-style output, already at EOF."""
    r = asyncio.StreamReader()
    r.feed_data(text.encode())
    r.feed_eof()
    return r


async def pump(text: str, *, duration=100.0, done_before=0.0, share=1.0) -> list[float]:
    seen: list[float] = []

    async def sink(fraction: float) -> None:
        seen.append(fraction)

    await _pump_ffmpeg_progress(
        reader(text),
        duration_seconds=duration,
        sink=sink,
        done_before=done_before,
        share=share,
    )
    return seen


# ── parsing ──


async def test_out_time_us_becomes_a_fraction_of_the_source_duration():
    # 25s into a 100s source is a quarter done.
    assert await pump("out_time_us=25000000\n") == [pytest.approx(0.25)]


async def test_out_time_ms_is_read_as_microseconds_too():
    # Older ffmpeg builds emit out_time_ms containing microseconds despite the
    # name. Reading it as milliseconds would report 0% for the whole encode.
    assert await pump("out_time_ms=50000000\n") == [pytest.approx(0.5)]


async def test_other_progress_keys_are_ignored():
    lines = "frame=120\nfps=30\nbitrate=1200kbits/s\nspeed=1.2x\nprogress=continue\n"
    assert await pump(lines) == []


async def test_unparseable_position_is_skipped_not_guessed():
    assert await pump("out_time_us=N/A\nout_time_us=\nout_time_us=60000000\n") == [
        pytest.approx(0.6)
    ]


async def test_overshooting_the_duration_never_exceeds_the_rung():
    # ffmpeg can report a position past the probed duration; the bar must not
    # go past the end of its rung into the next one's range.
    assert await pump("out_time_us=250000000\n", done_before=0.5, share=0.5) == [pytest.approx(1.0)]


async def test_negative_positions_never_dip_below_the_rung_floor():
    # Sources with a negative start pts report negative positions for the first
    # frames. Rung 2 of 2 must start at 50%, not tick backwards into rung 1.
    seen = await pump("out_time_us=-80000\nout_time_us=50000000\n", done_before=0.5, share=0.5)
    assert seen[0] == pytest.approx(0.5)
    assert all(f >= 0.5 for f in seen)


# ── how often it publishes ──


async def test_only_visible_movement_is_published():
    # Ten lines a tenth of a percent apart: one report, not ten. Each one is a
    # database write, and nobody can see 0.1%.
    lines = "".join(f"out_time_us={i * 100_000}\n" for i in range(1, 11))
    assert len(await pump(lines)) <= 1


async def test_steady_progress_is_published_as_it_moves():
    lines = "".join(f"out_time_us={s * 1_000_000}\n" for s in (10, 20, 30, 40))
    assert await pump(lines) == [
        pytest.approx(0.1),
        pytest.approx(0.2),
        pytest.approx(0.3),
        pytest.approx(0.4),
    ]


async def test_a_rungs_progress_is_scoped_to_its_share_of_the_ladder():
    # Second rung of three: its own 0% and 100% are the ladder's 33% and 67%.
    seen = await pump("out_time_us=0\nout_time_us=100000000\n", done_before=1 / 3, share=1 / 3)
    assert seen[-1] == pytest.approx(2 / 3)
    assert all(1 / 3 <= f <= 2 / 3 for f in seen)


# ── degrading quietly ──


async def test_unknown_duration_reports_nothing_rather_than_a_wrong_number():
    for duration in (None, 0.0, -1.0):
        assert await pump("out_time_us=25000000\n", duration=duration) == []


async def test_unknown_duration_still_drains_stdout_to_eof():
    # ffmpeg is always started with `-progress pipe:1`. If the pump stopped
    # reading just because it cannot report, the pipe's OS buffer would fill
    # after a few minutes and ffmpeg would block mid-encode, and the job would
    # then fail with a timeout for no visible reason. So the pump keeps
    # consuming the stream even when it cannot report.
    for duration in (None, 0.0):
        r = reader("out_time_us=1\n" * 5000)
        await _pump_ffmpeg_progress(
            r, duration_seconds=duration, sink=None, done_before=0.0, share=1.0
        )
        assert r.at_eof()


async def test_no_sink_still_drains_stdout_to_eof():
    r = reader("out_time_us=25000000\nout_time_us=50000000\n")
    await _pump_ffmpeg_progress(r, duration_seconds=100.0, sink=None, done_before=0.0, share=1.0)
    assert r.at_eof()


async def test_a_sink_that_raises_does_not_stop_the_transcode():
    async def angry(_fraction: float) -> None:
        raise RuntimeError("database went away")

    # The pump keeps reading and returns normally; the caller is never told.
    await _pump_ffmpeg_progress(
        reader("out_time_us=25000000\nout_time_us=50000000\n"),
        duration_seconds=100.0,
        sink=angry,
        done_before=0.0,
        share=1.0,
    )


async def test_no_sink_is_not_an_error():
    await _report(None, 0.5)
    await _pump_ffmpeg_progress(
        reader("out_time_us=25000000\n"),
        duration_seconds=100.0,
        sink=None,
        done_before=0.0,
        share=1.0,
    )


async def test_report_clamps_to_the_zero_one_range():
    seen: list[float] = []

    async def sink(fraction: float) -> None:
        seen.append(fraction)

    await _report(sink, 1.4)
    await _report(sink, -0.2)
    assert seen == [1.0, 0.0]


# ── the run's check that it still owns the dataset ──


async def test_progress_is_published_after_a_while_even_without_movement(monkeypatch):
    """Publishing progress is where the run notices that a Reset or a new
    upload has replaced it, so progress is also published after a while,
    moving or not, and when the duration is unknown. Published only at each 1%
    of the ladder, a 4K rung of a long video could go on for minutes after a
    Reset."""
    from src.services import media_service

    monkeypatch.setattr(media_service, "_FENCE_CHECK_SECONDS", 0)
    same = "out_time_us=25000000\nout_time_us=25000001\nout_time_us=25000002\n"
    assert len(await pump(same)) == 3
    assert await pump("frame=1\nframe=2\n", duration=None, done_before=0.5) == [0.5, 0.5]


async def test_a_replaced_run_is_stopped_by_that_check(monkeypatch):
    from src.services import media_service

    monkeypatch.setattr(media_service, "_FENCE_CHECK_SECONDS", 0)

    async def replaced(_fraction: float) -> None:
        raise media_service.TranscodeAborted()

    with pytest.raises(media_service.TranscodeAborted):
        await _pump_ffmpeg_progress(
            reader("frame=1\n"), duration_seconds=None, sink=replaced, done_before=0.0, share=1.0
        )


async def test_a_replaced_run_touches_no_folder(tmp_path):
    """A run replaced during its checks of the source (by a Reset, then a new
    upload) checks that it still owns the dataset before it clears or writes
    any stream folder, so it never touches the newer run's streams."""
    from src.services import media_service

    newer = tmp_path / "ds" / "1080p"
    newer.mkdir(parents=True)
    (newer / "playlist.m3u8").write_text("#EXTM3U\n")

    async def replaced(_fraction: float) -> None:
        raise media_service.TranscodeAborted()

    with pytest.raises(media_service.TranscodeAborted):
        await media_service.transcode_to_hls(
            str(tmp_path / "missing.mp4"),
            "ds",
            source_width=1920,
            source_height=1080,
            duration_seconds=10.0,
            on_progress=replaced,
            out_base=str(tmp_path / "ds"),
        )
    assert (newer / "playlist.m3u8").exists()
