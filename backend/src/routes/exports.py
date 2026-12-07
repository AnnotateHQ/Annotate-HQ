import asyncio
import os
import uuid
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import Response, StreamingResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from src.config import settings
from src.content_disposition import attachment
from src.db.engine import async_session_factory
from src.db.session import get_db
from src.dependencies import (
    authorize_all_layers,
    authorize_dataset,
    authorize_organization,
    get_current_user,
)
from src.models.dataset import Dataset, MediaKind
from src.models.scan_measure import ScanMeasure
from src.models.user import User
from src.services import (
    export_service,
    media_words,
    scan_export,
    scan_service,
    statistics_export_service,
)
from src.services.media_validation import sanitize_filename

router = APIRouter(prefix="/exports", tags=["exports"])

# The combined export contains every annotator's work, so anyone assigned to
# annotate the sample works blind there and is refused, a manager included.
# The message names that case, since a manager who annotates the sample would
# not understand a plain "reviewers and managers only".
_COMBINED_EXPORT_REFUSED = (
    "The combined export is for the sample's reviewers, and for managers who are not annotating it."
)


@router.get("/statistics")
async def export_statistics(
    organization_id: uuid.UUID = Query(...),
    workspace_id: uuid.UUID | None = Query(None),
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Exhaustive organization statistics as a ZIP of CSV tables (manager-only),
    or those of one of its workspaces."""
    await authorize_organization(db, organization_id, current_user, require_manage=True)
    try:
        data = await statistics_export_service.build_statistics_zip(
            db, organization_id, workspace_id
        )
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    return Response(
        content=data,
        media_type="application/zip",
        headers={
            "Content-Disposition": attachment("statistics.zip"),
            "Cache-Control": "no-store",
        },
    )


#: What an export contains: the final set alone, or every layer (the final set included).
ExportContent = Literal["final", "all"]
#: The size a video's shapes are written at: the annotation space they are
#: stored in (720 pixels high), or the video's own size.
ExportSize = Literal["stored", "native"]


async def _stream_dataset_coco(
    db: AsyncSession,
    dataset_id: uuid.UUID,
    content: ExportContent = "all",
    size: ExportSize = "stored",
) -> StreamingResponse:
    """Validate, then stream a ZIP of one COCO file per sample.

    The generator needs its own DB session because StreamingResponse sends data
    after the request handler (and its Depends-injected session) has closed.
    """
    count = await export_service.count_annotations(db, dataset_id, final_only=content == "final")
    # A final set that was built but is empty is still a final set: it
    # exports as empty files, as the editor's per-sample download does. Only
    # a dataset with no built final set and no final shape at all is refused.
    if count == 0 and not (
        content == "final" and await export_service.has_built_final_set(db, dataset_id)
    ):
        w = media_words.words(await db.get(Dataset, dataset_id))
        raise HTTPException(
            status_code=400,
            detail=(
                "No final set to export yet. Build it in the editor's Final tab, or export all "
                "layers (the final set included)."
                if content == "final"
                else f"No annotations to export. Annotate at least one {w.frame} before exporting."
            ),
        )
    dataset, _ = await export_service.fetch_dataset_and_labels(db, dataset_id)
    if dataset.width is None or dataset.height is None:
        w = media_words.words(dataset)
        raise HTTPException(
            status_code=400,
            detail=f"{w.Video} dimensions not available. Ensure the {w.video} has finished "
            "processing.",
        )

    async def _generate():
        async with async_session_factory() as export_db:
            async for chunk in export_service.stream_export_dataset_coco(
                export_db, dataset_id, content, native=size == "native"
            ):
                yield chunk

    return StreamingResponse(
        _generate(),
        media_type="application/zip",
        headers={
            "Content-Disposition": attachment(f"{dataset_id}_coco.zip"),
            "X-Annotation-Count": str(count),
            # Never let the browser serve a cached, out-of-date export.
            "Cache-Control": "no-store",
        },
    )


@router.get("/{dataset_id}/download")
async def download_export(
    dataset_id: uuid.UUID,
    content: ExportContent = Query("all"),
    size: ExportSize = Query("stored"),
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Download a dataset's annotations as a ZIP of per-sample COCO files:
    each sample's final set, or every layer."""
    await authorize_dataset(db, dataset_id, current_user, require_manage=True)
    try:
        return await _stream_dataset_coco(db, dataset_id, content, size)
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@router.get("/sample/{sample_id}/coco")
async def export_sample_coco(
    sample_id: uuid.UUID,
    content: ExportContent = Query("all"),
    size: ExportSize = Query("stored"),
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Return a single sample's annotations as COCO, in the format of one ZIP entry.

    Used by the editor's download so it matches the dataset export exactly.

    Reviewers and managers only: the file contains EVERY rater's layer plus the
    adjudication verdicts, which is what those roles already see in the editor
    and what a blind annotator must not see.
    """
    await authorize_all_layers(db, sample_id, current_user, _COMBINED_EXPORT_REFUSED)
    try:
        coco = await export_service.build_sample_coco_dict(
            db, sample_id, content, native=size == "native"
        )
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    await db.commit()
    # Serialised off the event loop as well: a large sample's JSON (tens of
    # megabytes) would otherwise block every other request for seconds.
    body = await asyncio.to_thread(export_service.coco_json_bytes, coco)
    return Response(
        content=body, media_type="application/json", headers={"Cache-Control": "no-store"}
    )


# A mask is built in this process, as a few whole volumes in memory (several
# gigabytes for the largest scans), so one is built at a time per process and
# the others wait their turn.
_mask_slots = asyncio.Semaphore(1)


@router.get("/sample/{sample_id}/nifti")
async def export_sample_nifti(
    sample_id: uuid.UUID,
    content: ExportContent = Query("all"),
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Return a CT sample's shapes as a 3D mask.

    The response is a zip of the mask (NIfTI, on the grid of the uploaded
    scan, one value per label), labels.json, which names each value and gives
    its label's volume, and measurements.json, everyone's measurements on the
    sample. It has the same annotations as the sample's COCO export, and the
    same people may download it (see services/scan_export.py)."""
    sample = await authorize_all_layers(db, sample_id, current_user, _COMBINED_EXPORT_REFUSED)
    dataset = await db.get(Dataset, sample.dataset_id)
    if dataset is None or dataset.media_kind != MediaKind.ct or not dataset.scan_meta:
        raise HTTPException(status_code=404, detail="This sample is not on a CT scan")
    try:
        # Built in the editor's coordinates: the mask is drawn on the stored
        # slices first, then placed on the uploaded file's grid.
        coco = await export_service.build_sample_coco_dict(db, sample_id, content, grid="editor")
    except ValueError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    meta = dict(dataset.scan_meta)
    stem = os.path.splitext(sanitize_filename(f"{sample.name}.x"))[0] or "sample"
    rows = (
        (
            await db.execute(
                select(ScanMeasure)
                .where(ScanMeasure.sample_id == sample_id)
                .order_by(ScanMeasure.created_by_id, ScanMeasure.position)
            )
        )
        .scalars()
        .all()
    )
    authors = {r.created_by_id for r in rows if r.created_by_id}
    names: dict[uuid.UUID, str] = {
        uid: name
        for uid, name in (
            await db.execute(select(User.id, User.full_name).where(User.id.in_(authors)))
        ).all()
    }
    measures = [
        {
            "kind": r.kind,
            "plane": r.plane,
            "z": r.z,
            "points": r.points,
            "by": names.get(r.created_by_id) if r.created_by_id else None,
        }
        for r in rows
    ]
    volume_path = os.path.join(settings.hls_dir, str(dataset.id), scan_service.VOLUME_NPY)
    await db.commit()
    try:
        scan_export.check_grids(meta)
        async with _mask_slots:
            data = await asyncio.to_thread(
                scan_export.mask_zip, coco, meta, stem, measures, volume_path
            )
    except scan_export.MaskTooLarge as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return Response(
        content=data,
        media_type="application/zip",
        headers={
            "Content-Disposition": attachment(f"{stem}_mask.zip"),
            "Cache-Control": "no-store",
        },
    )
