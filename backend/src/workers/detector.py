"""The detection worker: runs an object detector over a sample's frames on the
server, with no browser open, and writes what it finds as the person's boxes.

It runs in the tracking worker's process (src/workers/tracker.py starts both
loops), because it reads the same video streams and calls the same AI service.
Unlike tracking, a box needs nothing from the frames around it. Each pass takes
the run that has waited longest, finds the boxes on its next few dozen frames,
and writes them and the run's new position in one transaction, so a restart
continues from there.

A run stops by itself when the person's boxes on the sample reach the most a
save can contain (detection_service.room_and_group); beyond that, the editor
could not save anything. What it found up to that point is kept.
"""

import asyncio
import logging
import os
import socket
import time
import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import delete, func, insert, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from src import error_codes
from src.config import settings
from src.db.engine import async_session_factory
from src.models.annotation import Annotation, AnnotationSource, AnnotationType
from src.models.dataset import Dataset, VideoStatus
from src.models.detection import DetectionRun
from src.models.label import Label
from src.models.sample import Sample
from src.models.tracking import ACTIVE, TrackingStatus
from src.services import ai_use, detection_service, media_words, stream_frames
from src.services._locks import acquire_sample_lock, sample_busy
from src.services.annotation_service import MAX_OWN_PER_SAMPLE
from src.services.annotation_space import coordinate_space
from src.services.stream_frames import StreamUnreadable
from src.services.tracking_ai import (
    AIOutOfMemory,
    AIRefused,
    AIUnavailable,
    Interrupted,
    SessionLost,
    TrackingAI,
)
from src.workers.tracker_common import (
    BUSY_SECONDS,
    IDLE_SECONDS,
    LEASE_SECONDS,
    MAX_ATTEMPTS,
    WAIT_SECONDS,
    RunGone,
    RunMovedOn,
    StopAsked,
    VideoBusy,
    kind_of_run,
    last_turn_of_owner,
    read_pictures,
)

logger = logging.getLogger(__name__)

#: Frames per pass: one request to the AI service per detector (the service
#: accepts up to 64 frames per request).
CHUNK_FRAMES = 32


class DetectorGone(Exception):
    """A detector the run uses was deleted; the message names which one."""


def detectors_of(run: DetectionRun) -> dict[str, dict[int, uuid.UUID]]:
    """Each detector of the run, with its classes to keep and the label each
    goes under, in the order the run lists them. A class recorded without a
    detector of its own belongs to the run's single one (``model_id``)."""
    out: dict[str, dict[int, uuid.UUID]] = {}
    for c in run.classes:
        model_id = str(c.get("model_id") or run.model_id)
        out.setdefault(model_id, {})[int(c["class"])] = uuid.UUID(c["label_id"])
    return out


async def _claim(worker: str) -> uuid.UUID | None:
    now = datetime.now(UTC)
    async with async_session_factory() as db:
        run = (
            await db.execute(
                select(DetectionRun)
                .where(
                    DetectionRun.status.in_(ACTIVE),
                    (DetectionRun.lease_until.is_(None)) | (DetectionRun.lease_until < now),
                )
                # Take turns person by person, then run by run, as tracking
                # runs do.
                .order_by(
                    last_turn_of_owner(DetectionRun).asc().nulls_first(),
                    DetectionRun.last_chunk_at.asc().nulls_first(),
                    DetectionRun.created_at,
                )
                .limit(1)
                .with_for_update(skip_locked=True, of=DetectionRun)
            )
        ).scalar_one_or_none()
        if run is None:
            return None
        run.status = TrackingStatus.running
        run.lease_until = now + timedelta(seconds=LEASE_SECONDS)
        if run.started_at is None:
            run.started_at = now
        await db.commit()
        logger.debug("%s took detection run %s", worker, run.id)
        return run.id


async def _finish(run_id: uuid.UUID, status: TrackingStatus, error: str | None = None) -> None:
    async with async_session_factory() as db:
        run = await db.get(DetectionRun, run_id, with_for_update=True)
        # A run already ended keeps how it ended (stopped while its chunk
        # outlasted the lease, for one).
        if run is None or run.status not in ACTIVE:
            return
        run.status = status
        run.error = error[:500] if error else None
        run.waiting_for = None
        run.lease_until = None
        run.stop_requested = False
        run.finished_at = datetime.now(UTC)
        await db.commit()


async def _set_waiting(run_id: uuid.UUID, why: str | None) -> None:
    async with async_session_factory() as db:
        await db.execute(
            update(DetectionRun)
            .where(DetectionRun.id == run_id)
            .values(waiting_for=why, lease_until=None, last_chunk_at=datetime.now(UTC))
        )
        await db.commit()


