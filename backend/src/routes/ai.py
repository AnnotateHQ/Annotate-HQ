"""AI routes: a thin async proxy to the SAM2 service.

All SAM2 HTTP forwarding and Redis session-ownership logic lives in
``services/sam2_gateway``; these handlers only shape requests and enforce auth.
"""

import base64
import binascii
import json
import time
import uuid
from typing import Annotated, Any, Literal, get_args

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request, Response
from fastapi.responses import JSONResponse
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from src import error_codes
from src.audit import audit
from src.db.session import get_db
from src.dependencies import (
    authorize_workspace,
    confirm_model_deletion,
    get_current_superuser,
    get_current_user,
    release_transaction,
    upload_length,
)
from src.models.dataset import Dataset
from src.models.detection import DetectionRun
from src.models.label import Label, LabelType
from src.models.sample import Sample
from src.models.tracking import ACTIVE, TrackingRun
from src.models.user import User
from src.models.workspace import Workspace
from src.schemas.ai import (
    MAX_CLIP_FRAMES,
    BaseModelName,
    FineTuneActivateRequest,
    FineTuneStartRequest,
    ModelChoiceRequest,
    ModelDeleteRequest,
    ModelDescriptionRequest,
    SegmentBoxRequest,
    SegmentCombinedRequest,
    SegmentPointRequest,
    SessionReleaseRequest,
    VideoCloseRequest,
    VideoInitRequest,
    VideoPromptRequest,
    VideoPropagateRequest,
)
from src.schemas.common import JobId, ModelId, clean_text, one_line
from src.services import access, ai_use, sam2_gateway, training_service
from src.services.errors import Refusal

router = APIRouter(prefix="/ai", tags=["ai"])


# ---------------------------------------------------------------------------
# Status / stats / load
# ---------------------------------------------------------------------------


@router.get("/status")
async def ai_status(_user: User = Depends(get_current_user)):
    return await sam2_gateway.get_status()


async def _gpu_use(db: AsyncSession, training: bool) -> dict[str, int]:
    """What the AI service is doing for the whole platform, as counts only:
    tracking and detection runs under way or waiting their turn, trainings,
    and the people who used AI from the editor in the last 20 seconds."""
    tracking = await db.scalar(
        select(func.count()).select_from(TrackingRun).where(TrackingRun.status.in_(ACTIVE))
    )
    detection = await db.scalar(
        select(func.count()).select_from(DetectionRun).where(DetectionRun.status.in_(ACTIVE))
    )
    await release_transaction(db)
    return {
        "tracking": tracking or 0,
        "detection": detection or 0,
        "training": 1 if training else 0,
        "people": await ai_use.people_using_ai(),
    }


@router.get("/stats")
async def ai_stats(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db, scope="function"),
):
    """SAM2 runtime stats.

    Superusers get the raw service payload. Everyone else gets the operational
    subset the editor shows (device, memory headroom, session counts,
    propagation progress, whether a model is training). Service internals such
    as GPU identity, CPU topology and cache pool sizing are shown to superusers
    only. Everyone gets gpu_use: how many runs and people use the AI service,
    with no names.
    """
    resp = await sam2_gateway.forward_get("/stats", timeout=sam2_gateway.STATS_TIMEOUT)
    if resp.status_code != 200:
        return resp
    try:
        data = json.loads(bytes(resp.body))
    except (json.JSONDecodeError, ValueError):
        data = None
    if not isinstance(data, dict):
        raise HTTPException(status_code=502, detail="The AI service sent unreadable statistics.")
    gpu_use = await _gpu_use(db, data.get("training") is True)
    if user.is_superuser:
        return {**data, "gpu_use": gpu_use}
    pool = data.get("predictor_pool") or {}
    vram = data.get("vram") or {}
    # `ram` is filtered to the same fields as `vram`. Besides usage figures,
    # the service reports its minimum free memory setting there
    # (min_free_guard_mb), a tuning value that only superusers see.
    ram = data.get("ram") or {}
    return {
        "device": data.get("device"),
        "ram": {
            k: ram[k]
            for k in ("used_gb", "total_gb", "free_gb", "percent", "headroom_ok", "error")
            if k in ram
        },
        "vram": {
            k: vram[k]
            for k in ("used_gb", "total_gb", "free_gb", "percent", "headroom_ok", "error")
            if k in vram
        },
        "predictor_pool": {
            k: pool[k]
            for k in (
                "active_sessions",
                "active_video_sessions",
                "session_ttl_seconds",
                "idle_seconds",
            )
            if k in pool
        },
        "propagation": data.get("propagation"),
        # A bare yes or no, so that people outside the training learn nothing
        # else about it (whose it is, which workspace).
        "training": data.get("training") is True,
        "gpu_use": gpu_use,
    }


