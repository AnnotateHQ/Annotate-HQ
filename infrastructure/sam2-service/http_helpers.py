"""Helpers shared by the route modules: reading request input, and responses
that several routes return."""

from __future__ import annotations

import json
import tempfile
import threading
import zipfile
from pathlib import Path

import numpy as np
from flask import Blueprint, abort, jsonify, request, send_file

import model_files
import model_loading
from error_codes import AI_STARTING, JOB_NOT_FOUND, MODEL_NOT_LOADED
from jobs import JobRegistry

# The largest width or height accepted when a route allocates an image of a
# requested size.
MAX_SIDE = 8192
# The most points one prompt may have, as the backend allows.
MAX_PROMPT_POINTS = 500
# The longest id (a session, a model) a request may name.
MAX_ID_LENGTH = 128
# The largest frame index or object id: a 32-bit signed integer.
MAX_INDEX = 2**31 - 1


def json_body() -> dict:
    """Return the request's JSON object, or {} when there is no body.

    Aborts with 400 when the body is not a JSON object, nested too deeply
    included."""
    if not request.get_data(cache=True):
        return {}
    try:
        data = request.get_json(silent=True)
    except RecursionError:
        data = None
    if not isinstance(data, dict):
        abort(400, description="The request body must be a JSON object.")
    return data


def text_of(data: dict, key: str, required: bool = False) -> str | None:
    """Return ``data[key]`` as an id: text of at most MAX_ID_LENGTH
    characters, or None when it is missing or empty and not required. Aborts
    with 400 otherwise."""
    value = data.get(key)
    if value is None or value == "":
        if required:
            abort(400, description=f"Missing '{key}'")
        return None
    if not isinstance(value, str) or len(value) > MAX_ID_LENGTH:
        abort(400, description=f"{key} must be text of at most {MAX_ID_LENGTH} characters")
    return value


def index_of(data: dict, key: str, default: int | None = None) -> int | None:
    """Return ``data[key]`` as an integer from 0 to MAX_INDEX, ``default``
    when it is missing or null. Aborts with 400 otherwise."""
    value = data.get(key)
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= MAX_INDEX:
        abort(400, description=f"{key} must be a whole number from 0 to {MAX_INDEX}")
    return value


def indices_of(data: dict, key: str, max_count: int) -> list[int] | None:
    """Return ``data[key]`` as a list of at most ``max_count`` integers from 0
    to MAX_INDEX, or None when it is missing. Aborts with 400 otherwise."""
    value = data.get(key)
    if value is None:
        return None
    if (
        not isinstance(value, list)
        or len(value) > max_count
        or not all(
            isinstance(v, int) and not isinstance(v, bool) and 0 <= v <= MAX_INDEX for v in value
        )
    ):
        abort(400, description=f"{key} must be a list of at most {max_count} whole numbers")
    return value


def texts_of(data: dict, key: str, max_count: int) -> list[str]:
    """Return ``data[key]`` as a list of at most ``max_count`` strings (empty
    when missing). Aborts with 400 otherwise."""
    value = data.get(key)
    if value is None:
        return []
    if (
        not isinstance(value, list)
        or len(value) > max_count
        or not all(isinstance(v, str) for v in value)
    ):
        abort(400, description=f"{key} must be a list of at most {max_count} pieces of text")
    return value


def image_of(data: dict, key: str = "image") -> str:
    """Return ``data[key]``, a base64 picture, as text. Aborts with 400 when
    it is missing or not ASCII text, as base64 is."""
    value = data.get(key)
    if not isinstance(value, str) or not value or not value.isascii():
        abort(400, description=f"'{key}' must be a base64 picture")
    return value


def base_model_of(data: dict) -> str:
    """Return the base model the request names: large (the default), small or
    surgisam2. Aborts with 400 for any other value."""
    base = data.get("base_model", "large")
    if base not in model_loading.BASE_SIZES:
        abort(400, description="base_model must be large, small or surgisam2")
    return base


def frame_size(width, height) -> tuple[int, int]:
    """Return (width, height) as integers from 1 to MAX_SIDE. Aborts with 400
    otherwise."""
    try:
        w, h = int(width), int(height)
    except (TypeError, ValueError, OverflowError):
        abort(400, description="width and height must be integers")
    if not (0 < w <= MAX_SIDE and 0 < h <= MAX_SIDE):
        abort(400, description=f"width and height must be in 1..{MAX_SIDE}")
    return w, h


def _as_array(raw, dtype) -> np.ndarray | None:
    """Return ``raw`` as a NumPy array of ``dtype``, or None when it is not
    numbers (or not a regular nesting of lists)."""
    try:
        return np.asarray(raw, dtype=dtype)
    except (TypeError, ValueError, OverflowError):
        return None


def prompt_points(raw, name: str = "points", allow_empty: bool = False) -> np.ndarray:
    """Return a prompt's points as an (n, 2) array of finite numbers, at most
    MAX_PROMPT_POINTS of them. Aborts with 400 otherwise, so a malformed
    prompt is answered as the caller's mistake instead of failing inside SAM2
    with a 500."""
    if isinstance(raw, list) and len(raw) > MAX_PROMPT_POINTS:
        abort(400, description=f"{name} may have at most {MAX_PROMPT_POINTS} points")
    points = _as_array(raw, np.float32)
    if points is not None and points.size == 0:
        points = points.reshape(0, 2)
    if (
        points is None
        or points.ndim != 2
        or points.shape[1] != 2
        or not np.isfinite(points).all()
        or (len(points) == 0 and not allow_empty)
    ):
        abort(400, description=f"{name} must be a list of [x, y] pairs")
    return points


