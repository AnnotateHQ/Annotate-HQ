"""Video propagation routes: a session is opened on a clip, prompted on some of
its frames, then propagated across the clip as a background job that the
client polls."""

from __future__ import annotations

import logging
import math
import os
import shutil
import tempfile
import time
import uuid
from threading import Lock, Thread

from flask import Blueprint, abort, jsonify, request
from PIL import Image

import finetune
import memory
import model_loading
import propagation
import video_sessions as vs
from error_codes import (
    AI_BUSY,
    BAD_FRAME,
    FRAME_NOT_IN_CLIP,
    JOB_NOT_FOUND,
    MODEL_NOT_LOADED,
    NO_PROMPT,
    SESSION_NOT_FOUND,
    TOO_MANY_FRAMES,
)
from http_helpers import (
    MAX_INDEX,
    base_model_of,
    frame_size,
    index_of,
    indices_of,
    json_body,
    model_not_loaded,
    prompt_box,
    prompt_labels,
    prompt_points,
    text_of,
    texts_of,
)
from image_utils import decode_image, decode_mask, encode_mask, image_size, mask_to_polygons

logger = logging.getLogger(__name__)

# The most frames a /video/init request may list before their sizes are read;
# the frames that fit in memory (video_sessions.video_frame_cap) are fewer.
MAX_LISTED_FRAMES = 10_000
# The most objects one propagation may name. A tracking run sends every
# object of one model at once, with no limit of its own, so this only refuses
# a list far longer than any session's objects. Each id named costs one empty
# entry in the results; the tracking work depends on the session's objects.
MAX_PROPAGATED_OBJECTS = 10_000
# The most shapes a propagation may be given to take on the way (pick_up).
MAX_PICK_UP = 2_000


def _outline_settings(raw) -> dict | None:
    """Return a tracking run's outline settings (epsilon_factor from 0 to 1,
    min_area from 0), or None when there are none. Aborts with 400 otherwise,
    before a job starts."""
    if raw is None:
        return None
    try:
        epsilon, min_area = float(raw["epsilon_factor"]), float(raw["min_area"])
    except (KeyError, TypeError, ValueError, OverflowError):
        epsilon = min_area = -1.0
    if not (0 <= epsilon < 1 and 0 <= min_area <= MAX_INDEX):
        abort(400, description="outline must have epsilon_factor (0 to 1) and min_area (0 or more)")
    return {"epsilon_factor": epsilon, "min_area": min_area}


bp = Blueprint("video", __name__)


def _video_model_loaded() -> bool:
    """Return whether either base video predictor is loaded. A session keeps
    using the predictor it was opened with, so either one is enough."""
    return any(model_loading.is_loaded("video", size) for size in model_loading.BASE_SIZES)


@bp.get("/video/status")
def video_status():
    vs.cleanup_expired_sessions()
    return jsonify(
        {
            "video_model_loaded": model_loading.is_loaded("video"),
            "active_sessions": vs.active_sessions(),
            "session_ttl_seconds": vs.SESSION_TTL_SECONDS,
        }
    )


@bp.get("/video/limit")
def video_limit():
    """How many frames of a given size a new session could have right now.

    The client asks while the user is choosing a propagation range, so the
    panel can warn about an impossible range before frames are captured and
    uploaded.
    """
    width, height = frame_size(request.args.get("width", "0"), request.args.get("height", "0"))
    return jsonify({"success": True, **vs.video_frame_cap(width, height)})