def box_rows(
    found: list[list[float]], frame: int, scale: float, size: tuple[int, int], label_of: dict
) -> list[dict]:
    """One frame's boxes as annotation values, in annotation coordinates: the
    corners in the order the editor draws them, the score as the confidence."""
    width, height = size
    rows = []
    for x1, y1, x2, y2, score, cls in found:
        label_id = label_of.get(int(cls))
        if label_id is None:
            continue
        x1, x2 = (min(max(v / scale, 0.0), width) for v in (x1, x2))
        y1, y2 = (min(max(v / scale, 0.0), height) for v in (y1, y2))
        if x2 - x1 < 1 or y2 - y1 < 1:
            continue
        x1, y1, x2, y2 = (round(v, 1) for v in (x1, y1, x2, y2))
        rows.append(
            {
                "frame_number": frame,
                "label_id": label_id,
                "geometry": {"points": [[x1, y1], [x2, y1], [x2, y2], [x1, y2]]},
                "confidence": round(float(score), 4),
            }
        )
    return rows


#: Largest step at which a run reads its frames as one continuous stretch of
#: the video (decoding the frames in between). For larger steps, seeking to
#: each frame costs less.
STRETCH_STEP = 30


def _frames_that_fit(
    frames: list[int], new: dict[int, int], old: dict[int, int], room: int
) -> list[int]:
    """The chunk's frames, from the first, whose boxes fit in ``room``.

    Only whole frames are kept, so a frame is never counted as done with only
    some of its boxes. Each frame frees the boxes the previous run found
    there."""
    kept: list[int] = []
    used = 0
    for frame in frames:
        used += new.get(frame, 0) - old.get(frame, 0)
        if used > room:
            break
        kept.append(frame)
    return kept


async def _stop(db: AsyncSession, run: DetectionRun, why: str) -> None:
    run.status = TrackingStatus.stopped
    run.error = why
    run.stop_requested = False
    run.lease_until = None
    run.waiting_for = None
    run.finished_at = datetime.now(UTC)
    await db.commit()


