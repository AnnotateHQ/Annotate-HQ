"""Measurements made on a CT scan's views (lengths, angles, ellipses).

Each person's measurements on a sample are saved with their work and come back
when the sample is opened again. Who sees whose follows the annotations: the
sample's reviewers, and managers not annotating it, see everyone's; an
annotator sees only their own. They are listed in the 3D mask download
(routes/exports.py).
"""

import uuid

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from src.db.session import get_db
from src.dependencies import assert_writable, authorize_sample, get_current_user
from src.models.dataset import Dataset, MediaKind
from src.models.scan_measure import ScanMeasure
from src.models.user import User
from src.schemas.scan_measure import ScanMeasureResponse, ScanMeasureSaveRequest
from src.services import access

router = APIRouter(prefix="/scan-measures", tags=["scan-measures"])

_NOT_CT = "This sample is not on a CT scan"


@router.get("", response_model=list[ScanMeasureResponse])
async def list_measures(
    sample_id: uuid.UUID = Query(...),
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """The measurements on a sample the caller may see, each person's in the
    order they made them."""
    await authorize_sample(db, sample_id, user, require_assigned=True)
    query = select(ScanMeasure).where(ScanMeasure.sample_id == sample_id)
    if not await access.sees_all_layers(db, sample_id, user):
        query = query.where(ScanMeasure.created_by_id == user.id)
    query = query.order_by(ScanMeasure.created_by_id, ScanMeasure.position)
    return (await db.execute(query)).scalars().all()


@router.put("/{sample_id}", response_model=list[ScanMeasureResponse])
async def save_measures(
    sample_id: uuid.UUID,
    body: ScanMeasureSaveRequest,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Replace the caller's measurements on a sample with ``measures``. Other
    people's are left as they are."""
    sample = await authorize_sample(db, sample_id, user, require_assigned=True)
    await assert_writable(db, sample, user)
    dataset = await db.get(Dataset, sample.dataset_id)
    if dataset is None or dataset.media_kind != MediaKind.ct or not dataset.scan_meta:
        raise HTTPException(status_code=404, detail=_NOT_CT)
    slices, rows, columns = (int(n) for n in dataset.scan_meta["shape"])
    planes = {None: slices, "coronal": rows, "sagittal": columns}
    for m in body.measures:
        if m.z >= planes[m.plane]:
            raise HTTPException(status_code=400, detail="A measurement is outside the scan")
    await db.execute(
        delete(ScanMeasure).where(
            ScanMeasure.sample_id == sample_id, ScanMeasure.created_by_id == user.id
        )
    )
    saved = [
        ScanMeasure(
            sample_id=sample_id,
            created_by_id=user.id,
            kind=m.kind,
            plane=m.plane,
            z=m.z,
            points=[[x, y] for x, y in m.points],
            position=i,
        )
        for i, m in enumerate(body.measures)
    ]
    db.add_all(saved)
    await db.commit()
    return saved
