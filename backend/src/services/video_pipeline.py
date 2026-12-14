"""Processing an uploaded video or scan into what the editor reads.

A run is started by the media routes (in the Celery video worker, or in the
API process when the queue is down in development): it reads the source,
builds the HLS streams (or a scan's volume), checks them, and marks the
dataset ready. Every write a run makes to the dataset row is conditional on
the run id the route set there (a fence), so a run that a newer upload,
reprocess or reset has replaced stops at its next write and leaves the row and
the files to the newer one.
"""

import asyncio
import contextlib
import logging
import os
import shutil
import time
import uuid
from collections.abc import Awaitable, Callable
from typing import Any, cast

from sqlalchemy import CursorResult, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from src.config import settings
from src.models.dataset import Dataset, MediaKind, VideoStatus
from src.models.sample import Sample
from src.services import dataset_service as ds_svc
from src.services import sample_clips
from src.services import scan_service as scan_svc
from src.services.annotation_space import ANNOTATION_RUNG
from src.services.media_service import (
    MAX_SOUND_STEPS,
    SOURCE_INPUT_GUARD,
    VIDEO_TRACK,
    ProcessingError,
    ProgressSink,
    TranscodeAborted,
    UnreadableVideo,
    analyze_source_integrity,
    extract_sound,
    extract_video_metadata,
    run_command,
    rung_is_complete,
    rung_traits,
    stream_frame_count,
    streamed_quality,
    transcode_to_hls,
    verify_hls_output,
)
from src.services.stored_upload import remove_quietly

logger = logging.getLogger(__name__)


#: Why a video that has sound keeps none (make_sound), shown on the dataset.
SOUND_UNEVEN = "No sound: the timing of this video's frames changes too often for its sound to follow the pictures."
SOUND_UNCHECKED = "No sound: the timing of this video's frames could not be read."
SOUND_UNREADABLE = "No sound: the sound of this video could not be read."


async def make_sound(
    upload_path: str, out_dir: str, meta: dict[str, Any], keep: bool
) -> tuple[bool, str | None]:
    """Write the video's sound into ``out_dir``, beside its streams, when it is
    to be kept (chosen at upload, at the file's frame rate or a lower one).
    Returns whether there is sound, and why not when the file has some that
    was to be kept.

    The stream shows picture k at k / rate, so where the file's pictures were
    left out or wander, the sound is moved to follow them (sound_steps)."""
    if not keep or not meta.get("sound"):
        return False, None
    steps = meta.get("sound_steps")
    if steps is None:
        return False, SOUND_UNCHECKED
    if len(steps) > MAX_SOUND_STEPS:
        return False, SOUND_UNEVEN
    written = await extract_sound(
        upload_path,
        out_dir,
        first_picture=meta.get("first_picture") or 0.0,
        duration=meta["duration_seconds"] or 0.0,
        steps=steps,
    )
    return (True, None) if written else (False, SOUND_UNREADABLE)


async def generate_thumbnail(dataset_id: str, source_path: str, duration: float) -> bool:
    """Best-effort: extract a JPEG thumbnail from the middle frame and cache it for
    the /thumbnail endpoint. Never raises: a missing thumbnail falls back to a
    placeholder in the UI. Returns True if the thumbnail now exists."""
    thumb_dir = os.path.join(settings.hls_dir, str(dataset_id))
    thumb_path = os.path.join(thumb_dir, "thumbnail.jpg")
    if await asyncio.to_thread(nonempty, thumb_path):
        return True
    try:
        # The middle frame; the first one for a clip shorter than a second,
        # since seeking past a one-frame video's only frame writes an empty file.
        mid_time = duration / 2 if duration and duration >= 1 else 0
        await asyncio.to_thread(os.makedirs, thumb_dir, exist_ok=True)
        # The temporary name ends in .jpg because ffmpeg infers the output
        # format from the extension (-f mjpeg names it as well).
        tmp_path = os.path.join(thumb_dir, f"thumbnail.{uuid.uuid4().hex}.tmp.jpg")
        # Make the pixels square first, as in the streams: a camera's 720x480
        # picture stored at 32:27 is shown 854 wide. Then 640 wide, or
        # narrower for a picture so tall that 640 wide would be more than
        # 2048 high (a JPEG is at most 65535 pixels on a side).
        cmd = [
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-ss", str(mid_time),
            *SOURCE_INPUT_GUARD, "-i", source_path, "-map", f"0:{VIDEO_TRACK}",
            "-frames:v", "1", "-update", "1", "-q:v", "2",
            "-vf", (
                "scale=trunc(iw*sar/2)*2:ih,setsar=1,"
                "scale=w='max(2,min(640,iw*2048/ih))':h=-2"
            ),
            "-f", "mjpeg", tmp_path,
        ]  # fmt: skip
        try:
            _, _, stderr = await run_command(cmd, timeout=60.0)
        except TimeoutError:
            await asyncio.to_thread(remove_quietly, tmp_path)
            return False
        if not await asyncio.to_thread(nonempty, tmp_path):
            await asyncio.to_thread(remove_quietly, tmp_path)
            logger.warning(
                "Thumbnail extraction failed for %s: %s",
                dataset_id,
                stderr.decode(errors="replace").strip()[-300:],
            )
            return False
        try:
            await asyncio.to_thread(os.replace, tmp_path, thumb_path)
        except OSError:
            await asyncio.to_thread(remove_quietly, tmp_path)
        return await asyncio.to_thread(nonempty, thumb_path)
    except Exception:
        logger.warning("Thumbnail generation errored for %s (non-fatal)", dataset_id, exc_info=True)
        return False


