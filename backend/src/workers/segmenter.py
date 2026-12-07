"""The segment worker: has TotalSegmentator find the requested structures on a
CT sample's scan, on the server with no browser open, and writes them as the
person's outlines (models/segment.py).

It runs in the tracking worker's process (src/workers/tracker.py starts it
with the others). A pass takes the run that has waited longest, starts it in
the TotalSegmentator service (which reads the scan's voxels itself), follows
it until it ends, and then writes every outline in one transaction, under the
sample's lock, replacing the outlines the person's previous run added for
those labels. Nothing is written before the end, so a run that stops or fails
leaves the person's shapes unchanged.

The service processes one scan at a time: a run that finds it busy waits its
turn.
"""

import asyncio
import logging
import os
import socket
import time
import uuid
from datetime import UTC, datetime, timedelta

import httpx
from sqlalchemy import delete, func, insert, select, update

from src.config import settings
from src.db.engine import async_session_factory
from src.models.annotation import Annotation, AnnotationSource, AnnotationType
from src.models.dataset import Dataset, VideoStatus
from src.models.label import Label
from src.models.sample import Sample
from src.models.segment import SegmentRun
from src.models.tracking import ACTIVE, TrackingStatus
from src.services import detection_service, segment_service
from src.services._locks import acquire_sample_lock, sample_busy
from src.services.annotation_service import MAX_OWN_PER_SAMPLE
from src.services.annotation_space import coordinate_space
from src.workers.tracker_common import (
    BUSY_SECONDS,
    IDLE_SECONDS,
    LEASE_SECONDS,
    MAX_ATTEMPTS,
    WAIT_SECONDS,
)

logger = logging.getLogger(__name__)

#: Seconds between checks of the service's job.
POLL_SECONDS = 3.0


class Waiting(Exception):
    """The run goes back in the queue; the message gives the reason."""


class Stopped(Exception):
    """The run ends; the message gives the reason (an error or a stop)."""

    def __init__(self, status: TrackingStatus, why: str | None = None) -> None:
        super().__init__(why)
        self.status = status
        self.why = why


async def _claim(worker: str) -> uuid.UUID | None:
    now = datetime.now(UTC)
    async with async_session_factory() as db:
        run = (
            await db.execute(
                select(SegmentRun)
                .where(
                    SegmentRun.status.in_(ACTIVE),
                    (SegmentRun.lease_until.is_(None)) | (SegmentRun.lease_until < now),
                )
                # Oldest first: the service processes one scan at a time anyway.
                .order_by(SegmentRun.created_at)
                .limit(1)
                .with_for_update(skip_locked=True, of=SegmentRun)
            )
        ).scalar_one_or_none()
        if run is None:
            return None
        run.status = TrackingStatus.running
        run.lease_until = now + timedelta(seconds=LEASE_SECONDS)
        if run.started_at is None:
            run.started_at = now
        await db.commit()
        logger.debug("%s took segment run %s", worker, run.id)
        return run.id


#: The share of the progress bar the service's own work fills; writing the
#: outlines into the person's shapes fills the rest.
SERVICE_SHARE = 0.98


def service_progress(state: dict) -> float | None:
    """The run's progress, scaled from the service's progress (0 to 1), or
    None while the service reports none (its job has not reported any yet)."""
    value = state.get("progress")
    if not isinstance(value, int | float):
        return None
    return round(SERVICE_SHARE * min(1.0, max(0.0, float(value))), 3)


def _said(r: httpx.Response) -> str | None:
    """The service's message from an error response, if the body is JSON with
    one."""
    try:
        body = r.json()
    except ValueError:
        return None
    error = body.get("error") if isinstance(body, dict) else None
    return str(error) if error else None


async def _update(run_id: uuid.UUID, *, only_active: bool = False, **values) -> None:
    async with async_session_factory() as db:
        stmt = update(SegmentRun).where(SegmentRun.id == run_id)
        if only_active:
            stmt = stmt.where(SegmentRun.status.in_(ACTIVE))
        await db.execute(stmt.values(**values))
        await db.commit()


async def _finish(run_id: uuid.UUID, status: TrackingStatus, error: str | None = None) -> None:
    # A run already ended keeps how it ended.
    await _update(
        run_id,
        only_active=True,
        status=status,
        error=error[:500] if error else None,
        waiting_for=None,
        lease_until=None,
        stop_requested=False,
        job_id=None,
        finished_at=datetime.now(UTC),
    )


