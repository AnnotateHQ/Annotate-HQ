"""Reading a stored stream picture by picture, for the tracking worker.

A frame number is a picture's position in the 720p stream, which is the
annotation space (see media_service). Nothing here seeks by time: the frames of
each segment are worked out from the playlist, every segment starts on a
keyframe, and pictures are counted from the start of the segment that contains
the first one wanted. A frame number therefore gives the same picture whichever
chunk reads it, and the frames on either side of a chunk boundary are
consecutive.
"""

import asyncio
import itertools
import json
import logging
import os
import shutil
import tempfile
from dataclasses import dataclass
from fractions import Fraction

from src.services import scan_service
from src.services.annotation_space import ANNOTATION_RUNG
from src.services.media_service import parse_number, parse_rate, run_command

logger = logging.getLogger(__name__)

#: The size, on its longest side, at which a frame is sent to the AI service:
#: the same as the editor sends, and the size the model scales to anyway.
CAPTURE_SIDE = 1024
#: The time an ffmpeg frame read may take: a fixed part, plus a part for each
#: frame it decodes. A read that takes longer is stopped, so a run never waits
#: forever while renewing its lease.
READ_SECONDS = 120.0
READ_SECONDS_PER_FRAME = 0.05


class StreamUnreadable(Exception):
    """The stream is missing, or does not match its playlist."""


@dataclass(frozen=True)
class Segment:
    name: str
    first_frame: int
    frames: int


@dataclass(frozen=True)
class StreamInfo:
    directory: str
    rate: Fraction
    #: The annotation space, which is the stream rung's own pixel size.
    width: int
    height: int
    segments: tuple[Segment, ...]
    #: A CT scan's window (centre, width): its frames are axial slices drawn
    #: from the volume through it (open_scan), not decoded from a stream.
    scan_window: tuple[float, float] | None = None

    @property
    def frame_count(self) -> int:
        last = self.segments[-1]
        return last.first_frame + last.frames

    @property
    def capture_size(self) -> tuple[int, int]:
        """The size frames are sent at, with both sides even for the encoder."""
        scale = min(1.0, CAPTURE_SIDE / max(self.width, self.height))
        return (
            max(2, round(self.width * scale / 2) * 2),
            max(2, round(self.height * scale / 2) * 2),
        )


def parse_playlist(text: str, rate: Fraction) -> tuple[Segment, ...]:
    """The segments of a finished playlist, each with its first frame. Frames
    are counted in whole frames per segment, so rounding errors in the segment
    lengths never accumulate."""
    if "#EXT-X-ENDLIST" not in text:
        raise StreamUnreadable("the stream is not finished")
    out: list[Segment] = []
    first = 0
    length: float | None = None
    for raw in text.splitlines():
        line = raw.strip()
        if line.startswith("#EXTINF:"):
            length = parse_number(line[len("#EXTINF:") :].split(",", 1)[0])
            if length is None:
                raise StreamUnreadable(f"the stream's playlist is damaged: {line[:40]}")
        elif line and not line.startswith("#"):
            if length is None:
                raise StreamUnreadable("the stream's playlist is damaged")
            # A segment is a file of the rung's own folder: the names are
            # joined for ffmpeg's concat input, where "|" separates them.
            if any(c in line for c in "/\\|:") or line.startswith("."):
                raise StreamUnreadable("the stream's playlist is damaged")
            frames = round(length * float(rate))
            out.append(Segment(line, first, frames))
            first += frames
            length = None
    if not out or first == 0:
        raise StreamUnreadable("the stream has no frames")
    return tuple(out)


def open_stream(
    hls_dir: str,
    dataset_id: str,
    fps: float | None,
    size: tuple[int, int] = (0, 0),
    window: dict | None = None,
) -> StreamInfo:
    """What the worker needs to know about a dataset's annotation stream.

    ``fps`` and ``size`` (the annotation space, from the dataset) are used
    when the stream rung has no build record giving them. A CT scan has no
    stream: its slices are its frames, drawn through ``window`` (the run's)
    or else the scan's default window (open_scan)."""
    if os.path.exists(os.path.join(hls_dir, dataset_id, scan_service.META_JSON)):
        return open_scan(hls_dir, dataset_id, size, window)
    directory = os.path.join(hls_dir, dataset_id, ANNOTATION_RUNG)
    try:
        with open(os.path.join(directory, "playlist.m3u8"), encoding="utf-8") as f:
            playlist = f.read()
    except OSError as exc:
        raise StreamUnreadable("the video's stream cannot be read") from exc
    try:
        with open(os.path.join(directory, "build.json"), encoding="utf-8") as f:
            build = json.load(f)
    except (OSError, ValueError):
        build = {}
    rate = parse_rate(build.get("rate")) if isinstance(build, dict) else None
    exact = rate or (Fraction(fps).limit_denominator(1001) if fps else None)
    if not exact or exact <= 0:
        raise StreamUnreadable("the video's frame rate is not known")
    width, height = build.get("width"), build.get("height")
    if not (isinstance(width, int) and isinstance(height, int) and width > 0 and height > 0):
        width, height = size
    if width <= 0 or height <= 0:
        raise StreamUnreadable("the size of the video's stream is not known")
    return StreamInfo(directory, exact, width, height, parse_playlist(playlist, exact))