def _own_message(exc: BaseException) -> str | None:
    """The message of a failure the pipeline describes itself in plain words,
    or None for any other exception, whose text (which may name the server's
    files) stays in the log."""
    if isinstance(exc, (ProcessingError, scan_svc.ScanError)):
        return str(exc)
    return None


#: What the dataset shows for a failure the pipeline did not describe itself.
UNEXPECTED_FAILURE = (
    "Processing stopped because of an unexpected error. Press Reprocess to try again."
)


def _plain_reprocess_error(exc: Exception) -> str:
    """Why a reprocess failed, in plain words: a file system refusal (a stream
    still open, or kept open by a sync tool) is described plainly, not as the
    system's error with the server's paths."""
    if isinstance(exc, OSError):
        return (
            "the new streams could not be put in place, because a file was in use. "
            "Nothing was lost; try again in a minute."
        )
    return _own_message(exc) or "an unexpected error stopped it. Try again in a minute."


async def _fit_samples_to_video(db: AsyncSession, dataset_id: uuid.UUID, frame_count: int) -> None:
    """Bring the dataset's samples inside the video now streamed. A new video
    replaces the old only while no annotation exists (the upload refuses it
    otherwise), but samples cut from the old one still name its frames: their
    ranges, keyframes and clips past the new end are brought inside it, so
    that no annotation is accepted on a frame that does not exist."""
    if frame_count <= 0:
        return
    last = frame_count - 1
    samples = (
        (await db.execute(select(Sample).where(Sample.dataset_id == dataset_id))).scalars().all()
    )
    changed = False
    for smp in samples:
        if smp.end_frame is not None and smp.end_frame > last:
            smp.end_frame = last
            changed = True
        if (smp.start_frame or 0) > last:
            smp.start_frame = last
            changed = True
        frames = (smp.keyframes or {}).get("frames") if isinstance(smp.keyframes, dict) else None
        if isinstance(frames, list) and any(isinstance(f, int) and f > last for f in frames):
            kept = [f for f in frames if isinstance(f, int) and f <= last]
            # With no keyframe left, the sample's first frame: frame 0 may lie
            # outside its fitted range.
            smp.keyframes = {**(smp.keyframes or {}), "frames": kept or [smp.start_frame or 0]}
            changed = True
        clips = sample_clips.clips_of(smp)
        if clips and clips[-1][1] > last:
            inside = sample_clips.merged_clips(clips, 0, last) or [(last, last)]
            smp.keyframes = {**(smp.keyframes or {}), "clips": [list(c) for c in inside]}
            smp.start_frame, smp.end_frame = inside[0][0], inside[-1][1]
            changed = True
    if changed:
        await db.commit()


def nonempty(path: str) -> bool:
    """A file that exists and is not empty."""
    try:
        return os.path.getsize(path) > 0
    except OSError:
        return False


class Superseded(TranscodeAborted):
    """This run no longer owns its dataset: a new upload, a reprocess or a
    reset gave the row to another run (or took it from every run), or the
    dataset was deleted. The run stops where it is. Nothing more is written to
    the row, and no file is removed, because the stream directories now belong
    to the newer run."""


async def _claim_run(
    db: AsyncSession, dataset_id: uuid.UUID, run_id: str | None
) -> uuid.UUID | None:
    """The run id this processing owns the dataset under, or None when it
    owns nothing (superseded, already started, or the dataset is gone).

    Every upload and reprocess sets a new id on the row together with the
    status `uploading`, and passes the same id to its job. The job starts by
    moving the row from `uploading` to `processing` in one statement, and only
    while the id is still its own: a job that finds another id is out of date,
    and a second delivery of the same job (a broker redelivering a message, or
    a publish that timed out after the message was delivered, so the API also
    ran the job itself) finds the row already `processing` and stops. A job
    without a run id may take only a row that no run owns and that is waiting
    in `uploading`.
    """
    conditions = [Dataset.id == dataset_id, Dataset.video_status == VideoStatus.uploading]
    values: dict[str, Any] = {"video_status": VideoStatus.processing, "processing_progress": 0.0}
    if run_id is not None:
        run = uuid.UUID(run_id)
        conditions.append(Dataset.processing_run == run)
    else:
        run = uuid.uuid4()
        conditions.append(Dataset.processing_run.is_(None))
        values["processing_run"] = run
    claimed = cast(
        CursorResult[Any],
        await db.execute(update(Dataset).where(*conditions).values(**values)),
    )
    await db.commit()
    return run if claimed.rowcount == 1 else None


async def fenced_update(
    db: AsyncSession, dataset_id: uuid.UUID, run: uuid.UUID, **values: Any
) -> None:
    """Write to the dataset row only while this run still owns it."""
    done = cast(
        CursorResult[Any],
        await db.execute(
            update(Dataset)
            .where(Dataset.id == dataset_id, Dataset.processing_run == run)
            .values(**values)
        ),
    )
    await db.commit()
    if done.rowcount != 1:
        raise Superseded()


