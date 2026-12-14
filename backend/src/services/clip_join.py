"""A new dataset made of clips of several videos, joined into one video.

The clips are taken frame by frame from the streams annotators see: each
source video is read once, with the timing and size its own stream was built
with (media_service.rung_build), and its clips are picked out by frame number.
The video made is then processed like an upload (video_pipeline.process_video).

Only samples at the same frame rate are joined (clip_rules.join_choice).
When their videos' files are at one rate, each frame of a clip is one frame
of the new video. When they are not (a video at 1 fps, and a sample at 1 fps
of a video at 30 fps), the new video is at the samples' rate: a clip then
gives its first frame and every ``step``-th after it, the frames its sample
has. Every clip has the size of the largest video, a smaller one scaled to
fit, with black bars where the shape differs.

What each part of the new video is, and where it comes from, is recorded on
the dataset (``made_from``) when it is created, so the frames of the new
dataset can be traced back to their source. Its full-video sample is made
then too, with the annotations inside the clips (annotation_copy).
"""

from __future__ import annotations

import asyncio
import logging
import math
import os
import shutil
import uuid
import wave
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from fractions import Fraction
from typing import Any

from fastapi import BackgroundTasks, HTTPException
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from src.config import settings
from src.models.dataset import Dataset, VideoStatus
from src.services import disk_space, stored_upload
from src.services.media_service import (
    SOUND_FILE,
    SOURCE_INPUT_GUARD,
    ProcessingError,
    _hdr_transfer,
    extract_video_metadata,
    parse_rate,
    run_command,
    rung_build,
)

logger = logging.getLogger(__name__)

#: Input options for the list of parts the clips are joined from: local files
#: only, the list read as a list and each part as an MP4 (what _part writes).
#: The concat reader passes both limits on to each part it opens.
PARTS_INPUT_GUARD = ["-protocol_whitelist", "file", "-format_whitelist", "concat,mov,mp4"]

#: The same for the parts of the joined sound: the list and WAV files (what
#: _sound_part and _silence write).
SOUND_PARTS_GUARD = ["-protocol_whitelist", "file", "-format_whitelist", "concat,wav"]

#: The joined sound is made at this rate, in stereo, and kept without loss
#: (ALAC) in the joined file, whose processing then encodes it once.
SOUND_RATE = 48000

#: The most clips one joined video takes, as one sample of clips does.
MAX_JOINED_CLIPS = 2000


def rate_of(fps: float) -> Fraction:
    """A stored frame rate as the fraction the stream was built at (29.97002997
    is 30000/1001)."""
    return Fraction(fps).limit_denominator(1001)


def kept_count(frames: int, step: Fraction) -> int:
    """How many of ``frames`` consecutive frames a clip keeps when its video's
    rate is brought down by ``step`` (the joined rate over the video's, at
    most 1): the first, then one each time a step at the lower rate begins."""
    return (frames - 1) * step.numerator // step.denominator + 1


def kept_frames(first: int, last: int, step: Fraction) -> list[int]:
    """The frames of a clip that are kept (see kept_count)."""
    p, q = step.numerator, step.denominator
    return [n for n in range(first, last + 1) if (n - first) * p % q < p]


@dataclass(frozen=True)
class Source:
    """A video whose clips are joined."""

    dataset_id: str
    name: str
    fps: float
    width: int
    height: int
    clips: tuple[tuple[int, int], ...]
    #: One frame in this many is taken from each clip (1: every frame).
    step: int = 1


@dataclass(frozen=True)
class Plan:
    rate: Fraction
    width: int
    height: int
    #: Each clip in the order joined: its video, its frames there, and the
    #: frames it takes in the new video.
    parts: tuple[dict[str, Any], ...]

    @property
    def frames(self) -> int:
        return sum(p["frames"] for p in self.parts)

    def record(self, event: str) -> dict[str, Any]:
        """What the new dataset keeps of its making (Dataset.made_from)."""
        return {
            "event": event,
            "fps": float(self.rate),
            "width": self.width,
            "height": self.height,
            "parts": list(self.parts),
        }


