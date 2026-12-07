"""Object detection: training a detector on the workspace's boxes and outlines
(``/ai/detector/...``, kept by the AI service, as SAM2's fine-tuned models are),
and running one over a sample's frames (``/detection/runs``, done by
workers/detector.py).

Training and managing detectors is for managers, as SAM2 fine-tuning is. Anyone
with a role on the sample can run one: the boxes it finds go into the caller's
own layer and follow the same rules as their other annotations.
"""

import json
import uuid
from typing import Annotated, Any

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request, status
from fastapi.responses import JSONResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from src import error_codes
from src.audit import audit
from src.db.session import get_db
from src.dependencies import (
    assert_may_track,
    authorize_sample,
    authorize_workspace,
    confirm_model_deletion,
    get_current_user,
    release_transaction,
    run_to_stop,
    upload_length,
)
from src.models.dataset import Dataset
from src.models.detection import DetectionRun
from src.models.label import Label, LabelType
from src.models.user import User
from src.schemas.ai import ModelDeleteRequest, ModelDescriptionRequest
from src.schemas.common import JobId, ModelId, one_line
from src.schemas.detection import (
    DetectionRunRequest,
    DetectionRunResponse,
    DetectorChoiceRequest,
    DetectorStartRequest,
    DetectorUploadCancel,
    DetectorUploadFinish,
)
from src.services import access, detection_service, sam2_gateway
from src.services.errors import Refusal

router = APIRouter(tags=["detection"])


# ---------------------------------------------------------------------------
# Detectors
# ---------------------------------------------------------------------------