#: How often a processing run touches its dataset row to show it is alive.
#: The page reads the row's age (processing_idle_seconds) and, after minutes
#: without an update, reports that the run has stopped. The transcode's own
#: progress writes do the same, but not the steps around it (reading the file,
#: checking it, verifying the streams), which can take minutes on a long video.
PROCESSING_HEARTBEAT_SECONDS = 15


async def _heartbeat(did: uuid.UUID, run: uuid.UUID) -> None:
    """Touch the row every PROCESSING_HEARTBEAT_SECONDS for as long as this
    run owns it and processes. Writes only updated_at, fenced like every
    other write of the run; a failed beat is logged and the next one tried."""
    from src.db.engine import async_session_factory

    while True:
        await asyncio.sleep(PROCESSING_HEARTBEAT_SECONDS)
        try:
            async with async_session_factory() as beat:
                await beat.execute(
                    update(Dataset)
                    .where(
                        Dataset.id == did,
                        Dataset.processing_run == run,
                        Dataset.video_status == VideoStatus.processing,
                    )
                    .values(updated_at=func.now())
                )
                await beat.commit()
        except Exception:
            logger.warning("Processing heartbeat failed for dataset %s", did, exc_info=True)


async def _owns(did: uuid.UUID, run: uuid.UUID) -> bool:
    """Whether this run still owns the dataset."""
    from src.db.engine import async_session_factory

    async with async_session_factory() as db:
        owner = (await db.execute(select(Dataset.processing_run).where(Dataset.id == did))).first()
        return owner is not None and owner[0] == run


async def _row_exists(dataset_id: uuid.UUID) -> bool:
    from src.db.engine import async_session_factory

    async with async_session_factory() as db:
        return (
            await db.execute(select(Dataset.id).where(Dataset.id == dataset_id))
        ).first() is not None