def plan(sources: list[Source]) -> Plan:
    """The joined video of ``sources``' clips, in the order given."""
    rate = min(rate_of(s.fps) / s.step for s in sources)
    widest = max(sources, key=lambda s: s.width * s.height)
    parts: list[dict[str, Any]] = []
    at = 0
    for s in sources:
        for first, last in s.clips:
            frames = kept_count(last - first + 1, Fraction(1, s.step))
            parts.append(
                {
                    "dataset_id": s.dataset_id,
                    "dataset_name": s.name,
                    "first": first,
                    "last": last,
                    "at": at,
                    "frames": frames,
                    # Left out when every frame of the clip is taken.
                    **({"step": s.step} if s.step > 1 else {}),
                }
            )
            at += frames
    # Even sides, which the encoder needs.
    return Plan(
        rate, widest.width - widest.width % 2, widest.height - widest.height % 2, tuple(parts)
    )


def _select(clips: list[tuple[int, int]], step: Fraction) -> str:
    """The select filter's expression keeping the frames of ``clips``."""
    p, q = step.numerator, step.denominator
    terms = [
        f"between(n,{a},{b})" if p == q else f"between(n,{a},{b})*lt(mod((n-{a})*{p},{q}),{p})"
        for a, b in clips
    ]

    # Summed in halves, (a+b)+(c+d): ffmpeg refuses an expression nested more
    # than about a hundred deep, and a+b+c+... nests one level per term.
    def tree(lo: int, hi: int) -> str:
        if hi - lo == 1:
            return terms[lo]
        mid = (lo + hi) // 2
        return f"({tree(lo, mid)}+{tree(mid, hi)})"

    return tree(0, len(terms))


def _rate_text(rate: Fraction) -> str:
    return f"{rate.numerator}/{rate.denominator}" if rate.denominator != 1 else str(rate.numerator)


def _timescale(rate: Fraction) -> int:
    """A time scale in which every frame lasts a whole number of ticks, the
    same for every part so they can be joined without encoding again."""
    return rate.numerator * max(1, math.ceil(90000 / rate.numerator))


def _write(path: str, text: str) -> None:
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)


class JoinFailed(ProcessingError):
    """The clips could not be joined; the message is for the page.
    ``retryable``: whether joining them again may work (Reprocess), as for a
    full disk or a video still being processed."""

    def __init__(self, message: str, *, retryable: bool = False) -> None:
        super().__init__(message)
        self.retryable = retryable


class Superseded(Exception):
    """The dataset was deleted, reset or given another file while its clips
    were being joined."""