def frames_command(
    info: StreamInfo, first: int, count: int, step: int, out_pattern: str
) -> list[str]:
    """The ffmpeg command that writes ``count`` pictures, every ``step``-th one
    from frame ``first``. It has no side effects, and with frames_at_command
    it is the one place where the frame counting is written out."""
    last = first + (count - 1) * step
    chosen = [
        s for s in info.segments if s.first_frame + s.frames > first and s.first_frame <= last
    ]
    if not chosen:
        raise StreamUnreadable(f"frame {first} is not in the stream")
    skip = first - chosen[0].first_frame
    picked = f"gte(n\\,{skip})*not(mod(n-{skip}\\,{step}))"
    return _select_command(info, chosen, picked, count, info.capture_size, out_pattern)


def frames_at_command(
    info: StreamInfo, frames: list[int], size: tuple[int, int], out_pattern: str
) -> list[str]:
    """The ffmpeg command that writes the pictures of ``frames`` (ascending,
    no repeats) at ``size``, counted as frames_command counts them: from the
    first frame of the segment that contains the first one wanted."""
    if not frames or any(b <= a for a, b in itertools.pairwise(frames)):
        raise ValueError("frames must be ascending, without repeats")
    first, last = frames[0], frames[-1]
    chosen = [
        s for s in info.segments if s.first_frame + s.frames > first and s.first_frame <= last
    ]
    if not chosen or chosen[-1].first_frame + chosen[-1].frames <= last:
        raise StreamUnreadable(f"frame {last} is not in the stream")
    base = chosen[0].first_frame
    picked = "+".join(f"eq(n\\,{f - base})" for f in frames)
    return _select_command(info, chosen, picked, len(frames), size, out_pattern)


def _select_command(
    info: StreamInfo,
    chosen: list[Segment],
    picked: str,
    count: int,
    size: tuple[int, int],
    out_pattern: str,
) -> list[str]:
    """ffmpeg reading the ``chosen`` segments and writing ``count`` pictures:
    those the ``picked`` expression keeps, n counting from the first of them."""
    width, height = size
    joined = "|".join(os.path.join(info.directory, s.name) for s in chosen)
    return [
        "ffmpeg",
        "-nostdin",
        "-v",
        "error",
        # The pipeline's own MPEG-TS segments, read from the local disk only.
        "-protocol_whitelist",
        "file,concat",
        "-f",
        "mpegts",
        "-i",
        f"concat:{joined}",
        "-an",
        "-sn",
        "-dn",
        "-vf",
        f"select={picked},scale={width}:{height}",
        # Write exactly the pictures the filter lets through: without this,
        # the output's clock would repeat or drop pictures across the gaps.
        "-fps_mode",
        "passthrough",
        "-frames:v",
        str(count),
        "-q:v",
        "2",
        out_pattern,
    ]


def open_scan(
    hls_dir: str, dataset_id: str, size: tuple[int, int] = (0, 0), window: dict | None = None
) -> StreamInfo:
    """A CT scan, read as a stream of its axial slices.

    The stream has one "segment" containing every slice, at a nominal 1 frame
    per second, drawn through ``window`` (the window on screen when the run
    was started) or else the scan's default window. ``size`` is the annotation
    space (720 high, as for a video); the slices are sent at the capture size
    derived from it, so masks map back to annotation coordinates as a video's
    do."""
    directory = os.path.join(hls_dir, dataset_id)
    try:
        with open(os.path.join(directory, scan_service.META_JSON), encoding="utf-8") as f:
            meta = json.load(f)
        slices, rows, columns = (int(n) for n in meta["shape"])
        chosen = window or meta["window"]
        drawn = (float(chosen["center"]), float(chosen["width"]))
    except (OSError, ValueError, KeyError, TypeError) as exc:
        raise StreamUnreadable("the scan cannot be read") from exc
    if not os.path.exists(os.path.join(directory, scan_service.VOLUME_NPY)):
        raise StreamUnreadable("the scan cannot be read")
    width, height = size if size[0] > 0 and size[1] > 0 else (columns, rows)
    return StreamInfo(
        directory,
        Fraction(1),
        width,
        height,
        (Segment(scan_service.VOLUME_NPY, 0, slices),),
        scan_window=drawn,
    )


