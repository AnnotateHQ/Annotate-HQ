"""Videos with unusual properties: sound, variable frame rate, odd pixels and containers.

Each clip is made here with ffmpeg, a few frames long, and every frame encodes
its number in its brightness and colour (_CODED), so a stream can be read back
frame by frame and compared with the file it came from.
"""

import json
import os
import shutil
import subprocess
import time
from types import SimpleNamespace

import pytest

from src.config import settings
from src.services import media_service
from src.services.annotation_space import even_scaled_width
from src.services.media_service import (
    PacketScan,
    _rung_reusable,
    _stream_timing,
    analyze_source_integrity,
    extract_video_metadata,
    rung_build,
    rung_size,
    stream_frame_count,
    streamed_quality,
    transcode_to_hls,
)
from tests.helpers import needs_ffmpeg

pytestmark = needs_ffmpeg

#: Frame n: luma 16 + (n mod 20) * 10, blue chroma 16 + (n div 20) * 10.
_CODED = (
    "color=black:s=160x120:r=30,format=yuv420p,"
    "geq=lum='16+mod(N\\,20)*10':cb='16+floor(N/20)*10':cr=128"
)
_X264 = ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "10", "-pix_fmt", "yuv420p"]


def _ffmpeg(*args: str) -> None:
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *args], check=True)


def _probe(path: str, *entries: str) -> dict:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", ",".join(entries), "-of", "json", path],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    return json.loads(out)