async def _part(
    source_path: str,
    ds: dict[str, Any],
    clips: list[tuple[int, int]],
    rate: Fraction,
    width: int,
    height: int,
    out: str,
    work: str,
    every: int = 1,
) -> int:
    """Writes the frames of ``clips`` of one video to ``out``, one in
    ``every`` from the first of each clip; returns how many."""
    meta = await extract_video_metadata(source_path)
    # The stream's own timing, as video_pipeline.process_video builds it.
    target = ds["target_fps"]
    transcode_fps = target if target and 0 < target < meta["fps"] else None
    stream_rate = Fraction(f"{transcode_fps:g}") if transcode_fps else parse_rate(meta.get("rate"))
    if stream_rate is None:
        stream_rate = rate_of(meta["fps"])
    hdr = await _hdr_transfer(source_path)
    stream_filter, _ = rung_build(
        ds["width"], ds["height"], target_fps=transcode_fps, source_rate=meta.get("rate"), hdr=hdr
    )
    if rate > stream_rate / every:
        raise JoinFailed(f"The frame rate of {ds['name']} changed after its clips were chosen.")
    step = Fraction(1, every)
    expected = sum(kept_count(b - a + 1, step) for a, b in clips)
    script = os.path.join(work, os.path.basename(out) + ".filter")
    await asyncio.to_thread(
        _write,
        script,
        f"[0:v]{stream_filter},select='{_select(clips, step)}',"
        f"setpts=N/({_rate_text(rate)}*TB),"
        f"scale={width}:{height}:force_original_aspect_ratio=decrease:force_divisible_by=2,"
        f"pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p[v]",
    )
    # Long enough to read the whole video slowly: the clips may lie at its end.
    timeout = 120 + 2 * (meta["duration_seconds"] or 0) + expected / 20
    rc, _out, err = await run_command(
        [
            "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
            *SOURCE_INPUT_GUARD, "-i", source_path,
            "-/filter_complex", script,
            "-map", "[v]", "-frames:v", str(expected),
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-pix_fmt", "yuv420p",
            "-r", _rate_text(rate), "-video_track_timescale", str(_timescale(rate)),
            "-an", "-sn", "-dn", "-map_metadata", "-1",
            out,
        ],
        timeout=timeout,
    )  # fmt: skip
    if rc != 0:
        logger.error("Joining clips of %s failed: %s", ds["name"], err[-800:])
        raise JoinFailed(f"The clips of {ds['name']} could not be read.", retryable=True)
    made = await _count_frames(out)
    if made != expected:
        logger.error("Clips of %s: %s frames made, %s expected", ds["name"], made, expected)
        raise JoinFailed(f"The clips of {ds['name']} could not all be read.")
    return made


async def _count_frames(path: str) -> int | None:
    rc, out, _err = await run_command(
        [
            "ffprobe", "-v", "error", "-select_streams", "v:0", "-count_packets",
            "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0",
            *SOURCE_INPUT_GUARD, path,
        ],
        timeout=300,
    )  # fmt: skip
    # "59", or "59," followed by side data, such as a phone's viewing
    # environment or a rotation.
    lines = out.decode(errors="replace").strip().splitlines()
    first = lines[0].split(",")[0].strip() if lines else ""
    return int(first) if rc == 0 and first.isdigit() else None