def outline_rows(
    result: dict,
    pairs: list[tuple[str, uuid.UUID]],
    start: int,
    end: int,
    scale: tuple[float, float],
) -> list[dict]:
    """The outlines TotalSegmentator found, as annotation rows (without their
    ids and owner): each piece on each slice of the sample, in the annotation
    coordinate space, numbered within its label structure by structure (both
    kidneys under "Kidney" are objects 1 and 2)."""
    sx, sy = scale
    number: dict[uuid.UUID, int] = {}
    rows = []
    found = result.get("structures") or {}
    for k, (structure, label_id) in enumerate(pairs):
        number[label_id] = number.get(label_id, 0) + 1
        for z_text, outlines in sorted(
            (found.get(structure) or {}).items(), key=lambda kv: int(kv[0])
        ):
            z = int(z_text)
            if z < start or z > end:
                continue
            for outline in outlines:
                if len(outline) < 3:
                    continue
                rows.append(
                    {
                        "label_id": label_id,
                        "frame_number": z,
                        "geometry": {
                            "points": [[round(x * sx, 2), round(y * sy, 2)] for x, y in outline]
                        },
                        "group": k,
                        "instance_id": number[label_id],
                        "attributes": {"structure": structure},
                    }
                )
    return rows


async def _write(run_id: uuid.UUID, result: dict, begun: float | None = None) -> None:
    """Write the outlines found as the person's shapes. ``begun`` is when the
    service's job began (time.monotonic), so that the run's time counts up to
    the end, including the writing."""
    started = time.monotonic()
    async with async_session_factory() as db:
        run = await db.get(SegmentRun, run_id)
        if run is None:
            return
        sample_id, user_id = run.sample_id, run.created_by_id
        if user_id is None:
            raise Stopped(TrackingStatus.stopped, "Stopped: the account is gone.")
        # Take the sample's lock first, then the run's row, in the same order
        # as everything else that writes shapes.
        await acquire_sample_lock(db, sample_id)
        run = await db.get(SegmentRun, run_id, with_for_update=True, populate_existing=True)
        if run is None:
            return
        if run.stop_requested:
            raise Stopped(TrackingStatus.stopped)
        why = await detection_service.why_it_cannot_go_on(db, run)
        if why:
            raise Stopped(TrackingStatus.stopped, why)
        sample = await db.get(Sample, sample_id)
        dataset = await db.get(Dataset, sample.dataset_id) if sample else None
        if dataset is None or not dataset.width or not dataset.height:
            raise Stopped(TrackingStatus.failed, "Stopped: the scan is gone.")
        alive = set(
            (
                await db.execute(
                    select(Label.id).where(
                        Label.id.in_({uuid.UUID(p["label_id"]) for p in run.structures})
                    )
                )
            ).scalars()
        )
        pairs = [
            (str(p["structure"]), uuid.UUID(p["label_id"]))
            for p in run.structures
            if uuid.UUID(p["label_id"]) in alive
        ]
        if not pairs:
            raise Stopped(TrackingStatus.failed, "Stopped: its labels were deleted.")
        width, height = coordinate_space(dataset)
        rows = outline_rows(
            result,
            pairs,
            run.start_frame,
            run.end_frame,
            (width / dataset.width, height / dataset.height),
        )
        replaced_where = segment_service.found_by(sample_id, user_id, [lid for _, lid in pairs])
        replaced = (await db.execute(select(func.count()).where(*replaced_where))).scalar_one()
        room, last_group = await detection_service.room_and_group(db, sample_id, user_id)
        if len(rows) > room + replaced:
            raise Stopped(
                TrackingStatus.failed,
                f"Stopped: the {len(rows):,} outlines found would pass the limit of "
                f"{MAX_OWN_PER_SAMPLE:,} annotations you can have on this sample. Your shapes "
                "are as they were. Ask for fewer structures, or delete some shapes first.",
            )
        await db.execute(delete(Annotation).where(*replaced_where))
        now = datetime.now(UTC)
        values = [
            {
                "id": uuid.uuid4(),
                "sample_id": sample_id,
                "label_id": row["label_id"],
                "frame_number": row["frame_number"],
                "geometry": row["geometry"],
                "annotation_type": AnnotationType.polygon,
                "source": AnnotationSource.segmented,
                "created_by_id": user_id,
                # One group per structure: its pieces on every slice are one object.
                "group_id": last_group + 1 + row["group"],
                "instance_id": row["instance_id"],
                "attributes": row["attributes"],
                "is_final": False,
                "created_at": now,
                "updated_at": now,
            }
            for row in rows
        ]
        for i in range(0, len(values), 2000):
            await db.execute(insert(Annotation), values[i : i + 2000])
        run.shapes = len(values)
        run.status = TrackingStatus.done
        run.finished_at = now
        run.lease_until = None
        run.waiting_for = None
        run.stage = None
        run.progress = 1.0
        run.job_id = None
        run.error = None
        run.seconds = max(
            float(result.get("seconds") or 0.0),
            time.monotonic() - begun if begun is not None else 0.0,
        )
        await db.commit()
    logger.info(
        "segment run %s: %d outlines written in %.1f s",
        run_id,
        len(values),
        time.monotonic() - started,
    )