def _codes(path: str) -> list[int]:
    """The number encoded in each decoded frame, in the order they are shown."""
    w, h = 32, 24
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", path, "-map", "0:v:0", "-fps_mode", "passthrough",
         "-vf", f"scale={w}:{h}:flags=area", "-pix_fmt", "yuv420p", "-f", "rawvideo", "-"],
        capture_output=True,
        check=True,
    ).stdout  # fmt: skip
    size, quarter = w * h * 3 // 2, (w // 2) * (h // 2)
    codes = []
    for i in range(len(raw) // size):
        frame = raw[i * size : (i + 1) * size]
        luma = sum(frame[: w * h]) / (w * h)
        blue = sum(frame[w * h : w * h + quarter]) / quarter
        codes.append(round((blue - 16) / 10) * 20 + round((luma - 16) / 10))
    return codes


def _rung(hls: str, name: str = "360p") -> tuple[str, str]:
    """A rung's directory, and its segments joined into one file."""
    rung = os.path.join(hls, name)
    with open(os.path.join(rung, "playlist.m3u8"), encoding="utf-8") as f:
        segments = [line for line in f.read().splitlines() if line and not line.startswith("#")]
    joined = os.path.join(rung, "all.ts.bin")
    with open(joined, "wb") as out:
        for seg in segments:
            with open(os.path.join(rung, seg), "rb") as f:
                out.write(f.read())
    return rung, joined


async def _stream(src: str, tmp_path, meta: dict, quality: str = "720p") -> str:
    hls = str(tmp_path / "hls")
    await transcode_to_hls(
        src,
        "ds",
        stream_quality=quality,
        source_width=meta["width"],
        source_height=meta["height"],
        duration_seconds=meta["duration_seconds"],
        out_base=hls,
        source_rate=meta["rate"],
    )
    return hls


def _assert_every_frame_once(src: str, hls: str, meta: dict) -> None:
    rung, joined = _rung(hls)
    source = _codes(src)
    assert _codes(joined) == source, "the stream's frames are not the file's, once each"
    assert meta["frame_count"] == len(source)
    assert stream_frame_count(rung, meta["rate"]) == len(source)
    kinds = [s["codec_type"] for s in _probe(joined, "stream=codec_type")["streams"]]
    assert kinds == ["video"], kinds


# ── Sound ──


async def test_a_video_with_sound_is_streamed_without_it_and_frame_exact(tmp_path):
    """The AAC track starts 21 ms before the pictures and the player counts
    from the earlier stream, so with sound every picture would come late."""
    src = str(tmp_path / "sound.mp4")
    _ffmpeg("-f", "lavfi", "-i", _CODED, "-f", "lavfi", "-i", "sine=duration=2",
            "-frames:v", "20", *_X264, "-c:a", "aac", "-shortest", src)  # fmt: skip
    meta = await extract_video_metadata(src)
    assert (meta["frame_count"], meta["fps"], meta["vfr"]) == (20, 30.0, False), meta
    _assert_every_frame_once(src, await _stream(src, tmp_path, meta), meta)


async def test_a_picture_that_starts_after_the_sound_is_not_repeated(tmp_path):
    """Sound from 0 s, the picture from 0.5 s, in Matroska: the first picture
    is shown once, not repeated to fill the gap, and there is no false "cut
    short" warning."""
    silent, late = str(tmp_path / "silent.mp4"), str(tmp_path / "late.mkv")
    _ffmpeg("-f", "lavfi", "-i", _CODED, "-frames:v", "20", *_X264, silent)
    _ffmpeg("-itsoffset", "0.5", "-i", silent, "-f", "lavfi", "-i", "sine=duration=2",
            "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", late)  # fmt: skip
    meta = await extract_video_metadata(late)
    assert meta["frame_count"] == 20, meta
    assert meta["cut_short_from"] is None, meta
    assert abs(meta["duration_seconds"] - 20 / 30) < 1e-6
    _errors, warnings = await analyze_source_integrity(late, meta)
    assert not any("cut short" in w for w in warnings), warnings
    hls = await _stream(late, tmp_path, meta)
    _assert_every_frame_once(late, hls, meta)
    _rung_dir, joined = _rung(hls)
    first = _probe(joined, "stream=start_time")["streams"][0]["start_time"]
    pts = _probe(joined, "frame=pts_time")["frames"][0]["pts_time"]
    assert float(pts) == pytest.approx(float(first)), "the first picture is not at the start"


# ── Variable frame rate ──


async def test_a_matroska_screen_recording_is_variable_rate_not_cut_short(tmp_path):
    """Matroska gives its base rate as its average, so taken at face value an
    8 s recording would look 4.1 s long and the rest could not be reached."""
    src = str(tmp_path / "screen.mkv")
    _ffmpeg("-f", "lavfi", "-i", _CODED, "-frames:v", "40",
            "-vf", "select='lt(n\\,12)+gte(n\\,52)+not(mod(n\\,10))'", "-fps_mode", "vfr",
            *_X264, src)  # fmt: skip
    meta = await extract_video_metadata(src)
    assert meta["vfr"] is True, meta
    assert meta["cut_short_from"] is None, meta
    assert meta["fps"] < meta["nominal_fps"]
    assert abs(meta["frame_count"] / meta["fps"] - meta["duration_seconds"]) < 0.01
    _errors, warnings = await analyze_source_integrity(src, meta)
    assert any("evened out" in w for w in warnings), warnings
    assert not any("cut short" in w for w in warnings), warnings
    _assert_every_frame_once(src, await _stream(src, tmp_path, meta), meta)


async def test_a_phone_that_drops_a_frame_now_and_then_keeps_every_frame(tmp_path):
    """One frame in 25 missing, 4% under the header's rate. Keeping the nominal
    rate with the file's frame count would make the end of the video
    unreachable, and re-timing by time would leave frames out or double them."""
    src = str(tmp_path / "phone.mp4")
    _ffmpeg("-f", "lavfi", "-i", _CODED, "-frames:v", "100",
            "-vf", "select='mod(n\\,25)-12'", "-fps_mode", "vfr", *_X264, src)  # fmt: skip
    meta = await extract_video_metadata(src)
    assert meta["vfr"] is True, meta
    assert meta["frame_count"] == 100, meta
    assert meta["fps"] == pytest.approx(100 / (104 / 30), abs=0.001)
    _assert_every_frame_once(src, await _stream(src, tmp_path, meta), meta)


async def test_a_browser_recording_without_a_length_is_accepted(tmp_path):
    """MediaRecorder writes no Duration and no Cues; the file is accepted, not
    refused as having "no readable duration" or "no readable frames"."""
    src = str(tmp_path / "rec.webm")
    _ffmpeg("-f", "lavfi", "-i", _CODED, "-f", "lavfi", "-i", "sine=duration=2",
            "-frames:v", "30", "-vf", "select='lt(n\\,10)+gte(n\\,30)+not(mod(n\\,5))'",
            "-fps_mode", "vfr", "-map", "0:v", "-map", "1:a", "-c:v", "libvpx", "-b:v", "1M",
            "-deadline", "realtime", "-cpu-used", "8", "-c:a", "libopus", "-live", "1",
            "-f", "webm", src)  # fmt: skip
    assert "duration" not in _probe(src, "format=duration")["format"]
    meta = await extract_video_metadata(src)
    assert meta["duration_seconds"] > 0, meta
    assert meta["frame_count"] == 30, meta
    errors, _ = await analyze_source_integrity(src, meta)
    assert errors == []
    _assert_every_frame_once(src, await _stream(src, tmp_path, meta), meta)


# ── Pixels that are not square ──


async def test_non_square_pixels_are_stored_and_streamed_as_shown(tmp_path):
    """720x480 at 32:27 is stored as it is shown. Stored as 720x480, the
    annotation space, every export and each quality would disagree with the
    picture people see."""
    from src.services.annotation_space import coordinate_space

    src = str(tmp_path / "dv.mp4")
    _ffmpeg("-f", "lavfi", "-i", _CODED, "-frames:v", "6",
            "-vf", "scale=180:120,setsar=32/27", *_X264, src)  # fmt: skip
    meta = await extract_video_metadata(src)
    assert (meta["width"], meta["height"]) == (214, 120), meta
    assert meta["coded_size"] == [180, 120]
    hls = await _stream(src, tmp_path, meta, quality="1080p")
    space = coordinate_space(SimpleNamespace(width=meta["width"], height=meta["height"]))
    for name, size in (("720p", space), ("360p", (even_scaled_width(360, 214, 120), 360))):
        _rung_dir, joined = _rung(hls, name)
        video = _probe(joined, "stream=width,height,sample_aspect_ratio")["streams"][0]
        assert (video["width"], video["height"]) == size, (name, video)
        assert video.get("sample_aspect_ratio") in (None, "1:1", "0:1"), video
    with open(os.path.join(hls, "master.m3u8"), encoding="utf-8") as f:
        assert f"RESOLUTION={space[0]}x{space[1]}" in f.read()


# ── AVI with B-frames, a truncated MP4 ──


async def test_an_avi_with_b_frames_is_read(tmp_path):
    """Every packet's pts is "N/A" there, and the file is still read rather
    than failing with "could not convert string to float: 'N/A'"."""
    src = str(tmp_path / "bframes.avi")
    _ffmpeg("-f", "lavfi", "-i", _CODED, "-frames:v", "20", "-c:v", "libx264", "-bf", "3",
            "-pix_fmt", "yuv420p", src)  # fmt: skip
    assert await media_service._video_reaches(src, 0.5) is True
    meta = await extract_video_metadata(src)
    assert meta["frame_count"] == 20, meta
    assert not meta["vfr"], meta
    _assert_every_frame_once(src, await _stream(src, tmp_path, meta), meta)


async def test_a_truncated_mp4_counts_the_frames_that_decode_with_one_warning(tmp_path):
    full, cut = str(tmp_path / "full.mp4"), str(tmp_path / "cut.mp4")
    _ffmpeg("-f", "lavfi", "-i", "testsrc2=s=320x240:r=30", "-frames:v", "90", *_X264,
            "-movflags", "+faststart", full)  # fmt: skip
    with open(full, "rb") as f:
        data = f.read()
    with open(cut, "wb") as f:
        f.write(data[: int(len(data) * 0.6)])
    decoded = len(_codes(cut))
    meta = await extract_video_metadata(cut)
    assert meta["frame_count"] == decoded < 90, (decoded, meta)
    assert meta["cut_short_from"] == pytest.approx(3.0)
    errors, warnings = await analyze_source_integrity(cut, meta)
    assert errors == []
    assert len(warnings) == 1, warnings
    assert "cut short" in warnings[0], warnings


# ── A clock that jumped ──


async def test_a_clock_jump_is_left_out_without_filling_it(tmp_path):
    """3 s of video and its last frame stamped an hour later: the jump is left
    out, rather than filled with an hour of copies per quality, which would
    take a worker minutes and then fail."""
    src = str(tmp_path / "jump.mkv")
    _ffmpeg("-f", "lavfi", "-i", _CODED, "-frames:v", "20",
            "-vf", "setpts='if(eq(N\\,19)\\,3600/TB\\,PTS)'", "-fps_mode", "passthrough",
            *_X264, src)  # fmt: skip
    meta = await extract_video_metadata(src)
    assert meta["timestamp_jump"], meta
    assert meta["timestamp_jump"]["gap"] > 3500, meta
    assert (meta["frame_count"], meta["fps"]) == (20, 30.0)
    errors, warnings = await analyze_source_integrity(src, meta)
    assert errors == [], (errors, warnings)
    assert any("1 hour" in w for w in warnings), (errors, warnings)
    started = time.monotonic()
    hls = await _stream(src, tmp_path, meta)
    assert time.monotonic() - started < 60
    _assert_every_frame_once(src, hls, meta)


def test_the_timing_rules_without_ffmpeg():
    def scan(count, first, end, longest, typical, jumped=0.0, dropped=0):
        return PacketScan(count, dropped, 0, first, end, longest, 0.0, typical, jumped)

    thirty = media_service.parse_rate("30/1")
    # Exactly at the header's rate: the rate is kept as it is, and the streams
    # stay reusable (gapless).
    t = _stream_timing(scan(300, 0.0, 10.0, 1 / 30, 1 / 30), [thirty], 300, 10.0, 10.0)
    assert (t["rate"], t["frame_count"], t["vfr"], t["gapless"]) == ("30/1", 300, False, True)
    # A header rate that is a timestamp unit: the real average.
    t = _stream_timing(
        scan(300, 0.0, 10.0, 1 / 30, 1 / 30), [media_service.parse_rate("1000/1")], 0, None, None
    )
    assert t["vfr"] is True
    assert t["fps"] == 30.0
    # A high-speed camera: the pictures really come at the header's 1000 fps,
    # so the rate is kept and is not taken for a variable one.
    t = _stream_timing(
        scan(1000, 0.0, 1.0, 1 / 1000, 1 / 1000),
        [media_service.parse_rate("1000/1")],
        1000,
        1.0,
        1.0,
    )
    assert (t["rate"], t["fps"], t["frame_count"], t["vfr"]) == ("1000/1", 1000.0, 1000, False)
    # Fewer packets than the header counts: cut short, from its length.
    t = _stream_timing(scan(150, 0.0, 5.0, 1 / 30, 1 / 30), [thirty], 300, 10.0, 10.0)
    assert t["cut_short_from"] == 10.0
    assert t["frame_count"] == 150
    # A jump is left out of the rate: 89 frames 1/30 s apart, the 90th an
    # hour after the 89th.
    end = 88 / 30 + 3600 + 1 / 30
    jumped = scan(90, 0.0, end, 3600.0, 1 / 30, jumped=3600.0 - 1 / 30)
    t = _stream_timing(jumped, [thirty], 0, None, None)
    assert t["rate"] == "30/1"
    assert t["duration_seconds"] == pytest.approx(3.0)
    assert t["timestamp_jump"]["gap"] == 3600.0


# ── Plain messages ──


async def test_files_that_cannot_be_read_get_plain_messages(tmp_path):
    wav, moov = str(tmp_path / "sound.avi"), str(tmp_path / "half.mp4")
    _ffmpeg("-f", "lavfi", "-i", "sine=duration=1", "-c:a", "pcm_s16le", "-f", "wav", wav)
    whole = str(tmp_path / "whole.mp4")
    _ffmpeg("-f", "lavfi", "-i", _CODED, "-frames:v", "30", *_X264, whole)
    with open(whole, "rb") as f:
        data = f.read()
    with open(moov, "wb") as f:
        f.write(data[: len(data) // 2])
    with pytest.raises(RuntimeError) as not_video:
        await extract_video_metadata(wav)
    assert str(not_video.value).startswith("This file is not a video Annotate HQ can read")
    with pytest.raises(RuntimeError) as incomplete:
        await extract_video_metadata(moov)
    assert "incomplete (its index is missing)" in str(incomplete.value)
    for message in (str(not_video.value), str(incomplete.value)):
        assert "0x" not in message
        assert "@" not in message
        assert "ffprobe" not in message


# ── Portrait sources ──


def test_view_only_rungs_follow_the_short_side():
    """A 1080x1920 phone video's "1080p" rung is 1080 wide, not 608x1080, which
    would be a downscale."""
    extra = media_service.EXTRA_QUALITIES["1080p"]
    base = media_service.BASE_QUALITIES[1]
    assert rung_size(extra, 1080, 1920) == (1080, 1920)
    assert rung_size(extra, 1920, 1080) == (1920, 1080)
    # The annotation space stays 720 high, whatever the shape.
    assert rung_size(base, 1080, 1920) == (406, 720)
    assert streamed_quality("1080p", 720, 1280) == "720p"
    assert streamed_quality("1080p", 1080, 1920) == "1080p"
    assert streamed_quality("2160p", 2560, 1440) == "1080p"
    assert streamed_quality(None, 3840, 2160) == "720p"


@pytest.mark.parametrize(
    ("size", "expected"),
    [("320x240", (640, 480)), ("240x320", (640, 854)), ("16x2000", (16, 2000))],
)
async def test_a_thumbnail_is_640_wide_unless_that_would_be_too_tall(
    tmp_path, monkeypatch, size, expected
):
    """640 wide as before; a picture so tall that 640 wide would be 80,000
    high (past the largest side a JPEG can have) gets a narrower one instead of none."""
    from src.services import video_pipeline

    src = str(tmp_path / "clip.mp4")
    _ffmpeg("-f", "lavfi", "-i", f"testsrc=s={size}:r=25", "-frames:v", "10", *_X264, src)
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path / "hls"))
    assert await video_pipeline.generate_thumbnail("ds", src, 0.4)
    thumb = _probe(str(tmp_path / "hls" / "ds" / "thumbnail.jpg"), "stream=width,height")
    [stream] = thumb["streams"]
    assert (stream["width"], stream["height"]) == expected


# ── Rungs made by an earlier build ──


def _segment(path: str, *, sound: bool, size: str = "406x720") -> None:
    args = ["-f", "lavfi", "-i", f"color=black:s={size}:r=30"]
    if sound:
        args += ["-f", "lavfi", "-i", "sine=duration=1", "-c:a", "aac"]
    _ffmpeg(*args, "-t", "0.5", "-c:v", "libx264", "-preset", "ultrafast", "-f", "mpegts", path)


def _old_rung(rung, *, sound: bool, extinf: float = 0.5) -> None:
    rung.mkdir(parents=True)
    _segment(str(rung / "seg_0000.ts"), sound=sound)
    (rung / "playlist.m3u8").write_text(
        f"#EXTM3U\n#EXTINF:{extinf:f},\nseg_0000.ts\n#EXT-X-ENDLIST\n", newline="\n"
    )


async def test_a_rung_without_a_build_record_is_reused_only_when_it_comes_out_the_same(tmp_path):
    _vf, build = rung_build(406, 720, None, "30/1")
    assert build is not None
    silent, loud = tmp_path / "silent", tmp_path / "loud"
    _old_rung(silent, sound=False)
    _old_rung(loud, sound=True)
    assert await _rung_reusable(str(silent), build, match_unrecorded=True)
    assert not await _rung_reusable(str(silent), build, match_unrecorded=False)
    assert not await _rung_reusable(str(loud), build, match_unrecorded=True)
    media_service._write_rung_build(str(loud), build)
    assert await _rung_reusable(str(loud), build, match_unrecorded=False)
    _vf, other = rung_build(406, 720, 15.0, "30/1")
    assert other is not None
    assert not await _rung_reusable(str(loud), other, match_unrecorded=True)


async def test_annotated_streams_without_a_build_record_are_kept(tmp_path, monkeypatch):
    """Rebuilt, a dataset with sound would have shown its annotations on other
    pictures (a frame earlier); a quality change is refused for it instead."""
    from src.services.video_pipeline import older_streams_differ

    monkeypatch.setattr(settings, "hls_dir", str(tmp_path))
    ds = SimpleNamespace(
        id="d1", target_fps=None, source_fps=30.0, fps=30.0, frame_count=15, video_warning=None
    )
    _old_rung(tmp_path / "d1" / "720p", sound=True)
    assert "sound" in (await older_streams_differ(ds) or "")
    shutil.rmtree(tmp_path / "d1")
    _old_rung(tmp_path / "d1" / "720p", sound=False, extinf=0.5)
    assert await older_streams_differ(ds) is None
    # Gaps filled with copies: more frames in the streams than in the video.
    ds.frame_count = 10
    assert "copies" in (await older_streams_differ(ds) or "")


async def test_a_refused_rebuild_says_what_the_manager_can_do(
    project, make_label, set_dataset_row, tmp_path, monkeypatch
):
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path))
    owner, ds = project["owner"], project["ds"]["id"]
    await set_dataset_row(
        ds, video_status="ready", fps=30.0, source_fps=30.0, frame_count=15, width=406, height=720
    )
    _old_rung(tmp_path / ds / "720p", sound=True)
    label = await make_label(owner, project["ws"]["id"])
    r = await owner.post(
        "/api/annotations",
        {
            "sample_id": project["sample"]["id"],
            "label_id": label["id"],
            "frame_number": 1,
            "annotation_type": "point",
            "geometry": {"points": [[1, 1]]},
        },
    )
    assert r.status_code == 201, r.text

    r = await owner.post(f"/api/media/{ds}/reprocess", {"stream_quality": "1080p"})
    assert r.status_code == 409, r.text
    detail = r.json()["detail"]
    assert "include the video's sound" in detail
    assert detail.endswith("For another quality or frame rate, upload the video to a new dataset.")
    assert "version" not in detail


