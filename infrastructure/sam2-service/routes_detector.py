"""Object detection routes (detector.py): YOLOX fine-tuned on boxes and
outlines, its models, and detection itself. The backend checks permissions
before it calls these routes."""

from __future__ import annotations

import logging

import torch
from flask import Blueprint, jsonify, request

import detector
from error_codes import AI_BUSY, MODEL_NOT_FOUND
from http_helpers import add_job_routes, json_body, receive_upload, send_model_zip

logger = logging.getLogger(__name__)

bp = Blueprint("detector", __name__)

# The most frames one training may use, as the backend allows.
MAX_TRAINING_FRAMES = 600
add_job_routes(bp, "/detector", detector.JOBS)


@bp.post("/detector/start")
def detector_start():
    data = json_body()
    classes = data.get("classes") or []
    if not isinstance(classes, list) or not all(
        isinstance(c, dict) and isinstance(c.get("label_name"), str) for c in classes
    ):
        return jsonify({"error": "classes must be a list of labels, each with a label_name"}), 400
    frames = data.get("frames") or []
    if (
        not isinstance(frames, list)
        or len(frames) > MAX_TRAINING_FRAMES
        or not all(isinstance(f, dict) for f in frames)
    ):
        return jsonify({"error": "frames must be a list of frames"}), 400
    size = data.get("model_size", detector.DEFAULT_SIZE)
    if not isinstance(size, str):
        return jsonify({"error": "model_size must be text"}), 400
    epochs = data.get("epochs")
    if epochs is not None and (
        isinstance(epochs, bool) or not isinstance(epochs, int) or not 1 <= epochs <= 300
    ):
        return jsonify({"error": "epochs must be a whole number from 1 to 300"}), 400
    params = {
        "name": data.get("name", "detector"),
        "classes": classes,
        "workspace_id": data.get("workspace_id"),
        "created_by": data.get("created_by"),
        "created_by_id": data.get("created_by_id"),
        "samples": data.get("samples") or [],
        "model_size": size,
        "epochs": epochs,
    }
    body, code = detector.start(frames, params)
    return jsonify(body), code


@bp.get("/detector/models")
def detector_models():
    return jsonify({"models": detector.list_models()})


@bp.get("/detector/choice")
def detector_choice():
    """Which detector Detect uses for each label of a workspace."""
    choice = detector.detector_choice(request.args.get("workspace_id"))
    if choice is None:
        return jsonify({"error": "Give a workspace."}), 400
    return jsonify(choice)


@bp.post("/detector/choice")
def detector_choice_set():
    data = json_body()
    try:
        choice = detector.set_detector_choice(
            data.get("workspace_id"), data.get("label_id"), data.get("model_id")
        )
    except detector.DoesNotFind as exc:
        return jsonify({"error": str(exc)}), 400
    if not choice:
        return jsonify({"error": "Model not found", "code": MODEL_NOT_FOUND}), 404
    return jsonify(choice)


@bp.post("/detector/models/upload")
def detector_model_upload():
    """Upload a user's own YOLOX model. It is read and set aside until its
    classes are mapped to labels (see detector.inspect_upload)."""
    path, refused = receive_upload(detector.PENDING)
    if refused is not None:
        return refused
    q = request.args
    body, code = detector.inspect_upload(
        path,
        {
            "workspace_id": q.get("workspace_id"),
            "filename": q.get("filename"),
            "created_by": q.get("created_by"),
            "created_by_id": q.get("created_by_id"),
        },
    )
    return jsonify(body), code


@bp.post("/detector/models/upload/<pending_id>/finish")
def detector_model_upload_finish(pending_id):
    body, code = detector.finish_upload(pending_id, json_body())
    return jsonify(body), code


@bp.post("/detector/models/<model_id>/description")
def detector_model_description(model_id):
    data = json_body()
    meta = detector.STORE.set_description(
        model_id, data.get("workspace_id"), data.get("description")
    )
    # Another workspace's model is reported as missing, as below.
    if not meta:
        return jsonify({"error": "Model not found", "code": MODEL_NOT_FOUND}), 404
    return jsonify({"model": meta})


@bp.post("/detector/models/upload/<pending_id>/cancel")
def detector_model_upload_cancel(pending_id):
    if not detector.cancel_upload(pending_id, json_body().get("workspace_id")):
        return jsonify({"error": "Not found"}), 404
    return jsonify({"cancelled": True})


@bp.get("/detector/models/<model_id>/download")
def detector_model_download(model_id):
    path = detector.STORE.checkpoint_path(model_id)
    if path is None:
        return jsonify({"error": "Model not found", "code": MODEL_NOT_FOUND}), 404
    meta = detector.STORE.meta(model_id) or {"model_id": model_id}
    return send_model_zip(path, "yolox_model.pth", meta, f"{model_id}.zip")


@bp.delete("/detector/models/<model_id>")
def detector_model_delete(model_id):
    result = detector.delete_model(model_id, json_body().get("workspace_id"))
    # Another workspace's model is reported as missing (404), so a refusal
    # never reveals to the caller that the model exists.
    if not result:
        return jsonify({"error": "Model not found", "code": MODEL_NOT_FOUND}), 404
    return jsonify({"deleted": True})


@bp.post("/detector/detect")
def detector_detect():
    data = json_body()
    try:
        found = detector.detect(
            data.get("images") or [],
            str(data.get("model_id") or ""),
            float(data.get("confidence", 0.5)),
            data.get("classes"),
        )
    except LookupError:
        return jsonify({"error": "Model not found", "code": MODEL_NOT_FOUND}), 404
    except (ValueError, TypeError, OverflowError) as e:
        return jsonify({"error": str(e)}), 400
    except torch.cuda.OutOfMemoryError:
        return jsonify(
            {"error": "Not enough GPU memory to detect right now.", "code": AI_BUSY}
        ), 503
    return jsonify({"detections": found})
