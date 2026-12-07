"""SAM2 fine-tuning routes (finetune.py) and the stored SAM2 models: training,
the model list, uploads, downloads, activation and deletion. The backend
checks permissions before it calls these routes."""

from __future__ import annotations

import logging

from flask import Blueprint, jsonify, request

import finetune
import jobs
from error_codes import MODEL_NOT_FOUND
from http_helpers import (
    add_job_routes,
    base_model_of,
    json_body,
    receive_upload,
    send_model_zip,
    texts_of,
)

logger = logging.getLogger(__name__)

bp = Blueprint("finetune", __name__)
add_job_routes(bp, "/finetune", finetune.JOBS)


@bp.post("/finetune/start")
def finetune_start():
    data = json_body()
    images = texts_of(data, "images", finetune.MAX_TRAINING_PAIRS)
    masks = texts_of(data, "masks", finetune.MAX_TRAINING_PAIRS)
    epochs = data.get("epochs", finetune.MAX_EPOCHS)
    if isinstance(epochs, bool) or not isinstance(epochs, int) or not 1 <= epochs <= 80:
        return jsonify({"error": "epochs must be a whole number from 1 to 80"}), 400
    size = data.get("model_size", "small")
    if not isinstance(size, str):
        return jsonify({"error": "model_size must be text"}), 400
    params = {
        "name": data.get("name", "fine-tuned"),
        "label_id": data.get("label_id"),
        "label_name": data.get("label_name"),
        "workspace_id": data.get("workspace_id"),
        # Provenance (forwarded from the authenticated user by the backend) so
        # the model metadata records who trained it and on which samples.
        "created_by": data.get("created_by"),
        "created_by_id": data.get("created_by_id"),
        "samples": data.get("samples") or [],
        # The base SAM2 the workspace uses, which the test after training
        # compares against (large unless the workspace chose small).
        "base_model": base_model_of(data),
        # The size of SAM2 to fine-tune: small or large.
        "model_size": size,
        "epochs": epochs,
    }
    body, code = finetune.start_finetune(images, masks, params, data.get("eval_clip"))
    return jsonify(body), code


@bp.get("/training/current")
def training_current():
    """Return the training job running now (SAM2 or detector), or null; the
    service trains one model at a time. The backend decides which users may
    see the job's details."""
    return jsonify({"job": jobs.current_job()})


@bp.get("/finetune/models")
def finetune_models():
    return jsonify({"models": finetune.list_models()})


@bp.get("/finetune/choice")
def finetune_choice():
    """Which model a workspace uses for every label and for each label
    (finetune.model_choice)."""
    choice = finetune.model_choice(request.args.get("workspace_id"))
    if choice is None:
        return jsonify({"error": "workspace_id is required"}), 400
    return jsonify(choice)


@bp.post("/finetune/choice")
def finetune_choice_set():
    """Choose the model a workspace uses for every label or for one label
    (finetune.set_model_choice)."""
    data = json_body()
    base_model = data.get("base_model")
    if base_model is not None and base_model not in finetune.BASE_SIZES:
        return jsonify({"error": "base_model must be large, small or surgisam2"}), 400
    # A size is for plain SAM2 only.
    if base_model is not None and (data.get("model_id") is not None or data.get("same_as_all")):
        return jsonify({"error": "base_model is for plain SAM2 only"}), 400
    result = finetune.set_model_choice(
        data.get("workspace_id"),
        data.get("label_id"),
        data.get("model_id"),
        bool(data.get("same_as_all")),
        base_model,
    )
    # Another workspace's model is reported as missing, as below.
    if not result:
        return jsonify({"error": "Model not found", "code": MODEL_NOT_FOUND}), 404
    return jsonify(result)


@bp.delete("/finetune/choice")
def finetune_choice_delete():
    """Delete a workspace's choice, when the workspace is deleted
    (finetune.forget_choice)."""
    if not finetune.forget_choice(json_body().get("workspace_id")):
        return jsonify({"error": "workspace_id is required"}), 400
    return jsonify({"deleted": True})


@bp.post("/finetune/models/upload")
def finetune_model_upload():
    """Upload a user's own SAM2 model. The file is the request body, and its
    description goes in the query string (see finetune.save_upload)."""
    path, refused = receive_upload(finetune.STORE.directory)
    if refused is not None:
        return refused
    q = request.args
    body, code = finetune.save_upload(
        path,
        {
            "workspace_id": q.get("workspace_id"),
            "label_id": q.get("label_id") or None,
            "label_name": q.get("label_name") or None,
            "name": q.get("name"),
            "description": q.get("description"),
            "model_size": q.get("model_size"),
            "filename": q.get("filename"),
            "created_by": q.get("created_by"),
            "created_by_id": q.get("created_by_id"),
            "use": q.get("use"),
            "active": q.get("active") in ("1", "true"),
        },
    )
    return jsonify(body), code


@bp.get("/finetune/models/<model_id>/download")
def finetune_model_download(model_id):
    """Download a zip of the fine-tuned checkpoint and its training report
    (metadata and the per-epoch IoU and loss curves)."""
    path = finetune.STORE.checkpoint_path(model_id)
    if path is None:
        return jsonify({"error": "Model not found", "code": MODEL_NOT_FOUND}), 404
    meta = finetune.STORE.meta(model_id) or {"model_id": model_id}
    return send_model_zip(path, "checkpoint.torch", meta, f"{model_id}.zip")


@bp.post("/finetune/models/<model_id>/description")
def finetune_model_description(model_id):
    data = json_body()
    meta = finetune.STORE.set_description(
        model_id, data.get("workspace_id"), data.get("description")
    )
    # Reported as missing when it is another workspace's, as below.
    if not meta:
        return jsonify({"error": "Model not found", "code": MODEL_NOT_FOUND}), 404
    return jsonify({"model": meta})


@bp.post("/finetune/models/<model_id>/active")
def finetune_model_active(model_id):
    data = json_body()
    try:
        result = finetune.set_model_active(
            model_id, data.get("workspace_id"), bool(data.get("active", True))
        )
    except finetune.NoLabel as exc:
        return jsonify({"error": str(exc)}), 400
    # Another workspace's model is reported as missing (404), as in the
    # detector routes, so a refusal never reveals that the model exists.
    if not result:
        return jsonify({"error": "Model not found", "code": MODEL_NOT_FOUND}), 404
    return jsonify({"model": result})


@bp.delete("/finetune/models/<model_id>")
def finetune_model_delete(model_id):
    data = json_body()
    result = finetune.delete_model(model_id, data.get("workspace_id"))
    # Reported as missing when it is another workspace's, as above.
    if not result:
        return jsonify({"error": "Model not found", "code": MODEL_NOT_FOUND}), 404
    return jsonify({"deleted": True})