async def test_frames_are_read_across_the_streams_own_segments(tmp_path):
    from fractions import Fraction

    from src.services import stream_frames

    rung = tmp_path / "ds" / "720p"
    rung.mkdir(parents=True)
    _segment(str(rung / "seg_0000.ts"), sound=False)
    _segment(str(rung / "seg_0001.ts"), sound=False)
    playlist = (
        "#EXTM3U\n#EXTINF:0.500000,\nseg_0000.ts\n#EXTINF:0.500000,\nseg_0001.ts\n#EXT-X-ENDLIST\n"
    )
    segments = stream_frames.parse_playlist(playlist, Fraction(30))
    info = stream_frames.StreamInfo(str(rung), Fraction(30), 406, 720, segments)
    pictures = await stream_frames.read_frames(info, 10, 10)
    assert len(pictures) == 10
    assert all(p.startswith(b"\xff\xd8") for p in pictures)


# ── The track streamed, and the pixel format ──


async def test_a_file_with_two_video_tracks_streams_the_one_it_was_measured_on(tmp_path):
    """Probes read the first video track, while ffmpeg, left to choose,
    encodes the largest. Without choosing the track explicitly, a recorder's
    second track would be streamed, squeezed into the first one's size and
    played at its rate."""
    first = str(tmp_path / "first.mp4")
    second = str(tmp_path / "second.mp4")
    both = str(tmp_path / "both.mp4")
    _ffmpeg("-f", "lavfi", "-i", _CODED, "-frames:v", "20", *_X264, first)
    _ffmpeg("-f", "lavfi", "-i", "testsrc2=size=640x480:rate=25", "-frames:v", "40",
            *_X264, second)  # fmt: skip
    _ffmpeg("-i", first, "-i", second, "-map", "0:v", "-map", "1:v", "-c", "copy", both)
    meta = await extract_video_metadata(both)
    assert (meta["width"], meta["height"], meta["frame_count"]) == (160, 120, 20), meta
    _assert_every_frame_once(first, await _stream(both, tmp_path, meta), meta)
    # Reported at upload: the second track is left out.
    errors, warnings = await analyze_source_integrity(both, meta)
    assert errors == []
    assert any("2 video tracks: only the first one" in w for w in warnings), warnings
    _, warnings = await analyze_source_integrity(first, await extract_video_metadata(first))
    assert not any("video tracks" in w for w in warnings), warnings