async def _do_chunk(run_id: uuid.UUID, ai: TrackingAI) -> None:
    started = time.monotonic()
    async with async_session_factory() as db:
        run = await db.get(DetectionRun, run_id)
        if run is None:
            raise RunGone
        if run.stop_requested or run.created_by_id is None:
            raise StopAsked
        sample = await db.get(Sample, run.sample_id)
        dataset = await db.get(Dataset, sample.dataset_id) if sample else None
        if sample is None or dataset is None:
            raise RunGone
        # Do not read frames when the results could not be written.
        why = await detection_service.why_it_cannot_go_on(db, run)
        if why is not None:
            await _stop(db, run, why)
            return
        w = media_words.words(dataset)
        if dataset.video_status in (VideoStatus.uploading, VideoStatus.processing):
            raise VideoBusy(w)
        if dataset.video_status != VideoStatus.ready:
            raise StreamUnreadable(f"the {w.video} cannot be read")
        planned = detection_service.frames_of(sample, run.start_frame, run.end_frame, run.step)
        todo = [f for f in planned if f > run.frontier][:CHUNK_FRAMES]
        confidence, step = run.confidence, run.step
        sample_id = run.sample_id
        detectors = detectors_of(run)
        run_labels = {lid for label_of in detectors.values() for lid in label_of.values()}
        dataset_id, fps, size = str(dataset.id), dataset.fps, coordinate_space(dataset)
        window = run.scan_window
        frontier = run.frontier
        last_planned = planned[-1] if planned else run.frontier
        await db.commit()
    if not todo:
        await _finish(run_id, TrackingStatus.done)
        return

    info = await asyncio.to_thread(
        stream_frames.open_stream, settings.hls_dir, dataset_id, fps, size, window
    )
    todo = [f for f in todo if f < info.frame_count]
    if not todo:
        await _finish(run_id, TrackingStatus.done)
        return
    # Read every step-th frame as one stretch. Reading each frame alone costs
    # an ffmpeg process and a seek per frame, which would make "every 5th
    # frame" slower than every frame.
    pictures = await read_pictures(info, todo, step if step <= STRETCH_STEP else 1)
    scale = info.capture_size[0] / info.width
    # Every detector gets the same pictures, read once.
    found: dict[str, list] = {}
    for model_id, label_of in detectors.items():
        try:
            found[model_id] = await ai.detect(
                [pictures[f] for f in todo], model_id, confidence, list(label_of)
            )
        except AIRefused as exc:
            if exc.code != error_codes.MODEL_NOT_FOUND:
                raise
            raise DetectorGone(
                "the detector" if len(detectors) == 1 else "one of its detectors"
            ) from exc

    # Build the rows frame by frame, because the limit check below keeps
    # whole frames.
    rows: list[dict] = []
    for i, frame in enumerate(todo):
        for model_id, label_of in detectors.items():
            rows += box_rows(found[model_id][i], frame, scale, size, label_of)

    async with async_session_factory() as db:
        # Take the sample's lock first, then the run's row, in the same order
        # as a delete of the sample; in the opposite order the two could
        # deadlock.
        await acquire_sample_lock(db, sample_id)
        run = await db.get(DetectionRun, run_id, with_for_update=True)
        if run is None or run.created_by_id is None:
            raise RunGone
        # A lease can run out during a long chunk: the run may since have been
        # stopped, or claimed and moved on by another worker.
        if run.status != TrackingStatus.running or run.frontier != frontier:
            raise RunMovedOn
        # Checked under the same lock that status changes take: a sample sent
        # to review while these frames were being processed gets nothing from
        # them.
        why = await detection_service.why_it_cannot_go_on(db, run)
        if why is not None:
            await _stop(db, run, why)
            return
        user_id = run.created_by_id
        # A label deleted in the meantime takes its boxes with it, and writing
        # a box under it would fail, so its boxes are dropped.
        alive = set((await db.execute(select(Label.id).where(Label.id.in_(run_labels)))).scalars())
        if not alive:
            await _stop(db, run, "Stopped: its labels were deleted. Boxes found so far are kept.")
            return
        rows = [r for r in rows if r["label_id"] in alive]
        # The boxes a previous run found on these frames are replaced by the
        # new ones, but only on the frames whose new boxes fit. A frame past
        # the limit keeps its old boxes instead of being left with none.
        found_here = (*detection_service.found_by(sample_id, user_id, list(alive)),)
        old = dict(
            (
                await db.execute(
                    select(Annotation.frame_number, func.count())
                    .where(*found_here, Annotation.frame_number.in_(todo))
                    .group_by(Annotation.frame_number)
                )
            )
            .tuples()
            .all()
        )
        room, last_group = await detection_service.room_and_group(db, sample_id, user_id)
        new: dict[int, int] = {}
        for r in rows:
            new[r["frame_number"]] = new.get(r["frame_number"], 0) + 1
        kept_frames = _frames_that_fit(todo, new, old, room)
        full = len(kept_frames) < len(todo)
        rows = [r for r in rows if r["frame_number"] in set(kept_frames)]
        if kept_frames:
            await db.execute(
                delete(Annotation).where(*found_here, Annotation.frame_number.in_(kept_frames))
            )
        now = datetime.now(UTC)
        # Boxes are numbered within their label on each frame, as several
        # objects of one label are.
        rank: dict[tuple[int, uuid.UUID], int] = {}
        values = []
        for i, row in enumerate(rows):
            key = (row["frame_number"], row["label_id"])
            rank[key] = rank.get(key, 0) + 1
            values.append(
                {
                    **row,
                    "id": uuid.uuid4(),
                    "sample_id": sample_id,
                    "annotation_type": AnnotationType.bounding_box,
                    "source": AnnotationSource.detected,
                    "created_by_id": user_id,
                    "group_id": last_group + 1 + i,
                    "instance_id": rank[key],
                    "attributes": {},
                    "is_final": False,
                    "created_at": now,
                    "updated_at": now,
                }
            )
        for i in range(0, len(values), 2000):
            await db.execute(insert(Annotation), values[i : i + 2000])
        run.boxes += len(values)
        run.seconds_detecting += time.monotonic() - started
        run.last_chunk_at = now
        run.lease_until = None
        run.waiting_for = None
        run.error = None
        if full:
            # The last frame whose boxes all fit; before the chunk if none did.
            last_kept = kept_frames[-1] if kept_frames else run.frontier
            run.frontier = last_kept
            run.frames_done = sum(1 for f in planned if f <= last_kept)
            run.status = TrackingStatus.failed
            run.finished_at = now
            run.error = (
                f"Stopped at {w.frame} {w.show(last_kept)}: you reached the limit of "
                f"{MAX_OWN_PER_SAMPLE:,} annotations on this sample. Boxes found so far are "
                f"kept. To find fewer, raise the confidence or detect on fewer {w.frames}."
            )
        else:
            run.frontier = todo[-1]
            run.frames_done += len(todo)
            if run.frontier >= last_planned:
                run.status = TrackingStatus.done
                run.finished_at = now
            elif run.stop_requested:
                # A stop was requested while this chunk was being processed:
                # stop now and keep what was found. Leaving it to the next pass
                # would make the stop wait for every other run's chunk first,
                # which can take minutes when many runs are queued.
                run.status = TrackingStatus.stopped
                run.stop_requested = False
                run.finished_at = now
        await db.commit()
    logger.info(
        "detection run %s: frames %d..%d, %d boxes in %.1f s",
        run_id,
        todo[0],
        todo[-1],
        len(values),
        time.monotonic() - started,
    )