async def process_video(
    dataset_id: str,
    upload_path: str,
    reuse_rungs: bool = False,
    run_id: str | None = None,
    reprocess: bool = False,
) -> None:
    """Background task: extract metadata, transcode to HLS, update DB.

    ``reprocess`` (the stored source again) builds beside the streams being
    played and swaps in only once the result verifies; a new upload builds in
    place (its arrival removed the old streams). ``reuse_rungs`` (a reprocess
    that keeps the frame rate) also reuses the rungs already on disk, so a
    quality change costs one encode, not a full ladder.

    ``run_id`` is the id the route set on the row when it started this run.
    Every write this run makes to the row, progress included, is conditional
    on it: nothing kills a live transcode when the dataset is reset, uploaded
    again or reprocessed, so a run that has been replaced notices at its next
    write and stops, leaving the row and the files to the newer run.
    """
    from src.db.engine import async_session_factory

    logger.info("Starting video processing for dataset %s", dataset_id)
    did = uuid.UUID(dataset_id)

    async def still_ours() -> bool:
        return await _owns(did, run)

    async with async_session_factory() as db:
        claimed = await _claim_run(db, did, run_id)
        if claimed is None:
            logger.info("Not processing dataset %s: another run owns it, or it is gone", dataset_id)
            return
        run: uuid.UUID = claimed
        # Reusing the rungs on disk is always a reprocess.
        beside = reprocess or reuse_rungs
        was_playing = False
        heartbeat = asyncio.create_task(_heartbeat(did, run))
        try:
            ds = await ds_svc.get_dataset(db, did)
            if ds is None:
                logger.error("Dataset %s not found during processing", dataset_id)
                return
            # Read once: the row is only ever written below through the fence.
            stream_quality = ds.stream_quality
            target_fps = ds.target_fps
            keep_sound = ds.keep_sound
            # Whether this dataset had a working stream when the run began.
            # Only then can a failed reprocess fall back to the streams on
            # disk. The status cannot tell, since the route has already set it
            # to `uploading`; the stream path can: it is set only when a run
            # succeeds, and cleared when one fails and when a new file is
            # uploaded (whose arrival also removes the old streams).
            was_playing = ds.hls_path is not None
            is_scan = ds.media_kind == MediaKind.ct
            # The series chosen, for a zip of several (choose_series).
            series_uid = (ds.scan_meta or {}).get("series_uid")
            await db.commit()

            if is_scan:
                await _process_scan(db, did, run, dataset_id, upload_path, was_playing, series_uid)
                return

            # Extract metadata. Read from the video's packets themselves: a
            # truncated file is the part that is there (its header kept the
            # length it promised), and the rate is the one its pictures really
            # come at (extract_video_metadata).
            logger.info("Extracting metadata for %s from %s", dataset_id, upload_path)
            meta = await extract_video_metadata(upload_path)
            logger.info(
                "Metadata extracted: %s",
                {k: v for k, v in meta.items() if k != "sound_steps"},
            )
            # `fps` and `frame_count` describe the stream, because that is the
            # frame space annotations are keyed to. They match the source unless
            # the dataset asked for a lower rate (never higher: re-timing
            # upwards would invent frames that do not exist).
            effective_fps = meta["fps"]
            if target_fps and 0 < target_fps < meta["fps"]:
                effective_fps = target_fps
            # What ffmpeg is asked to re-time to: the same capped rate, or
            # nothing when the stream keeps the source's (a target above the
            # source rate would make ffmpeg duplicate frames). A variable-rate
            # source keeps it too: its rate is its average, at which every
            # picture is shown once (rung_build).
            transcode_fps = effective_fps if effective_fps != meta["fps"] else None
            # The rate the stream is built at, exactly: re-timed, the rate
            # stored for it; otherwise the source's own as a fraction
            # (30000/1001, which the stored 29.97 rounds).
            stream_rate = f"{transcode_fps:g}" if transcode_fps else meta.get("rate")
            # A stream re-timed to a lower rate keeps its sound too: the editor
            # plays it in real time, each frame as long as it stands for.
            sound_wanted = keep_sound
            has_sound = False
            stream_meta = {
                "duration_seconds": meta["duration_seconds"],
                "width": meta["width"],
                "height": meta["height"],
                "source_fps": meta["fps"],
                "fps": effective_fps,
                "frame_count": (
                    meta["frame_count"]
                    if effective_fps == meta["fps"]
                    else max(1, round(meta["duration_seconds"] * effective_fps))
                ),
            }
            # Built beside the streams being played, the row keeps describing
            # those until the new ones are swapped in, so that the row and the
            # streams on disk always agree (a reset brings back what is on disk).
            await fenced_update(
                db,
                did,
                run,
                **({} if beside else stream_meta),
                video_status=VideoStatus.processing,
                # Clear any verdict from a previous attempt (e.g. on reprocess).
                video_error=None,
                video_warning=None,
                processing_progress=0.0,
            )

            async def _record_progress(fraction: float) -> None:
                """Publish transcode progress on the dataset row.

                Its own short-lived session, because this runs while the outer
                one is mid-transaction: writing progress through that session
                would flush half-built state, and a failed progress write would
                break the transaction that owns the actual job. A refused
                write means the run was superseded, and stops the transcode.
                """
                async with async_session_factory() as progress_db:
                    done = cast(
                        CursorResult[Any],
                        await progress_db.execute(
                            update(Dataset)
                            .where(
                                Dataset.id == did,
                                Dataset.processing_run == run,
                                Dataset.video_status == VideoStatus.processing,
                            )
                            .values(processing_progress=fraction)
                        ),
                    )
                    await progress_db.commit()
                if done.rowcount != 1:
                    raise Superseded()

            # Validate the source before spending minutes transcoding: hard defects
            # (corrupt/truncated/undecodable) fail fast; soft anomalies are recorded
            # and surfaced to the user once the video is ready.
            hard, warnings = await analyze_source_integrity(
                upload_path, {**meta, "reduced_to": transcode_fps}
            )
            if hard:
                raise UnreadableVideo(" ".join(hard))

            # Transcode. The dataset's stream_quality opts into a view-only high
            # rung; source dims gate it (never upscale) and feed the playlist's
            # RESOLUTION attributes.
            logger.info(
                "Starting HLS transcode for dataset %s (quality=%s)",
                dataset_id,
                stream_quality,
            )
            if beside:
                # A reprocess of the stored source (a quality or rate change).
                # Built in a directory of its own and swapped in only once
                # verified, so the streams being played are never touched
                # before then: a failed upgrade leaves them exactly as they
                # were, which the fallback below then keeps serving.
                hls_path = await _rebuild_beside(
                    upload_path,
                    dataset_id,
                    stream_quality=stream_quality,
                    meta=meta,
                    target_fps=transcode_fps,
                    on_progress=_record_progress,
                    run=run,
                    still_current=still_ours,
                    reuse=reuse_rungs,
                    describe=stream_meta,
                    source_rate=meta.get("rate"),
                    stream_rate=stream_rate,
                    # Rungs without a build record come out the same for a
                    # source whose pictures come exactly at its rate, so they
                    # can be reused.
                    match_unrecorded=bool(meta.get("gapless") and not transcode_fps),
                    keep_sound=sound_wanted,
                    notes=warnings,
                )
                has_sound = bool(stream_meta.get("has_sound"))
            else:
                hls_path = await transcode_to_hls(
                    upload_path,
                    dataset_id,
                    stream_quality=stream_quality,
                    source_width=meta["width"],
                    source_height=meta["height"],
                    target_fps=transcode_fps,
                    duration_seconds=meta["duration_seconds"],
                    on_progress=_record_progress,
                    still_current=still_ours,
                    source_rate=meta.get("rate"),
                )
                logger.info("Transcode complete for dataset %s, hls_path=%s", dataset_id, hls_path)
                # Verify the transcoded stream is complete and decodable: a
                # half-finished or corrupt HLS otherwise reaches the editor as
                # a silent freeze.
                hls_errors = await verify_hls_output(
                    os.path.join(settings.hls_dir, dataset_id), meta["duration_seconds"]
                )
                if hls_errors:
                    # Not this run's to remove once another run owns the dataset;
                    # removed with the row locked, so a reset cannot look at
                    # the disk in between.
                    if not await _with_row_locked(
                        did,
                        run,
                        lambda: shutil.rmtree(
                            os.path.join(settings.hls_dir, dataset_id), ignore_errors=True
                        ),
                    ):
                        raise Superseded()
                    raise ProcessingError(" ".join(hls_errors))
                await asyncio.to_thread(
                    _count_stream_frames,
                    os.path.join(settings.hls_dir, dataset_id),
                    stream_rate,
                    stream_meta,
                )
                # Into the live folder, so only while this run owns it, as the
                # thumbnail below.
                if await still_ours():
                    has_sound, note = await make_sound(
                        upload_path, os.path.join(settings.hls_dir, dataset_id), meta, sound_wanted
                    )
                    if note:
                        warnings.append(note)

            # Pre-generate the preview thumbnail so the dataset card shows a frame
            # immediately (instead of lazily on first view). Best effort, and
            # only while this run owns the dataset: it is written into the live
            # directory, so a superseded run's thumbnail would replace the next
            # video's.
            if await still_ours():
                await generate_thumbnail(dataset_id, upload_path, meta["duration_seconds"] or 0)
            # The samples first, while the dataset is still being processed:
            # on a server the worker signs in with an account that may write a
            # sample only then (db/worker_role.py). Only while this run owns
            # the dataset; a failure leaves the video to become ready all the
            # same (a sample past the end is refused at its next save, not
            # lost), rather than turning a finished upload into an error.
            if await still_ours():
                try:
                    await _fit_samples_to_video(db, did, stream_meta["frame_count"])
                except Exception:
                    logger.warning(
                        "Could not fit the samples of dataset %s to its video",
                        dataset_id,
                        exc_info=True,
                    )
                    await db.rollback()
            # A rebuild beside the live streams wrote their description
            # (rate, size, length) in the same step that swapped them in.
            await fenced_update(
                db,
                did,
                run,
                # Built in place: record the frames the stream really has (the
                # rest of its description was written before the encode).
                **({} if beside else {"frame_count": stream_meta["frame_count"]}),
                # The quality really built, lower than the one asked for when
                # the source is too small for it.
                stream_quality=streamed_quality(stream_quality, meta["width"], meta["height"]),
                video_warning="  ".join(warnings) if warnings else None,
                has_sound=has_sound,
                hls_path=hls_path,
                video_status=VideoStatus.ready,
                # Progress is meaningful only while `processing`: cleared on both
                # terminal states so the next upload never briefly shows the previous
                # run's progress bar (and an estimate derived from it).
                processing_progress=None,
            )
            logger.info("Dataset %s video status set to READY", dataset_id)

        except Superseded:
            await _abandon(dataset_id, did)
        except Exception as exc:
            logger.exception("Video processing failed for dataset %s: %s", dataset_id, exc)
            try:
                await db.rollback()
                if not await still_ours():
                    await _abandon(dataset_id, did)
                    return
                hls_base = os.path.join(settings.hls_dir, dataset_id)
                # Any reprocess: built beside them, it has not touched the
                # streams being played, nor the row's description of them,
                # or it swapped in its own streams together with theirs (the
                # rate, size and length are written in the swap's step).
                kept = (
                    await asyncio.to_thread(servable_quality_on_disk, hls_base)
                    if (beside and was_playing)
                    else None
                )
                if kept is not None:
                    # A reprocess of the stored source failed, but the streams
                    # it started from are complete on disk. Keep serving them
                    # and report what did not work, instead of marking a video
                    # people are annotating as broken (reset-status behaves the
                    # same way).
                    await fenced_update(
                        db,
                        did,
                        run,
                        video_status=VideoStatus.ready,
                        hls_path=hls_base,
                        stream_quality=kept,
                        video_error=None,
                        video_warning=(
                            f"Reprocessing failed and the video stays at {kept}: "
                            f"{_plain_reprocess_error(exc)}"
                        )[:2000],
                        processing_progress=None,
                    )
                else:
                    await fenced_update(
                        db,
                        did,
                        run,
                        video_status=VideoStatus.error,
                        video_error=(_own_message(exc) or UNEXPECTED_FAILURE)[:2000],
                        # Reprocess is not offered for a scan or a video that
                        # can never be read: it would fail the same way again.
                        video_error_retryable=not (
                            isinstance(exc, UnreadableVideo)
                            or (isinstance(exc, scan_svc.ScanError) and not exc.retryable)
                        ),
                        # If the transcode failed partway, the service removed the
                        # HLS directory; make sure the database does not keep
                        # pointing at a path that no longer exists.
                        hls_path=None,
                        processing_progress=None,
                    )
            except Superseded:
                await _abandon(dataset_id, did)
            except Exception:
                logger.exception("Failed to set error status for dataset %s", dataset_id)
        finally:
            heartbeat.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await heartbeat