async def test_a_ten_bit_source_is_streamed_in_a_format_every_browser_plays(tmp_path):
    """Without a pixel format set, a 10-bit source (an iPhone's HDR video)
    would be streamed as H.264 High 10, which Safari and Firefox do not play."""
    src = str(tmp_path / "ten_bit.mkv")
    _ffmpeg("-f", "lavfi", "-i", _CODED, "-frames:v", "20", "-c:v", "libx264",
            "-preset", "ultrafast", "-pix_fmt", "yuv420p10le", src)  # fmt: skip
    meta = await extract_video_metadata(src)
    hls = await _stream(src, tmp_path, meta)
    _, joined = _rung(hls)
    stream = _probe(joined, "stream=pix_fmt,profile")["streams"][0]
    assert (stream["pix_fmt"], stream["profile"]) == ("yuv420p", "High"), stream


async def test_an_hdr_source_is_tone_mapped_to_the_ordinary_range(tmp_path):
    """Converted to 8-bit only, an iPhone's HDR video would play washed out,
    still tagged BT.2020 / PQ, with nothing mapping its brightness."""
    src = str(tmp_path / "hdr.mp4")
    _ffmpeg("-f", "lavfi", "-i", _CODED, "-frames:v", "20", "-c:v", "libx264",
            "-preset", "ultrafast", "-pix_fmt", "yuv420p10le",
            "-x264-params", "colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc",
            src)  # fmt: skip
    meta = await extract_video_metadata(src)
    hls = await _stream(src, tmp_path, meta)
    rung, joined = _rung(hls)
    stream = _probe(joined, "stream=pix_fmt,color_transfer,color_primaries")["streams"][0]
    assert stream["pix_fmt"] == "yuv420p"
    assert (stream.get("color_transfer"), stream.get("color_primaries")) == ("bt709", "bt709")
    assert stream_frame_count(rung, meta["rate"]) == 20
    assert media_service.read_rung_build(rung)["tonemapped"] is True