@router.post("/load")
async def ai_load(_admin: User = Depends(get_current_superuser)):
    """Load the SAM2 model (superuser only, as it uses a lot of resources)."""
    return await sam2_gateway.forward_post("/load", {}, timeout=sam2_gateway.LOAD_TIMEOUT)


@router.post("/warmup")
async def ai_warmup(base_model: str = "large", _user: User = Depends(get_current_user)):
    """Wake the AI service and load the model when a user enters AI mode.

    On a scale-to-zero GPU deployment this request is what triggers the instance
    to spin up; it returns once the model is loaded so the first real segmentation
    isn't slowed by a cold start. Any authenticated user may call it (unlike the
    admin-only /load), since it only warms the shared model. ``base_model`` is the
    base model the workspace uses (large by default, small or SurgiSAM2 if
    chosen), so that is the one loaded.
    """
    warm = base_model if base_model in get_args(BaseModelName) else "large"
    return await sam2_gateway.forward_post(
        "/load", {"base_model": warm}, timeout=sam2_gateway.LOAD_TIMEOUT
    )


# ---------------------------------------------------------------------------
# Image segmentation
# ---------------------------------------------------------------------------


# The leading bytes (file signatures) of the two image formats the AI service
# opens (image_utils._open). The editor sends JPEG frames.
_IMAGE_SIGNATURES = (
    b"\xff\xd8\xff",  # JPEG
    b"\x89PNG\r\n\x1a\n",  # PNG
)
_NOT_BASE64 = (
    "The image is not valid base64. Send the frame as a base64-encoded JPEG or PNG picture."
)
_NOT_A_PICTURE = (
    "The image is not a picture the AI service can read. Send a JPEG or PNG frame, base64-encoded."
)


