import asyncio
import uuid
from typing import Annotated

from fastapi import APIRouter, BackgroundTasks, Body, Depends, HTTPException, Query, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from src import error_codes
from src.audit import audit
from src.db.session import get_db
from src.dependencies import (
    authorize_organization,
    authorize_workspace,
    confirm_deletion,
    get_current_user,
    release_transaction,
)
from src.models.dataset import Dataset, MediaKind, VideoStatus
from src.models.label import Label
from src.models.organization import MemberRole
from src.models.user import User
from src.schemas.workspace import (
    ClipsSource,
    CreatedClipsSample,
    DeleteWorkspaceRequest,
    EventClipsCreated,
    EventClipsCreateRequest,
    EventClipsResponse,
    EventSampleClips,
    EventTagger,
    EventVideoClips,
    JoinedClipsCreated,
    WorkspaceCreateRequest,
    WorkspaceResponse,
    WorkspaceUpdateRequest,
)
from src.services import (
    annotation_copy,
    clip_join,
    clip_rules,
    disk_space,
    media_words,
    owed_purges,
    sam2_gateway,
    sample_service,
    stored_upload,
    training_export_service,
    workspace_clips,
)
from src.services import dataset_service as ds_svc
from src.services import organization_service as org_svc
from src.services import workspace_service as ws_svc
from src.services.errors import Refusal

router = APIRouter(prefix="/workspaces", tags=["workspaces"])