async def _process_scan(
    db: AsyncSession,
    did: uuid.UUID,
    run: uuid.UUID,
    dataset_id: str,
    upload_path: str,
    was_ready: bool,
    series_uid: str | None = None,
) -> None:
    """A CT scan's run, inside process_video (same claim, heartbeat and
    fence): read the scan, write its volume, description and thumbnail beside
    the live files, swap them in, and mark the dataset ready. Its axial slices
    are its frames: `frame_count` slices of `width` x `height` pixels, at a
    nominal 1 "frame per second" so that nothing keyed to a rate divides by
    zero.

    A zip with several DICOM series, none chosen yet, is not read: the
    dataset goes back to pending with the series listed (scan_meta
    "choose_series"), for the person to choose one, or one dataset each
    (choose_series route).

    A scan that cannot be read raises (the dataset shows the reason in plain
    words). A scan that was ready before and fails when read again
    (Reprocess) stays as it was, with a warning.
    """
    hls_base = os.path.join(settings.hls_dir, dataset_id)
    side = f"{hls_base}.scan-{run.hex[:12]}"
    if series_uid is None:
        series = await asyncio.to_thread(scan_svc.list_series, upload_path, upload_path)
        if len(series) > 1:
            logger.info("Dataset %s: %d series in the zip, waiting for a choice", did, len(series))
            await fenced_update(
                db,
                did,
                run,
                video_status=VideoStatus.pending,
                processing_run=None,
                processing_progress=None,
                hls_path=None,
                video_error=None,
                video_warning=None,
                scan_meta={
                    "choose_series": series,
                    "suggested": scan_svc.suggested_series(series),
                },
            )
            return
    try:
        if await _owns(did, run):
            await asyncio.to_thread(_clear_leftovers, hls_base, side)
        logger.info("Reading scan for dataset %s from %s", dataset_id, upload_path)
        scan = await asyncio.to_thread(scan_svc.read_scan, upload_path, upload_path, series_uid)
        await fenced_update(db, did, run, processing_progress=0.5)
        meta = await asyncio.to_thread(scan_svc.write_volume, scan, side)
        del scan
        try:
            # With the row locked, and only while this run owns the dataset: a
            # newer run's files are never replaced by this one's.
            if not await _with_row_locked(did, run, lambda: _swap_in(side, hls_base)):
                raise Superseded()
        except OSError as exc:
            logger.warning("Could not swap in the scan files of dataset %s: %s", dataset_id, exc)
            raise scan_svc.ScanError(
                "Saving the scan's files failed. Press Reprocess to try again.", retryable=True
            ) from exc
    except Superseded:
        await asyncio.to_thread(shutil.rmtree, side, ignore_errors=True)
        raise
    except Exception as exc:
        await asyncio.to_thread(shutil.rmtree, side, ignore_errors=True)
        ready_meta = os.path.join(hls_base, scan_svc.META_JSON)
        if not (was_ready and await asyncio.to_thread(nonempty, ready_meta)):
            raise
        logger.exception("Reprocessing the scan of dataset %s failed", dataset_id)
        await fenced_update(
            db,
            did,
            run,
            video_status=VideoStatus.ready,
            hls_path=hls_base,
            video_error=None,
            video_warning=(
                "Reading the scan again failed, and it stays as it was: "
                + (_own_message(exc) or "an unexpected error stopped it.")
            )[:2000],
            processing_progress=None,
        )
        return
    await asyncio.to_thread(shutil.rmtree, hls_base + ".old", ignore_errors=True)

    slices, rows, columns = meta["shape"]
    # The series it was read from, so that Reprocess reads the same one.
    if series_uid:
        meta["series_uid"] = series_uid
    if await _owns(did, run):
        try:
            await _fit_samples_to_video(db, did, slices)
        except Exception:
            logger.warning(
                "Could not fit the samples of dataset %s to its scan", did, exc_info=True
            )
            await db.rollback()
    await fenced_update(
        db,
        did,
        run,
        frame_count=slices,
        width=columns,
        height=rows,
        fps=1.0,
        source_fps=None,
        target_fps=None,
        duration_seconds=float(slices),
        stream_quality=ANNOTATION_RUNG,
        scan_meta=meta,
        hls_path=hls_base,
        video_status=VideoStatus.ready,
        video_error=None,
        video_warning=" ".join(meta["notes"])[:2000] or None,
        processing_progress=None,
    )
    logger.info("Dataset %s scan ready (%d slices of %d x %d)", dataset_id, slices, columns, rows)


