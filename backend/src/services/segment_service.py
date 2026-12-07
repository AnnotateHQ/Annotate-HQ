"""Segment runs (models/segment.py): TotalSegmentator on a CT sample's scan.

Runs are started here and processed by the segment worker
(workers/segmenter.py) in the tracking worker's process, which calls the
TotalSegmentator service (infrastructure/totalseg-service) and writes what it
finds as the person's outlines. Only available in a CT scans workspace, on a
scan in Hounsfield units.
"""

import uuid

import httpx
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from src.config import settings
from src.models.annotation import Annotation, AnnotationSource
from src.models.dataset import Dataset, MediaKind, VideoStatus
from src.models.label import Label, LabelType
from src.models.sample import Sample, SampleType
from src.models.segment import SegmentRun
from src.models.tracking import TrackingStatus
from src.models.user import User
from src.models.workspace import Workspace
from src.services import runs
from src.services.annotation_service import MAX_OWN_PER_SAMPLE
from src.services.detection_service import room_and_group
from src.services.errors import ServiceRefused

#: TotalSegmentator's "total" task has 117 structures.
MAX_STRUCTURES = 117


class SegmentRefused(ServiceRefused):
    """A refused TotalSegmentator run request."""


async def structures() -> list[str] | None:
    """The structures TotalSegmentator can find, as listed by its service;
    None when the service does not answer."""
    try:
        async with httpx.AsyncClient(base_url=settings.totalseg_service_url, timeout=10) as client:
            r = await client.get("/structures")
        if r.status_code != 200:
            return None
        names = r.json().get("structures")
        return [str(n) for n in names] if isinstance(names, list) else None
    except (httpx.HTTPError, ValueError):
        return None


def found_by(sample_id: uuid.UUID, user_id: uuid.UUID, label_ids: list[uuid.UUID]) -> tuple:
    """Query conditions selecting the outlines a run found for the person under
    those labels: the outlines a new run for the same labels replaces."""
    return (
        Annotation.sample_id == sample_id,
        Annotation.created_by_id == user_id,
        Annotation.source == AnnotationSource.segmented,
        Annotation.is_final.is_(False),
        Annotation.adjudicates_id.is_(None),
        Annotation.label_id.in_(label_ids),
    )


async def start_run(
    db: AsyncSession,
    sample: Sample,
    user: User,
    pairs: list[tuple[str, uuid.UUID]],
    fast: bool,
    known: list[str] | None,
) -> SegmentRun:
    """Start a run. ``pairs`` are the (structure, label) pairs to find;
    ``known`` is the list of structures the service offers. When the service
    did not answer, the names are not checked here: the worker waits for the
    service, and the service refuses a name it does not know."""
    dataset = await db.get(Dataset, sample.dataset_id)
    if dataset is None or dataset.video_status != VideoStatus.ready or not dataset.hls_path:
        raise SegmentRefused("The scan is not ready yet.", 409)
    workspace = await db.get(Workspace, dataset.workspace_id)
    if dataset.media_kind != MediaKind.ct or workspace is None or workspace.kind != MediaKind.ct:
        raise SegmentRefused("TotalSegmentator is for CT scans, in a CT scans workspace.", 400)
    if not (dataset.scan_meta or {}).get("hounsfield"):
        raise SegmentRefused(
            "TotalSegmentator reads CT scans in Hounsfield units; this scan is not one.", 400
        )
    if sample.sample_type in (SampleType.keyframes, SampleType.reduced_fps):
        raise SegmentRefused(
            "TotalSegmentator outlines every slice: use it on a sample of slices in a row.", 400
        )
    if not pairs:
        raise SegmentRefused("Choose at least one structure to find.", 400)
    names = [s for s, _ in pairs]
    if len(set(names)) != len(names):
        raise SegmentRefused("Each structure can go under one label only.", 400)
    if len(names) > MAX_STRUCTURES:
        raise SegmentRefused(f"At most {MAX_STRUCTURES} structures.", 400)
    if known is not None:
        unknown = sorted(set(names) - set(known))
        if unknown:
            raise SegmentRefused(f"TotalSegmentator does not find: {', '.join(unknown)}.", 400)
    label_ids = {lid for _, lid in pairs}
    found = set(
        (
            await db.execute(
                select(Label.id).where(
                    Label.id.in_(label_ids),
                    Label.workspace_id == dataset.workspace_id,
                    Label.label_type == LabelType.shape,
                )
            )
        ).scalars()
    )
    if found != label_ids:
        raise SegmentRefused("Choose shape labels of this workspace.", 400)

    last = (dataset.frame_count or 0) - 1
    if last < 0:
        raise SegmentRefused("The scan's slices are not known yet.", 409)
    start = max(0, sample.start_frame or 0)
    end = min(last, sample.end_frame if sample.end_frame is not None else last)
    if start > end:
        raise SegmentRefused("This sample has no slice of the scan.", 400)

    run = SegmentRun(
        sample_id=sample.id,
        created_by_id=user.id,
        status=TrackingStatus.queued,
        structures=[{"structure": s, "label_id": str(lid)} for s, lid in pairs],
        fast=fast,
        start_frame=start,
        end_frame=end,
        shapes=0,
        seconds=0.0,
    )
    try:
        async with db.begin_nested():
            db.add(run)
    except IntegrityError as exc:
        raise SegmentRefused(
            "TotalSegmentator is already running on this sample for you. Stop it first.", 409
        ) from exc
    room, _ = await room_and_group(db, sample.id, user.id)
    replaced = (
        await db.execute(select(func.count()).where(*found_by(sample.id, user.id, list(label_ids))))
    ).scalar_one()
    if room + replaced == 0:
        raise SegmentRefused(
            f"You have reached the limit of {MAX_OWN_PER_SAMPLE:,} annotations on this "
            "sample. Delete some first.",
            409,
        )
    return run


async def stop_run(db: AsyncSession, run: SegmentRun) -> None:
    """Stop a run. A run no worker is processing stops now; one being
    processed stops within a few seconds (the worker ends the service's job).
    Nothing is written until a run finishes, so a stopped run leaves the
    shapes unchanged."""
    await runs.stop_run(db, run)


async def latest_on_sample(
    db: AsyncSession, sample_id: uuid.UUID, user_id: uuid.UUID
) -> SegmentRun | None:
    return await runs.latest_on_sample(db, SegmentRun, sample_id, user_id)