@router.get("", response_model=list[WorkspaceResponse])
async def list_workspaces(
    organization_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    # A superuser can read every organization's workspaces, as they can read
    # each workspace (authorize_workspace); the organization's page lists them
    # from here.
    if not current_user.is_superuser:
        role = await org_svc.get_member_role(db, organization_id, current_user.id)
        if role is None:
            raise Refusal(403, "Not a member of this organization", error_codes.NOT_MEMBER)
    return await ws_svc.list_workspaces(db, organization_id)


@router.post("", response_model=WorkspaceResponse, status_code=status.HTTP_201_CREATED)
async def create_workspace(
    organization_id: uuid.UUID,
    body: WorkspaceCreateRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    await authorize_organization(db, organization_id, current_user, require_manage=True)
    # The AI service may take ten seconds to answer, so the database
    # connection is released first. On a computer with no GPU, SAM2's Large
    # model takes four times as long as Small for much the same outlines, so a
    # new workspace starts on Small there, and on Large where there is a GPU or
    # where the AI service does not report its device.
    await release_transaction(db)
    device = (await sam2_gateway.get_status()).get("device")
    try:
        ws = await ws_svc.create_workspace(
            db,
            organization_id,
            body.name,
            body.slug,
            body.description,
            body.color,
            body.kind,
            default_base_model="small" if device == "cpu" else "large",
        )
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    return ws


@router.get("/{workspace_id}", response_model=WorkspaceResponse)
async def get_workspace(
    workspace_id: uuid.UUID,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    return await authorize_workspace(db, workspace_id, current_user)


@router.patch("/{workspace_id}", response_model=WorkspaceResponse)
async def update_workspace(
    workspace_id: uuid.UUID,
    body: WorkspaceUpdateRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    ws = await authorize_workspace(db, workspace_id, current_user, require_manage=True)
    try:
        return await ws_svc.update_workspace(db, ws, **body.model_dump(exclude_unset=True))
    except ws_svc.KindLocked as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc


def _counted(video: workspace_clips.VideoClips) -> EventVideoClips:
    return EventVideoClips(
        dataset_id=video.dataset_id,
        dataset_name=video.dataset_name,
        clips=len(video.clips),
        frames=video.frames,
        too_many=video.too_many,
    )


def _need_person(source: str, person_id: uuid.UUID | None) -> None:
    if source == "person" and person_id is None:
        raise HTTPException(status_code=400, detail="Choose whose tags to use.")


@router.get("/{workspace_id}/event-clips", response_model=list[EventClipsResponse])
async def list_event_clips(
    workspace_id: uuid.UUID,
    source: Annotated[ClipsSource, Query()] = "auto",
    person_id: uuid.UUID | None = None,
    sample_id: uuid.UUID | None = None,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Each event tagged in the workspace, with its clips in each sample from
    the layer ``source`` picks (as for a fine-tune), and who tagged it: what
    Create clips on the workspace page can make. With ``person`` and nobody
    chosen yet, no sample is listed. With ``sample_id``, only that sample and
    the events tagged in it: what Create clips in the editor can make.

    Managers only, from the workspace page, where they can use any layer
    (training_service's blind rule does not apply there)."""
    await authorize_workspace(db, workspace_id, current_user, require_manage=True)
    return [
        EventClipsResponse(
            label_id=event.label_id,
            name=event.name,
            samples=[
                EventSampleClips(
                    sample_id=s.sample_id,
                    sample_name=s.sample_name,
                    dataset_id=s.dataset_id,
                    dataset_name=s.dataset_name,
                    clips=s.clips,
                    frames=s.frames,
                    layer=s.layer,
                    layers=s.layers,
                    rule=s.rule,
                    note=s.note,
                    rate=s.rate,
                    sampled=s.sampled,
                    no_clips=s.no_clips,
                )
                for s in event.samples
            ],
            people=[EventTagger(id=p.id, name=p.name, tags=p.tags) for p in event.people],
        )
        for event in await workspace_clips.event_clips(
            db,
            workspace_id,
            current_user,
            source,
            person_id,
            [sample_id] if sample_id is not None else None,
        )
    ]


@router.post(
    "/{workspace_id}/event-clips",
    response_model=EventClipsCreated,
    status_code=status.HTTP_201_CREATED,
)
async def create_event_clips(
    workspace_id: uuid.UUID,
    body: EventClipsCreateRequest,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Makes one sample of an event's clips in each video where the chosen
    samples and layer have some."""
    ws = await authorize_workspace(db, workspace_id, current_user, require_manage=True)
    _need_person(body.source, body.person_id)
    try:
        made, left_out = await workspace_clips.create_event_clips(
            db,
            workspace_id,
            current_user,
            body.label_id,
            body.name,
            body.source,
            body.person_id,
            body.sample_ids,
            media_words.words(ws.kind),
        )
    except sample_service.SampleUpdateRefused:
        raise
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return EventClipsCreated(
        samples=[
            CreatedClipsSample(**_counted(video).model_dump(), sample_id=sample.id)
            for video, sample in made
        ],
        left_out=[_counted(v) for v in left_out],
    )


@router.post(
    "/{workspace_id}/event-clips/dataset",
    response_model=JoinedClipsCreated,
    status_code=status.HTTP_201_CREATED,
)
async def join_event_clips(
    workspace_id: uuid.UUID,
    body: EventClipsCreateRequest,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """Makes a new dataset whose video is an event's clips in the chosen
    samples and layer, joined in video name order (clip_join)."""
    ws = await authorize_workspace(db, workspace_id, current_user, require_manage=True)
    if ws.kind == MediaKind.ct:
        raise HTTPException(
            status_code=400, detail="The slices of several scans cannot be joined into one scan."
        )
    _need_person(body.source, body.person_id)
    try:
        videos = await workspace_clips.chosen_videos(
            db,
            workspace_id,
            current_user,
            body.label_id,
            body.source,
            body.person_id,
            body.sample_ids,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    if not videos:
        raise HTTPException(status_code=400, detail="No clips of this label in the chosen samples.")
    chosen = await workspace_clips.samples_of(db, videos)
    event_name = (
        await db.execute(select(Label.name).where(Label.id == body.label_id))
    ).scalar_one()
    count = sum(len(v.clips) for v in videos)
    if count > clip_join.MAX_JOINED_CLIPS:
        raise HTTPException(
            status_code=400,
            detail=f"{count:,} clips: a video made of clips takes at most "
            f"{clip_join.MAX_JOINED_CLIPS:,}.",
        )
    rows = {
        d.id: d
        for d in (
            await db.execute(select(Dataset).where(Dataset.id.in_([v.dataset_id for v in videos])))
        ).scalars()
    }
    for v in videos:
        d = rows.get(v.dataset_id)
        if (
            d is None
            or d.video_status != VideoStatus.ready
            or not d.fps
            or not d.width
            or not d.height
        ):
            raise HTTPException(status_code=409, detail=f"{v.dataset_name} is not ready.")
        if not await asyncio.to_thread(stored_upload.has_upload, str(v.dataset_id)):
            raise HTTPException(
                status_code=409,
                detail=f"The file of {v.dataset_name} is not on the server any more.",
            )
    # Samples at the same frame rate. When the videos' files are at one rate,
    # each frame of the video made is one frame of a video; else it is made at
    # the samples' rate, from the frames they have (clip_rules.join_choice).
    of_video = {v.dataset_id: [chosen[i] for i in v.sample_ids if i in chosen] for v in videos}
    try:
        choice = clip_rules.join_choice(
            [
                clip_rules.JoinedVideo(
                    v.dataset_name, rows[v.dataset_id].fps or 0, of_video[v.dataset_id]
                )
                for v in videos
            ]
        )
        for v, step in zip(videos, choice.steps, strict=True):
            if step > 1 and not all(
                clip_rules.at_step(of_video[v.dataset_id], a, b, step) for a, b in v.clips
            ):
                raise ValueError(
                    f"The frames of the samples of {v.dataset_name} are not at regular steps."
                )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    rate = choice.rate
    sources = []
    for v, step in zip(videos, choice.steps, strict=True):
        d = rows[v.dataset_id]
        sources.append(
            clip_join.Source(
                str(d.id), d.name, d.fps or 0, d.width or 0, d.height or 0, tuple(v.clips), step
            )
        )
    # No room for even a small file on the disks of the uploads and streams.
    if await asyncio.to_thread(disk_space.upload_room) == 0:
        raise HTTPException(
            status_code=507, detail="The server does not have enough free disk space."
        )
    joined = clip_join.plan(sources)
    run = uuid.uuid4()
    ds = await ds_svc.create_dataset(db, workspace_id, body.name)
    made_from = joined.record(event_name)
    # Each clip also names the samples of its video it comes from.
    clips_of = {str(v.dataset_id): v for v in videos}
    for part in made_from["parts"]:
        part["samples"] = [
            {"id": str(i), "name": chosen[i].name}
            for i in clips_of[part["dataset_id"]].samples_in(part["first"], part["last"])
            if i in chosen
        ]
    ds.made_from = made_from
    # The clips keep the sound of their videos (clip_join.joined_sound).
    ds.keep_sound = True
    ds.video_filename = clip_join.new_file_name(body.name)
    # The highest quality any of the videos streams at: the video made has the
    # size of the largest.
    ds.stream_quality = max(
        (d.stream_quality for d in rows.values()), key=lambda q: int(q.rstrip("p") or 0)
    )
    ds.video_status = VideoStatus.uploading
    ds.processing_run = run
    dataset_id = ds.id
    # Its first sample, with the annotations of the clips' samples inside
    # them, each where its clip is in the video made: the full video, or, from
    # samples of sampled frames in a video that keeps every frame of the
    # clips, the frames they had (clip_rules).
    copied_from = {str(v.dataset_id): v.sample_ids for v in videos}
    if rate == clip_rules.EVERY_FRAME:
        whole = await sample_service.create_sample(db, dataset_id, "Full video")
    else:
        whole = await clip_rules.sampled_joined_sample(
            db,
            dataset_id,
            rate,
            joined.parts,
            {d: [chosen[i] for i in ids] for d, ids in copied_from.items()},
        )
    places = {
        s.dataset_id: annotation_copy.placement(s.width, s.height, joined.width, joined.height)
        for s in sources
    }
    await annotation_copy.copy_annotations(
        db,
        whole,
        [
            annotation_copy.Piece(
                copied_from[p["dataset_id"]],
                p["first"],
                p["last"],
                p["at"],
                places[p["dataset_id"]],
                int(p.get("step") or 1),
            )
            for p in joined.parts
        ],
    )
    await db.commit()
    await clip_join.start(db, str(dataset_id), str(run), background_tasks)
    return JoinedClipsCreated(
        dataset_id=dataset_id,
        name=body.name,
        videos=len(sources),
        clips=count,
        frames=joined.frames,
        fps=float(joined.rate),
    )


@router.delete("/{workspace_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_workspace(
    workspace_id: uuid.UUID,
    body: Annotated[DeleteWorkspaceRequest | None, Body()] = None,
    current_user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    ws = await authorize_workspace(db, workspace_id, current_user, require_manage=True)
    # Stricter than the usual manager check. Deleting a workspace destroys every
    # dataset, sample and annotation in it, which is a different kind of act
    # from running the work inside it: a manager runs the work every day but is
    # not necessarily the person who decides to end the project.
    if not current_user.is_superuser:
        role = await org_svc.get_member_role(db, ws.organization_id, current_user.id)
        if role not in (MemberRole.owner, MemberRole.admin):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Only the organization's owner or an admin can delete a workspace",
            )
    # Superusers too: the password protects against a borrowed session
    # deleting a whole project.
    await confirm_deletion(current_user, body.password if body else None)
    # Capture the dataset ids before the delete cascades them away, so we can
    # purge their video files once the DB delete is committed.
    dataset_ids = await ds_svc.dataset_ids_for_workspace(db, ws.id)
    export_ids = await training_export_service.export_ids_for_workspace(db, ws.id)
    await ws_svc.delete_workspace(db, ws)
    await owed_purges.record(db, [workspace_id])
    await db.commit()
    audit("delete_workspace", workspace=workspace_id, organization=ws.organization_id)
    await asyncio.to_thread(ds_svc.purge_files_for_datasets, dataset_ids)
    await training_export_service.remove_files(export_ids)
    # Remove the workspace's fine-tuned models from the SAM2 store, so their
    # .torch checkpoints are not left on the model volume; tried again later
    # if the AI service does not answer. Last, as in the organization's
    # delete: it waits on the AI service.
    await owed_purges.purge([workspace_id])