@bp.post("/video/init")
def init_video_session():
    vs.cleanup_expired_sessions()
    data = json_body()
    frames_b64 = texts_of(data, "frames", MAX_LISTED_FRAMES)
    if not frames_b64:
        return jsonify({"error": "Missing 'frames' field"}), 400
    frame_indices = indices_of(data, "frame_indices", len(frames_b64))
    if frame_indices is not None and len(frame_indices) != len(frames_b64):
        return jsonify({"error": "frame_indices must have one index for each frame"}), 400
    ft_model_id = text_of(data, "finetune_model_id")
    # The frame cap depends on the frame size and the memory free now, so
    # every frame's size is read from its image header before the full
    # decode. The cap is only meaningful if all frames have the first frame's
    # size (SAM2 needs uniform frames in any case).
    try:
        frame_w, frame_h = image_size(frames_b64[0])
    except Exception:  # noqa: BLE001 whatever a malformed frame raises, it is a 400
        return jsonify({"error": "First frame could not be decoded", "code": BAD_FRAME}), 400
    for i, frame_b64 in enumerate(frames_b64[1:], start=1):
        try:
            size = image_size(frame_b64)
        except Exception:  # noqa: BLE001 whatever a malformed frame raises, it is a 400
            return jsonify({"error": f"Frame {i} could not be decoded", "code": BAD_FRAME}), 400
        if size != (frame_w, frame_h):
            return jsonify({"error": "All frames must have the same dimensions as the first"}), 400
    cap_info = vs.video_frame_cap(frame_w, frame_h)
    if len(frames_b64) > cap_info["max_frames"]:
        if cap_info["limiting"] == "config":
            msg = (
                f"Too many frames ({len(frames_b64)}). "
                f"The configured maximum is {cap_info['ceiling']}."
            )
        else:
            msg = (
                f"Too many frames ({len(frames_b64)}). At this video size, "
                f"about {cap_info['max_frames']} fit in the server's free "
                f"memory right now. Reduce the range or retry later."
            )
        return jsonify(
            {
                "error": msg,
                "code": TOO_MANY_FRAMES,
                "frames": len(frames_b64),
                "max_frames": cap_info["max_frames"],
                "limiting": cap_info["limiting"],
            }
        ), 400

    # Load the requested base video predictor before the memory check below, so
    # its footprint is accounted for (large by default; small opt-in per workspace).
    base_model = base_model_of(data)
    if not model_loading.load_base("video", base_model):
        return model_not_loaded("Video model", base_model)

    with vs.video_sessions_lock:
        # Evict the oldest idle sessions until there is headroom; if a new
        # session still does not fit, refuse rather than run out of memory.
        # Only idle sessions: a propagating one is being read frame by frame
        # by a background thread, and destroying it would delete its frames
        # and masks from under it.
        while not memory.has_memory_headroom():
            idle = [sid for sid, s in vs.video_sessions.items() if not s.get("propagating")]
            if not idle:
                break
            oldest_id = min(idle, key=lambda sid: vs.video_sessions[sid].get("last_access", 0))
            logger.warning(f"Low memory: evicting idle video session {oldest_id} to free memory")
            vs.destroy_session(oldest_id, vs.video_sessions[oldest_id])
            del vs.video_sessions[oldest_id]
        if not memory.has_memory_headroom():
            logger.warning(
                f"Low memory (VRAM {memory.free_vram_mb():.0f}MB / RAM "
                f"{memory.free_ram_mb():.0f}MB free): refusing new video session"
            )
            return jsonify(
                {
                    "error": "Not enough free memory for a new video session. Please retry shortly.",
                    "code": AI_BUSY,
                    "retry_after": 5,
                }
            ), 503

    if frame_indices is None:
        frame_indices = list(range(len(frames_b64)))
    session_id = str(uuid.uuid4())
    temp_dir = tempfile.mkdtemp(prefix=f"sam2_video_{session_id}_")
    try:
        # Each frame is decoded, written to disk for the predictor to read, and
        # then released; the session keeps only the frame size and count.
        for i, frame_b64 in enumerate(frames_b64):
            frame_path = os.path.join(temp_dir, f"{i:05d}.jpg")
            Image.fromarray(decode_image(frame_b64)).save(frame_path, "JPEG", quality=95)

        # Use the label's fine-tuned model if one is named and can be built;
        # otherwise the base predictor, so propagation still runs.
        base_video = model_loading.loaded("video", base_model)
        predictor = finetune.get_finetuned_video_predictor(ft_model_id) or base_video
        used_finetune = ft_model_id is not None and predictor is not base_video

        inference_state = predictor.init_state(video_path=temp_dir)
        with vs.video_sessions_lock:
            vs.video_sessions[session_id] = {
                "inference_state": inference_state,
                # Every later prompt and propagation must use this predictor,
                # or the model and the inference_state disagree.
                "predictor": predictor,
                # Taken by a prompt or a propagation while it works on the state.
                "lock": Lock(),
                "temp_dir": temp_dir,
                "frame_size": (frame_w, frame_h),
                "frame_count": len(frames_b64),
                "frame_indices": frame_indices,
                "masks": {},
                "object_counter": 0,
                "last_access": time.time(),
            }
        logger.info(
            f"Created video session {session_id} with {len(frames_b64)} frames "
            f"(finetuned={used_finetune})"
        )
        return jsonify(
            {
                "success": True,
                "session_id": session_id,
                "num_frames": len(frames_b64),
                "frame_size": [frame_w, frame_h],
                "finetuned": used_finetune,
            }
        )
    except BaseException:
        shutil.rmtree(temp_dir, ignore_errors=True)
        memory.empty_gpu_cache()
        raise