async def _with_row_locked(
    did: uuid.UUID,
    run: uuid.UUID,
    action: Callable[[], object],
    values: dict[str, Any] | None = None,
) -> bool:
    """Run ``action`` (in a thread) with the dataset row locked, and only if
    this run still owns the dataset; then write ``values`` to the row
    in the same transaction, so the change on disk and the row describing it
    are seen together. Whether it ran."""
    from src.db.engine import async_session_factory

    async with async_session_factory() as db:
        owner = (
            await db.execute(
                select(Dataset.processing_run).where(Dataset.id == did).with_for_update()
            )
        ).first()
        if owner is None or owner[0] != run:
            await db.rollback()
            return False
        await asyncio.to_thread(action)
        if values:
            await db.execute(update(Dataset).where(Dataset.id == did).values(**values))
        await db.commit()
        return True


async def _abandon(dataset_id: str, did: uuid.UUID) -> None:
    """A run that lost its dataset stops here. If the dataset was deleted,
    whatever the run wrote since is orphaned and is removed, so a deleted
    dataset leaves no files behind; if another run owns it, its files belong
    to that run."""
    if await _row_exists(did):
        logger.info(
            "Run for dataset %s was superseded; leaving the row and files alone", dataset_id
        )
    else:
        await asyncio.to_thread(ds_svc.purge_dataset_files, dataset_id)