# ── More files read with real ffmpeg ──


def _packets_in(path: str) -> int:
    """How many video packets the file really has, counted by ffprobe."""
    import subprocess

    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "V:0", "-count_packets",
         "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", path],
        capture_output=True, text=True, check=True,
    ).stdout  # fmt: skip
    return int(out.strip().splitlines()[0].rstrip(","))


@needs_ffmpeg
async def test_real_ffmpeg_reads_an_upload_and_a_stream_segment_with_their_guards(tmp_path):
    """The upload guard (an allow-list of container formats) applies to
    uploads only, not to the pipeline's own MPEG-TS segments, which would
    otherwise fail every new video's final check. Run with real ffmpeg, since
    stubs cannot show this."""
    import subprocess

    from src.services import media_service

    mp4, ts = tmp_path / "clip.mp4", tmp_path / "seg_0000.ts"
    for out in (mp4, ts):
        subprocess.run(
            ["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=d=1:s=64x64",
             "-frames:v", "5", str(out)],
            check=True,
        )  # fmt: skip
    assert await media_service._decodes_ok(str(mp4))
    assert await media_service._decodes_ok(str(ts), media_service.SEGMENT_INPUT_GUARD)
    # And the upload guard still refuses what is not an upload format.
    assert not await media_service._decodes_ok(str(ts))


