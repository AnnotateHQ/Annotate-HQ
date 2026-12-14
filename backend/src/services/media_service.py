"""Video ingestion: probe metadata, transcode to HLS, extract frames, manage uploads."""

import asyncio
import contextlib
import json
import logging
import math
import os
import re
import shutil
import time
import uuid
from array import array
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from fractions import Fraction
from itertools import pairwise
from typing import Any

from src.config import settings
from src.services.annotation_space import ANNOTATION_HEIGHT, ANNOTATION_RUNG, even_scaled_width

logger = logging.getLogger(__name__)


def _stderr_tail(stderr: bytes, *paths: str, limit: int = 500) -> str:
    """The end of a tool's error output, which is where ffmpeg puts the reason
    (the start is its version and build banner).

    The message is shown to everyone who can see the dataset, so the server's
    own file paths are taken out of it (``paths``, and the storage folders).
    """
    text = stderr.decode(errors="replace").strip()
    for path in paths:
        if path:
            text = text.replace(path, "the video file")
    for folder in (settings.upload_dir, settings.hls_dir):
        # Absolute paths only: the default relative names ("hls", "uploads")
        # also occur in ffmpeg's own messages ("[hls @ ...]"), which removing
        # them would mangle.
        if folder and os.path.isabs(folder):
            text = text.replace(folder, "")
    return text[-limit:]


class ProcessingError(RuntimeError):
    """A failed processing step whose message gives the reason in plain words,
    written for the people who see the dataset (no server paths). Any other
    exception is logged, and the dataset shows a fixed sentence instead."""


class UnreadableVideo(ProcessingError):
    """A video file that cannot be used as it is (not a video, cut short,
    undecodable). Reading it again cannot help, so Reprocess is not offered
    for it (Dataset.video_error_retryable), as for a scan that can never be
    read. Not used for failures that may go away on their own, such as a
    timeout or the encoder failing."""


def _plain_read_error(detail: str) -> str:
    """The message shown to people when ffprobe cannot open a file at all.
    ffprobe's own text ("[wav @ 0x55...] Format not on whitelist", "moov atom
    not found ... Invalid data found when processing input") stays in the
    log."""
    text = detail.lower()
    if "moov atom not found" in text:
        return (
            "This MP4 file is incomplete (its index is missing): the upload or the "
            "recording may have been cut short. Upload the complete file."
        )
    if "not on whitelist" in text or "invalid data found" in text:
        return (
            "This file is not a video Annotate HQ can read: it may be another kind of "
            "file, or a damaged one."
        )
    return (
        "This file could not be read as a video: it may be damaged, or in a format "
        "Annotate HQ does not read."
    )


#: The video track read everywhere (probes, the encode, the thumbnail): the
#: first one that is not a cover picture (ffmpeg's "V"). Every step uses the
#: same one, so a file with two video tracks is not measured on one and
#: streamed from the other.
VIDEO_TRACK = "V:0"


#: Input options for an uploaded file: read it from the local disk only, and
#: only as one of the container formats an upload may be (the extensions
#: upload_stream accepts). Without them ffmpeg and ffprobe open anything they
#: can recognise, hundreds of formats and network protocols, each one a
#: parser that an uploaded file could target.
SOURCE_INPUT_GUARD = [
    "-protocol_whitelist",
    "file",
    "-format_whitelist",
    "mov,mp4,m4a,3gp,3g2,mj2,avi,matroska,webm",
]

#: The same for a stream segment this pipeline wrote itself: MPEG-TS, read as
#: exactly that (it is not one of the upload formats above, so with those
#: options every segment would be refused as undecodable).
SEGMENT_INPUT_GUARD = ["-protocol_whitelist", "file", "-f", "mpegts"]


def parse_number(value: object) -> float | None:
    """A number from ffprobe's output, or None for "N/A", "", absent or nonsense."""
    if value is None:
        return None
    try:
        number = float(str(value))
    except ValueError:
        return None
    return number if math.isfinite(number) else None


def parse_rate(value: object) -> Fraction | None:
    """A frame rate ("30000/1001", "30", "15.5") as an exact fraction, or None
    when unusable ("0/0", "N/A", empty)."""
    if value is None or value == "":
        return None
    try:
        rate = Fraction(str(value))
    except (ValueError, ZeroDivisionError):
        return None
    return rate if rate > 0 else None


def _rate_text(rate: Fraction) -> str:
    """A rate as ffmpeg takes it, exactly: 30000/1001 rather than 29.97."""
    return f"{rate.numerator}/{rate.denominator}"


def _aspect(value: object) -> Fraction | None:
    """A sample aspect ratio ("32:27") as a fraction; None when the pixels are
    square, or the ratio is absent or unknown ("0:1")."""
    try:
        num, den = (int(part) for part in str(value).split(":"))
    except (TypeError, ValueError):
        return None
    if num <= 0 or den <= 0 or num == den:
        return None
    return Fraction(num, den)


def _clock(value: object) -> float | None:
    """A Matroska DURATION tag ("00:00:05.500000000") in seconds."""
    match = re.fullmatch(r"(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)", str(value or "").strip())
    if match is None:
        return None
    return int(match[1]) * 3600 + int(match[2]) * 60 + float(match[3])


def _spoken_length(seconds: float) -> str:
    """A length as people say it: "3 seconds", "1 hour", "less than a second"."""
    if seconds < 1:
        return "less than a second"
    for unit, size in (("hour", 3600), ("minute", 60)):
        if seconds >= size * 0.95:
            n = round(seconds / size)
            return f"{n} {unit}" + ("" if n == 1 else "s")
    n = round(seconds)
    return f"{n} second" + ("" if n == 1 else "s")


@dataclass(frozen=True)
class PacketScan:
    """A file's video packets, read without decoding (_scan_video_packets)."""

    #: Packets that become pictures: not marked to be left out (an edit list
    #: trimming the start) and not cut off by the end of the file.
    count: int
    #: Packets marked to be left out by the file itself.
    dropped: int
    #: Packets the file ends in the middle of (a truncated upload).
    cut_off: int
    #: The earliest timestamp, in seconds.
    first: float
    #: Where the last picture ends: its timestamp plus its own duration.
    end: float
    #: The longest interval between two pictures, and where it starts
    #: (seconds from the first picture).
    longest_gap: float
    gap_at: float
    #: The usual interval between two pictures (the median).
    typical_gap: float
    #: The total time the clock jumped by (gaps of a minute or more, and a
    #: hundred times the usual interval), minus one usual interval for each.
    jumped: float = 0.0
    #: Every picture's timestamp, in order (picture_drift).
    times: array | None = field(default=None, repr=False, compare=False)


def _scan_timeout(filepath: str) -> float:
    """Time allowed to read every packet of a file: three minutes, and more for
    a large one (reading is about as fast as the disk, and uploads can be
    20 GB)."""
    try:
        size_gb = os.path.getsize(filepath) / 1024**3
    except OSError:
        size_gb = 0.0
    return max(180.0, size_gb * 20.0)