@bp.post("/video/add_prompt")
def add_video_prompt():
    if not _video_model_loaded():
        return jsonify({"error": "Video model not loaded", "code": MODEL_NOT_LOADED}), 503
    data = json_body()
    session_id = text_of(data, "session_id", required=True)
    frame_idx = index_of(data, "frame_idx", 0)
    requested_object = index_of(data, "object_id")
    points = None
    labels = None
    box = None
    if data.get("points"):
        points = prompt_points(data["points"])
        labels = prompt_labels(data.get("labels"), len(points))
    if data.get("box"):
        box = prompt_box(data["box"])
    mask_b64 = data.get("mask")

    with vs.video_sessions_lock:
        session = vs.video_sessions.get(session_id)
        if not session:
            return jsonify(
                {"error": "Session not found or expired", "code": SESSION_NOT_FOUND}
            ), 404
        if session.get("propagating"):
            # A propagation thread is advancing this session's inference_state;
            # seeding a new prompt concurrently would corrupt it.
            return jsonify({"error": "Session is propagating; retry shortly"}), 409
        if not 0 <= frame_idx < session["frame_count"]:
            return jsonify(
                {
                    "error": f"frame_idx {frame_idx} is out of bounds: the clip has "
                    f"{session['frame_count']} frames",
                    "code": FRAME_NOT_IN_CLIP,
                }
            ), 400
        if not mask_b64 and points is None and box is None:
            return jsonify(
                {"error": "Give points, a box or a mask to prompt with.", "code": NO_PROMPT}
            ), 400
        session["last_access"] = time.time()
        inference_state = session["inference_state"]
        predictor = session["predictor"]
        object_id = requested_object
        if object_id is None:
            session["object_counter"] += 1
            object_id = session["object_counter"]

        # Only one prompt or propagation at a time works on a session's
        # inference state. Prompts arrive one after another, so a lock that is
        # already taken means a concurrent call. It is refused at once instead
        # of waiting here, which would block every session behind the global
        # video_sessions_lock.
        session_lock = session["lock"]
        if not session_lock.acquire(blocking=False):
            return jsonify({"error": "Session is busy; retry shortly"}), 409

    try:
        # A mask prompt (the exact annotated shape) propagates far more
        # faithfully than points. Points (or a box) are the fallback when no
        # mask is given or add_new_mask fails.
        out_obj_ids = out_mask_logits = None
        mask_failure = None
        if mask_b64:
            try:
                mbool = decode_mask(mask_b64).astype(bool)
                _, out_obj_ids, out_mask_logits = predictor.add_new_mask(
                    inference_state=inference_state,
                    frame_idx=frame_idx,
                    obj_id=object_id,
                    mask=mbool,
                )
            except Exception as exc:
                logger.exception("add_new_mask failed; falling back to point prompts")
                mask_failure = exc
                out_obj_ids = out_mask_logits = None
        if out_obj_ids is None:
            # With only a mask and no points or box there is nothing to fall
            # back on: re-raise the real failure (running out of memory, for
            # example) instead of a misleading "give points or a box" error.
            if mask_failure is not None and points is None and box is None:
                raise mask_failure
            _, out_obj_ids, out_mask_logits = predictor.add_new_points_or_box(
                inference_state=inference_state,
                frame_idx=frame_idx,
                obj_id=object_id,
                points=points,
                labels=labels,
                box=box,
            )
        obj_idx = list(out_obj_ids).index(object_id)
        mask = (out_mask_logits[obj_idx, 0] > 0.0).cpu().numpy()

        with vs.video_sessions_lock:
            if object_id not in session["masks"]:
                session["masks"][object_id] = {}
            session["masks"][object_id][frame_idx] = mask
    except IndexError as exc:
        # The predictor indexes the clip's frames, so an index it cannot reach
        # is a frame that is not in the clip.
        logger.exception(f"add_prompt on frame {frame_idx} failed")
        return jsonify({"error": str(exc), "code": FRAME_NOT_IN_CLIP}), 500
    finally:
        session_lock.release()

    polygons = mask_to_polygons(mask)
    return jsonify(
        {
            "success": True,
            "object_id": object_id,
            "frame_idx": frame_idx,
            "polygon": polygons[0] if polygons else [],
            "polygons": polygons,
            "mask": encode_mask(mask),
        }
    )


