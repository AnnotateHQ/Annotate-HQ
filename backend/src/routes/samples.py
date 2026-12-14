import uuid
from typing import Annotated

from fastapi import APIRouter, Body, Depends, HTTPException, Query, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from src.audit import audit
from src.db.session import get_db
from src.dependencies import (
    authorize_dataset,
    authorize_organization,
    authorize_sample,
    confirm_deletion,
    get_current_user,
)
from src.models.dataset import Dataset
from src.models.sample import Sample
from src.models.user import User
from src.models.workspace import Workspace
from src.schemas.common import MAX_INT32
from src.schemas.sample import (
    DeleteSampleRequest,
    EnrichedSampleResponse,
    MyTimeResponse,
    OrganizationStatisticsResponse,
    SampleAssignmentsRequest,
    SampleCreateRequest,
    SampleResponse,
    SampleStatusRequest,
    SampleTimeLogRow,
    SampleTimeRequest,
    SampleTimeResponse,
    SampleUpdateRequest,
    StatusDurations,
    TimeLogRow,
)
from src.services import access, final_set_service, sample_time
from src.services import sample_service as sample_svc
from src.services._locks import acquire_sample_lock
from src.services.sample_metrics import apply_blind_view, attach_sent_back, is_blind_on

router = APIRouter(prefix="/samples", tags=["samples"])