@needs_ffmpeg
async def test_a_portrait_phone_video_is_recorded_upright(tmp_path):
    """Stored landscape with a rotation, as phones do. The dataset records the
    upright size, as streamed, not the stored landscape size, which would make
    the editor stretch the picture."""
    from src.services.media_service import extract_video_metadata

    flat, turned = str(tmp_path / "flat.mp4"), str(tmp_path / "turned.mp4")
    _ffmpeg("-f", "lavfi", "-i", "testsrc=size=320x240:rate=10", "-t", "1", "-c:v", "libx264", flat)
    _ffmpeg("-display_rotation", "90", "-i", flat, "-c", "copy", turned)
    meta = await extract_video_metadata(turned)
    assert (meta["width"], meta["height"]) == (240, 320), meta
    assert meta["rotation"] % 180 == 90
    plain = await extract_video_metadata(flat)
    assert (plain["width"], plain["height"]) == (320, 240)


@needs_ffmpeg
async def test_a_variable_rate_video_is_streamed_at_its_average_rate(tmp_path):
    """Its header says 60 fps but its frames come slower. Placing frame n at
    n / 60 would put the last frame at 1 s of a 3.5 s video, and the rest could
    not be reached."""
    from src.services.media_service import analyze_source_integrity, extract_video_metadata

    vfr = str(tmp_path / "vfr.mp4")
    # 30 frames at 1/60 s, then 30 at 1/10 s.
    _ffmpeg(
        "-f", "lavfi", "-i", "testsrc=size=160x120:rate=60", "-frames:v", "60",
        "-vf", "setpts='if(lt(N,30),N/60,0.5+(N-30)/10)/TB'",
        "-fps_mode", "vfr", "-c:v", "libx264", vfr,
    )  # fmt: skip
    meta = await extract_video_metadata(vfr)
    assert meta["vfr"] is True, meta
    assert meta["fps"] < meta["nominal_fps"]
    # The stream's frames span the whole video at the stored rate.
    assert abs(meta["frame_count"] / meta["fps"] - meta["duration_seconds"]) < 0.2
    _errors, warnings = await analyze_source_integrity(vfr, meta)
    assert any("constant" in w for w in warnings), warnings


