"""
SAM2 Segmentation Service: Flask API.

Point-click and box segmentation with SAM2, an image embedding cache for fast
multi-point segmentation, video propagation across frames, SAM2 fine-tuning
and YOLOX object detection. The routes live in the routes_* blueprints; this
module creates the app and answers the service-wide questions (health,
status, live statistics).
"""

import logging
import math
import time

import psutil
import torch
from flask import Flask, jsonify, request
from werkzeug.exceptions import HTTPException

import editor_use
import finetune
import gpu_watch
import jobs
import memory
import model_loading
import predictor_pool
import propagation
import routes_detector
import routes_finetune
import routes_segment
import routes_video
import video_sessions
from error_codes import AI_STARTING, BAD_IMAGE, IMAGE_TOO_LARGE, OUT_OF_MEMORY
from http_helpers import base_model_of, json_body
from image_utils import image_error_code

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

# No CORS headers, deliberately. The only caller is the backend gateway, which
# is not a browser. With a wildcard Access-Control-Allow-Origin, any web page
# open on a machine that can reach this port could read and drive the service
# from the visitor's browser, model deletion included.
app = Flask(__name__)
for blueprint in (routes_segment.bp, routes_video.bp, routes_finetune.bp, routes_detector.bp):
    app.register_blueprint(blueprint)


@app.errorhandler(HTTPException)
def _http_error(e: HTTPException):
    """Return every HTTP error as JSON, because the backend reads the error
    body. This covers unknown routes and request bodies that are not a JSON
    object."""
    return jsonify({"error": e.description}), e.code


# The message returned for each known cause of an unexpected error.
_FAILURE_MESSAGES = {
    BAD_IMAGE: "The picture could not be read.",
    IMAGE_TOO_LARGE: "The picture is too large.",
    OUT_OF_MEMORY: "The AI service ran out of memory.",
}


@app.errorhandler(Exception)
def _unexpected_error(e: Exception):
    """Log an error that no route handled and return it as a JSON 500 with
    a fixed message, and with a code (error_codes) when the cause is known: the
    backend tells out-of-memory errors and unreadable or oversized pictures
    apart from other failures by that code."""
    logger.exception(f"Error in {request.method} {request.path}")
    if gpu_watch.check_after(e):
        # The worker is about to be replaced: the same answer as a service
        # that is starting, so the page waits and tries again.
        response = jsonify({"error": gpu_watch.RESTARTING, "code": AI_STARTING, "retry_after": 10})
        response.headers["Retry-After"] = "10"
        return response, 503
    code = image_error_code(e) or (OUT_OF_MEMORY if memory.is_out_of_memory(e) else None)
    # A fixed message: the error's own text (a library's source path, an
    # object's address) stays in the log.
    message = _FAILURE_MESSAGES.get(code, "The AI service failed.")
    return jsonify({"error": message, **({"code": code} if code else {})}), 500


# Timestamp of the last real inference request. An autoscaler reads
# `idle_seconds` off /health to decide when it is safe to scale the GPU
# instance to zero (no active sessions and idle for N minutes, say).
LAST_ACTIVITY = time.time()


def _host_allowed(host: str) -> bool:
    """Whether a request's Host names this machine or a container on its
    network. The API, the tracker and TotalSegmentator call the service by its
    service name (sam2), which has no dot; the port published for development
    is on 127.0.0.1. A web page could otherwise point a domain of its own at
    127.0.0.1 (DNS rebinding) and drive the service from a visitor's browser,
    model deletion included."""
    name = host.rsplit(":", 1)[0] if not host.startswith("[") else host.split("]")[0] + "]"
    return name in ("localhost", "127.0.0.1", "[::1]") or ("." not in name and name != "")


@app.before_request
def _refuse_other_hosts():
    if not _host_allowed(request.host.lower()):
        return jsonify({"error": "Unknown host"}), 421


@app.before_request
def _track_activity():
    """Stamp the last real inference so /health can report idle time for autoscaling."""
    if request.method == "POST" and request.path.startswith(("/segment", "/video")):
        global LAST_ACTIVITY
        LAST_ACTIVITY = time.time()


@app.before_request
def _note_editor_use_at_start():
    """Note AI used from the editor (AI Segment, Propagate, Track, Detect), so a
    training waits for the people using it (editor_use, jobs.wait_for_people)."""
    if editor_use.is_editor_route(request.path):
        editor_use.note()


@app.after_request
def _note_editor_use_at_end(response):
    """Note it again when the request ends: a request can take seconds."""
    if editor_use.is_editor_route(request.path):
        editor_use.note()
    return response


@app.route("/health", methods=["GET"])
def health():
    """Report whether the service is ready, plus autoscaling signals.

    `idle_seconds` and the active session counts let an external scaler scale
    the GPU instance to zero when it is unused. Returns 503 until the model
    checkpoint has been downloaded and verified."""
    state, detail = model_loading.readiness()
    return jsonify(
        {
            "status": "healthy" if state == "ready" else state,
            "detail": detail,
            "model_loaded": model_loading.is_loaded("image"),
            "video_model_loaded": model_loading.is_loaded("video"),
            "model": model_loading.MODEL_CONFIG,
            "device": model_loading.DEVICE,
            "active_image_sessions": predictor_pool.active_sessions(),
            "active_video_sessions": video_sessions.active_sessions(),
            "idle_seconds": round(time.time() - LAST_ACTIVITY, 1),
        }
    ), (200 if state == "ready" else 503)