class SegmentWorker:
    def __init__(
        self,
        client: httpx.AsyncClient | None = None,
        stopping: asyncio.Event | None = None,
    ) -> None:
        self.name = f"{socket.gethostname()}-{os.getpid()}-segment"
        self.client = client or httpx.AsyncClient(
            base_url=settings.totalseg_service_url, timeout=httpx.Timeout(60.0, read=300.0)
        )
        self.stopping = stopping or asyncio.Event()
        self.attempts: dict[uuid.UUID, int] = {}

    async def _hold(self, run_id: uuid.UUID) -> None:
        while True:
            await asyncio.sleep(LEASE_SECONDS / 3)
            try:
                async with async_session_factory() as db:
                    await db.execute(
                        update(SegmentRun)
                        .where(SegmentRun.id == run_id, SegmentRun.lease_until.is_not(None))
                        .values(lease_until=datetime.now(UTC) + timedelta(seconds=LEASE_SECONDS))
                    )
                    await db.commit()
            except Exception:  # noqa: BLE001 logged; the next tick tries again
                logger.warning("segment run %s: could not renew its lease", run_id)

    async def one_pass(self) -> float:
        run_id = await _claim(self.name)
        if run_id is None:
            return IDLE_SECONDS
        holding = asyncio.create_task(self._hold(run_id))
        try:
            return await self._run(run_id)
        finally:
            holding.cancel()

    async def _forget(self, job_id: str | None) -> None:
        if not job_id:
            return
        try:
            await self.client.delete(f"/jobs/{job_id}")
        except httpx.HTTPError as exc:
            logger.warning("could not cancel TotalSegmentator job %s: %s", job_id, exc)

    async def _start(self, run: SegmentRun, dataset: Dataset) -> str:
        names = [str(p["structure"]) for p in run.structures]
        try:
            r = await self.client.post(
                "/jobs", json={"dataset": str(dataset.id), "structures": names, "fast": run.fast}
            )
        except httpx.HTTPError as exc:
            raise Waiting("Waiting for TotalSegmentator to start…") from exc
        if r.status_code == 409:
            raise Waiting("Waiting for TotalSegmentator to finish another scan…")
        if r.status_code in (400, 404):
            raise Stopped(
                TrackingStatus.failed,
                f"Stopped: {_said(r) or 'TotalSegmentator refused this scan.'}",
            )
        if r.status_code != 202:
            raise Waiting("Waiting for TotalSegmentator…")
        return str(r.json()["job_id"])

    async def _run(self, run_id: uuid.UUID) -> float:
        job_id: str | None = None
        try:
            async with async_session_factory() as db:
                run = await db.get(SegmentRun, run_id)
                if run is None:
                    return 0.0
                # Read first, so that a run that stops here cancels its job.
                job_id = run.job_id
                if run.stop_requested or run.created_by_id is None:
                    raise Stopped(TrackingStatus.stopped)
                why = await detection_service.why_it_cannot_go_on(db, run)
                if why:
                    raise Stopped(TrackingStatus.stopped, why)
                sample = await db.get(Sample, run.sample_id)
                dataset = await db.get(Dataset, sample.dataset_id) if sample else None
                if dataset is None:
                    raise Stopped(TrackingStatus.failed, "Stopped: the scan is gone.")
                if dataset.video_status in (VideoStatus.uploading, VideoStatus.processing):
                    raise Waiting("Waiting for the scan to finish processing…")
                if dataset.video_status != VideoStatus.ready:
                    raise Stopped(TrackingStatus.failed, "Stopped: the scan cannot be read.")
            if job_id is None:
                job_id = await self._start(run, dataset)
                await _update(
                    run_id, job_id=job_id, waiting_for=None, stage="Starting", progress=0.0
                )
            result, begun = await self._follow(run_id, job_id)
            await _update(
                run_id,
                stage="Adding the outlines",
                progress=SERVICE_SHARE,
                seconds=time.monotonic() - begun,
            )
            await _write(run_id, result, begun)
            self.attempts.pop(run_id, None)
            await self._forget(job_id)
            return 0.0
        except Waiting as w:
            await _update(run_id, waiting_for=str(w), lease_until=None)
            return WAIT_SECONDS
        except Stopped as s:
            await self._forget(job_id)
            await _finish(run_id, s.status, s.why)
            return 0.0
        except httpx.HTTPError as exc:
            return await self._retry(run_id, job_id, exc)
        except Exception as exc:
            if sample_busy(exc):
                logger.info("segment run %s: the sample is busy, trying again", run_id)
                await _update(run_id, lease_until=None)
                return BUSY_SECONDS
            logger.exception("segment run %s failed", run_id)
            await self._forget(job_id)
            await _finish(
                run_id,
                TrackingStatus.failed,
                "Stopped by an unexpected error. Your shapes are as they were.",
            )
            return 0.0

    async def _follow(self, run_id: uuid.UUID, job_id: str) -> tuple[dict, float]:
        """Poll the service's job until it ends, recording what it is doing and
        checking whether a stop was requested. Returns the job's result and
        when it began (time.monotonic).

        The time is counted here, starting from the service's elapsed seconds
        at the first check, because the service stops counting while it saves
        its result. With only the service's count, the time shown would stand
        still for a while and end below the real duration."""
        begun: float | None = None
        while True:
            async with async_session_factory() as db:
                run = await db.get(SegmentRun, run_id)
                if run is None:
                    raise Stopped(TrackingStatus.stopped)
                if run.stop_requested:
                    raise Stopped(TrackingStatus.stopped)
            r = await self.client.get(f"/jobs/{job_id}")
            if r.status_code == 404:
                # The service restarted and lost the job: start it again.
                await _update(run_id, job_id=None)
                raise Waiting("TotalSegmentator restarted: starting again…")
            r.raise_for_status()
            state = r.json()
            told = float(state.get("seconds") or 0)
            if begun is None:
                begun = time.monotonic() - told
            if state.get("status") == "done":
                result = await self.client.get(f"/jobs/{job_id}/result")
                result.raise_for_status()
                return result.json(), begun
            if state.get("status") == "failed":
                # The service's own message, which is about the scan or the
                # model and does not name this server's files (run_job keeps
                # it short).
                raise Stopped(
                    TrackingStatus.failed,
                    f"Stopped: {state.get('error') or 'TotalSegmentator stopped.'} "
                    "Your shapes are as they were.",
                )
            await _update(
                run_id,
                stage=state.get("stage"),
                seconds=max(told, time.monotonic() - begun),
                progress=service_progress(state),
            )
            if self.stopping.is_set():
                raise Waiting("Waiting for the worker to restart…")
            await asyncio.sleep(POLL_SECONDS)

    async def _retry(self, run_id: uuid.UUID, job_id: str | None, exc: Exception) -> float:
        attempt = self.attempts.get(run_id, 0) + 1
        self.attempts[run_id] = attempt
        logger.warning("segment run %s: attempt %d failed: %s", run_id, attempt, exc)
        if attempt >= MAX_ATTEMPTS:
            self.attempts.pop(run_id, None)
            await self._forget(job_id)
            await _finish(
                run_id,
                TrackingStatus.failed,
                "Stopped: TotalSegmentator could not be reached. Your shapes are as they were.",
            )
            return 0.0
        await _update(run_id, waiting_for="Waiting for TotalSegmentator…", lease_until=None)
        return WAIT_SECONDS

    async def run_forever(self) -> None:
        logger.info("segment worker %s started", self.name)
        while not self.stopping.is_set():
            try:
                pause = await self.one_pass()
            except Exception:
                logger.exception("segment worker pass failed")
                pause = WAIT_SECONDS
            if pause:
                try:
                    await asyncio.wait_for(self.stopping.wait(), pause)
                except TimeoutError:
                    pass
        await self.client.aclose()