def _check_image(image_base64: str) -> None:
    """Refuse, with a 422, an image that is not base64 or not a picture.

    Without this check the AI service fails on such input with a 500 from its
    decoder, which looks like a broken service, and the request takes up a
    model slot first. The data is read the way the service reads it: the part
    after the comma of a data URL if there is one, with whitespace ignored."""
    data = image_base64.split(",")[1] if "," in image_base64 else image_base64
    if any(c in data for c in " \t\r\n"):
        data = "".join(data.split())
    try:
        raw = base64.b64decode(data, validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(status_code=422, detail=_NOT_BASE64) from None
    if not raw.startswith(_IMAGE_SIGNATURES):
        raise HTTPException(status_code=422, detail=_NOT_A_PICTURE)


async def _claim_session(session_id: str | None, user: User) -> str:
    """Return the image session a segment request runs in.

    A new session id is made here when the client sends none, so the session
    counts towards the user's session limit whatever the service answers (see
    _segment). A session that belongs to someone else is refused."""
    sid = session_id or str(uuid.uuid4())
    await sam2_gateway.assert_session_owner(sid, user)
    return sid


async def _segment(path: str, payload: dict[str, Any], sid: str, user: User) -> Response:
    """Send a segment request in session ``sid``.

    The session is counted as the user's whatever the answer, and any new
    session the service opens is bound to the user."""
    payload["session_id"] = sid
    await ai_use.note_use(user.id)
    try:
        resp = await sam2_gateway.forward_post(path, payload)
    finally:
        await sam2_gateway.track_user_session(sid, str(user.id))
    new_sid = sam2_gateway.maybe_extract_session_id(resp.body)
    if new_sid:
        await sam2_gateway.bind_session(new_sid, str(user.id))
    return resp


async def _assert_model_usable(
    db: AsyncSession, user: User, model_id: str, workspace_id: uuid.UUID | None
) -> None:
    """Refuse a fine-tuned model the caller's workspace does not own.

    A fine-tuned model is trained on one workspace's annotated frames, and its
    output reveals them to anyone who can prompt it. So the caller names the
    workspace, must be a member of it, and the model must belong to it. A
    model of another workspace gets a 404, the same as one that does not
    exist.
    """
    if workspace_id is None:
        raise HTTPException(
            status_code=400, detail="workspace_id is required with finetune_model_id"
        )
    await authorize_workspace(db, workspace_id, user)
    await release_transaction(db)
    if await sam2_gateway.model_workspace(model_id) != str(workspace_id):
        raise Refusal(404, "Fine-tuned model not found", error_codes.MODEL_NOT_FOUND)


@router.post("/segment/point")
async def segment_point(
    req: SegmentPointRequest,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    _check_image(req.image_base64)
    sid = await _claim_session(req.session_id, user)
    if req.finetune_model_id:
        await _assert_model_usable(db, user, req.finetune_model_id, req.workspace_id)
    payload: dict[str, Any] = {
        "image": req.image_base64,
        "points": [[p.x, p.y] for p in req.points],
        "labels": [p.label for p in req.points],
        "return_polygon": req.return_polygon,
    }
    if req.finetune_model_id:
        payload["finetune_model_id"] = req.finetune_model_id
    if req.base_model:
        payload["base_model"] = req.base_model
    resp = await _segment("/segment/point", payload, sid, user)
    if resp.status_code == 404 and req.finetune_model_id:
        sam2_gateway.forget_model(req.finetune_model_id)
    return resp


@router.post("/segment/box")
async def segment_box(req: SegmentBoxRequest, user: User = Depends(get_current_user)):
    _check_image(req.image_base64)
    sid = await _claim_session(req.session_id, user)
    payload: dict[str, Any] = {
        "image": req.image_base64,
        "box": req.box,
        "return_polygon": req.return_polygon,
    }
    if req.base_model:
        payload["base_model"] = req.base_model
    return await _segment("/segment/box", payload, sid, user)


@router.post("/segment/combined")
async def segment_combined(req: SegmentCombinedRequest, user: User = Depends(get_current_user)):
    _check_image(req.image_base64)
    # A request with no point and no box is refused: given no prompt at all,
    # the model still returns a mask of whatever it guesses.
    if not req.points and not req.box:
        raise HTTPException(
            status_code=422, detail="Give at least one point or a box to segment around."
        )
    sid = await _claim_session(req.session_id, user)
    payload: dict[str, Any] = {"image": req.image_base64, "return_polygon": req.return_polygon}
    if req.points:
        payload["points"] = [[p.x, p.y] for p in req.points]
        payload["labels"] = [p.label for p in req.points]
    if req.box:
        payload["box"] = req.box
    if req.base_model:
        payload["base_model"] = req.base_model
    return await _segment("/segment/combined", payload, sid, user)


@router.post("/session/release")
async def release_session(req: SessionReleaseRequest, user: User = Depends(get_current_user)):
    await sam2_gateway.assert_session_owner(req.session_id, user)
    await sam2_gateway.forget_user_session(req.session_id, str(user.id))
    return await sam2_gateway.forward_post("/session/release", {"session_id": req.session_id})


# ---------------------------------------------------------------------------
# Video propagation
# ---------------------------------------------------------------------------


@router.get("/video/status")
async def video_status(_admin: User = Depends(get_current_superuser)):
    return await sam2_gateway.forward_get("/video/status")


def apply_frame_budget(limit: dict[str, Any]) -> dict[str, Any]:
    """Cap a SAM2 /video/limit payload to what /video/init here accepts.

    The service answers from its free memory and its own ceiling (1000 frames
    by default), but ``VideoInitRequest`` refuses more than ``MAX_CLIP_FRAMES``
    with a 422 before anything reaches the GPU. The propagation panel is given
    the smaller of the two, so it never offers a range that the next request
    would reject. A pure function so it can be unit-tested; anything that is
    not a limit payload is returned unchanged.
    """
    max_frames = limit.get("max_frames")
    if isinstance(max_frames, int) and max_frames > MAX_CLIP_FRAMES:
        limit["max_frames"] = MAX_CLIP_FRAMES
        limit["limiting"] = "config"
    ceiling = limit.get("ceiling")
    if isinstance(ceiling, int) and ceiling > MAX_CLIP_FRAMES:
        limit["ceiling"] = MAX_CLIP_FRAMES
    return limit


@router.get("/video/limit")
async def video_limit(width: int, height: int, _user: User = Depends(get_current_user)):
    """How many frames of the given size a propagation could span right now.

    Lets the editor warn about an over-long range before the frames are
    captured and uploaded, instead of failing afterwards. The service's answer
    is capped to this route's own per-request budget (see apply_frame_budget).
    """
    if not (0 < width <= 8192 and 0 < height <= 8192):
        raise HTTPException(status_code=400, detail="width and height must be in 1..8192")
    resp = await sam2_gateway.forward_get(f"/video/limit?width={width}&height={height}")
    if resp.status_code != 200:
        return resp
    try:
        limit = json.loads(bytes(resp.body))
    except (json.JSONDecodeError, ValueError):
        return resp
    if not isinstance(limit, dict):
        return resp
    return JSONResponse(apply_frame_budget(limit))


@router.post("/video/init")
async def video_init(
    req: VideoInitRequest,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    if req.finetune_model_id:
        await _assert_model_usable(db, user, req.finetune_model_id, req.workspace_id)
    payload: dict = {"frames": req.frames}
    if req.frame_indices is not None:
        payload["frame_indices"] = req.frame_indices
    if req.finetune_model_id:
        payload["finetune_model_id"] = req.finetune_model_id
    if req.base_model:
        payload["base_model"] = req.base_model
    resp = await sam2_gateway.forward_post(
        "/video/init", payload, timeout=sam2_gateway.LONG_TIMEOUT
    )
    if resp.status_code == 404 and req.finetune_model_id:
        sam2_gateway.forget_model(req.finetune_model_id)
    new_sid = sam2_gateway.maybe_extract_session_id(resp.body)
    if new_sid:
        await sam2_gateway.bind_session(new_sid, str(user.id))
        await sam2_gateway.track_video_session(new_sid, str(user.id))
    await ai_use.note_use(user.id)
    return resp


@router.post("/video/prompt")
async def video_prompt(req: VideoPromptRequest, user: User = Depends(get_current_user)):
    await sam2_gateway.assert_session_owner(req.session_id, user)
    payload: dict = {"session_id": req.session_id, "frame_idx": req.frame_idx}
    if req.object_id is not None:
        payload["object_id"] = req.object_id
    if req.points:
        payload["points"] = [[p.x, p.y] for p in req.points]
        payload["labels"] = [p.label for p in req.points]
    if req.box:
        payload["box"] = req.box
    if req.mask:
        payload["mask"] = req.mask
    await ai_use.note_use(user.id)
    return await sam2_gateway.forward_post("/video/add_prompt", payload)


@router.post("/video/propagate")
async def video_propagate(req: VideoPropagateRequest, user: User = Depends(get_current_user)):
    await sam2_gateway.assert_session_owner(req.session_id, user)
    payload: dict = {
        "session_id": req.session_id,
        "return_polygons": req.return_polygons,
        "direction": req.direction,
    }
    if req.object_ids is not None:
        payload["object_ids"] = req.object_ids
    if req.pick_up:
        payload["pick_up"] = [shape.model_dump(exclude_none=True) for shape in req.pick_up]
    # Returns a job_id immediately (the work runs in the background on SAM2) and
    # the client polls /video/propagate/status, so no connection stays open long
    # enough to time out.
    await ai_use.note_use(user.id)
    return await sam2_gateway.forward_post("/video/propagate", payload)


@router.get("/video/propagate/status/{job_id}")
async def video_propagate_status(job_id: JobId, user: User = Depends(get_current_user)):
    resp = await sam2_gateway.forward_get(f"/video/propagate/status/{job_id}")
    # A propagation job belongs to the session that started it, and its status
    # payload contains the session's mask results. Verify the caller owns that
    # session before handing the payload back (job ids alone must not grant
    # access to another user's results).
    session_id = sam2_gateway.maybe_extract_session_id(resp.body)
    if session_id:
        await sam2_gateway.assert_session_owner(session_id, user)
        # The editor asks while its Propagate runs: the person is using AI.
        await ai_use.note_use(user.id)
    return resp


@router.post("/video/propagate/cancel/{job_id}")
async def video_propagate_cancel(job_id: JobId, user: User = Depends(get_current_user)):
    """Cancel a propagation the caller has stopped watching.

    The editor calls this when the panel closes, another run starts, or the
    user leaves the sample, so the service can skip a queued job or stop a
    running one instead of finishing it for nobody while other jobs wait
    behind it.

    Ownership is checked before forwarding (the status route checks after),
    because a cancel cannot be undone: the job's status payload names its
    session, and only that session's owner may stop it. An unknown or finished
    job has no session in its status; the service treats cancelling it as a
    no-op and returns success either way.
    """
    status_resp = await sam2_gateway.forward_get(f"/video/propagate/status/{job_id}")
    session_id = sam2_gateway.maybe_extract_session_id(status_resp.body)
    if session_id:
        await sam2_gateway.assert_session_owner(session_id, user)
    return await sam2_gateway.forward_post(f"/video/propagate/cancel/{job_id}", {})


@router.post("/video/close")
async def video_close(req: VideoCloseRequest, user: User = Depends(get_current_user)):
    await sam2_gateway.assert_session_owner(req.session_id, user)
    await sam2_gateway.forget_video_session(req.session_id, str(user.id))
    return await sam2_gateway.forward_post("/video/close", {"session_id": req.session_id})


# ---------------------------------------------------------------------------
# Fine-tuning (train a light SAM2 checkpoint on a label's annotations)
# ---------------------------------------------------------------------------


@router.post("/finetune/start")
async def finetune_start(
    req: FineTuneStartRequest,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Start a fine-tuning job on a label's annotations in the user's workspace."""
    ws = await authorize_workspace(db, req.workspace_id, user, require_manage=True)
    label_name = req.label_name
    if req.label_id is not None:
        # The trained model is paired with this label, so the label must belong
        # to the same workspace.
        try:
            label_uuid = uuid.UUID(req.label_id)
        except ValueError as exc:
            raise HTTPException(422, "label_id is not a label id") from exc
        label = await db.get(Label, label_uuid)
        if label is None or label.workspace_id != req.workspace_id:
            raise HTTPException(422, "That label is not in this workspace.")
        if label.label_type != LabelType.shape:
            raise HTTPException(422, "SAM2 learns shapes: choose a label of type Shape.")
        # The label's own name, as for an uploaded model, not the client's.
        label_name = label.name
    await release_transaction(db)
    if len(req.images) != len(req.masks):
        raise HTTPException(400, "images and masks must be the same length")
    payload: dict[str, Any] = {
        "images": req.images,
        "masks": req.masks,
        "name": req.name,
        "label_id": req.label_id,
        "label_name": label_name,
        "workspace_id": str(req.workspace_id),
        "samples": [s[:200] for s in req.samples],
        # Provenance comes from the authenticated user, never the client body.
        "created_by": user.full_name,
        "created_by_id": str(user.id),
        # The trained model is compared against the base SAM2 this workspace runs,
        # read from the database rather than the client, so the comparison uses
        # the baseline the user really has.
        "base_model": ws.default_base_model,
        "model_size": req.size,
        "epochs": req.epochs,
    }
    if req.eval_clip and req.eval_clip.frames:
        payload["eval_clip"] = {
            "frames": req.eval_clip.frames,
            "masks": req.eval_clip.masks,
        }
    # The upload is large; give the write side a long timeout. /start itself
    # returns quickly (202) after spawning the background trainer.
    return await sam2_gateway.forward_post(
        "/finetune/start", payload, timeout=sam2_gateway.LONG_TIMEOUT
    )


@router.get("/finetune/status/{job_id}")
async def finetune_status(
    job_id: JobId,
    workspace_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Return a fine-tune job's progress (managers of the job's workspace only).

    The status names the label, the samples and any errors, so it is limited
    to the same people who can cancel the job."""
    await authorize_workspace(db, workspace_id, user, require_manage=True)
    await release_transaction(db)
    return await sam2_gateway.job_status(
        "finetune", job_id, workspace_id, with_traceback=user.is_superuser
    )


@router.post("/finetune/cancel/{job_id}")
async def finetune_cancel(
    job_id: JobId,
    workspace_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Cancel a running fine-tune job (manager-only, and only in your workspace).

    Starting a job is manager-only, so stopping one has to be too: otherwise any
    authenticated user who learned a job id could kill someone else's training
    run. A manager role is not enough on its own: the job must also belong to
    the workspace named, or a manager of one workspace could cancel another
    workspace's job by guessing an id.
    """
    await authorize_workspace(db, workspace_id, user, require_manage=True)
    await release_transaction(db)
    await sam2_gateway.job_of_workspace("finetune", job_id, workspace_id)
    return await sam2_gateway.forward_post(f"/finetune/cancel/{job_id}", {})


@router.post("/finetune/finish/{job_id}")
async def finetune_finish(
    job_id: JobId,
    workspace_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Stop a SAM2 training early and keep its best epoch so far.

    The kept model is evaluated and recorded as if training had finished,
    whereas cancelling saves nothing. Managers of the job's workspace only, as
    for cancelling."""
    await authorize_workspace(db, workspace_id, user, require_manage=True)
    await release_transaction(db)
    await sam2_gateway.job_of_workspace("finetune", job_id, workspace_id)
    return sam2_gateway.raise_refusal(
        await sam2_gateway.forward_post(f"/finetune/finish/{job_id}", {})
    )


#: The fields of the current training shown to a manager of its workspace:
#: what it is, who started it, how far it has got, whether it waits for the
#: people using AI (waiting: "start" or "pause", and how many pauses so far)
#: and whether it may stop before its last epoch (patience is null when it
#: keeps no frames aside). Nothing else about the workspace's people and
#: samples is shown.
_TRAINING_FIELDS = (
    "job_id",
    "finishing",
    "waiting",
    "pauses",
    "best_epoch",
    "kind",
    "name",
    "label_name",
    "model_size",
    "status",
    "progress",
    "epoch",
    "epochs",
    "patience",
    "message",
    "created_by",
    "workspace_id",
)


@router.get("/training/current")
async def training_current(
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Return the training the AI service is running now, if any.

    The service runs one training at a time, SAM2 or detector. A manager of
    the training's workspace (or a superuser) gets its details and can then
    stop it. Anyone else learns only that a training is running and for how
    long, which is also what the service reports when it refuses a second
    training. This lets someone who left a training's page find it again."""
    resp = await sam2_gateway.forward_get("/training/current", timeout=sam2_gateway.STATS_TIMEOUT)
    if resp.status_code != 200:
        return resp
    try:
        job = json.loads(bytes(resp.body)).get("job")
    except (json.JSONDecodeError, ValueError, AttributeError):
        job = None
    if not isinstance(job, dict):
        await release_transaction(db)
        return {"job": None, "busy": None}
    started = job.get("created_at")
    running_for = max(0, int(time.time() - started)) if isinstance(started, (int, float)) else 0
    workspace = None
    raw = job.get("workspace_id")
    try:
        workspace = (
            await authorize_workspace(db, uuid.UUID(str(raw)), user, require_manage=True)
            if raw
            else None
        )
    except (HTTPException, ValueError):
        workspace = None
    await release_transaction(db)
    if workspace is None and not user.is_superuser:
        return {"job": None, "busy": {"running_for_seconds": running_for}}
    shown = {k: job.get(k) for k in _TRAINING_FIELDS}
    shown["kind"] = "detector" if job.get("kind") == "detector" else "sam2"
    shown["workspace_name"] = workspace.name if workspace is not None else None
    shown["running_for_seconds"] = running_for
    return {"job": shown, "busy": None}


@router.get("/finetune/examples")
async def finetune_examples(
    workspace_id: uuid.UUID,
    label_id: uuid.UUID,
    source: Annotated[str, Query(pattern=r"^(auto|final|all|mine|person)$")] = "auto",
    person_id: uuid.UUID | None = None,
    sample_id: uuid.UUID | None = None,
    # Only these samples (comma-separated ids). A training run uses this to ask
    # for the outlines of the samples it was started with.
    sample_ids: Annotated[str | None, Query(max_length=40_000)] = None,
    # False: return only which objects each sample has; for a final set built
    # by the sample's rule, their outlines are not combined yet and the sample
    # is marked "pending". This is a fraction of the work and is enough for the list.
    outlines: bool = True,
    # Drawn boxes as well as outlines: for training an object detector.
    boxes: bool = False,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Return what a fine-tune of ``label_id`` would learn from, sample by sample.

    Each sample's objects come from the annotation layer that ``source``
    selects (see training_service). The answer covers the whole workspace,
    the one sample the editor trains on (``sample_id``), or the samples named
    in ``sample_ids`` (a training run asking for the outlines of the samples
    it kept).

    Managers only, as training is: this reads every annotator's layer and the
    final set, which annotators working blind are not shown. From the editor
    (``sample_id``), a manager who annotates that sample trains on their own
    shapes only, because they work blind there. From the workspace page (the
    whole workspace, or ``sample_ids``), they train on whatever layer they
    choose.
    """
    ws = await authorize_workspace(db, workspace_id, user, require_manage=True)
    label = await db.get(Label, label_id)
    if label is None or label.workspace_id != ws.id:
        raise HTTPException(status_code=404, detail="Label not found")
    if sample_id is not None:
        in_ws = (
            await db.execute(
                select(Sample.id)
                .join(Dataset, Dataset.id == Sample.dataset_id)
                .where(Sample.id == sample_id, Dataset.workspace_id == ws.id)
            )
        ).scalar_one_or_none()
        if in_ws is None:
            raise HTTPException(status_code=404, detail="Sample not found")
    some: list[uuid.UUID] | None = None
    if sample_ids is not None:
        try:
            some = [uuid.UUID(x) for x in sample_ids.split(",") if x]
        except ValueError as exc:
            raise HTTPException(status_code=422, detail="sample_ids: not a list of ids") from exc
    # person_id is not checked against the current members: someone who
    # annotated here and has since left still has a layer, and only this
    # workspace's annotations are read in any case.
    if source == "person" and person_id is None:
        raise HTTPException(status_code=400, detail="Choose whose annotations to train on.")
    found = await training_service.examples(
        db,
        ws.id,
        label.id,
        label.name,
        source,
        user,
        person_id,
        sample_id,
        # Release the database connection once the annotations are read, before
        # the slower step of combining them.
        release=lambda: release_transaction(db),
        outlines=outlines,
        sample_ids=some,
        blind_rule=sample_id is not None,
        boxes=boxes,
    )
    return {
        "source": source,
        "samples": [s.as_dict() for s in found.samples],
        "people": found.people,
    }


@router.get("/finetune/models")
async def finetune_models(
    workspace_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """List fine-tuned models for a workspace (filtered from the SAM2 store).

    Everyone in the workspace needs the list (the editor picks each label's
    model from it), but only managers see who trained a model and on which
    samples. That provenance names people and samples an annotator, working
    blind, is not otherwise shown.
    """
    ws = await authorize_workspace(db, workspace_id, user)
    manages = await access.manages_organization(db, ws.organization_id, user)
    await release_transaction(db)
    models = await sam2_gateway.workspace_models("finetune", workspace_id)
    if not manages:
        models = [{k: v for k, v in m.items() if k in _MODEL_FIELDS_FOR_ALL} for m in models]
    return {"models": models}


# The model fields every workspace member gets: enough to use a model and to
# show how good it is, but not who trained it or on which samples.
_MODEL_FIELDS_FOR_ALL = frozenset(
    {
        "model_id",
        "name",
        # What a manager wrote it is for.
        "description",
        "label_id",
        "label_name",
        "workspace_id",
        "best_iou",
        "num_frames",
        # How many of those frames it trained on and was checked on: counts
        # only, so the card can say what the model learned from.
        "train_frames",
        "val_frames",
        "created_at",
        "evaluation",
        # What the workspace uses it for: its own label, every label, other labels.
        "active",
        "used_for_all",
        "used_for_labels",
        "uploaded",
        # The base model's size, so every member sees which size a model is.
        "model_size",
    }
)


async def _shape_label(db: AsyncSession, workspace_id: uuid.UUID, label_id: uuid.UUID) -> Label:
    """The workspace's shape label with this id; any other is refused (422)."""
    label = await db.get(Label, label_id)
    if label is None or label.workspace_id != workspace_id:
        raise HTTPException(422, "That label is not in this workspace.")
    if label.label_type != LabelType.shape:
        raise HTTPException(422, "SAM2 outlines shapes: choose a label of type Shape.")
    return label


@router.post("/finetune/models/upload", status_code=201)
async def finetune_model_upload(
    request: Request,
    workspace_id: uuid.UUID,
    model_size: Literal["auto", "tiny", "small", "base_plus", "large", "medsam2"] = "auto",
    label_id: uuid.UUID | None = None,
    name: str = Query("", max_length=200),
    description: str = Query("", max_length=500),
    filename: str = Query("", max_length=200),
    use: Literal["all", "label", "none"] = "none",
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Upload a SAM2 checkpoint (managers only), for one label or none.

    The request body is the checkpoint file, streamed to the AI service, which
    keeps it if its weights match the named SAM2 size ("auto": the size is
    found from the weights; MedSAM2 only where research models are enabled).
    ``use``: AI Segment uses it straight away for its label ("label") or for
    every label ("all")."""
    await authorize_workspace(db, workspace_id, user, require_manage=True)
    label_name = ""
    if label_id is not None:
        label_name = (await _shape_label(db, workspace_id, label_id)).name
    elif use == "label":
        raise HTTPException(422, "Choose the label to use it for.")
    await release_transaction(db)
    length = upload_length(request)
    params = {
        "workspace_id": str(workspace_id),
        "label_id": str(label_id) if label_id else "",
        "label_name": label_name,
        "model_size": model_size,
        "name": one_line(name),
        "description": clean_text(description),
        "filename": one_line(filename),
        "use": "" if use == "none" else use,
        "created_by": user.full_name or "",
        "created_by_id": str(user.id),
    }
    resp = await sam2_gateway.forward_model_upload(
        str(user.id), "/finetune/models/upload", params, request.stream(), length
    )
    audit("upload_model", workspace=workspace_id, kind="sam2", size=model_size)
    return resp


@router.post("/finetune/models/{model_id}/active")
async def finetune_model_active(
    model_id: ModelId,
    req: FineTuneActivateRequest,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Pair/unpair a fine-tuned model for its label across the workspace."""
    await authorize_workspace(db, req.workspace_id, user, require_manage=True)
    await release_transaction(db)
    return await sam2_gateway.forward_post(
        f"/finetune/models/{model_id}/active",
        {"workspace_id": str(req.workspace_id), "active": req.active},
    )


@router.put("/finetune/models/{model_id}/description")
async def finetune_model_description(
    model_id: ModelId,
    req: ModelDescriptionRequest,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Set what a SAM2 model is for (managers only); empty removes it."""
    await authorize_workspace(db, req.workspace_id, user, require_manage=True)
    await release_transaction(db)
    resp = await sam2_gateway.forward_post(
        f"/finetune/models/{model_id}/description",
        {"workspace_id": str(req.workspace_id), "description": req.description},
    )
    if resp.status_code < 400:
        audit("describe_model", model=model_id, workspace=req.workspace_id)
    return resp


@router.get("/finetune/choice")
async def finetune_choice(
    workspace_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Which SAM2 model the workspace uses: ``all``, the model for every
    label, and ``labels``, each label's own choice in its place (a model id,
    or null for plain SAM2). Null ``all`` is plain SAM2. Every member needs
    it: the editor picks each label's model from it."""
    await authorize_workspace(db, workspace_id, user)
    await release_transaction(db)
    return await sam2_gateway.forward_get(f"/finetune/choice?workspace_id={workspace_id}")


@router.put("/finetune/choice")
async def finetune_choice_set(
    req: ModelChoiceRequest,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Choose the SAM2 model the workspace uses for every label or for one
    label (managers only). Plain SAM2 for every label with a size sets the
    workspace's size (``default_base_model``), which the AI service does not
    keep; for one label, the AI service keeps the label's own size."""
    ws = await authorize_workspace(db, req.workspace_id, user, require_manage=True)
    if req.label_id is not None:
        await _shape_label(db, req.workspace_id, req.label_id)
    await release_transaction(db)
    resp = await sam2_gateway.forward_post(
        "/finetune/choice",
        {
            "workspace_id": str(req.workspace_id),
            "label_id": str(req.label_id) if req.label_id else None,
            "model_id": req.model_id,
            "same_as_all": req.same_as_all,
            "base_model": req.base_model if req.label_id else None,
        },
    )
    if resp.status_code < 400:
        if req.label_id is None and req.base_model is not None:
            # Written whatever the workspace read above says: another choice may
            # have changed the size since.
            await db.execute(
                update(Workspace)
                .where(Workspace.id == ws.id)
                .values(default_base_model=req.base_model)
            )
            await db.commit()
        audit(
            "choose_model",
            workspace=req.workspace_id,
            label=req.label_id,
            model=req.model_id,
            same_as_all=req.same_as_all,
            base_model=req.base_model,
        )
    return resp


@router.delete("/finetune/models/{model_id}")
async def finetune_model_delete(
    model_id: ModelId,
    workspace_id: uuid.UUID,
    body: Annotated[ModelDeleteRequest | None, Body()] = None,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Delete a fine-tuned model from the workspace's store."""
    await authorize_workspace(db, workspace_id, user, require_manage=True)
    await release_transaction(db)
    await confirm_model_deletion(user, body.password if body else None)
    response = await sam2_gateway.forward_delete(
        f"/finetune/models/{model_id}", {"workspace_id": str(workspace_id)}
    )
    if response.status_code < 400:
        sam2_gateway.forget_model(model_id)
        audit("delete_model", model=model_id, workspace=workspace_id)
    return response


@router.get("/finetune/models/{model_id}/download")
async def finetune_model_download(
    model_id: ModelId,
    workspace_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Download a fine-tuned model's checkpoint file (manager-only)."""
    await authorize_workspace(db, workspace_id, user, require_manage=True)
    await release_transaction(db)
    # Confirm the model belongs to this workspace before serving its file, so a
    # manager can't pull another workspace's checkpoint by guessing an id.
    model = await sam2_gateway.workspace_model("finetune", workspace_id, model_id)
    if model is None:
        raise Refusal(404, "Model not found", error_codes.MODEL_NOT_FOUND)
    return await sam2_gateway.download_model("finetune", model, model_id)