@needs_ffmpeg
async def test_a_truncated_file_counts_the_frames_really_there(tmp_path):
    from src.services.media_service import extract_video_metadata

    full, cut = str(tmp_path / "full.mkv"), str(tmp_path / "cut.mkv")
    _ffmpeg("-f", "lavfi", "-i", "testsrc=size=160x120:rate=10", "-t", "6", "-c:v", "libx264", full)
    data = open(full, "rb").read()
    with open(cut, "wb") as f:
        f.write(data[: len(data) // 2])
    # The metadata counts the frames really there (it reads every packet), and
    # notes that the header promised more.
    meta = await extract_video_metadata(cut)
    real = _packets_in(cut)
    assert meta["frame_count"] <= real < 60 * 0.98, (real, meta)
    assert meta["cut_short_from"], meta
    assert meta["cut_short_from"] > meta["duration_seconds"], meta
    assert _packets_in(full) == 60


@needs_ffmpeg
async def test_a_video_too_wide_to_stream_gives_the_reason(tmp_path):
    from src.services.media_service import analyze_source_integrity

    meta = {"duration_seconds": 3, "fps": 30, "frame_count": 90, "width": 4000, "height": 100}
    errors, _ = await analyze_source_integrity(str(tmp_path / "missing.mp4"), meta)
    assert any("too wide" in e and "28800" in e for e in errors), errors