class DetectWorker:
    def __init__(self, ai: TrackingAI | None = None, stopping: asyncio.Event | None = None) -> None:
        self.name = f"{socket.gethostname()}-{os.getpid()}-detect"
        self.ai = ai or TrackingAI()
        self.stopping = stopping or asyncio.Event()
        self.attempts: dict[uuid.UUID, int] = {}
        # People go first (ai_use.GiveWay), as for tracking runs.
        self.give_way = ai_use.GiveWay()
        self.paused = True

    async def _hold(self, run_id: uuid.UUID) -> None:
        while True:
            await asyncio.sleep(LEASE_SECONDS / 3)
            try:
                async with async_session_factory() as db:
                    await db.execute(
                        update(DetectionRun)
                        .where(DetectionRun.id == run_id, DetectionRun.lease_until.is_not(None))
                        .values(lease_until=datetime.now(UTC) + timedelta(seconds=LEASE_SECONDS))
                    )
                    await db.commit()
            except Exception:  # noqa: BLE001 logged; the next tick tries again
                logger.warning("detection run %s: could not renew its lease", run_id)

    async def one_pass(self) -> float:
        people = await ai_use.people_using_ai_ids()
        if self.give_way.waits(len(people)):
            if await ai_use.pause_runs(DetectionRun, people):
                self.paused = True
                return ai_use.CHECK_SECONDS
            self.give_way.reset()
        if self.paused:
            await ai_use.resume_runs(DetectionRun)
            self.paused = False
        run_id = await _claim(self.name)
        if run_id is None:
            return IDLE_SECONDS
        holding = asyncio.create_task(self._hold(run_id))
        try:
            return await self._chunk_of(run_id)
        finally:
            holding.cancel()

    async def _chunk_of(self, run_id: uuid.UUID) -> float:
        try:
            await _do_chunk(run_id, self.ai)
            self.attempts.pop(run_id, None)
        except RunMovedOn:
            logger.info("detection run %s moved on without this chunk", run_id)
        except RunGone:
            logger.info("detection run %s is gone", run_id)
        except StopAsked:
            await _finish(run_id, TrackingStatus.stopped)
        except Interrupted:
            await _set_waiting(run_id, None)
        except (AIUnavailable, AIOutOfMemory) as exc:
            logger.info("detection run %s waits: %s", run_id, exc)
            await _set_waiting(run_id, "Waiting for the AI service…")
            return WAIT_SECONDS
        except VideoBusy as exc:
            await _set_waiting(run_id, str(exc))
            return WAIT_SECONDS
        except DetectorGone as exc:
            await _finish(
                run_id,
                TrackingStatus.failed,
                f"Stopped: {exc} was deleted. Boxes found so far are kept.",
            )
        except AIRefused as exc:
            await self._retry(run_id, exc)
        except (SessionLost, OSError) as exc:
            await self._retry(run_id, exc)
        except StreamUnreadable as exc:
            await _finish(run_id, TrackingStatus.failed, f"Stopped: {exc}.")
        except Exception as exc:
            if sample_busy(exc):
                # Someone is saving or accepting many shapes on the sample:
                # the chunk is processed again shortly.
                logger.info("detection run %s: the sample is busy, trying again", run_id)
                await _set_waiting(run_id, None)
                return BUSY_SECONDS
            logger.exception("detection run %s failed", run_id)
            await _finish(
                run_id,
                TrackingStatus.failed,
                "Stopped by an unexpected error. Boxes found so far are kept.",
            )
        return 0.0

    async def _retry(self, run_id: uuid.UUID, exc: Exception) -> None:
        attempt = self.attempts.get(run_id, 0) + 1
        self.attempts[run_id] = attempt
        logger.warning("detection run %s: attempt %d failed: %s", run_id, attempt, exc)
        if attempt >= MAX_ATTEMPTS:
            self.attempts.pop(run_id, None)
            # The details go only to the log: the AI service's error text can
            # contain server paths and library errors, and this message is
            # shown to people.
            async with async_session_factory() as db:
                w = media_words.words(await db.scalar(kind_of_run(DetectionRun, run_id)))
            await _finish(
                run_id,
                TrackingStatus.failed,
                f"Stopped: part of the {w.video} could not be searched. Boxes found so far are "
                "kept.",
            )
        else:
            await _set_waiting(run_id, None)

    async def run_forever(self) -> None:
        logger.info("detection worker %s started", self.name)
        while not self.stopping.is_set():
            try:
                pause = await self.one_pass()
            except Exception:
                logger.exception("detection worker pass failed")
                pause = WAIT_SECONDS
            if pause:
                try:
                    await asyncio.wait_for(self.stopping.wait(), pause)
                except TimeoutError:
                    pass
        await self.ai.aclose()