def _pick_up_of(raw) -> dict[int, dict[int, list]] | None:
    """The shapes a propagation may take as its object on the way, by object
    and frame of the clip: {object id: {frame: [mask or PickUpBox, ...]}} (see
    propagation.pick_from). Given as [{"object_id", "frame_idx", "mask"}], or
    with "box" ([x1, y1, x2, y2] in the frames' pixels) instead of "mask"."""
    if not raw:
        return None
    if not isinstance(raw, list) or len(raw) > MAX_PICK_UP:
        raise ValueError(f"a list of at most {MAX_PICK_UP} shapes is expected")
    out: dict[int, dict[int, list]] = {}
    for item in raw:
        if not isinstance(item, dict):
            raise TypeError("each shape is an object")
        obj, frame = item.get("object_id"), item.get("frame_idx")
        if not (isinstance(obj, int) and isinstance(frame, int)) or obj < 0 or frame < 0:
            raise ValueError("object_id and frame_idx are whole numbers")
        box = item.get("box")
        if box is not None:
            out.setdefault(obj, {}).setdefault(frame, []).append(_box_of(box))
            continue
        mask = item.get("mask")
        if not isinstance(mask, str) or not mask:
            raise ValueError("each shape has a mask or a box")
        try:
            pixels = decode_mask(mask).astype(bool)
        except (ValueError, OSError) as exc:
            raise ValueError("a mask could not be read") from exc
        out.setdefault(obj, {}).setdefault(frame, []).append(pixels)
    return out


def _box_of(raw) -> propagation.PickUpBox:
    """A box to take on the way, from [x1, y1, x2, y2] in either corner order."""
    if (
        not isinstance(raw, list)
        or len(raw) != 4
        or not all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in raw)
        or not all(math.isfinite(v) for v in raw)
    ):
        raise ValueError("a box is [x1, y1, x2, y2]")
    x1, y1, x2, y2 = (float(v) for v in raw)
    return propagation.PickUpBox((min(x1, x2), min(y1, y2), max(x1, x2), max(y1, y2)))


@bp.post("/video/propagate")
def propagate_video():
    if not _video_model_loaded():
        return jsonify({"error": "Video model not loaded", "code": MODEL_NOT_LOADED}), 503
    data = json_body()
    session_id = text_of(data, "session_id", required=True)
    requested_objects = indices_of(data, "object_ids", MAX_PROPAGATED_OBJECTS)
    outline = _outline_settings(data.get("outline"))
    return_polygons = data.get("return_polygons", True)
    # "forward" runs from the clip's first frame to its last; "backward" from
    # the frame the object was prompted on back to the first; "both" from the
    # prompted frame to each end (propagation.propagation_passes).
    direction = data.get("direction", "both")
    if direction not in ("forward", "backward", "both"):
        return jsonify({"error": "direction must be forward, backward or both"}), 400
    try:
        pick_up = _pick_up_of(data.get("pick_up"))
    except (TypeError, ValueError) as exc:
        return jsonify({"error": f"pick_up: {exc}"}), 400
    with vs.video_sessions_lock:
        session = vs.video_sessions.get(session_id)
        if not session:
            return jsonify(
                {"error": "Session not found or expired", "code": SESSION_NOT_FOUND}
            ), 404
        if session.get("propagating"):
            return jsonify({"error": "A propagation is already running for this session"}), 409
        session["last_access"] = time.time()
        object_ids = requested_objects or list(session["masks"].keys())
        if not object_ids:
            return jsonify({"error": "No objects to propagate"}), 400
        session["propagating"] = True
    job_id = str(uuid.uuid4())
    with propagation.prop_jobs_lock:
        propagation.prune_prop_jobs()
        propagation.prop_jobs[job_id] = {
            "job_id": job_id,
            "status": "queued",
            "progress": 0,
            "session_id": session_id,
            "created_at": time.time(),
        }
    Thread(
        target=propagation.run_propagation,
        args=(job_id, session_id, object_ids, direction, return_polygons, outline, pick_up),
        daemon=True,
    ).start()
    logger.info(
        f"Propagation job {job_id} queued for session {session_id} ({len(object_ids)} objects)"
    )
    return jsonify({"job_id": job_id, "status": "queued"}), 202