def _swap_in(new_dir: str, live_dir: str) -> None:
    """Replace ``live_dir`` with ``new_dir`` in two renames, so a reader sees
    either the old streams or the new ones, and never a half-deleted set. If
    the second rename fails, the first is undone. The old streams are left at
    ``<live>.old`` for the caller to delete once it has let go of the row: on
    a network disk, deleting thousands of segments takes long enough to block
    every save of the dataset waiting on it."""
    old = live_dir + ".old"
    shutil.rmtree(old, ignore_errors=True)
    moved = False
    if os.path.exists(live_dir):
        _rename_retrying(live_dir, old)
        moved = True
    try:
        _rename_retrying(new_dir, live_dir)
    except OSError:
        if moved:
            _rename_retrying(old, live_dir)
        raise


# How long a rename refused with "permission denied" is tried again. On a
# Windows folder shared into Docker, a folder cannot be renamed while some
# process (the other worker, a virus scanner looking at the files just
# written) still has a file in it open; it can a moment later.
_RENAME_RETRY_SECONDS = 5.0


def _rename_retrying(src: str, dst: str) -> None:
    deadline = time.monotonic() + _RENAME_RETRY_SECONDS
    while True:
        try:
            os.rename(src, dst)
            return
        except PermissionError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.25)


def link_or_copy(src: str, dst: str) -> None:
    """A hard link where the filesystem allows one (no extra disk), else a copy."""
    try:
        os.link(src, dst)
    except OSError:
        shutil.copy2(src, dst)


def _link_finished_rungs(live: str, side: str) -> None:
    """Give ``side`` the finished rungs of ``live``, so the rebuild reuses them.

    Only finished ones, and never the playlists at the top: anything the
    rebuild will write again must be a file of its own. A hard link shares the
    file itself, and rewriting it in place would rewrite the one being played.
    """
    os.makedirs(side, exist_ok=True)
    if not os.path.isdir(live):
        return
    for name in os.listdir(live):
        rung = os.path.join(live, name)
        if os.path.isdir(rung) and rung_is_complete(rung):
            shutil.copytree(rung, os.path.join(side, name), copy_function=link_or_copy)


async def _rebuild_beside(
    upload_path: str,
    dataset_id: str,
    *,
    stream_quality: str,
    meta: dict,
    target_fps: float | None,
    on_progress: ProgressSink | None,
    run: uuid.UUID,
    still_current: Callable[[], Awaitable[bool]],
    reuse: bool = True,
    describe: dict[str, Any] | None = None,
    source_rate: str | None = None,
    stream_rate: str | None = None,
    match_unrecorded: bool = False,
    keep_sound: bool = False,
    notes: list[str] | None = None,
) -> str:
    """Rebuild a dataset's streams beside the ones being played, reusing the
    finished rungs, and swap them in only once they verify. A failed reuse is
    retried once as a full build, still beside them. Raises when the build
    does not verify, with the streams being played untouched. ``describe``
    (their rate, size and length) is written to the row in the swap's own
    transaction, so a reset or a failure can never leave the new streams
    described as the old ones.

    The side directory is this run's own (its name includes the run), so a
    superseded run still building cannot write into, or remove, a newer run's.
    It swaps in only while it still owns the dataset.

    The sound is written beside the new streams too (make_sound, when
    ``keep_sound``), and whether there is any is written with ``describe``;
    why a sound to be kept was not is added to ``notes``."""
    live = os.path.join(settings.hls_dir, dataset_id)
    side = f"{live}.rebuild-{run.hex[:12]}"
    common: dict[str, Any] = {
        "stream_quality": stream_quality,
        "source_width": meta["width"],
        "source_height": meta["height"],
        "target_fps": target_fps,
        "duration_seconds": meta["duration_seconds"],
        "on_progress": on_progress,
        "out_base": side,
        "source_rate": source_rate,
        "match_unrecorded": match_unrecorded,
    }
    await asyncio.to_thread(shutil.rmtree, side, ignore_errors=True)
    # Only while this run still owns the dataset: a run replaced during its
    # checks of the source would otherwise remove the newer run's build
    # folder while it is being written.
    if await still_current():
        await asyncio.to_thread(_clear_leftovers, live, side)
    try:
        if reuse:
            await asyncio.to_thread(_link_finished_rungs, live, side)
        await transcode_to_hls(upload_path, dataset_id, reuse_existing=reuse, **common)
        errors = await verify_hls_output(side, meta["duration_seconds"])
        if errors and reuse:
            # Never let the fast path be less reliable than the slow one.
            logger.warning(
                "Reused-rung verify failed for %s (%s); rebuilding full ladder",
                dataset_id,
                " ".join(errors),
            )
            await asyncio.to_thread(shutil.rmtree, side, ignore_errors=True)
            await transcode_to_hls(upload_path, dataset_id, reuse_existing=False, **common)
            errors = await verify_hls_output(side, meta["duration_seconds"])
        # Whatever the build: streams that do not verify never replace the
        # ones being played.
        if errors:
            raise ProcessingError(" ".join(errors))
        has_sound, note = await make_sound(upload_path, side, meta, keep_sound)
        if note and notes is not None:
            notes.append(note)
        if describe is not None:
            describe["has_sound"] = has_sound
            await asyncio.to_thread(_count_stream_frames, side, stream_rate, describe)
        # Swapped with the row locked: a reset cannot look at the disk
        # between the two renames, and a run that lost the dataset swaps nothing.
        if not await _with_row_locked(
            uuid.UUID(dataset_id),
            run,
            lambda: _swap_in(side, live),
            {**(describe or {}), "hls_path": live},
        ):
            raise Superseded()
        logger.info("Rebuild swapped in for dataset %s", dataset_id)
        await asyncio.to_thread(shutil.rmtree, live + ".old", ignore_errors=True)
        return live
    finally:
        await asyncio.to_thread(shutil.rmtree, side, ignore_errors=True)