@router.get("", response_model=list[SampleResponse])
async def list_samples(
    dataset_id: uuid.UUID,
    skip: int = Query(0, ge=0, le=MAX_INT32),
    limit: int = Query(500, ge=1, le=2000),
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    ds = await authorize_dataset(db, dataset_id, current_user)
    # Managers see the dataset whole, because assigning work means seeing all of
    # it. Everyone else sees only the samples they annotate or review: opening
    # any other one is refused anyway, so listing them just advertises work they
    # cannot take and makes a crowded dataset look full of dead ends.
    visible_to = None if await access.manages_dataset(db, ds, current_user) else current_user.id
    samples = await sample_svc.list_samples(
        db, dataset_id, skip=skip, limit=limit, assigned_to=visible_to
    )
    await apply_blind_view(db, samples, current_user.id)
    return samples


@router.get("/mine", response_model=list[SampleResponse])
async def list_my_samples(
    skip: int = Query(0, ge=0, le=MAX_INT32),
    limit: int = Query(500, ge=1, le=2000),
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    samples = await sample_svc.list_my_samples(db, current_user.id, skip=skip, limit=limit)
    await apply_blind_view(db, samples, current_user.id)
    return samples


@router.get("/mine/enriched", response_model=list[EnrichedSampleResponse])
async def list_my_samples_enriched(
    skip: int = Query(0, ge=0, le=MAX_INT32),
    # The same maximum as /mine; My Assignments requests page after page.
    limit: int = Query(2000, ge=1, le=2000),
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    return await sample_svc.list_my_samples_enriched(db, current_user.id, skip=skip, limit=limit)


@router.post("", response_model=SampleResponse, status_code=status.HTTP_201_CREATED)
async def create_sample(
    dataset_id: uuid.UUID,
    body: SampleCreateRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    await authorize_dataset(db, dataset_id, current_user, require_manage=True)
    if body.copy_from is not None:
        source = await db.get(Sample, body.copy_from)
        if source is None or source.dataset_id != dataset_id:
            raise HTTPException(status_code=400, detail="That sample is not in this dataset.")
    try:
        sample = await sample_svc.create_sample(
            db,
            dataset_id,
            body.name,
            body.sample_type,
            body.start_frame,
            body.end_frame,
            body.sampling_mode,
            body.sampling_percent,
            body.sampling_fps,
            body.clips,
            body.event,
            copy_from=(body.copy_from,) if body.copy_from else (),
        )
    except sample_svc.SampleUpdateRefused:
        # Answered with its status and code by the refusal handler (main.py);
        # it is also a ValueError, which the next clause would answer with 400.
        raise
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return sample


@router.get("/status-durations", response_model=StatusDurations)
async def get_status_durations(
    dataset_id: uuid.UUID = Query(...),
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Average hours per status for a dataset's samples, aggregated server-side.

    Computed on the server rather than sending the raw transition log to the
    statistics page: the log grows without bound over a dataset's life, while
    this stays a handful of numbers.

    Managers get every sample. Anyone else gets the samples they annotate or
    review, as their sample list (GET /samples): the figures would otherwise
    give the size and progress of a dataset whose list is filtered for them.
    """
    ds = await authorize_dataset(db, dataset_id, current_user)
    only_user = None if await access.manages_dataset(db, ds, current_user) else current_user.id
    return await sample_svc.state_durations_for_dataset(db, dataset_id, only_user)


@router.get("/time-logs", response_model=list[TimeLogRow])
async def get_time_logs_bulk(
    dataset_id: uuid.UUID = Query(...),
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Per-(sample, user) active time for all samples in a dataset.

    Lets statistics attribute time to the user who actually logged it, instead of
    crediting every annotator the whole-sample aggregate (Sample.time_spent_seconds).
    """
    ds = await authorize_dataset(db, dataset_id, current_user)
    # Managers get every row. Anyone else gets their own: the full table is
    # each colleague's time on each sample, and it would also reveal every
    # sample in the dataset to people whose sample list is deliberately
    # filtered.
    only_user = None if await access.manages_dataset(db, ds, current_user) else current_user.id
    return await sample_svc.time_logs_for_dataset(db, dataset_id, only_user=only_user)


#: The maximum number of samples sent to the statistics page. The response
#: includes every sample of the organization with its time logs, and beyond
#: this many it would be tens of megabytes built in one request.
STATISTICS_MAX_SAMPLES = 20_000


@router.get("/statistics", response_model=OrganizationStatisticsResponse)
async def get_organization_statistics(
    organization_id: uuid.UUID = Query(...),
    workspace_id: uuid.UUID | None = Query(None),
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Return what the statistics page needs for every dataset of an
    organization, in one request.

    That is the datasets, their samples (as GET /samples), status durations
    (as /status-durations) and time logs (as /time-logs). Requesting them
    dataset by dataset would put an organization with forty datasets over the
    per-user request limit on every page load.

    The same rules apply as in those routes, dataset by dataset: any member
    may ask; managers get every sample and everyone's time, anyone else gets
    the samples they annotate or review and their own time; on samples where
    the caller annotates blind, the figures are the caller's own.

    With ``workspace_id``, only that workspace's datasets are counted. A
    workspace of another organization gives no datasets."""
    await authorize_organization(db, organization_id, current_user)
    query = (
        select(Dataset)
        .join(Workspace, Dataset.workspace_id == Workspace.id)
        .where(Workspace.organization_id == organization_id)
    )
    if workspace_id is not None:
        query = query.where(Workspace.id == workspace_id)
    datasets = list((await db.execute(query.order_by(Dataset.created_at.desc()))).scalars().all())
    ids = [d.id for d in datasets]
    # Managing is decided by the organization (access.manages_dataset): the
    # same answer for every dataset in it.
    manages = await access.manages_organization(db, organization_id, current_user)
    only_user = None if manages else current_user.id
    samples = await sample_svc.list_samples_of_datasets(
        db, ids, assigned_to=only_user, limit=STATISTICS_MAX_SAMPLES + 1
    )
    if len(samples) > STATISTICS_MAX_SAMPLES:
        raise HTTPException(
            status_code=422,
            detail=(
                f"This {'workspace' if workspace_id else 'organization'} has more than "
                f"{STATISTICS_MAX_SAMPLES:,} samples, more than "
                "the statistics page can show. Download the statistics export instead."
            ),
        )
    await apply_blind_view(db, samples, current_user.id)
    durations = await sample_svc.state_durations_for_datasets(db, ids, only_user)
    time_logs = await sample_svc.time_logs_for_datasets(db, ids, only_user=only_user)
    work = await sample_svc.work_for_datasets(db, ids, only_user=only_user)
    # On a sample the caller annotates blind, the other annotators' time, work
    # and position are left out, as apply_blind_view does for its figures.
    blind = {str(s.id) for s in samples if is_blind_on(s, current_user.id)}
    me = str(current_user.id)

    def visible(rows: list[dict]) -> list[dict]:
        return [r for r in rows if r["sample_id"] not in blind or r["user_id"] == me]

    shown = {str(s.id) for s in samples}
    since = await sample_svc.status_since_for_datasets(db, ids)
    return {
        "datasets": datasets,
        "samples": samples,
        "status_durations": {str(k): v for k, v in durations.items()},
        "time_logs": visible(time_logs),
        "status_since": {sid: at for sid, at in since.items() if sid in shown},
        "work": visible(work),
    }


@router.get("/{sample_id}", response_model=SampleResponse)
async def get_sample(
    sample_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    # Opening a sample requires being assigned to it (or a manager).
    sample = await authorize_sample(
        db, sample_id, current_user, require_assigned=True, with_counts=True
    )
    await apply_blind_view(db, [sample], current_user.id)
    return sample


@router.patch("/{sample_id}", response_model=SampleResponse)
async def update_sample(
    sample_id: uuid.UUID,
    body: SampleUpdateRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    # Manager-only. This endpoint renames a sample AND moves its frame range,
    # and the range defines the work: shrinking it leaves every annotation
    # outside the new bounds stranded. Plain org membership is not enough: an
    # annotator, assigned to this sample or not, must not redefine someone
    # else's task.
    sample = await authorize_sample(
        db, sample_id, current_user, require_manage=True, with_counts=True
    )
    updated = await sample_svc.update_sample(db, sample, **body.model_dump(exclude_unset=True))
    # A manager can annotate the sample too, and then sees only their own figures and the
    # issues they may read, as on every other answer with the sample.
    await apply_blind_view(db, [updated], current_user.id)
    return updated


@router.put("/{sample_id}/assignments", response_model=SampleResponse)
async def set_assignments(
    sample_id: uuid.UUID,
    body: SampleAssignmentsRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Set a sample's annotators, its reviewers, or both (multi-rater).

    A role left out of the body keeps its current people. With ``based_on``
    (the assignments the page showed), assignments that have changed since
    cause a 409 instead of being overwritten.
    """
    sample = await authorize_sample(db, sample_id, current_user, require_manage=True)
    org_id = await access.resolve_org_id(db, sample)
    if org_id is None:
        raise HTTPException(status_code=409, detail="Cannot resolve organization for this sample")
    based_on = (
        (set(body.based_on.annotator_ids), set(body.based_on.reviewer_ids))
        if body.based_on is not None
        else None
    )
    try:
        return await sample_svc.set_sample_assignments(
            db,
            sample,
            body.annotator_ids,
            body.reviewer_ids,
            org_id=org_id,
            changed_by=current_user.id,
            based_on=based_on,
        )
    except sample_svc.SampleUpdateRefused:
        # Answered with its status and code by the refusal handler (main.py);
        # it is also a ValueError, which the next clause would answer with 400.
        raise
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.put("/{sample_id}/status", response_model=SampleResponse)
async def update_status(
    sample_id: uuid.UUID,
    body: SampleStatusRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    # Only the people working on the sample (and managers): asking for the
    # status it already has returns the sample, which would otherwise show it
    # to any member of the organization.
    sample = await authorize_sample(
        db, sample_id, current_user, require_assigned=True, with_counts=True
    )
    roles = await access.get_sample_roles(db, sample, current_user.id)
    allowed = access.allowed_status_transitions(roles, is_superuser=current_user.is_superuser)
    # The service checks the role's allowed transitions itself, under the
    # sample's lock and after its own checks. Asking for the status a sample
    # already has is a success (for example a colleague clicked Start Working
    # first), and a move the state machine never allows is a 400. Checking the
    # role here first would turn both into a 403.
    try:
        updated = await sample_svc.update_sample_status(
            db, sample, body.status, user_id=current_user.id, permitted=allowed
        )
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc
    except final_set_service.FinalSetOpen as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    # Work out the "sent back for changes" flag after the status change, so
    # the response shows a send-back made by this very request.
    await attach_sent_back(db, [updated])
    await apply_blind_view(db, [updated], current_user.id)
    return updated


@router.delete("/{sample_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_sample(
    sample_id: uuid.UUID,
    body: Annotated[DeleteSampleRequest | None, Body()] = None,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    sample = await authorize_sample(db, sample_id, current_user, require_manage=True)
    await confirm_deletion(current_user, body.password if body else None)
    # Take the sample's lock first, as every annotation write does, so the
    # delete waits for any save in progress. Taking the locks in a different
    # order would let a save and a delete deadlock.
    await acquire_sample_lock(db, sample.id)
    dataset_id = sample.dataset_id
    await sample_svc.delete_sample(db, sample)
    await db.commit()
    audit("delete_sample", sample=sample_id, dataset=dataset_id)


@router.put("/{sample_id}/time", response_model=SampleTimeResponse)
async def update_time_spent(
    sample_id: uuid.UUID,
    body: SampleTimeRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Accumulate the caller's active time on this sample (per-user, role-agnostic)."""
    sample = await authorize_sample(db, sample_id, current_user, require_assigned=True)
    my_total = await sample_time.record_user_time(
        db, sample, current_user.id, body.time_spent_seconds, body.last_frame
    )
    # An annotator working blind must not learn the total across everyone,
    # so both fields give their own figure.
    total = my_total if is_blind_on(sample, current_user.id) else sample.time_spent_seconds
    return {"my_seconds": my_total, "total_seconds": total}


@router.get("/{sample_id}/my-time", response_model=MyTimeResponse)
async def get_my_time(
    sample_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Return the caller's accumulated time and last position on this sample."""
    await authorize_sample(db, sample_id, current_user, require_assigned=True)
    return await sample_time.get_user_time(db, sample_id, current_user.id)


@router.get("/{sample_id}/time-logs", response_model=list[SampleTimeLogRow])
async def get_time_logs(
    sample_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Per-user time breakdown for a sample.

    Reviewers and managers see every row. Anyone else assigned to the sample
    sees only their own: the full list names each co-annotator, how long they
    have spent and the frame they are on, which is what blind annotation
    hides from the other annotators.
    """
    await authorize_sample(db, sample_id, current_user, require_assigned=True)
    logs = await sample_time.list_time_logs(db, sample_id)
    if await access.sees_all_layers(db, sample_id, current_user):
        return logs
    return [row for row in logs if row["user_id"] == str(current_user.id)]