def prompt_labels(raw, count: int) -> np.ndarray:
    """Return one label per point (1 includes, 0 excludes): ``raw``, or 1 for
    every point when it is left out. Aborts with 400 otherwise."""
    if raw is None:
        return np.ones(count, dtype=np.int32)
    labels = _as_array(raw, np.int32)
    if labels is None or labels.shape != (count,) or not np.isin(labels, (0, 1)).all():
        abort(400, description="labels must be 1 or 0, one for each point")
    return labels


def prompt_box(raw) -> np.ndarray:
    """Return a box prompt as [x1, y1, x2, y2] of finite numbers. Aborts with
    400 otherwise."""
    box = _as_array(raw, np.float32)
    if box is None or box.shape != (4,) or not np.isfinite(box).all():
        abort(400, description="box must be [x1, y1, x2, y2]")
    return box


def model_not_loaded(what: str, base_model: str | None = None):
    """Return the 503 response for a model that could not be loaded.

    While the start-up checkpoint check is still running, or SurgiSAM2's file
    is still being fetched, the error message says so and asks the client to
    retry later (Retry-After), so the page retries instead of failing."""
    if base_model == "surgisam2" and model_loading.surgisam2_fetch_state() != "ready":
        response = jsonify(
            {
                "error": "The AI service is still fetching the SurgiSAM2 model file. "
                "Try again in a few minutes.",
                "code": AI_STARTING,
                "retry_after": 30,
            }
        )
        response.headers["Retry-After"] = "30"
        return response, 503
    state, _ = model_loading.readiness()
    if state == "starting":
        response = jsonify(
            {
                "error": "The AI service is still starting: it is checking its model "
                "file. Try again in a moment.",
                "code": AI_STARTING,
                "retry_after": 5,
            }
        )
        response.headers["Retry-After"] = "5"
        return response, 503
    return jsonify({"error": f"{what} not loaded", "code": MODEL_NOT_LOADED}), 503


# An upload is read in its request's thread, and the service has four
# (gunicorn --threads 4). At most two read an upload at once, so however slowly
# uploads arrive, threads stay free for segmentation and status requests.
_UPLOAD_SLOTS = threading.BoundedSemaphore(2)


def receive_upload(directory: Path):
    """Write the request body to a file in ``directory``.

    Returns (path, None), or (None, error response) when the upload is refused."""
    if not _UPLOAD_SLOTS.acquire(blocking=False):
        response = jsonify(
            {"error": "Other model files are being uploaded. Try again in a few minutes."}
        )
        response.headers["Retry-After"] = "30"
        return None, (response, 503)
    try:
        return model_files.receive(request.stream, request.content_length, directory), None
    except model_files.UploadRefused as exc:
        status = 413 if isinstance(exc, model_files.UploadTooLarge) else 400
        return None, (jsonify({"error": str(exc)}), status)
    finally:
        _UPLOAD_SLOTS.release()


def send_model_zip(checkpoint: Path, arcname: str, meta: dict, download_name: str):
    """Send a model download: a zip of the checkpoint and its training report.

    The zip is built in an anonymous temporary file next to the checkpoint,
    because a model can be 2 GB, too large to build in memory. The file is
    deleted when the response is closed. ZIP_STORED is used because the weights
    do not compress.
    """
    tmp = tempfile.TemporaryFile(dir=checkpoint.parent)
    try:
        with zipfile.ZipFile(tmp, "w", zipfile.ZIP_STORED) as zf:
            zf.write(str(checkpoint), arcname=arcname)
            zf.writestr("training_report.json", json.dumps(meta, indent=2))
        tmp.seek(0)
    except BaseException:
        tmp.close()
        raise
    return send_file(
        tmp, as_attachment=True, download_name=download_name, mimetype="application/zip"
    )


def add_job_routes(bp: Blueprint, prefix: str, registry: JobRegistry) -> None:
    """Register the status, cancel, finish and cancel-workspace routes for one
    kind of training, under ``prefix``."""

    @bp.get(f"{prefix}/status/<job_id>", endpoint="status")
    def status(job_id):
        job = registry.get(job_id)
        if job is None:
            return jsonify({"error": "Job not found", "code": JOB_NOT_FOUND}), 404
        job.pop("cancel", None)
        return jsonify(job)

    @bp.post(f"{prefix}/cancel/<job_id>", endpoint="cancel")
    def cancel(job_id):
        return jsonify({"cancelled": registry.cancel(job_id)})

    @bp.post(f"{prefix}/finish/<job_id>", endpoint="finish")
    def finish(job_id):
        """Stop training and keep the best epoch so far. Returns 409 with the
        reason when this is not possible yet."""
        if registry.finish(job_id):
            return jsonify({"finishing": True})
        return jsonify({"error": registry.why_not_finish(job_id), "finishing": False}), 409

    @bp.post(f"{prefix}/cancel-workspace", endpoint="cancel_workspace")
    def cancel_workspace():
        """Stop the training runs of a workspace that is being deleted. The
        backend calls this before it deletes the workspace's models."""
        workspace_id = json_body().get("workspace_id")
        if not workspace_id:
            return jsonify({"error": "Missing 'workspace_id'"}), 400
        return jsonify({"cancelled": registry.cancel_workspace(str(workspace_id))})