async def _scan_video_packets(filepath: str, timeout: float = 180.0) -> PacketScan | None:
    """Every video packet's timestamp, read without decoding: what the file
    really contains, whatever its header says. None when this cannot be
    determined in time.

    A header can be wrong in every way that matters here. A browser recording
    has no length; a Matroska screen recording gives its base rate as its
    average; a truncated upload keeps the length it promised; a camera that
    dropped frames keeps its nominal rate. The packets are read one by one
    (not with -count_packets), because the timestamps are what tell these
    cases apart.
    """
    cmd = [
        "ffprobe",
        "-v",
        "error",
        *SOURCE_INPUT_GUARD,
        "-select_streams",
        VIDEO_TRACK,
        "-show_entries",
        "packet=pts_time,dts_time,duration_time,size,flags",
        "-of",
        "csv=p=0",
        filepath,
    ]
    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL
        )
    except FileNotFoundError:
        return None
    times = array("d")
    ends_at = 0.0
    dropped = cut_off = 0
    assert proc.stdout is not None
    stdout = proc.stdout

    async def read() -> None:
        nonlocal ends_at, dropped, cut_off
        async for raw in stdout:
            # ffprobe writes the fields in its own order: the timestamps, the
            # size, then the flags.
            fields = raw.decode("ascii", errors="ignore").strip().split(",")
            if len(fields) < 5:
                continue
            flags = fields[4]
            # An empty packet contains no picture: it is the "drop" chunk an
            # AVI writer leaves for a skipped frame. Counting it would make an
            # ordinary 30 fps file look like a variable 29.75.
            if fields[3] == "0":
                continue
            if "C" in flags:
                cut_off += 1
                continue
            if "D" in flags:
                dropped += 1
                continue
            # The presentation time; the decoding time where there is none
            # (AVI with B-frames gives "N/A" for every packet's pts).
            stamp = parse_number(fields[0])
            if stamp is None:
                stamp = parse_number(fields[1])
            if stamp is None:
                continue
            times.append(stamp)
            ends_at = max(ends_at, stamp + (parse_number(fields[2]) or 0.0))

    try:
        await asyncio.wait_for(asyncio.gather(read(), proc.wait()), timeout=timeout)
    except BaseException as exc:
        # It may have ended on its own in the meantime.
        with contextlib.suppress(ProcessLookupError):
            proc.kill()
        await proc.wait()
        if isinstance(exc, TimeoutError):
            logger.warning("Reading the packets of %s took over %.0f s", filepath, timeout)
            return None
        raise
    if proc.returncode != 0 or not times:
        return None
    ordered = sorted(times)
    first, last = ordered[0], ordered[-1]
    longest = gap_at = typical = jumped = 0.0
    if len(ordered) >= 2:
        gaps = array("d", (b - a for a, b in pairwise(ordered)))
        widest = max(range(len(gaps)), key=gaps.__getitem__)
        longest, gap_at = gaps[widest], ordered[widest] - first
        typical = sorted(gaps)[len(gaps) // 2]
        if len(ordered) >= 3:
            jumped = sum(
                g - typical for g in gaps if g >= _JUMP_SECONDS and g > 100 * max(typical, 0.001)
            )
    # The last picture's own duration, which some files leave out (a live
    # WebM); the usual interval is used instead.
    end = ends_at if ends_at > last else last + typical
    return PacketScan(
        count=len(ordered),
        dropped=dropped,
        cut_off=cut_off,
        first=first,
        end=end,
        longest_gap=longest,
        gap_at=gap_at,
        typical_gap=typical,
        jumped=jumped,
        times=array("d", ordered),
    )


#: An interval of at least this many seconds between two pictures, and a
#: hundred times the usual one, is a clock that jumped, not a pause
#: (_stream_timing).
_JUMP_SECONDS = 60.0
#: How far a video's real frame rate may differ from its header's before it
#: is streamed at its real average instead (_stream_timing).
_RATE_TOLERANCE = 0.005
#: Rates above this in a header are a timestamp unit, not a frame rate
#: (Matroska often gives 1000/1).
_MAX_HEADER_RATE = 240


def picture_drift(times: array | list[float], rate: float) -> float:
    """How far, at most, a picture is shown from the time it has in the file,
    in seconds. The stream shows picture k at k / rate from the first
    (rung_build), while the sound keeps the file's own times. 0 for a file
    whose pictures come exactly at its rate; one picture's length after a
    picture the camera left out; more as a variable rate wanders from its
    average."""
    if len(times) < 2 or rate <= 0:
        return 0.0
    first = times[0]
    return max(abs(t - first - k / rate) for k, t in enumerate(times))


def sound_steps(times: array | list[float], rate: float) -> list[tuple[float, float]]:
    """Where the sound must move to stay with the pictures. The stream shows
    picture k at k / rate from the first (rung_build), while the sound has the
    file's own times. Each step (t, shift): from t seconds after the first
    picture, in the file's time, the sound is played ``shift`` seconds earlier.
    The first step is (0, 0). A new one starts where a picture is more than
    SOUND_STEP from where the last step puts it: where pictures were left out,
    at the time the first missing one had, so the sound of the left-out
    pictures is dropped with them."""
    steps = [(0.0, 0.0)]
    if len(times) < 2 or rate <= 0:
        return steps
    first, shift = times[0], 0.0
    for k in range(1, len(times)):
        here = times[k] - first - k / rate
        if abs(here - shift) > SOUND_STEP:
            shift = here
            steps.append((min(times[k], times[k - 1] + 1 / rate) - first, here))
    return steps


def _stream_timing(
    scan: PacketScan,
    header_rates: list[Fraction | None],
    header_frames: int,
    declared_end: float | None,
    declared_length: float | None,
) -> dict[str, Any]:
    """The stream a scanned video becomes: its rate, frame count and length.
    Pure, so the rules can be tested without ffmpeg.

    The stream contains every picture of the file exactly once, in order, one
    after another at a constant rate R (rung_build): its frame k is the file's
    frame k, which is what annotations and exports are keyed to. So the frame
    count is the number of pictures in the file, and the length is that count
    divided by R.

    R is the header's own rate (exactly, 30000/1001) when the pictures really
    come at that rate; otherwise it is their real average, and the video is
    marked as having a variable rate. Playback speed is then evened out (a
    picture the camera showed longer is shown as long as the others), and no
    picture is left out or shown twice. Re-timing it to a constant rate by
    timestamps instead would drop some pictures and repeat others.

    A clock jump (the same video stamped an hour later) is left out of the
    average, so it does not affect the rate. A file whose header promises
    more than its stream contains is marked as cut short.
    """
    span = max(0.0, scan.end - scan.first)
    timing: dict[str, Any] = {"cut_short_from": None, "timestamp_jump": None, "avg_fps": None}
    if scan.jumped > 0:
        timing["timestamp_jump"] = {
            "gap": round(scan.longest_gap, 3),
            "at": round(scan.gap_at, 3),
        }
    # Cut short: fewer packets than the header counts (MP4 and MOV count
    # them), or else a stream ending well before the end its header gives.
    if header_frames > 0:
        cut = scan.count + scan.dropped < header_frames * 0.98
    elif declared_end is not None:
        cut = declared_end - scan.end > max(1.0, 0.02 * declared_end)
    else:
        cut = False

    usable = [r for r in header_rates if r is not None and r <= _MAX_HEADER_RATE]
    frames = max(1, scan.count)
    played = span - scan.jumped
    rate: Fraction | None = None
    if scan.count < 2 or played <= 0:
        # One picture: no interval to measure, so the header's rate is used.
        rate = usable[0] if usable else Fraction(30)
    else:
        average = scan.count / played
        timing["avg_fps"] = average
        # At the header's rate within the tolerance, or short of it by no more
        # than one picture: an ffmpeg AVI leaves an empty chunk for a skipped
        # frame, which ffprobe does not list, and one slot missing from 120
        # would otherwise look like a variable 29.752 fps. A rate above
        # _MAX_HEADER_RATE that the pictures really come at is a high-speed
        # camera's, not a timestamp unit.
        rate = next(
            (
                r
                for r in header_rates
                if r is not None
                and (
                    abs(average - float(r)) <= _RATE_TOLERANCE * float(r)
                    or (r in usable and abs(played * float(r) - scan.count) <= 1.5)
                )
            ),
            None,
        )
    if rate is not None:
        fps = float(rate)
        timing.update(fps=fps, rate=_rate_text(rate), vfr=False)
        # Exactly at the header's rate with no picture missing: streams built
        # by the earlier method (which repeated the previous picture across a
        # gap) are identical for such a file, so they can be reused.
        timing["gapless"] = abs(played * fps - scan.count) < 0.5
    else:
        # The rate stored for it, to the thousandth, so that frame n of the
        # stream is exactly where the editor looks for it (n / fps).
        fps = max(0.001, round(timing["avg_fps"], 3))
        timing.update(fps=fps, rate=f"{fps:g}", vfr=True, gapless=False)
    timing["frame_count"] = frames
    timing["duration_seconds"] = frames / fps
    timing["picture_drift"] = picture_drift(scan.times, fps) if scan.times is not None else None
    timing["sound_steps"] = sound_steps(scan.times, fps) if scan.times is not None else None
    if cut and declared_length and declared_length > timing["duration_seconds"]:
        timing["cut_short_from"] = declared_length
    return timing


async def extract_video_metadata(filepath: str) -> dict:
    """Describe the video in a file: its picture size as shown, its frame
    rate, frame count and length, and anything about it the editor cannot
    handle.

    The header is read first; then every video packet's timestamp
    (_scan_video_packets), from which the rate, the frame count and the length
    are taken (_stream_timing). Only when that cannot be done in time are the
    header's own figures used.
    """
    cmd = [
        "ffprobe",
        # "error", not "quiet": quiet would also silence the message that
        # explains a failure.
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        *SOURCE_INPUT_GUARD,
        filepath,
    ]
    try:
        rc, stdout, stderr = await run_command(cmd, timeout=60.0)
    except TimeoutError as exc:
        raise ProcessingError(
            "Reading this video's details took over a minute: the file may be damaged."
        ) from exc
    if rc != 0:
        detail = _stderr_tail(stderr, filepath)
        logger.error("ffprobe failed (rc=%d): %s", rc, detail)
        raise UnreadableVideo(_plain_read_error(detail))
    info = json.loads(stdout.decode())

    # The first video track that is not a cover picture: the one every probe
    # (VIDEO_TRACK) and the encode read. Any other is left out, with a warning
    # (analyze_source_integrity).
    video_tracks = [
        s
        for s in info.get("streams", [])
        if s.get("codec_type") == "video" and not (s.get("disposition") or {}).get("attached_pic")
    ]
    video_stream = video_tracks[0] if video_tracks else None
    if video_stream is None:
        raise UnreadableVideo(
            "This file has no video in it (only sound, subtitles or other data), so "
            "there is nothing to show or annotate."
        )

    # The header's rate. Tolerates unusual ffprobe outputs like "30", "",
    # "N/A", "0/0": falls back to 30 fps.
    header_rate = parse_rate(video_stream.get("r_frame_rate"))
    nominal_fps = float(header_rate) if header_rate is not None else 30.0
    avg_rate = parse_rate(video_stream.get("avg_frame_rate"))
    header_avg = float(avg_rate) if avg_rate is not None else None

    # The picture as it is shown. A camera that stores non-square pixels
    # (720x480 at 32:27, 1440x1080 at 4:3) is shown wider than it is stored;
    # using the stored size would make the annotation space, and every export,
    # squeezed. The streams are made with square pixels at this size
    # (transcode_to_hls).
    coded_width = int(parse_number(video_stream.get("width")) or 0)
    coded_height = int(parse_number(video_stream.get("height")) or 0)
    sample_aspect = _aspect(video_stream.get("sample_aspect_ratio"))
    width, height = coded_width, coded_height
    if sample_aspect is not None and coded_width > 0:
        width = max(2, 2 * round(coded_width * sample_aspect / 2))
    # A phone stores a portrait video as a landscape picture plus a rotation,
    # and ffmpeg turns the picture upright as it makes the streams. The size
    # recorded is the upright one; the stored size would give the editor a
    # landscape coordinate space for a portrait picture, and every shape,
    # capture and export would be stretched.
    rotation = _rotation(video_stream)
    if rotation % 180 == 90:
        width, height = height, width
    header_frames = int(parse_number(video_stream.get("nb_frames")) or 0)

    # What the header says the video's length is: its own (MP4), else the
    # Matroska tag (the time its last picture ends), else the file's.
    fmt = info.get("format", {})
    stream_start = parse_number(video_stream.get("start_time")) or 0.0
    stream_length = parse_number(video_stream.get("duration"))
    tags = {str(k).upper(): v for k, v in (video_stream.get("tags") or {}).items()}
    tag_end = _clock(tags.get("DURATION"))
    file_length = parse_number(fmt.get("duration"))
    declared_end: float | None = None
    declared_length: float | None = None
    if stream_length:
        declared_length, declared_end = stream_length, stream_start + stream_length
    elif tag_end:
        declared_end, declared_length = tag_end, tag_end - stream_start
    elif file_length:
        declared_length = file_length
        declared_end = (parse_number(fmt.get("start_time")) or 0.0) + file_length
    elif header_frames and header_rate is not None:
        declared_length = header_frames / float(header_rate)

    scan = await _scan_video_packets(filepath, timeout=_scan_timeout(filepath))
    if scan is not None:
        # The header's rate; its average only when that rate is not a frame
        # rate at all (Matroska's 1000/1). An MP4's average is always its real
        # average, so using it as the rate would never detect a variable rate.
        rates = [header_rate]
        if header_rate is None or header_rate > _MAX_HEADER_RATE:
            rates = [avg_rate]
        timing = _stream_timing(scan, rates, header_frames, declared_end, declared_length)
        duration = timing["duration_seconds"]
        fps = timing["fps"]
        frame_count = timing["frame_count"]
        vfr = timing["vfr"]
        rate = timing["rate"]
        average = timing["avg_fps"]
        gapless = timing["gapless"]
    else:
        # The packets could not be read in time: use the header's figures.
        duration = file_length or stream_length or (declared_length or 0.0)
        fps = nominal_fps
        frame_count = header_frames or (int(duration * fps) if duration > 0 else 0)
        rate = _rate_text(header_rate) if header_rate is not None else f"{fps:g}"
        average = header_avg
        # The header's average against its rate, with a 5% margin: nothing
        # finer can be told from a header.
        vfr = bool(header_avg and abs(header_avg - fps) / fps > 0.05)
        if vfr and header_avg:
            fps = round(header_avg, 3)
            rate = f"{fps:g}"
            frame_count = max(1, round(duration * fps)) if duration > 0 else frame_count
        gapless = False
        timing = {"cut_short_from": None, "timestamp_jump": None}

    if width <= 0 or height <= 0:
        raise UnreadableVideo(f"This video's picture size cannot be read ({width}x{height}).")
    if fps <= 0:
        raise UnreadableVideo(f"This video's frame rate cannot be read ({fps}).")

    return {
        "duration_seconds": duration,
        # Exact, as the stream is built (30000/1001 is 29.97002997..., not
        # 29.97): the editor finds frame n at (n + 0.5) / fps, and a rounded
        # rate drifts from the stream until, about 500,000 frames in (2 h 19
        # at 59.94), every frame shows the next picture.
        "fps": fps,
        "frame_count": frame_count,
        "width": width,
        "height": height,
        # Diagnostics for validation (not persisted as columns).
        "avg_fps": round(average, 3) if average else None,
        "header_frames": header_frames,
        # Streamed at its average rate, playback speed evened out.
        "vfr": vfr,
        "nominal_fps": round(nominal_fps, 3),
        "rotation": rotation,
        # Video tracks in the file (cover pictures aside); only the first is used.
        "video_tracks": len(video_tracks),
        # The rate the stream is built at, exactly (30000/1001 where `fps`
        # is 29.97): transcode_to_hls's source_rate.
        "rate": rate,
        # Whether the figures come from the packets themselves.
        "scanned": scan is not None,
        # The length the header promised, when the file contains less.
        "cut_short_from": timing["cut_short_from"],
        # Its pictures come exactly at its rate, none missing.
        "gapless": gapless,
        # {"gap": seconds, "at": seconds} when the timestamps jump.
        "timestamp_jump": timing["timestamp_jump"],
        "coded_size": [coded_width, coded_height],
        "sample_aspect_ratio": str(sample_aspect) if sample_aspect is not None else "1",
        # Whether the file has sound (extract_sound reads its first track).
        "sound": any(s.get("codec_type") == "audio" for s in info.get("streams", [])),
        # When the first picture is shown, in the file's own time: where the
        # sound kept starts.
        "first_picture": scan.first if scan is not None else stream_start,
        # How far a picture of the stream is from its time in the file, at
        # most (picture_drift); None when the packets could not be read.
        "picture_drift": timing.get("picture_drift"),
        # Where the sound moves to stay with the pictures (sound_steps); None
        # when the packets could not be read.
        "sound_steps": timing.get("sound_steps"),
    }


def _rotation(stream: dict) -> int:
    """The rotation a video stream asks for, in degrees (0, 90, 180, 270):
    from its display matrix, else the older "rotate" tag."""
    raw: object = 0
    for side in stream.get("side_data_list") or []:
        if isinstance(side, dict) and "rotation" in side:
            raw = side["rotation"]
            break
    else:
        raw = (stream.get("tags") or {}).get("rotate", 0)
    try:
        return round(float(str(raw))) % 360
    except (TypeError, ValueError):
        return 0


async def run_command(cmd: list[str], timeout: float) -> tuple[int, bytes, bytes]:
    """Run an ffmpeg or ffprobe command to completion. Returns its return code,
    its output and its error output. After ``timeout`` seconds, or when the
    caller is cancelled, the process is killed and reaped before the
    TimeoutError (or the cancellation) propagates, so no decoder is left
    running."""
    proc = await asyncio.create_subprocess_exec(
        *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE
    )
    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except BaseException:
        with contextlib.suppress(ProcessLookupError):
            proc.kill()
        await proc.wait()
        raise
    return proc.returncode or 0, stdout, stderr


#: A video's sound, in the folder of its streams: AAC in an MP4 file
#: (extract_sound), which the editor plays beside the pictures. The streams
#: themselves have no sound (transcode_to_hls explains why).
SOUND_FILE = "sound.m4a"

#: How far sound and picture may be apart: 45 ms, from which viewers notice
#: them out of step (ITU-R BT.1359).
SOUND_DRIFT_LIMIT = 0.045

#: How far the pictures may wander from the sound before the sound is moved
#: to follow them (sound_steps): half the limit, since the sound is moved by
#: whole blocks of about 21 ms.
SOUND_STEP = SOUND_DRIFT_LIMIT / 2

#: The most moves the sound of a video may need. A file whose pictures wander
#: more often keeps no sound (video_pipeline.SOUND_UNEVEN).
MAX_SOUND_STEPS = 5000


def _sound_times(first_picture: float, steps: list[tuple[float, float]]) -> str:
    """The asetpts expression that places the sound on the stream's time:
    time 0 at the first picture, each step's shift taken off from its time on
    (sound_steps). The steps are chosen by halves, so the expression stays
    shallow for thousands of them (ffmpeg refuses a deeply nested one)."""

    def shift(lo: int, hi: int) -> str:
        if hi - lo == 1:
            return f"{steps[lo][1]:.9f}"
        mid = (lo + hi) // 2
        return f"if(lt(ld(0),{steps[mid][0]:.9f}),{shift(lo, mid)},{shift(mid, hi)})"

    return f"st(0,T-({first_picture:.9f}));(ld(0)-({shift(0, len(steps))}))/TB"


async def extract_sound(
    source_path: str,
    out_dir: str,
    *,
    first_picture: float,
    duration: float,
    steps: list[tuple[float, float]] | None = None,
) -> bool:
    """Write the sound of a video to ``out_dir``/SOUND_FILE, in step with its
    stream: time 0 is the first picture. Sound from before it is left out and
    a later start is filled with silence, so a file whose sound starts late
    keeps the offset it has; the length is the stream's. Returns whether the
    file was written.

    The timestamps are read as they are in the file (-copyts), the same ones
    the packet scan gives the first picture. The encoder's priming (about
    21 ms of AAC) is marked in the MP4 file to be skipped, so playback starts
    at the first real sample.

    Where the pictures were left out or wander (``steps``, sound_steps), the
    sound moves with them: the sound of left-out pictures is dropped, and a
    picture that comes early is waited for in silence."""
    out = os.path.join(out_dir, SOUND_FILE)
    # Time 0 at the first picture; aresample then fills a late start with
    # silence, drops what comes before, and fills gaps in the sound. Where the
    # sound moves (steps), it drops or fills at once what the move leaves.
    if steps and len(steps) > 1:
        times = f"asetpts='{_sound_times(first_picture, steps)}',"
        times += "aresample=async=1:min_hard_comp=0.01:first_pts=0,"
    else:
        times = f"asetpts=PTS-({first_picture:.9f})/TB,aresample=async=1:first_pts=0,"
    tmp = os.path.join(out_dir, f".sound.{uuid.uuid4().hex}.m4a")
    cmd = [
        "ffmpeg",
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-copyts",
        *SOURCE_INPUT_GUARD,
        "-i",
        source_path,
        # The first sound track, without the pictures.
        "-map",
        "0:a:0",
        "-vn",
        "-sn",
        "-dn",
        "-map_metadata",
        "-1",
        # Mono stays mono; more channels than two are mixed down to stereo.
        "-af",
        times + "aformat=channel_layouts=mono|stereo",
        "-t",
        f"{max(0.0, duration):.6f}",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-movflags",
        "+faststart",
        "-f",
        "mp4",
        tmp,
    ]
    try:
        rc, _out, err = await run_command(cmd, timeout=_scan_timeout(source_path))
    except OSError:
        # Too long (TimeoutError), or ffmpeg could not be started.
        logger.warning("The sound of %s could not be read in time", source_path, exc_info=True)
        rc, err = -1, b""
    try:
        written = rc == 0 and await asyncio.to_thread(os.path.getsize, tmp) > 0
    except OSError:
        written = False
    if written:
        await asyncio.to_thread(os.replace, tmp, out)
        return True
    if rc > 0:
        logger.warning("The sound of %s could not be read: %s", source_path, err[-500:])
    with contextlib.suppress(OSError):
        os.remove(tmp)
    return False


async def _run_proc(cmd: list[str], timeout: float = 90.0) -> tuple[int, str]:
    """Run a probe or decode command: its return code and its output as text
    (1 and no output when it runs past ``timeout``)."""
    try:
        rc, stdout, _ = await run_command(cmd, timeout)
    except TimeoutError:
        return 1, ""
    return rc, stdout.decode(errors="replace")


async def _decodes_ok(filepath: str, guard: list[str] = SOURCE_INPUT_GUARD) -> bool | None:
    """True if ffmpeg can decode at least the first video frame of a file,
    False if it cannot, None if it ran out of time (a busy server, not
    necessarily a bad file)."""
    try:
        rc, _, _ = await run_command(
            [
                "ffmpeg",
                "-nostdin",
                "-v",
                "error",
                *guard,
                "-i",
                filepath,
                "-map",
                f"0:{VIDEO_TRACK}",
                "-frames:v",
                "1",
                "-f",
                "null",
                "-",
            ],
            timeout=90.0,
        )
    except TimeoutError:
        return None
    return rc == 0


async def _video_reaches(filepath: str, target: float) -> bool:
    """True if the stream actually has video packets near `target` seconds.

    A late seek+decode is unreliable for truncation detection (ffmpeg clamps the
    seek to the last available frame and happily decodes it), so we demux a small
    window near the claimed end and check a packet really lives there.
    """
    start = max(0.0, target - 1.0)
    _, out = await _run_proc(
        [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            VIDEO_TRACK,
            "-read_intervals",
            f"{start:.3f}%+#240",
            "-show_entries",
            "packet=pts_time,dts_time",
            "-of",
            "csv=p=0",
            *SOURCE_INPUT_GUARD,
            filepath,
        ]
    )
    # Each packet's presentation time, or else its decoding time: an AVI with
    # B-frames gives "N/A" for every pts.
    times: list[float] = []
    for line in out.splitlines():
        stamps = [t for t in (parse_number(field) for field in line.split(",")) if t is not None]
        if stamps:
            times.append(stamps[0])
    return bool(times) and max(times) >= target - 1.0


async def analyze_source_integrity(filepath: str, meta: dict) -> tuple[list[str], list[str]]:
    """Inspect a freshly-probed source for defects.

    Returns ``(hard_errors, warnings)``. Hard errors mean the upload is unusable
    and processing should fail (so the user re-uploads rather than getting a
    silently-frozen editor). Warnings are non-fatal anomalies still worth showing.
    """
    errors: list[str] = []
    warnings: list[str] = []

    duration = meta.get("duration_seconds") or 0
    fps = meta.get("fps") or 0
    frame_count = meta.get("frame_count") or 0
    header_frames = meta.get("header_frames") or 0

    if duration <= 0:
        errors.append("Video has no readable duration: the file may be corrupt or not a video.")
    if frame_count <= 0:
        errors.append("Video has no readable frames: the file may be corrupt.")

    if not errors:
        decodes = await _decodes_ok(filepath)
        if decodes is None:
            # Not a sign of a bad file: Reprocess stays offered.
            raise ProcessingError(
                "Decoding the video's first frame took too long. Press Reprocess to try again."
            )
        if not decodes:
            errors.append(
                "Video could not be decoded: the file may be corrupt or use an unsupported codec."
            )

    # Truncated or incomplete uploads often keep a valid header (the duration
    # looks right) but the media data stops early, so a late seek cannot
    # decode, and the editor would freeze instead of showing an error. Only
    # needed when the packets could not be read, since they show where the
    # stream really ends.
    if (
        not errors
        and not meta.get("scanned")
        and duration > 3
        and not await _video_reaches(filepath, duration - 2)
    ):
        errors.append(
            f"Video appears truncated or incomplete: no frames found near the end "
            f"(~{int(duration - 2)}s of {int(duration)}s). Please re-upload."
        )

    # A video whose stream in the annotation space would be wider than the
    # encoder accepts is refused with the reason, which ffmpeg's own output
    # does not give.
    width, height = meta.get("width") or 0, meta.get("height") or 0
    if width and height and width * ANNOTATION_HEIGHT / height > 8192:
        errors.append(
            f"This video is too wide to stream ({width}x{height}): its "
            f"{ANNOTATION_HEIGHT}-pixel-high version would be "
            f"{round(width * ANNOTATION_HEIGHT / height)} pixels wide."
        )

    # One warning for a file cut short (the frame count check below is
    # skipped for it, since it would report the same problem).
    cut_from = meta.get("cut_short_from")
    if cut_from:
        warnings.append(
            f"The file has {duration:.1f} s of video, less than the {cut_from:.1f} s its "
            "header says (an upload cut short?): only those are available. Upload the "
            "full file again if more is missing."
        )
    # Explain what was done about the video's timing.
    if meta.get("vfr") and meta.get("reduced_to"):
        # Reduced as asked, so some frames are left out (a slow-motion clip at
        # 52.83 fps on average, reduced to 30, loses 90 of its 210 pictures).
        warnings.append(
            f"Variable frame rate (about {fps:g} fps on average, {meta.get('nominal_fps'):g} "
            f"in its header), reduced to a constant {meta['reduced_to']:g} fps as asked: "
            "some frames are left out, and playback speed is evened out where the camera's "
            "rate changed."
        )
    elif meta.get("vfr"):
        warnings.append(
            f"Variable frame rate (about {fps:g} fps on average, {meta.get('nominal_fps'):g} "
            f"in its header): every frame is kept, once each, and shown at a constant "
            f"{fps:g} fps, so playback speed is evened out where the camera's rate changed."
        )
    # A clock jump is left out of the stream: streamed as it is, it would
    # become an hour (or a day) of copies of one picture per quality, keeping
    # a worker busy for minutes or until it timed out.
    jump = meta.get("timestamp_jump")
    if jump:
        warnings.append(
            f"This video's timestamps jump by about {_spoken_length(jump['gap'])} after "
            f"{_spoken_length(jump['at'])} of video: the jump is left out, and the frames "
            "follow one another."
        )
    # Without the packets, a header frame count disagreeing with durationxfps
    # usually means irregular timestamps.
    if not meta.get("scanned") and not cut_from and header_frames and duration > 0 and fps > 0:
        expected = duration * fps
        if abs(header_frames - expected) / max(expected, 1) > 0.05:
            warnings.append(
                f"Frame count ({header_frames}) doesn't match durationxfps (~{int(expected)}); "
                f"timestamps may be irregular."
            )
    tracks = meta.get("video_tracks") or 1
    if tracks > 1:
        warnings.append(
            f"This file has {tracks} video tracks: only the first one is shown and "
            "annotated, the others are left out."
        )

    return errors, warnings


def _check_hls_files(hls_base: str, duration_seconds: float) -> tuple[list[str], list[str]]:
    """The file checks of verify_hls_output: the errors found, and the last
    segment of each rung that has one, for the decode check."""
    errors: list[str] = []
    last_segments: list[str] = []
    try:
        quality_names = sorted(
            d
            for d in os.listdir(hls_base)
            if os.path.isfile(os.path.join(hls_base, d, "playlist.m3u8"))
        )
    except OSError:
        return ["HLS output directory is missing after transcode."], []
    if not quality_names:
        return ["No video renditions were produced."], []
    for name in quality_names:
        qdir = os.path.join(hls_base, name)
        playlist = os.path.join(qdir, "playlist.m3u8")
        if not os.path.exists(playlist):
            errors.append(f"{name}: playlist missing after transcode.")
            continue
        try:
            with open(playlist, encoding="utf-8") as f:
                seg_total = sum(
                    float(line.split(":", 1)[1].rstrip(", \n"))
                    for line in f
                    if line.startswith("#EXTINF:")
                )
        except (OSError, ValueError):
            errors.append(f"{name}: playlist unreadable after transcode.")
            continue
        # The summed segment durations are the stream's real length; it must match.
        if duration_seconds > 0 and abs(seg_total - duration_seconds) > max(
            8.0, duration_seconds * 0.05
        ):
            errors.append(
                f"{name}: transcoded stream is {seg_total:.0f}s but the source is "
                f"{duration_seconds:.0f}s, so the stream is incomplete."
            )
        segs = sorted(f for f in os.listdir(qdir) if f.endswith(".ts"))
        if not segs:
            errors.append(f"{name}: no video segments produced.")
        else:
            last_segments.append(os.path.join(qdir, segs[-1]))
    return errors, last_segments


async def verify_hls_output(hls_base: str, duration_seconds: float) -> list[str]:
    """Sanity-check the transcoded HLS against the source. Returns hard errors ([]=OK)."""
    errors, last_segments = await asyncio.to_thread(_check_hls_files, hls_base, duration_seconds)
    for segment in last_segments:
        if not await _decodes_ok(segment, SEGMENT_INPUT_GUARD):
            rung = os.path.basename(os.path.dirname(segment))
            errors.append(f"{rung}: final segment is not decodable.")
    return errors


# The always-on rungs. The 720p rung is the annotation space (annotation_space,
# and the editor's coordSize), so it is built for every dataset whatever the
# source's size or the quality chosen.
BASE_QUALITIES: list[dict] = [
    {"name": "360p", "height": 360, "bitrate": "800k", "maxrate": "856k", "bufsize": "1200k"},
    {
        "name": ANNOTATION_RUNG,
        "height": ANNOTATION_HEIGHT,
        "bitrate": "2800k",
        "maxrate": "2996k",
        "bufsize": "4200k",
    },
]

# Opt-in, view-only rungs (per-dataset ``stream_quality``). These exist so a 4K
# source can be watched at high fidelity in the editor; annotations stay in the
# 720p space (the frontend clamps its coordinate space, and captures rescale via
# drawImage). Bitrates increase with height, because the editor pins playback
# to the highest-bitrate level, so a taller rung must always have a higher
# bitrate. The 2160p encode of a long video is slow, so it gets a larger ffmpeg
# timeout.
EXTRA_QUALITIES: dict[str, dict] = {
    "1080p": {
        "name": "1080p",
        "height": 1080,
        "bitrate": "5000k",
        "maxrate": "5350k",
        "bufsize": "7500k",
    },
    "2160p": {
        "name": "2160p",
        "height": 2160,
        "bitrate": "16000k",
        "maxrate": "17100k",
        "bufsize": "24000k",
        "timeout_scale": 2.0,
    },
}

# Ordered from low to high so the quality fallback can walk down to what the
# source supports.
_EXTRA_ORDER = ["1080p", "2160p"]

#: The streaming ceilings a dataset may choose: the base ladder alone, or one
#: extra rung on top of it.
STREAM_QUALITIES = frozenset({ANNOTATION_RUNG, *EXTRA_QUALITIES})

#: The frame rates a stream may be re-timed to (upload and reprocess). At least
#: one frame a second, because a lower rate would turn a short video into a
#: stream far longer than the video.
MIN_TARGET_FPS = 1
MAX_TARGET_FPS = 240


def build_hls_ladder(stream_quality: str | None, source_height: int | None) -> list[dict]:
    """The rungs to transcode for a dataset: the base ladder plus at most one
    opt-in rung.

    Pure so it can be unit-tested. Rules:
    - The base 360p and 720p rungs are always produced, including the upscale
      of sources smaller than 720p, because the 720p rung is the annotation
      coordinate space and must stay stable.
    - An extra rung is added only when requested via ``stream_quality`` and the
      source is tall enough for it: a high rung never upscales. When the
      requested rung exceeds the source, fall back to the tallest extra rung the
      source does support (e.g. 2160p requested for a 1440p source gives 1080p).
    - An unknown source height gives the base ladder only.

    ``source_height`` is the picture's short side, which names the quality:
    a portrait 1080x1920 video is a 1080p source, and its 1080p rung is 1080
    wide (rung_size).
    """
    ladder = [dict(q) for q in BASE_QUALITIES]
    if not stream_quality or stream_quality not in EXTRA_QUALITIES:
        return ladder
    if not source_height or source_height <= 0:
        return ladder
    requested_height = EXTRA_QUALITIES[stream_quality]["height"]
    best: dict | None = None
    for name in _EXTRA_ORDER:
        q = EXTRA_QUALITIES[name]
        if q["height"] <= min(requested_height, source_height):
            best = q
    if best is not None:
        ladder.append(dict(best))
    return ladder


# Encoding time allowed per second of video, for one quality. On a 24-thread
# machine, the slowest base quality from a 4K source took 0.35 s per second of
# video; six leaves room for a 4-core server running two encodes at once. Only a
# video longer than ten minutes gets more than the configured floor from it.
_ENCODE_SECONDS_PER_VIDEO_SECOND = 6.0
# The length comes from the file's own header, which an uploaded file can set to
# anything, so the allowance stops growing at this length; only the floor (the
# operator's setting) can be higher.
_MAX_LENGTH_ALLOWANCE_SECONDS = 24 * 3600.0


def rung_timeout_seconds(q: dict, duration_seconds: float | None = None) -> float:
    """How long this rung's encode may run before it is killed.

    The configured budget (``ANNOTATEHQ_TRANSCODE_TIMEOUT_SECONDS``) is the
    floor; a long video gets time in proportion to its length instead, so a
    recording several hours long is not cut off by a fixed limit. Scaled per
    rung: 2160p gets double, being far slower per second of video. The setting
    is read at call time, and the function is pure so it can be tested without
    ffmpeg.
    """
    budget = float(settings.transcode_timeout_seconds)
    if duration_seconds and duration_seconds > 0:
        by_length = min(
            duration_seconds * _ENCODE_SECONDS_PER_VIDEO_SECOND, _MAX_LENGTH_ALLOWANCE_SECONDS
        )
        budget = max(budget, by_length)
    return budget * float(q.get("timeout_scale", 1.0))


#: Increased whenever a rung would come out with different pictures, or the
#: same pictures at different times, for the same source. A reprocess reuses
#: the finished rungs on disk (transcode_to_hls), and a rung of an earlier
#: build beside new ones could play one quality a frame apart from another.
#: 2: no sound, the first picture at 0, one constant rate, square pixels.
#: 3: the first video track that is not a cover picture (VIDEO_TRACK), in
#: 8-bit 4:2:0 at the High profile (the same pictures at the same times for
#: an ordinary file; a 10-bit source then plays in every browser).
STREAM_BUILD_VERSION = 3
#: Where a rung records the build it was made by (rung_build).
_BUILD_FILE = "build.json"


def _short_side(width: int | None, height: int | None) -> int | None:
    """The picture's short side, which names a quality: a 1080p rung of a
    portrait video is 1080 wide. None when the size is unknown."""
    if width and height and width > 0 and height > 0:
        return min(width, height)
    return height


def rung_size(
    q: dict, source_width: int | None, source_height: int | None
) -> tuple[int | None, int]:
    """A rung's picture size: (width, height); width None when the source's
    size is unknown (ffmpeg then works it out, as ``scale=-2:height``).

    The base rungs (360p, 720p) have that height whatever the picture's shape:
    the 720p one is the annotation space, 720 high for the editor and the
    exports. A view-only rung (1080p, 2160p) is named by its short side, as
    the source's quality is; scaled by height, a portrait 1080x1920 video's
    "1080p" would be 608x1080, a third of its pixels.
    """
    if q["name"] in EXTRA_QUALITIES and source_width and source_height:
        if source_height > source_width:
            width = q["height"]
            return width, even_scaled_width(width, source_height, source_width) or width
    return even_scaled_width(q["height"], source_width, source_height), q["height"]


def streamed_quality(stream_quality: str | None, width: int | None, height: int | None) -> str:
    """The quality a dataset is actually streamed at: the view-only rung its
    ladder has, or else 720p. A source too small for the requested 1080p is
    therefore reported as streaming at 720p."""
    extras = [
        q["name"]
        for q in build_hls_ladder(stream_quality, _short_side(width, height))
        if q["name"] in EXTRA_QUALITIES
    ]
    return extras[-1] if extras else ANNOTATION_RUNG


#: Transfer curves of HDR video (PQ, as an iPhone records, and HLG).
_HDR_TRANSFERS = frozenset({"smpte2084", "arib-std-b67"})


def _tonemap(transfer: str) -> str:
    """Filter that tone-maps HDR to the standard range (BT.709), after the
    picture is scaled down. Converting only the pixel format would leave an
    iPhone's HDR video washed out and still tagged BT.2020. Every step states
    its input properties explicitly, because a frame that lost its colour
    properties on the way (in the scaler) makes zscale fail outright."""
    return (
        f"zscale=tin={transfer}:min=bt2020nc:pin=bt2020:rin=tv:t=linear:npl=100,"
        "format=gbrpf32le,zscale=tin=linear:pin=bt2020:min=gbr:p=bt709,"
        "tonemap=tonemap=hable:desat=0,"
        "zscale=tin=linear:pin=bt709:min=gbr:t=bt709:m=bt709:r=tv,format=yuv420p"
    )


async def _hdr_transfer(filepath: str) -> str | None:
    """The HDR transfer curve of the video track (VIDEO_TRACK), if it is HDR
    and its first frame can be tone-mapped (tried once, on one frame, so a
    file the conversion cannot handle is streamed without tone mapping
    instead of failing). Best effort: any failure counts as not HDR."""
    try:
        rc, out = await _run_proc(
            [
                "ffprobe",
                "-v",
                "error",
                *SOURCE_INPUT_GUARD,
                "-select_streams",
                VIDEO_TRACK,
                "-show_entries",
                "stream=color_transfer",
                "-of",
                "csv=p=0",
                filepath,
            ],
            timeout=60,
        )
        first = out.strip().splitlines()[0].strip().strip(",") if rc == 0 and out.strip() else ""
        if first not in _HDR_TRANSFERS:
            return None
        rc, _ = await _run_proc(
            [
                "ffmpeg",
                "-nostdin",
                "-v",
                "error",
                *SOURCE_INPUT_GUARD,
                "-i",
                filepath,
                "-map",
                f"0:{VIDEO_TRACK}",
                "-frames:v",
                "1",
                "-vf",
                _tonemap(first),
                "-f",
                "null",
                "-",
            ],
            timeout=120,
        )
    except Exception:
        logger.warning("Could not tell whether %s is HDR", filepath, exc_info=True)
        return None
    if rc != 0:
        logger.warning("HDR video %s does not tone-map; streamed without it", filepath)
        return None
    return first


def rung_build(
    width: int | None,
    height: int,
    target_fps: float | None = None,
    source_rate: str | None = None,
    hdr: str | None = None,
) -> tuple[str, dict[str, Any] | None]:
    """The video filter for one rung, and the record of that build (None for a
    caller that gives no rate, whose rungs are built and reused without a
    build record).

    - ``settb=AVTB,setpts=N/(rate*TB)``: every picture of the file once, in
      the order it is shown, picture n at n / rate (to the microsecond),
      whatever its own timestamp. Following the source timestamps instead,
      with sound that starts first, a start offset, a clock jump or a
      variable rate, a constant-rate output would fill the time with copies
      of a picture or leave pictures out.
    - ``fps``: the single rate of the stream: the source's (exactly,
      30000/1001), which keeps each picture on its own frame; or the lower one
      requested, where each slot takes the last picture shown by its time
      (round=up), so frame 0 is the first picture.
    - ``scale`` to the rung's size (rung_size, from the size the dataset
      records: the picture as shown, with square pixels) and ``setsar=1``:
      every rung has the same shape as the annotation space, whatever the
      source's pixels.
    """
    size = f"scale={width}:{height},setsar=1" if width else f"scale=-2:{height}"
    if hdr:
        size += f",{_tonemap(hdr)}"
    rate = f"{target_fps:g}" if target_fps else source_rate
    if source_rate:
        timing = f"settb=AVTB,setpts=N/({source_rate}*TB),fps={rate}"
    elif target_fps:
        timing = f"setpts=PTS-STARTPTS,fps={rate}"
    else:
        return size, None
    if target_fps:
        timing += ":round=up"
    build = {
        "version": STREAM_BUILD_VERSION,
        "width": width,
        "height": height,
        "timing": timing,
        "rate": rate,
        "retimed": bool(target_fps),
        # Only for HDR: the record of an ordinary source is unchanged, so its
        # rungs stay reusable.
        **({"tonemapped": True} if hdr else {}),
    }
    return f"{timing},{size}", build


def read_rung_build(rung_dir: str) -> dict[str, Any] | None:
    """The build a rung records, or None when it has no build record."""
    try:
        with open(os.path.join(rung_dir, _BUILD_FILE), encoding="utf-8") as f:
            built = json.load(f)
    except (OSError, ValueError):
        return None
    return built if isinstance(built, dict) else None


def _write_rung_build(rung_dir: str, build: dict[str, Any]) -> None:
    """Record a finished rung's build. Written to a temporary file and renamed,
    because in a rebuild beside the live streams the rung's files may be hard
    links to theirs."""
    tmp = os.path.join(rung_dir, f".{_BUILD_FILE}.{uuid.uuid4().hex[:8]}")
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        json.dump(build, f)
    os.replace(tmp, os.path.join(rung_dir, _BUILD_FILE))


async def rung_traits(rung_dir: str) -> dict[str, Any] | None:
    """Describe a finished rung on disk, from its first segment: whether it
    has sound, whether its pixels are square, its picture size and rate, and
    the build it records. None when there is no segment to read."""
    try:
        names = await asyncio.to_thread(os.listdir, rung_dir)
    except OSError:
        return None
    segments = sorted(n for n in names if n.endswith(".ts"))
    if not segments:
        return None
    rc, out = await _run_proc(
        [
            "ffprobe",
            "-v",
            "error",
            *SEGMENT_INPUT_GUARD,
            "-show_entries",
            "stream=codec_type,width,height,sample_aspect_ratio,r_frame_rate",
            "-of",
            "json",
            os.path.join(rung_dir, segments[0]),
        ],
        timeout=30.0,
    )
    if rc != 0:
        return None
    try:
        streams = json.loads(out).get("streams") or []
    except (ValueError, AttributeError):
        return None
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    if video is None:
        return None
    return {
        "built": await asyncio.to_thread(read_rung_build, rung_dir),
        "sound": any(s.get("codec_type") == "audio" for s in streams),
        "square": _aspect(video.get("sample_aspect_ratio")) is None,
        "width": int(parse_number(video.get("width")) or 0),
        "height": int(parse_number(video.get("height")) or 0),
        "rate": parse_rate(video.get("r_frame_rate")),
    }


async def _rung_reusable(rung_dir: str, build: dict[str, Any], match_unrecorded: bool) -> bool:
    """Whether a finished rung on disk is the one ``build`` would make.

    ``match_unrecorded``: the source is one for which a rung without a build
    record comes out the same (its pictures exactly at its own rate, none
    missing, not re-timed), so such a rung may be reused when it also has no
    sound, square pixels, and the wanted size and rate.
    """
    built = await asyncio.to_thread(read_rung_build, rung_dir)
    if built is not None:
        return built == build
    if not match_unrecorded or build.get("retimed") or build.get("tonemapped"):
        return False
    traits = await rung_traits(rung_dir)
    wanted = parse_rate(build.get("rate"))
    if traits is None or wanted is None or traits["rate"] is None:
        return False
    return (
        not traits["sound"]
        and traits["square"]
        and (traits["width"], traits["height"]) == (build["width"], build["height"])
        and abs(float(traits["rate"]) - float(wanted)) <= 0.001 * float(wanted)
    )


def stream_frame_count(rung_dir: str, rate: object) -> int | None:
    """How many frames a finished rung contains: its segments' total length
    (from the playlist) times the single rate it is built at (rung_build). The
    editor offers this frame count, so the last frame it offers is the
    stream's last. None when it cannot be determined."""
    exact = parse_rate(rate)
    if exact is None:
        return None
    try:
        with open(os.path.join(rung_dir, "playlist.m3u8"), encoding="utf-8") as f:
            playlist = f.read()
    except OSError:
        return None
    if "#EXT-X-ENDLIST" not in playlist:
        return None
    total = 0.0
    for line in playlist.splitlines():
        if line.startswith("#EXTINF:"):
            length = parse_number(line[len("#EXTINF:") :].split(",", 1)[0])
            if length is None:
                return None
            total += length
    frames = round(total * float(exact))
    return frames if frames > 0 else None


def _remove_stale_rungs(hls_base: str, valid_names: set[str]) -> None:
    """Delete rung directories from a previous transcode that the current
    ladder no longer produces. The ladder varies per upload (stream_quality and
    source dimensions), so a re-upload at a lower quality would otherwise leave
    the old high rung's playlist and segments behind, failing
    verify_hls_output against the new source's duration (a false "incomplete
    stream" error), or remaining as an orphaned copy of the previous video."""
    if not os.path.isdir(hls_base):
        return
    for entry in os.listdir(hls_base):
        path = os.path.join(hls_base, entry)
        if os.path.isdir(path) and entry not in valid_names:
            logger.info("Removing stale HLS rung %s (not in current ladder)", path)
            shutil.rmtree(path, ignore_errors=True)


def rung_is_complete(out_dir: str) -> bool:
    """True when a rung directory contains a finished VOD transcode: a playlist
    that ffmpeg closed with ENDLIST, plus at least one segment. Used to skip
    re-encoding rungs that already exist when only the ladder changed."""
    playlist_path = os.path.join(out_dir, "playlist.m3u8")
    try:
        with open(playlist_path, encoding="utf-8") as f:
            if "#EXT-X-ENDLIST" not in f.read():
                return False
    except OSError:
        return False
    try:
        return any(name.endswith(".ts") for name in os.listdir(out_dir))
    except OSError:
        return False


#: Called with overall ladder progress in 0..1 as a transcode proceeds.
ProgressSink = Callable[[float], Awaitable[None]]


class TranscodeAborted(Exception):
    """Raised by a progress sink to stop the transcode: the job it belongs to
    no longer owns the dataset. ffmpeg is killed, and nothing on disk is
    removed (it belongs to whoever owns the dataset now)."""


async def _report(sink: ProgressSink | None, fraction: float) -> None:
    """Publish progress, swallowing anything the sink throws except an abort.

    Progress reporting is secondary to the actual job. A brief database error
    while recording "62%" is not a reason to fail an encode that is going
    fine, and callers should not have to handle that at every call site.
    """
    if sink is None:
        return
    try:
        await sink(max(0.0, min(1.0, fraction)))
    except TranscodeAborted:
        raise
    except Exception:
        logger.debug("Progress sink failed; continuing transcode", exc_info=True)


# How often a running encode checks that its run still owns the dataset.
_FENCE_CHECK_SECONDS = 15


async def _pump_ffmpeg_progress(
    stdout: asyncio.StreamReader,
    *,
    duration_seconds: float | None,
    sink: ProgressSink | None,
    done_before: float,
    share: float,
) -> None:
    """Turn ffmpeg's -progress stream into overall ladder fractions.

    ffmpeg emits `key=value` lines; `out_time_us` (older builds: `out_time_ms`,
    which is also microseconds despite the name) gives the position reached in
    the stream's own timeline (from its first picture), so it stays the right
    numerator when the output is re-timed. Anything unparseable is skipped
    rather than guessed at.

    This must read stdout to EOF even when it has nothing to report: ffmpeg is
    always started with `-progress pipe:1`, and a pipe nobody drains fills its
    OS buffer after a few minutes, at which point ffmpeg blocks mid-encode and
    the job fails with a timeout and no visible error.
    """
    # Also published at least this often, whether progress moved or not: the
    # sink is what notices that the run was replaced (a Reset, a new upload)
    # and stops it. With one write per 1% only, a 4K rung of a long video could
    # continue for minutes after a Reset, occupying one of the worker's two
    # slots.
    every = _FENCE_CHECK_SECONDS
    if not duration_seconds or duration_seconds <= 0:
        checked = time.monotonic()
        async for _ in stdout:
            if time.monotonic() - checked >= every:
                checked = time.monotonic()
                await _report(sink, done_before)
        return
    last_published = -1.0
    checked = time.monotonic()
    async for raw in stdout:
        line = raw.decode("utf-8", errors="ignore").strip()
        key, _, value = line.partition("=")
        if key not in ("out_time_us", "out_time_ms"):
            continue
        try:
            # Clamped at zero: sources with a negative start pts report
            # negative positions for the first frames, and the bar must not
            # drop below the level reached by the previous rung.
            seconds = max(0, int(value)) / 1_000_000
        except ValueError:
            continue
        overall = done_before + share * min(1.0, seconds / duration_seconds)
        # Publish on visible movement, or after a while: otherwise a chatty
        # encode would write the same value to the database several times a
        # second.
        if overall - last_published >= 0.01 or time.monotonic() - checked >= every:
            last_published = overall
            checked = time.monotonic()
            await _report(sink, overall)


def _write_master_playlist(hls_base: str, variants: list[dict]) -> None:
    with open(os.path.join(hls_base, "master.m3u8"), "w", encoding="utf-8") as f:
        f.write("#EXTM3U\n")
        f.write("#EXT-X-VERSION:3\n")
        for vp in variants:
            attrs = f"BANDWIDTH={vp['bandwidth']}"
            if vp.get("resolution_width"):
                attrs += f",RESOLUTION={vp['resolution_width']}x{vp['resolution_height']}"
            f.write(f"#EXT-X-STREAM-INF:{attrs}\n")
            f.write(f"{vp['name']}/playlist.m3u8\n")


async def transcode_to_hls(
    source_path: str,
    dataset_id: str,
    stream_quality: str | None = None,
    source_width: int | None = None,
    source_height: int | None = None,
    reuse_existing: bool = False,
    target_fps: float | None = None,
    duration_seconds: float | None = None,
    on_progress: ProgressSink | None = None,
    out_base: str | None = None,
    source_rate: str | None = None,
    match_unrecorded: bool = False,
    still_current: Callable[[], Awaitable[bool]] | None = None,
) -> str:
    """Transcode a video file into multi-quality HLS segments.

    ``stream_quality`` opts the dataset into one view-only high rung (1080p/2160p)
    on top of the always-on 360p+720p base ladder; ``source_width``/``source_height``
    gate it so a rung never upscales, and let the master playlist advertise
    RESOLUTION for each rung. Returns the folder the streams were written to
    (``out_base``, else the dataset's folder in settings.hls_dir).

    ``target_fps`` re-times the output to that frame rate (see the note on
    re-timing below). Leave it None to keep the source rate, ``source_rate``
    (the exact one, "30000/1001": extract_video_metadata's ``rate``). With
    neither, the rungs are built without a build record (rung_build).
    ``match_unrecorded`` lets a reprocess reuse rungs that have no build record,
    for a source whose rungs come out the same either way (_rung_reusable).

    ``duration_seconds`` and ``on_progress`` together report how far along the
    whole ladder the transcode is, as a fraction. Reporting is strictly best
    effort: a sink that raises, or an ffmpeg build that reports nothing useful,
    must never fail a transcode that is otherwise working.

    ``reuse_existing`` skips rungs whose finished output is already on disk.
    Safe only when the source file is unchanged (a reprocess or quality change
    of the stored upload, never a new upload): changing 720p to 1080p then
    costs one 1080p encode instead of a full ladder rebuild. verify_hls_output
    still checks the combined result, and the caller falls back to a full
    rebuild if that fails.

    ``out_base`` writes the streams somewhere other than the dataset's own
    directory (a rebuild that must not touch the streams being played).

    ``still_current`` reports whether the job this transcode belongs to still
    owns the dataset. A failure cleans up what it wrote only while it does:
    once a newer job owns the dataset, the directory belongs to that job, and
    removing it would delete the newer job's streams.
    """
    hls_base = out_base or os.path.join(settings.hls_dir, dataset_id)
    await asyncio.to_thread(os.makedirs, hls_base, exist_ok=True)

    qualities = build_hls_ladder(stream_quality, _short_side(source_width, source_height))
    # Check that this run still owns the dataset: the progress sink refuses
    # (and stops the run) once another run owns it. Checked before anything
    # below touches the folder, so a run replaced during its checks of the
    # source (a Reset, then a new upload) cannot clear the newer run's streams
    # and write into them.
    await _report(sink=on_progress, fraction=0.0)
    # A re-upload may use a smaller ladder than the previous transcode; stale
    # rung directories would break verification (they contain the old video).
    # For a new upload they are removed now. A reprocess of the same source
    # removes them only once it has succeeded: a failure must leave the
    # previous set, and the master playlist listing it, exactly as they were.
    if not reuse_existing:
        await asyncio.to_thread(_remove_stale_rungs, hls_base, {q["name"] for q in qualities})

    variant_playlists: list[dict] = []
    building: str | None = None  # the rung directory being written right now
    # Every rung counts the same. Taller ones take longer, but the bar only has
    # to move in the right direction at roughly the right pace; a weighting
    # tuned to one machine's encoder would be wrong on another.
    share = 1.0 / max(1, len(qualities))
    hdr = await _hdr_transfer(source_path)

    try:
        for rung_index, q in enumerate(qualities):
            out_dir = os.path.join(hls_base, q["name"])
            await asyncio.to_thread(os.makedirs, out_dir, exist_ok=True)
            playlist_path = os.path.join(out_dir, "playlist.m3u8")
            segment_pattern = os.path.join(out_dir, "seg_%04d.ts")

            width, height = rung_size(q, source_width, source_height)
            vf, build = rung_build(width, height, target_fps, source_rate, hdr=hdr)
            building = None
            finished = reuse_existing and await asyncio.to_thread(rung_is_complete, out_dir)
            if finished and (
                build is None or await _rung_reusable(out_dir, build, match_unrecorded)
            ):
                logger.info(
                    "Reusing existing %s rung for %s (source unchanged)", q["name"], dataset_id
                )
                variant_playlists.append(
                    {
                        "name": q["name"],
                        "bandwidth": int(q["bitrate"].replace("k", "")) * 1000,
                        "resolution_height": height,
                        "resolution_width": width,
                    }
                )
                await _report(sink=on_progress, fraction=(rung_index + 1) * share)
                continue
            if finished:
                # Finished, but not what this build makes: rebuild it from
                # scratch. The directory is removed first because, in a
                # rebuild beside the live streams, its files are hard links to
                # theirs (_link_finished_rungs), and ffmpeg writing over them
                # would rewrite the ones being played.
                await asyncio.to_thread(shutil.rmtree, out_dir, True)
                await asyncio.to_thread(os.makedirs, out_dir, exist_ok=True)

            # Re-timed only when the caller asked for a lower rate. Annotations
            # are keyed by frame number, so re-timing a video that already has
            # annotations would shift every one of them off its frame; the
            # route layer refuses that case, leaving this safe for a first
            # upload or an un-annotated dataset. Without target_fps the output
            # keeps the source rate (a variable one: its average, rung_build).
            building = out_dir
            cmd = [
                "ffmpeg",
                # Errors only on stderr, so stderr contains only the failure.
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                *SOURCE_INPUT_GUARD,
                "-i",
                source_path,
                # The track every probe reads (VIDEO_TRACK). By default
                # ffmpeg picks the largest, so a file with a second video track
                # would stream that one, squeezed into the first one's size,
                # at the first one's rate.
                "-map",
                f"0:{VIDEO_TRACK}",
                # Pictures only: the sound is a file of its own
                # (extract_sound), played beside them. In the streams it would
                # shift the frames: an AAC track starts about 21 ms before its
                # pictures (the encoder's priming), the player counts from the
                # earlier of the two, and every picture of a video with sound
                # would come one frame late (up to three at 120 fps).
                "-an",
                "-sn",
                "-dn",
                "-vf",
                vf,
                # The filter sets the rate; nothing is added or dropped after it.
                *(["-fps_mode", "passthrough"] if build is not None else []),
                "-c:v",
                "libx264",
                # 8-bit 4:2:0 at the High profile, which every browser
                # decodes. Passed through, a 10-bit source (an iPhone's HDR
                # video), a ProRes or a 4:4:4 one would be streamed as High 10,
                # 4:2:2 or 4:4:4, which Safari and Firefox do not play.
                "-pix_fmt",
                "yuv420p",
                "-profile:v",
                "high",
                # Tone-mapped HDR is BT.709, and is tagged as such; keeping
                # the source's BT.2020 / PQ tags would make players render it
                # wrongly.
                *(
                    ["-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709"]
                    if hdr
                    else []
                ),
                "-preset",
                "fast",
                "-b:v",
                q["bitrate"],
                "-maxrate",
                q["maxrate"],
                "-bufsize",
                q["bufsize"],
                # Force a keyframe every 1s and disable scene-cut detection.
                # Without this, x264's default GOP (~250 frames) places keyframes
                # tens of seconds apart, so the HLS muxer (which can only split at
                # keyframes) emits very irregular 2-51s segments and the player
                # can only seek to those sparse keyframes, which makes
                # frame-accurate scrubbing on long videos stall. A 1s keyframe
                # cadence keeps segments regular (~4s) and every frame quick to
                # seek to.
                "-force_key_frames",
                "expr:gte(t,n_forced*1)",
                "-sc_threshold",
                "0",
                "-hls_time",
                "4",
                "-hls_playlist_type",
                "vod",
                "-hls_segment_filename",
                segment_pattern,
                "-hls_list_size",
                "0",
                # Machine-readable position on stdout, and the human-readable
                # progress output off stderr, so a failure message stays
                # readable.
                "-progress",
                "pipe:1",
                "-nostats",
                playlist_path,
            ]
            try:
                proc = await asyncio.create_subprocess_exec(
                    *cmd,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                )
            except FileNotFoundError as exc:
                # Treated as a failed run like any other (cleaned up, with the
                # reason on the dataset), not a bare "No such file" from the
                # worker.
                raise ProcessingError(
                    "FFmpeg is not installed where the video worker runs."
                ) from exc
            # communicate() would buffer to EOF, which is no use for progress:
            # stdout is drained as it arrives while stderr is collected alongside
            # it, so a full stderr pipe can never wedge the encode.
            assert proc.stdout is not None
            assert proc.stderr is not None
            stderr_task = asyncio.create_task(proc.stderr.read())
            progress_task = asyncio.create_task(
                _pump_ffmpeg_progress(
                    proc.stdout,
                    duration_seconds=duration_seconds,
                    sink=on_progress,
                    done_before=rung_index * share,
                    share=share,
                )
            )
            try:
                # Configured budget per rung, more for a long video; the
                # 2160p encode gets longer.
                await asyncio.wait_for(
                    asyncio.gather(progress_task, stderr_task, proc.wait()),
                    timeout=rung_timeout_seconds(q, duration_seconds),
                )
            except BaseException as exc:
                # Timeout, a reader task failing, or cancellation from above:
                # in every case ffmpeg must not be left alive and unreaped.
                progress_task.cancel()
                stderr_task.cancel()
                with contextlib.suppress(ProcessLookupError):
                    proc.kill()
                await proc.wait()
                if isinstance(exc, TimeoutError):
                    raise ProcessingError(f"FFmpeg timed out transcoding {q['name']}") from exc
                raise
            stderr = stderr_task.result()
            rc = proc.returncode
            if rc != 0:
                detail = _stderr_tail(stderr, source_path)
                if rc is not None and rc < 0 and not detail:
                    # Stopped from outside, with nothing written: on a server
                    # that is most often the memory limit (mem_limit). The
                    # message says so, since without a reason the person would
                    # retry the same quality, which fails the same way.
                    detail = (
                        f"the encoder was stopped (signal {-rc}); the video "
                        "worker may have run out of memory. Choose a lower video "
                        "quality if one is offered; otherwise the server needs more "
                        "memory for this video (ANNOTATEHQ_WORKER_MEM_LIMIT)."
                    )
                logger.error("FFmpeg failed for %s (rc=%d): %s", q["name"], proc.returncode, detail)
                raise ProcessingError(f"FFmpeg failed for {q['name']}: {detail}")

            logger.info("FFmpeg %s transcode complete for %s", q["name"], dataset_id)
            if build is not None:
                await asyncio.to_thread(_write_rung_build, out_dir, build)
            await _report(sink=on_progress, fraction=(rung_index + 1) * share)

            variant_playlists.append(
                {
                    "name": q["name"],
                    "bandwidth": int(q["bitrate"].replace("k", "")) * 1000,
                    "resolution_height": height,
                    "resolution_width": width,
                }
            )
    except Exception as exc:
        if isinstance(exc, TranscodeAborted) or (
            still_current is not None and not await still_current()
        ):
            raise
        if reuse_existing:
            # A reprocess of the same source: the other rungs are finished and
            # playing, and removing the whole directory would take the video
            # away from its annotators because of a failed upgrade (a 2160p
            # rung that ran out of time, for example). Only the rung being
            # written is removed; the master playlist on disk still lists the
            # ones that remain.
            if building is not None:
                await asyncio.to_thread(shutil.rmtree, building, ignore_errors=True)
        else:
            await asyncio.to_thread(shutil.rmtree, hls_base, ignore_errors=True)
        raise

    if reuse_existing:
        await asyncio.to_thread(_remove_stale_rungs, hls_base, {q["name"] for q in qualities})

    # The master playlist. RESOLUTION lets the player select levels by height
    # (the frontend pins its capture instances to the 720p annotation rung by
    # height); omitted when the source dimensions are unknown.
    await asyncio.to_thread(_write_master_playlist, hls_base, variant_playlists)
    return hls_base