def _scan_frames(info: StreamInfo, first: int, count: int, step: int) -> list[bytes]:
    """JPEGs of slices first, first + step, ..., at the capture size."""
    return _scan_slices(info, [first + i * step for i in range(count)], info.capture_size)


def _scan_slices(info: StreamInfo, slices: list[int], size: tuple[int, int]) -> list[bytes]:
    """JPEGs of the given slices, drawn through the scan's window, at ``size``."""
    import io

    import numpy as np
    from PIL import Image

    assert info.scan_window is not None
    center, width = info.scan_window
    volume = np.load(os.path.join(info.directory, scan_service.VOLUME_NPY), mmap_mode="r")
    out = []
    for z in slices:
        if not 0 <= z < volume.shape[0]:
            # Slices are numbered from 1 in messages, as people number them.
            raise StreamUnreadable(f"slice {z + 1} is not in the scan")
        grey = Image.fromarray(scan_service.window_to_8bit(volume[z], center, width), mode="L")
        if grey.size != size:
            grey = grey.resize(size, Image.Resampling.BILINEAR)
        buffer = io.BytesIO()
        grey.save(buffer, "JPEG", quality=92)
        out.append(buffer.getvalue())
    return out


async def read_frames(info: StreamInfo, first: int, count: int, step: int = 1) -> list[bytes]:
    """JPEG pictures of frames first, first + step, ... (``count`` of them)."""
    if info.scan_window is not None:
        return await asyncio.to_thread(_scan_frames, info, first, count, step)
    folder = await asyncio.to_thread(tempfile.mkdtemp, prefix="annotatehq-track-")
    try:
        cmd = frames_command(info, first, count, step, os.path.join(folder, "%06d.jpg"))
        decoded = (count - 1) * step + 1
        try:
            returncode, _, err = await run_command(
                cmd, READ_SECONDS + READ_SECONDS_PER_FRAME * decoded
            )
        except TimeoutError as exc:
            logger.warning("ffmpeg reading frames %d on ran out of time", first)
            raise StreamUnreadable(f"frames from {first:,} on took too long to read") from exc
        if returncode != 0:
            # ffmpeg's output goes only to the log, because it names files on
            # the server.
            logger.warning("ffmpeg could not read frames %d on: %s", first, err[-400:])
            raise StreamUnreadable(f"frames from {first:,} on could not be read")
        return await asyncio.to_thread(_written_frames, folder, first, count)
    finally:
        await asyncio.to_thread(shutil.rmtree, folder, ignore_errors=True)


async def read_frames_at(
    info: StreamInfo, frames: list[int], size: tuple[int, int] | None = None
) -> list[bytes]:
    """JPEG pictures of ``frames`` (ascending, no repeats) at ``size``, by
    default the stream's own size, which is the annotation space. For the
    training export, which wants the frames that have shapes, wherever they
    are, at the size they were drawn on."""
    out_size = size or (info.width, info.height)
    if info.scan_window is not None:
        return await asyncio.to_thread(_scan_slices, info, frames, out_size)
    first = frames[0]
    folder = await asyncio.to_thread(tempfile.mkdtemp, prefix="annotatehq-frames-")
    try:
        cmd = frames_at_command(info, frames, out_size, os.path.join(folder, "%06d.jpg"))
        start = max(s.first_frame for s in info.segments if s.first_frame <= first)
        decoded = frames[-1] - start + 1
        try:
            returncode, _, err = await run_command(
                cmd, READ_SECONDS + READ_SECONDS_PER_FRAME * decoded
            )
        except TimeoutError as exc:
            logger.warning("ffmpeg reading frames %d on ran out of time", first)
            raise StreamUnreadable(f"frames from {first:,} on took too long to read") from exc
        if returncode != 0:
            logger.warning("ffmpeg could not read frames %d on: %s", first, err[-400:])
            raise StreamUnreadable(f"frames from {first:,} on could not be read")
        return await asyncio.to_thread(_written_frames, folder, first, len(frames))
    finally:
        await asyncio.to_thread(shutil.rmtree, folder, ignore_errors=True)


def _written_frames(folder: str, first: int, count: int) -> list[bytes]:
    """The JPEGs ffmpeg wrote into ``folder``, in order; all ``count`` of them."""
    names = sorted(n for n in os.listdir(folder) if n.endswith(".jpg"))
    if len(names) != count:
        raise StreamUnreadable(f"read {len(names)} of {count} frames from frame {first}")
    out = []
    for name in names:
        with open(os.path.join(folder, name), "rb") as f:
            out.append(f.read())
    return out