def _count_stream_frames(hls_base: str, rate: str | None, describe: dict[str, Any]) -> None:
    """Put the frames the finished 720p stream really has into ``describe``
    (its ``frame_count``). The count computed beforehand is the length times
    the rate, and a re-timed stream can end one frame before or after it. If
    the stream is one frame shorter, the last frame offered would show
    nothing new; if it is one frame longer, its last frame could not be
    reached."""
    counted = stream_frame_count(os.path.join(hls_base, ANNOTATION_RUNG), rate)
    if counted and counted != describe.get("frame_count"):
        logger.info(
            "Stream has %d frames, not the %s worked out; using %d",
            counted,
            describe.get("frame_count"),
            counted,
        )
        describe["frame_count"] = counted


def _clear_leftovers(live: str, keep: str) -> None:
    """Remove what earlier runs left beside a dataset's streams when they were
    killed partway (a server upgrade stops the worker; the memory limit stops
    an encode): their build folders (a video's or a scan's) and a swap's old
    copy, which nothing else removes and which take gigabytes each at 4K.
    Not a folder an upload set aside (``.rebuild-replaced-``): an upload still
    in its commit may need it to put the previous video back, and its age
    cannot tell (a rename keeps the folder's time)."""
    parent, name = os.path.split(live)
    try:
        entries = os.listdir(parent)
    except OSError:
        return
    for entry in entries:
        path = os.path.join(parent, entry)
        if path == keep or entry.startswith(name + ".rebuild-replaced-"):
            continue
        if entry == name + ".old" or entry.startswith((name + ".rebuild-", name + ".scan-")):
            shutil.rmtree(path, ignore_errors=True)


def servable_quality_on_disk(hls_base: str) -> str | None:
    """The streaming quality a dataset's HLS directory can actually serve, or
    None when it has no complete stream set. Servable means the master
    playlist plus finished base rungs (360p and the annotation rung); the
    tallest finished extra rung is the quality it serves. A scan's folder has
    its volume and description instead (scan_service.write_volume), and is
    recorded at the annotation rung (_process_scan)."""
    if nonempty(os.path.join(hls_base, scan_svc.META_JSON)):
        volume = (scan_svc.VOLUME_GZ, scan_svc.VOLUME_NPY)
        if all(nonempty(os.path.join(hls_base, name)) for name in volume):
            return ANNOTATION_RUNG
        return None
    if not os.path.exists(os.path.join(hls_base, "master.m3u8")):
        return None
    for rung in ("360p", ANNOTATION_RUNG):
        if not rung_is_complete(os.path.join(hls_base, rung)):
            return None
    for extra in ("2160p", "1080p"):
        if rung_is_complete(os.path.join(hls_base, extra)):
            return extra
    return ANNOTATION_RUNG


async def older_streams_differ(ds: Dataset) -> str | None:
    """How a dataset's streams that have no build record differ from what
    building them now would make; None when they come out the same (no sound,
    square pixels, the source's own rate) or have a build record."""
    traits = await rung_traits(os.path.join(settings.hls_dir, str(ds.id), ANNOTATION_RUNG))
    if traits is None or traits["built"] is not None:
        return None
    if traits["sound"]:
        return (
            "they include the video's sound, which made every picture show up a frame or more late"
        )
    if not traits["square"]:
        return "they keep the video's non-square pixels, so their pictures are squeezed"
    retimed = bool(ds.target_fps and ds.source_fps and ds.target_fps < ds.source_fps)
    if retimed or "Variable frame rate" in (ds.video_warning or ""):
        return "their frame rate was converted in a way that picks slightly different pictures"
    # Streams without a build record may have filled frames missing from the
    # recording with copies of the previous one. Such streams have more frames
    # than the video, and every frame after the first gap shifts when each
    # picture is kept once.
    counted = await asyncio.to_thread(
        stream_frame_count, os.path.join(settings.hls_dir, str(ds.id), ANNOTATION_RUNG), ds.fps
    )
    if counted and ds.frame_count and abs(counted - ds.frame_count) > 1:
        return (
            f"they have {counted} frames where the video has {ds.frame_count} (gaps in the "
            "recording were filled with copies)"
        )
    return None