@app.route("/status", methods=["GET"])
def status():
    checkpoint_path = model_loading.CHECKPOINT_DIR / model_loading.CHECKPOINT_NAME
    state, detail = model_loading.readiness()
    return jsonify(
        {
            "model_loaded": model_loading.is_loaded("image"),
            "checkpoint": state,
            "detail": detail,
            "model_config": model_loading.MODEL_CONFIG,
            "checkpoint_exists": checkpoint_path.exists(),
            "checkpoint_size_mb": checkpoint_path.stat().st_size / (1024 * 1024)
            if checkpoint_path.exists()
            else 0,
            "device": model_loading.DEVICE,
            # The models a SAM2 fine-tune can start from (MedSAM2 only when
            # research models are enabled).
            "finetune_sizes": finetune.trainable_sizes(),
            # The SAM2 sizes an uploaded checkpoint can have.
            "upload_sizes": finetune.uploadable_sizes(),
        }
    )


def _gb(mb: float) -> float | None:
    """MB as GB for the statistics, or None when the figure is unknown (the
    memory reader returns infinity when the GPU does not answer, and JSON has
    no infinity)."""
    return round(mb / 1024, 2) if math.isfinite(mb) else None


@app.route("/stats", methods=["GET"])
def system_stats():
    stats: dict = {
        "device": model_loading.DEVICE,
        "model_loaded": model_loading.is_loaded("image"),
        "video_model_loaded": model_loading.is_loaded("video"),
    }

    stats["cpu"] = {
        "percent": psutil.cpu_percent(interval=0.1),
        "cores": psutil.cpu_count(logical=False),
        "threads": psutil.cpu_count(logical=True),
    }
    mem = psutil.virtual_memory()
    # Report the RAM guard as well as the VRAM guard. On a machine without a
    # GPU, the RAM guard alone decides when a request is refused with "busy,
    # retry".
    stats["ram"] = {
        "used_gb": round(mem.used / (1024**3), 2),
        "total_gb": round(mem.total / (1024**3), 2),
        "percent": mem.percent,
        "free_gb": _gb(memory.free_ram_mb()),
        "min_free_guard_mb": memory.MIN_FREE_RAM_MB,
        "headroom_ok": memory.has_memory_headroom(),
    }

    if torch.cuda.is_available():
        try:
            gpu_id = torch.cuda.current_device()
            stats["gpu"] = {"name": torch.cuda.get_device_name(gpu_id), "id": gpu_id}
            vram_total = torch.cuda.get_device_properties(gpu_id).total_memory
            vram_allocated = torch.cuda.memory_allocated(gpu_id)
            vram_reserved = torch.cuda.memory_reserved(gpu_id)
            stats["vram"] = {
                "used_gb": round(vram_allocated / (1024**3), 2),
                "reserved_gb": round(vram_reserved / (1024**3), 2),
                "total_gb": round(vram_total / (1024**3), 2),
                "free_gb": _gb(memory.free_vram_mb()),
                "percent": round((vram_allocated / vram_total) * 100, 1) if vram_total > 0 else 0,
                "min_free_guard_mb": memory.MIN_FREE_VRAM_MB,
                "headroom_ok": memory.has_memory_headroom(),
            }
        except Exception as e:  # noqa: BLE001 the stats report a failed GPU query
            stats["gpu"] = {"error": str(e)}
            stats["vram"] = {"error": str(e)}
    else:
        stats["gpu"] = {"name": "CPU (no GPU available)"}
        stats["vram"] = {"used_gb": 0, "total_gb": 0, "percent": 0}

    stats["predictor_pool"] = {
        "active_sessions": predictor_pool.active_sessions(),  # click-to-segment sessions
        "active_video_sessions": video_sessions.active_sessions(),  # propagation sessions
        "pool_size": predictor_pool.pool_size(),
        # Admission is gated by free VRAM and RAM, and the pool by this ceiling.
        "max_predictors": predictor_pool.MAX_IMAGE_PREDICTORS,
        "session_ttl_seconds": predictor_pool.IMAGE_SESSION_TTL_SECONDS,  # idle timeout per session
        "idle_seconds": round(time.time() - LAST_ACTIVITY, 1),
    }
    # Propagation activity: the running job's percent and how many jobs are
    # queued behind it, for the editor's stats bar.
    stats["propagation"] = propagation.activity()
    # Whether a model is training now (not waiting for the people using AI),
    # for the editor's count of what the AI service is doing. Whose training
    # it is stays out of the stats.
    stats["training"] = jobs.training_now()
    return jsonify(stats)


@app.route("/load", methods=["POST"])
def load():
    # Load the base model the caller will use (large by default, small on
    # request), so a workspace on the small base does not load the large model
    # needlessly.
    base_model = base_model_of(json_body())
    success = model_loading.load_base("image", base_model)
    # The state of the start-up checkpoint check ("starting", "ready" or
    # "failed"), so the page can tell "wait a moment" apart from "cannot load".
    state, _ = model_loading.readiness()
    return jsonify(
        {
            "success": success,
            "model_loaded": model_loading.is_loaded("image", base_model),
            "checkpoint": state,
        }
    )