@router.post("/ai/detector/start")
async def detector_start(
    req: DetectorStartRequest,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Train an object detector on frames and the objects drawn on them."""
    await authorize_workspace(db, req.workspace_id, user, require_manage=True)
    if len(set(req.label_ids)) != len(req.label_ids):
        raise HTTPException(422, "A label is listed twice.")
    labels = {
        label.id: label
        for label in (
            await db.execute(
                select(Label).where(
                    Label.id.in_(req.label_ids), Label.workspace_id == req.workspace_id
                )
            )
        ).scalars()
    }
    if len(labels) != len(req.label_ids):
        raise HTTPException(422, "That label is not in this workspace.")
    if any(label.label_type != LabelType.shape for label in labels.values()):
        raise HTTPException(422, "A detector learns shapes: choose labels of type Shape.")
    if any(o.cls >= len(req.label_ids) for f in req.frames for o in f.objects):
        raise HTTPException(422, "An object names a label that is not in label_ids.")
    classes = [{"label_id": str(i), "label_name": labels[i].name} for i in req.label_ids]
    await release_transaction(db)
    payload: dict[str, Any] = {
        "frames": [
            {
                "image": f.image,
                "objects": [{"class": o.cls, "points": o.points} for o in f.objects],
            }
            for f in req.frames
        ],
        "classes": classes,
        "name": req.name,
        "workspace_id": str(req.workspace_id),
        "samples": [s[:200] for s in req.samples],
        "created_by": user.full_name,
        "created_by_id": str(user.id),
        "model_size": req.size,
        "epochs": req.epochs,
    }
    return await sam2_gateway.forward_post(
        "/detector/start", payload, timeout=sam2_gateway.LONG_TIMEOUT
    )


@router.get("/ai/detector/status/{job_id}")
async def detector_status(
    job_id: JobId,
    workspace_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    await authorize_workspace(db, workspace_id, user, require_manage=True)
    await release_transaction(db)
    return await sam2_gateway.job_status(
        "detector", job_id, workspace_id, with_traceback=user.is_superuser
    )


@router.post("/ai/detector/cancel/{job_id}")
async def detector_cancel(
    job_id: JobId,
    workspace_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    await authorize_workspace(db, workspace_id, user, require_manage=True)
    await release_transaction(db)
    await sam2_gateway.job_of_workspace("detector", job_id, workspace_id)
    return await sam2_gateway.forward_post(f"/detector/cancel/{job_id}", {})


@router.post("/ai/detector/finish/{job_id}")
async def detector_finish(
    job_id: JobId,
    workspace_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Stop a detector's training early and keep its best epoch so far.

    The kept model is scored and saved as if training had finished, whereas
    cancelling saves nothing. Managers of the job's workspace only, as for
    cancelling."""
    await authorize_workspace(db, workspace_id, user, require_manage=True)
    await release_transaction(db)
    await sam2_gateway.job_of_workspace("detector", job_id, workspace_id)
    return sam2_gateway.raise_refusal(
        await sam2_gateway.forward_post(f"/detector/finish/{job_id}", {})
    )


# What anyone in the workspace reads of a detector: enough to choose and use it.
_DETECTOR_FIELDS_FOR_ALL = frozenset(
    {
        "model_id",
        "kind",
        "name",
        "description",
        "classes",
        "workspace_id",
        "model_size",
        "map50",
        "map50_95",
        "precision",
        "recall",
        "num_frames",
        "train_frames",
        "val_frames",
        "created_at",
        "uploaded",
        "used_for_labels",
    }
)


@router.get("/ai/detector/models")
async def detector_models(
    workspace_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    ws = await authorize_workspace(db, workspace_id, user)
    manages = await access.manages_organization(db, ws.organization_id, user)
    await release_transaction(db)
    models = await sam2_gateway.workspace_models("detector", workspace_id)
    if not manages:
        models = [{k: v for k, v in m.items() if k in _DETECTOR_FIELDS_FOR_ALL} for m in models]
    return {"models": models}


@router.post("/ai/detector/models/upload")
async def detector_model_upload(
    request: Request,
    workspace_id: uuid.UUID,
    filename: str = Query("", max_length=200),
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Upload a YOLOX checkpoint, first step (managers only).

    The request body is the checkpoint file. The AI service reads the model's
    size and classes (and the class names, when the checkpoint includes them)
    and keeps it pending until each class is given a label or none (see
    detector_model_upload_finish)."""
    await authorize_workspace(db, workspace_id, user, require_manage=True)
    await release_transaction(db)
    length = upload_length(request)
    params = {
        "workspace_id": str(workspace_id),
        "filename": one_line(filename),
        "created_by": user.full_name or "",
        "created_by_id": str(user.id),
    }
    return await sam2_gateway.forward_model_upload(
        str(user.id), "/detector/models/upload", params, request.stream(), length
    )


def _refusal(resp: JSONResponse | Any) -> None:
    """Pass an error from the AI service on to the caller, with its reason as ``detail``."""
    if resp.status_code >= 400:
        try:
            reason = str(json.loads(bytes(resp.body)).get("error") or "")
        except (json.JSONDecodeError, ValueError, AttributeError):
            reason = ""
        raise HTTPException(resp.status_code, reason or "The AI service refused it.")


@router.post("/ai/detector/models/upload/{pending_id}/finish", status_code=201)
async def detector_model_upload_finish(
    pending_id: ModelId,
    body: DetectorUploadFinish,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Keep an uploaded detector, with each class mapped to a label or to none."""
    await authorize_workspace(db, body.workspace_id, user, require_manage=True)
    wanted = {c for c in body.classes if c is not None}
    if not wanted:
        raise HTTPException(422, "Choose a label for at least one class.")
    labels = {
        label.id: label
        for label in (
            await db.execute(
                select(Label).where(Label.id.in_(wanted), Label.workspace_id == body.workspace_id)
            )
        ).scalars()
    }
    if set(labels) != wanted:
        raise HTTPException(422, "One of the labels is not in this workspace.")
    if any(label.label_type != LabelType.shape for label in labels.values()):
        raise HTTPException(422, "A detector finds shapes: choose labels of type Shape.")
    payload = {
        "workspace_id": str(body.workspace_id),
        "name": body.name,
        "description": body.description,
        "classes": [
            {"label_id": str(c), "label_name": labels[c].name} if c is not None else None
            for c in body.classes
        ],
    }
    await release_transaction(db)
    resp = await sam2_gateway.forward_post(f"/detector/models/upload/{pending_id}/finish", payload)
    _refusal(resp)
    audit("upload_model", workspace=body.workspace_id, kind="detector")
    return resp


@router.post("/ai/detector/models/upload/{pending_id}/cancel")
async def detector_model_upload_cancel(
    pending_id: ModelId,
    body: DetectorUploadCancel,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Discard an uploaded detector that has not been kept yet."""
    await authorize_workspace(db, body.workspace_id, user, require_manage=True)
    await release_transaction(db)
    resp = await sam2_gateway.forward_post(
        f"/detector/models/upload/{pending_id}/cancel", {"workspace_id": str(body.workspace_id)}
    )
    _refusal(resp)
    return resp


@router.put("/ai/detector/models/{model_id}/description")
async def detector_description(
    model_id: ModelId,
    req: ModelDescriptionRequest,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Set what a detector is for (managers only); empty removes it."""
    await authorize_workspace(db, req.workspace_id, user, require_manage=True)
    await release_transaction(db)
    resp = await sam2_gateway.forward_post(
        f"/detector/models/{model_id}/description",
        {"workspace_id": str(req.workspace_id), "description": req.description},
    )
    if resp.status_code < 400:
        audit("describe_detector", model=model_id, workspace=req.workspace_id)
    return resp


@router.delete("/ai/detector/models/{model_id}")
async def detector_delete(
    model_id: ModelId,
    workspace_id: uuid.UUID,
    body: Annotated[ModelDeleteRequest | None, Body()] = None,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    await authorize_workspace(db, workspace_id, user, require_manage=True)
    await release_transaction(db)
    await confirm_model_deletion(user, body.password if body else None)
    response = await sam2_gateway.forward_delete(
        f"/detector/models/{model_id}", {"workspace_id": str(workspace_id)}
    )
    if response.status_code < 400:
        audit("delete_detector", model=model_id, workspace=workspace_id)
    return response


@router.get("/ai/detector/models/{model_id}/download")
async def detector_download(
    model_id: ModelId,
    workspace_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    await authorize_workspace(db, workspace_id, user, require_manage=True)
    await release_transaction(db)
    model = await sam2_gateway.workspace_model("detector", workspace_id, model_id)
    if model is None:
        raise Refusal(404, "Model not found", error_codes.MODEL_NOT_FOUND)
    return await sam2_gateway.download_model("detector", model, model_id)


@router.get("/ai/detector/choice")
async def detector_choice(
    workspace_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Which detector Detect uses for each label: ``labels``, label id to
    detector id. A label not listed has none. Every member needs it: Detect
    starts from it."""
    await authorize_workspace(db, workspace_id, user)
    await release_transaction(db)
    return await sam2_gateway.forward_get(f"/detector/choice?workspace_id={workspace_id}")


@router.put("/ai/detector/choice")
async def detector_choice_set(
    req: DetectorChoiceRequest,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Choose the detector Detect uses for a label, or none (managers only)."""
    await authorize_workspace(db, req.workspace_id, user, require_manage=True)
    label = await db.get(Label, req.label_id)
    if label is None or label.workspace_id != req.workspace_id:
        raise HTTPException(422, "That label is not in this workspace.")
    if label.label_type != LabelType.shape:
        raise HTTPException(422, "A detector finds shapes: choose a label of type Shape.")
    await release_transaction(db)
    resp = await sam2_gateway.forward_post(
        "/detector/choice",
        {
            "workspace_id": str(req.workspace_id),
            "label_id": str(req.label_id),
            "model_id": req.model_id,
        },
    )
    if resp.status_code < 400:
        audit("choose_detector", workspace=req.workspace_id, label=req.label_id, model=req.model_id)
    return resp


# ---------------------------------------------------------------------------
# Detection runs
# ---------------------------------------------------------------------------


@router.post(
    "/detection/runs", response_model=DetectionRunResponse, status_code=status.HTTP_201_CREATED
)
async def start_detection(
    body: DetectionRunRequest,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    sample = await authorize_sample(db, body.sample_id, user, require_assigned=True)
    await assert_may_track(db, sample, user)
    dataset = await db.get(Dataset, sample.dataset_id)
    if dataset is None or dataset.workspace_id != body.workspace_id:
        raise Refusal(404, "Model not found", error_codes.MODEL_NOT_FOUND)
    await db.commit()
    known = {
        m.get("model_id"): m
        for m in await sam2_gateway.workspace_models("detector", body.workspace_id)
    }
    models = [known.get(model_id) for model_id in body.detector_ids]
    if any(m is None for m in models):
        raise Refusal(404, "Model not found", error_codes.MODEL_NOT_FOUND)
    run = await detection_service.start_run(
        db,
        sample,
        user,
        [m for m in models if m is not None],
        body.label_ids,
        body.start_frame,
        body.end_frame,
        body.step,
        body.confidence,
        body.scan_window.model_dump() if body.scan_window else None,
        [(p.model_id, p.label_id) for p in body.pairs] if body.pairs else None,
    )
    audit("start_detection", sample=sample.id, run=run.id, model=",".join(body.detector_ids))
    return run


@router.get("/detection/samples/{sample_id}", response_model=DetectionRunResponse | None)
async def sample_detection(
    sample_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    """Return the caller's latest detection run on the sample, for the editor's panel."""
    await authorize_sample(db, sample_id, user)
    return await detection_service.latest_on_sample(db, sample_id, user.id)


@router.post("/detection/runs/{run_id}/stop", response_model=DetectionRunResponse)
async def stop_detection(
    run_id: uuid.UUID,
    db: AsyncSession = Depends(get_db, scope="function"),
    user: User = Depends(get_current_user),
):
    run = await run_to_stop(db, DetectionRun, run_id, user, missing="Detection run not found")
    await detection_service.stop_run(db, run)
    return run