@bp.post("/video/propagate/cancel/<job_id>")
def propagate_cancel(job_id):
    """Cancel a propagation the client no longer needs (the panel was closed,
    another propagation started, or the user left the sample), so it does not
    run to completion while the jobs queued behind it wait.

    Idempotent and never an error: cancelling a finished job, or a job id the
    service has already pruned, does nothing.
    """
    with propagation.prop_jobs_lock:
        job = propagation.prop_jobs.get(job_id)
        if job is None:
            return jsonify({"success": True, "message": "Job not found"})
        if job["status"] in ("done", "error", "cancelled"):
            return jsonify({"success": True, "message": f"Already {job['status']}"})
        job["cancelled"] = True
        was = job["status"]
    logger.info(f"Propagation {job_id[:8]} cancel requested (was {was})")
    return jsonify({"success": True, "message": "Cancelling"})


@bp.get("/video/propagate/status/<job_id>")
def propagate_status(job_id):
    with propagation.prop_jobs_lock:
        propagation.prune_prop_jobs()
        job = propagation.prop_jobs.get(job_id)
        if job is None:
            return jsonify({"error": "Job not found", "code": JOB_NOT_FOUND}), 404
        # How many propagations must finish before this one starts (0 once it
        # runs), for the "Waiting, 1 ahead" message. A cancelled job is not
        # counted, even before its worker notices the cancellation, because it
        # leaves the queue without running.
        ahead = sum(
            1
            for j in propagation.prop_jobs.values()
            if j["status"] in ("queued", "running")
            and not j.get("cancelled")
            and j["created_at"] < job["created_at"]
        )
        out = dict(job)
        out["ahead"] = ahead
        # A cancelled job's partial results are returned by one status read
        # only (the caller that cancelled it reads them), then dropped.
        if job["status"] == "cancelled":
            job.pop("results", None)
        return jsonify(out)


@bp.post("/video/get_mask")
def get_video_mask():
    data = json_body()
    session_id = text_of(data, "session_id", required=True)
    object_id = index_of(data, "object_id")
    frame_idx = index_of(data, "frame_idx", 0)
    if object_id is None:
        return jsonify({"error": "Missing 'object_id'"}), 400

    with vs.video_sessions_lock:
        session = vs.video_sessions.get(session_id)
        if not session:
            return jsonify(
                {"error": "Session not found or expired", "code": SESSION_NOT_FOUND}
            ), 404
        session["last_access"] = time.time()
        masks = session["masks"].get(object_id, {})
        mask = masks.get(frame_idx)
        if mask is None:
            return jsonify({"error": f"No mask for object {object_id} at frame {frame_idx}"}), 404

    response: dict = {
        "success": True,
        "object_id": object_id,
        "frame_idx": frame_idx,
    }
    if data.get("return_polygon", True):
        polygons = mask_to_polygons(mask)
        response["polygon"] = polygons[0] if polygons else []
        response["polygons"] = polygons
    else:
        response["mask"] = encode_mask(mask)
    return jsonify(response)


@bp.post("/video/close")
def close_video_session():
    data = json_body()
    session_id = text_of(data, "session_id", required=True)
    with vs.video_sessions_lock:
        if session_id in vs.video_sessions:
            vs.destroy_session(session_id, vs.video_sessions[session_id])
            del vs.video_sessions[session_id]
            return jsonify({"success": True})
        return jsonify({"success": True, "message": "Session already closed"})