def _silence(path: str, samples: int) -> None:
    """A WAV file of ``samples`` of silence, in the joined sound's format."""
    block = bytes(4 * SOUND_RATE)
    with wave.open(path, "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SOUND_RATE)
        left = samples
        while left > 0:
            n = min(left, SOUND_RATE)
            w.writeframes(block[: 4 * n])
            left -= n


async def _sound_part(sound: str, start: float, length: float, samples: int, out: str) -> bool:
    """Writes ``length`` seconds of a video's sound file from ``start`` to the
    WAV file ``out``, made exactly ``samples`` long (filled with silence where
    the sound ends earlier)."""
    rc, _o, err = await run_command(
        [
            "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
            *SOURCE_INPUT_GUARD, "-ss", f"{start:.6f}", "-t", f"{length:.6f}", "-i", sound,
            "-vn", "-sn", "-dn", "-map_metadata", "-1",
            "-af",
            f"aresample={SOUND_RATE},aformat=sample_fmts=s16:channel_layouts=stereo,"
            f"apad=whole_len={samples},atrim=end_sample={samples}",
            "-c:a", "pcm_s16le", "-f", "wav", out,
        ],
        timeout=120 + length,
    )  # fmt: skip
    if rc != 0:
        logger.error("Reading the sound %s from %.3f s failed: %s", sound, start, err[-500:])
    return rc == 0


async def joined_sound(
    made_from: dict[str, Any], sources: dict[str, dict[str, Any]], work: str
) -> str | None:
    """The sound of the joined video, as a file in ``work``; None when none
    of its videos has sound, or it could not be made.

    Each clip takes its stretch of its video's sound file (SOUND_FILE, in step
    with that video's stream: frame k at k / fps), and a clip of a video
    without sound is silent. Each part is made exactly as long as the clip's
    frames here, counted from where the clip starts (``at``), so the sound
    stays in step however many clips are joined."""
    parts = made_from["parts"]
    rate = Fraction(made_from["fps"]).limit_denominator(1001)
    sounds: dict[str, str] = {}
    for video_id in dict.fromkeys(p["dataset_id"] for p in parts):
        ds = sources.get(video_id)
        path = os.path.join(settings.hls_dir, video_id, SOUND_FILE)
        if ds and ds.get("has_sound") and await asyncio.to_thread(os.path.isfile, path):
            sounds[video_id] = path
    if not sounds:
        return None

    def sample_at(frame: int) -> int:
        return round(Fraction(frame) * SOUND_RATE / rate)

    made: list[str] = []
    for k, p in enumerate(parts):
        samples = sample_at(p["at"] + p["frames"]) - sample_at(p["at"])
        out = os.path.join(work, f"sound{k:05d}.wav")
        sound = sounds.get(p["dataset_id"])
        if sound is None:
            await asyncio.to_thread(_silence, out, samples)
        else:
            fps = sources[p["dataset_id"]]["fps"]
            start, length = p["first"] / fps, (p["last"] - p["first"] + 1) / fps
            if not await _sound_part(sound, start, length, samples, out):
                return None
        made.append(out)
    listing = os.path.join(work, "sound.txt")
    await asyncio.to_thread(
        _write, listing, "".join(f"file '{os.path.basename(p)}'\n" for p in made)
    )
    joined = os.path.join(work, "sound.m4a")
    rc, _o, err = await run_command(
        [
            "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
            *SOUND_PARTS_GUARD, "-f", "concat", "-safe", "0", "-i", listing,
            "-c:a", "alac", "-f", "mp4", joined,
        ],
        timeout=600 + len(made) * 10,
    )  # fmt: skip
    if rc != 0:
        logger.error("Joining the sound of %s parts failed: %s", len(made), err[-500:])
        return None
    return joined


def work_dir(dataset_id: str) -> str:
    """Where the parts of a dataset's joined video are made: beside the
    uploads, on the same disk, under a name no upload has."""
    return os.path.join(settings.upload_dir, ".joining", dataset_id)


async def join(
    dataset_id: str,
    made_from: dict[str, Any],
    sources: dict[str, dict[str, Any]],
    out: str,
    still_ours: Callable[[], Awaitable[bool]],
) -> None:
    """Makes the joined video ``made_from`` describes at ``out``.

    ``sources`` gives each source video's row (name, ready, width, height,
    target_fps, fps, has_sound) by id; a video deleted since is not in it. Stops, leaving
    nothing behind, when ``still_ours`` says the dataset has gone or been
    given another file."""
    rate = Fraction(made_from["fps"]).limit_denominator(1001)
    width, height = made_from["width"], made_from["height"]
    by_video: dict[str, list[tuple[int, int]]] = {}
    names: dict[str, str] = {}
    steps: dict[str, int] = {}
    for part in made_from["parts"]:
        by_video.setdefault(part["dataset_id"], []).append((part["first"], part["last"]))
        names[part["dataset_id"]] = part["dataset_name"]
        steps[part["dataset_id"]] = int(part.get("step") or 1)
    work = work_dir(dataset_id)
    await asyncio.to_thread(shutil.rmtree, work, True)
    await asyncio.to_thread(os.makedirs, work, exist_ok=True)
    try:
        made: list[str] = []
        for i, (video_id, clips) in enumerate(by_video.items()):
            ds = sources.get(video_id)
            if ds is None:
                raise JoinFailed(f"{names[video_id]} was deleted.")
            if not ds["ready"]:
                raise JoinFailed(f"{ds['name']} is not ready.", retryable=True)
            path = await asyncio.to_thread(stored_upload.newest_upload, video_id)
            if path is None:
                raise JoinFailed(f"The file of {ds['name']} is not on the server any more.")
            if await asyncio.to_thread(disk_space.below_floor, work):
                raise JoinFailed("The server does not have enough free disk space.", retryable=True)
            if not await still_ours():
                raise Superseded()
            part = os.path.join(work, f"part{i:05d}.mp4")
            await _part(path, ds, clips, rate, width, height, part, work, steps[video_id])
            made.append(part)
        if len(made) == 1:
            video = made[0]
        else:
            video = os.path.join(work, "video.mp4")
            listing = os.path.join(work, "parts.txt")
            await asyncio.to_thread(
                _write, listing, "".join(f"file '{os.path.basename(p)}'\n" for p in made)
            )
            rc, _o, err = await run_command(
                [
                    "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
                    *PARTS_INPUT_GUARD, "-f", "concat", "-safe", "0", "-i", listing,
                    "-c", "copy", "-movflags", "+faststart", video,
                ],
                timeout=600 + len(made) * 10,
            )  # fmt: skip
            if rc != 0:
                logger.error("Joining the parts of %s failed: %s", dataset_id, err[-800:])
                raise JoinFailed("The clips could not be joined.", retryable=True)
            # ffmpeg ends without an error when it cannot open a part, and
            # leaves the part out.
            expected = sum(p["frames"] for p in made_from["parts"])
            if (made_count := await _count_frames(video)) != expected:
                logger.error("Joined %s: %s frames, %s expected", dataset_id, made_count, expected)
                raise JoinFailed("The clips could not be joined.", retryable=True)
        # The sound of the clips goes into the joined file, which is then
        # processed as an upload (its sound kept as any upload's). Without it
        # the video is joined all the same, silent.
        sound = await joined_sound(made_from, sources, work)
        if sound is None:
            await asyncio.to_thread(os.replace, video, out)
            return
        rc, _o, err = await run_command(
            [
                "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
                *SOURCE_INPUT_GUARD, "-i", video, *SOURCE_INPUT_GUARD, "-i", sound,
                "-map", "0:v:0", "-map", "1:a:0", "-c", "copy", "-movflags", "+faststart", out,
            ],
            timeout=600,
        )  # fmt: skip
        if rc != 0:
            logger.error("Adding the sound to %s failed: %s", dataset_id, err[-800:])
            await asyncio.to_thread(os.replace, video, out)
    except BaseException:
        await asyncio.to_thread(stored_upload.remove_quietly, out)
        raise
    finally:
        await asyncio.to_thread(shutil.rmtree, work, True)


def new_file_name(name: str) -> str:
    """The joined video's file name, from the dataset's name."""
    safe = "".join(c if c.isalnum() or c in " -_." else "_" for c in name).strip(" .")
    return f"{(safe or 'clips')[:100]}.mp4"


#: How often the row is touched while the clips are joined, as a processing
#: run does (video_pipeline.PROCESSING_HEARTBEAT_SECONDS): the page reads a
#: row left alone for minutes as a run that stopped.
HEARTBEAT_SECONDS = 15


async def run_join(dataset_id: str, run_id: str) -> None:
    """Joins the clips of a dataset made from clips, then processes the video
    made as an upload. The dataset waits in ``uploading`` meanwhile, owned by
    ``run_id``, as an upload does until its file is in."""
    from src.db.engine import async_session_factory
    from src.services.video_pipeline import process_video

    did, run = uuid.UUID(dataset_id), uuid.UUID(run_id)
    waiting = (
        Dataset.id == did,
        Dataset.processing_run == run,
        Dataset.video_status == VideoStatus.uploading,
    )
    async with async_session_factory() as db:
        row = (await db.execute(select(Dataset).where(*waiting))).scalar_one_or_none()
        if row is None or not row.made_from or not row.video_filename:
            logger.info("Not joining clips for dataset %s: not waiting for this run", dataset_id)
            return
        made_from: dict[str, Any] = row.made_from
        filename = row.video_filename
        ids = {uuid.UUID(p["dataset_id"]) for p in made_from["parts"]}
        found = (
            await db.execute(
                select(
                    Dataset.id,
                    Dataset.name,
                    Dataset.video_status,
                    Dataset.width,
                    Dataset.height,
                    Dataset.target_fps,
                    Dataset.fps,
                    Dataset.has_sound,
                ).where(Dataset.id.in_(ids))
            )
        ).all()
    sources = {
        str(r.id): {
            "name": r.name,
            "ready": r.video_status == VideoStatus.ready,
            "width": r.width,
            "height": r.height,
            "target_fps": r.target_fps,
            "fps": r.fps,
            "has_sound": r.has_sound,
        }
        for r in found
    }

    async def still_ours() -> bool:
        async with async_session_factory() as db:
            return (await db.execute(select(Dataset.id).where(*waiting))).first() is not None

    async def beat() -> None:
        while True:
            await asyncio.sleep(HEARTBEAT_SECONDS)
            try:
                async with async_session_factory() as db:
                    await db.execute(update(Dataset).where(*waiting).values(updated_at=func.now()))
                    await db.commit()
            except Exception:
                logger.warning("Heartbeat failed for dataset %s", dataset_id, exc_info=True)

    out = await asyncio.to_thread(stored_upload.new_upload_path, dataset_id, filename)
    heartbeat = asyncio.create_task(beat())
    try:
        await join(dataset_id, made_from, sources, out, still_ours)
    except Superseded:
        logger.info("Clips of dataset %s no longer wanted", dataset_id)
        return
    except ProcessingError as exc:
        # A join failure, or a source video that cannot be read any more.
        async with async_session_factory() as db:
            await db.execute(
                update(Dataset)
                .where(*waiting)
                .values(
                    video_status=VideoStatus.error,
                    video_error=str(exc),
                    video_error_retryable=getattr(exc, "retryable", False),
                    processing_progress=None,
                )
            )
            await db.commit()
        return
    except Exception:
        # Its files purged under the join when the dataset was deleted.
        if not await still_ours():
            logger.info("Clips of dataset %s no longer wanted", dataset_id)
            return
        raise
    finally:
        heartbeat.cancel()
    if not await still_ours():
        # Deleted or reset while the last part was being made.
        await asyncio.to_thread(stored_upload.remove_quietly, out)
        return
    await process_video(dataset_id, out, run_id=run_id)


async def start(
    db: AsyncSession, dataset_id: str, run_id: str, background_tasks: BackgroundTasks
) -> None:
    """Queues the join of a dataset's clips (run_join) for the video worker.

    As for an upload (routes/media._dispatch_processing): when the queue
    cannot be reached, development joins them in this process, and a server
    records the reason on the dataset, for Reprocess, and answers 503."""
    try:
        from src.workers.video_tasks import join_clips_task

        # Off the event loop: an unreachable queue blocks for seconds.
        await asyncio.to_thread(join_clips_task.apply_async, args=(dataset_id, run_id), retry=False)
    except Exception as exc:  # noqa: BLE001 logged; any failure to queue takes the fallback below
        if not settings.processes_without_queue:
            logger.error("Queueing the clips of dataset %s failed (%s)", dataset_id, exc)
            await db.execute(
                update(Dataset)
                .where(
                    Dataset.id == uuid.UUID(dataset_id),
                    Dataset.processing_run == uuid.UUID(run_id),
                )
                .values(
                    video_status=VideoStatus.error,
                    video_error_retryable=True,
                    video_error="The clips could not be queued for joining: the video job "
                    "queue was not answering. Use Reprocess.",
                    processing_progress=None,
                )
            )
            await db.commit()
            raise HTTPException(
                status_code=503,
                detail="The dataset is saved, but joining its clips could not be queued: the "
                "video job queue is not answering. Use Reprocess in a few minutes.",
            ) from None
        logger.warning(
            "Queueing the clips of dataset %s failed (%s); joining them in-process", dataset_id, exc
        )
        background_tasks.add_task(run_join, dataset_id, run_id)
