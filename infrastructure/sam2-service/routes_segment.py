"""Click-to-segment routes: segment one frame from points or a box, with a
pooled image predictor (predictor_pool) or a fine-tuned model."""

from __future__ import annotations

import logging
import time
import uuid

import numpy as np
from flask import Blueprint, jsonify

import finetune
import model_loading
import predictor_pool
from error_codes import AI_BUSY, MODEL_NOT_FOUND
from http_helpers import (
    base_model_of,
    frame_size,
    image_of,
    json_body,
    model_not_loaded,
    prompt_box,
    prompt_labels,
    prompt_points,
    text_of,
)
from image_utils import (
    clean_mask,
    decode_image,
    encode_mask,
    get_image_hash,
    mask_to_polygons,
    union_outlines,
)

logger = logging.getLogger(__name__)

bp = Blueprint("segment", __name__)

# The most pixels one /masks/union request may draw, over all its frames: a
# few hundred full-HD frames, more than a tracking chunk sends.
MAX_UNION_PIXELS = 600_000_000


def _memory_full():
    """The "busy, retry" answer when there is no memory for another
    predictor, with the seconds to wait before trying again."""
    return (
        jsonify(
            {
                "error": "AI service is at memory capacity. Please retry shortly.",
                "code": AI_BUSY,
                "retry_after": 5,
            }
        ),
        503,
    )


@bp.errorhandler(finetune.NoRoom)
def _no_room_for_finetuned(_exc):
    return _memory_full()


@bp.post("/session/release")
def release_session():
    data = json_body()
    session_id = text_of(data, "session_id", required=True)
    idx = predictor_pool.release(session_id)
    if idx is None:
        return jsonify({"success": True, "message": "Session not found (already released)"})
    logger.info(f"Released predictor {idx} from session {session_id}")
    return jsonify({"success": True, "message": f"Session {session_id} released"})


def _acquire_predictor(data: dict):
    """Common preamble for every /segment endpoint: ensure the requested base
    model is loaded and lease the session's pooled predictor.

    Returns ``(session_id, idx, entry, error)`` where exactly one of ``entry``
    and ``error`` (a ready Flask response tuple) is set. The frame's hash is
    stashed on ``data`` as ``_image_hash`` so the caller's ensure_embedding does
    not repeat the work.
    """
    base_model = base_model_of(data)
    # The caller always names the lease (session_id) and releases it when done.
    # A lease without a name could never be released, so it would keep its
    # predictor until it expires.
    session_id = text_of(data, "session_id", required=True)
    image_data = image_of(data)
    if not model_loading.load_base("image", base_model):
        return None, None, None, model_not_loaded("Model", base_model)
    # Hash the frame before choosing a predictor, so the pool can hand back the
    # one that already has it; passed on to ensure_embedding.
    wanted_hash = get_image_hash(image_data)
    data["_image_hash"] = wanted_hash
    # A session gets a new predictor (its first, or one of another base model)
    # only if its image decodes, so a broken or oversized image cannot occupy a
    # predictor for a whole lease. The image is decoded here once and passed on
    # to ensure_embedding.
    if not predictor_pool.has_lease(session_id, base_model):
        data["_decoded"] = decode_image(image_data)
    idx, entry = predictor_pool.get_or_create_predictor_for_session(
        session_id, base_model, wanted_hash
    )
    if entry is None:
        return None, None, None, _memory_full()
    return session_id, idx, entry, None


def _embed(entry: dict, data: dict, session_id: str) -> bool:
    """Call ensure_embedding with the hash and decoded image that
    _acquire_predictor prepared."""
    return predictor_pool.ensure_embedding(
        entry, data["image"], session_id, data.get("_image_hash"), decoded=data.get("_decoded")
    )


def _best_mask_response(masks, scores, data: dict, **extra):
    """Best-of-multimask selection plus the response envelope every /segment
    endpoint shares, including the polygon-vs-mask payload branch."""
    best_idx = np.argmax(scores)
    best_mask = masks[best_idx]
    response = {
        "success": True,
        "score": float(scores[best_idx]),
        "mask_shape": list(best_mask.shape),
        **extra,
    }
    if data.get("return_polygon", True):
        polygons = mask_to_polygons(best_mask)
        response["polygons"] = polygons
        response["polygon"] = polygons[0] if polygons else []
    else:
        response["mask"] = encode_mask(best_mask)
    return jsonify(response)


@bp.post("/segment/point")
def segment_point():
    t_start = time.time()
    data = json_body()
    image = image_of(data)
    if "points" not in data:
        return jsonify({"error": "Missing 'points' field"}), 400

    points = prompt_points(data["points"])
    labels = prompt_labels(data.get("labels"), len(points))

    # When the caller names a fine-tuned model, that model's own cached
    # predictor is used, outside the pool and its per-session embeddings.
    ft_model_id = text_of(data, "finetune_model_id")
    if ft_model_id:
        out = finetune.predict_with_model(ft_model_id, decode_image(image), points, labels)
        if out is None:
            return jsonify({"error": "Fine-tuned model not found", "code": MODEL_NOT_FOUND}), 404
        best_mask, best_score = out
        return _best_mask_response(
            [best_mask],
            [best_score],
            data,
            cached=False,
            compute_time_ms=round((time.time() - t_start) * 1000, 1),
            device=model_loading.DEVICE,
            finetuned=True,
            session_id=text_of(data, "session_id") or str(uuid.uuid4()),
        )

    session_id, predictor_idx, predictor_entry, err = _acquire_predictor(data)
    if err is not None:
        return err

    with predictor_entry["lock"]:
        predictor = predictor_entry["predictor"]
        cached = _embed(predictor_entry, data, session_id)
        masks, scores, _ = predictor.predict(
            point_coords=points, point_labels=labels, multimask_output=True
        )
        return _best_mask_response(
            masks,
            scores,
            data,
            cached=cached,
            session_id=session_id,
            predictor_index=predictor_idx,
            compute_time_ms=round((time.time() - t_start) * 1000, 1),
            device=model_loading.DEVICE,
        )


@bp.post("/masks/union")
def masks_union():
    """Merge overlapping outlines into one set of outlines per frame.

    Used for shapes of one label that lie one inside the other, which become
    one shape. No model is involved."""
    data = json_body()
    # Each frame's outlines are drawn into a full-size image, so the size is
    # bounded, and so is the number of frames of that size.
    size = frame_size(data.get("width"), data.get("height"))
    try:
        epsilon, min_area = float(data["epsilon_factor"]), float(data["min_area"])
    except (KeyError, TypeError, ValueError, OverflowError):
        return jsonify({"error": "epsilon_factor and min_area must be numbers"}), 400
    if not (0 <= epsilon < 1 and 0 <= min_area <= size[0] * size[1]):
        return jsonify(
            {"error": "epsilon_factor must be from 0 to 1, and min_area from 0 to the frame's area"}
        ), 400
    frames = data.get("frames")
    if not isinstance(frames, list) or not all(
        isinstance(rings, list) and all(isinstance(r, list) for r in rings) for rings in frames
    ):
        return jsonify({"error": "frames must be a list of lists of outlines"}), 400
    drawn = sum(1 for rings in frames if rings)
    if drawn * size[0] * size[1] > MAX_UNION_PIXELS:
        return jsonify({"error": "Too many frames of this size at once."}), 400
    try:
        out = [union_outlines(rings, size, epsilon, min_area) if rings else [] for rings in frames]
    except (TypeError, ValueError, OverflowError):
        return jsonify({"error": "Each outline must be a list of [x, y] points"}), 400
    return jsonify({"frames": out})


def _refined_mask(predictor, own, points, labels):
    """Segment an image the predictor has already embedded, in two passes.

    The first pass uses only the object's own (positive) points. The second
    uses all points, positive and negative, starting from the best mask of the
    first pass. Returns the best mask of the second pass."""
    _, scores, logits = predictor.predict(
        point_coords=own,
        point_labels=np.ones(len(own), dtype=np.int32),
        multimask_output=True,
    )
    start = logits[np.argmax(scores), :, :]
    masks, scores, _ = predictor.predict(
        point_coords=points,
        point_labels=labels,
        mask_input=start[None, :, :],
        multimask_output=True,
    )
    return masks[np.argmax(scores)]


@bp.post("/segment/keyframe")
def segment_keyframe():
    """Segment a keyframe from points, in two passes (see _refined_mask).

    The two passes get far better masks from a few points than one. Connected
    regions smaller than min_area are removed."""
    data = json_body()
    image = image_of(data)
    if not data.get("points"):
        return jsonify({"error": "Missing 'points' field"}), 400
    own = prompt_points(data["points"])
    others = prompt_points(data.get("negatives") or [], "negatives", allow_empty=True)
    points = np.concatenate([own, others], axis=0)
    labels = np.concatenate(
        [np.ones(len(own), dtype=np.int32), np.zeros(len(others), dtype=np.int32)]
    )
    try:
        min_area = float(data.get("min_area", 0))
    except (TypeError, ValueError, OverflowError):
        return jsonify({"error": "min_area must be a number"}), 400

    ft_model_id = text_of(data, "finetune_model_id")
    if ft_model_id:
        found = finetune.use_model(
            ft_model_id,
            decode_image(image),
            lambda predictor: _refined_mask(predictor, own, points, labels),
        )
        if found is None:
            return jsonify({"error": "Fine-tuned model not found", "code": MODEL_NOT_FOUND}), 404
        return jsonify({"success": True, "mask": encode_mask(clean_mask(found, min_area))})

    session_id, _idx, predictor_entry, err = _acquire_predictor(data)
    if err is not None:
        return err
    with predictor_entry["lock"]:
        _embed(predictor_entry, data, session_id)
        found = _refined_mask(predictor_entry["predictor"], own, points, labels)
    best = clean_mask(found, min_area)
    return jsonify({"success": True, "session_id": session_id, "mask": encode_mask(best)})


@bp.post("/segment/box")
def segment_box():
    data = json_body()
    image_of(data)
    if "box" not in data:
        return jsonify({"error": "Missing 'box' field"}), 400
    box = prompt_box(data["box"])

    session_id, predictor_idx, predictor_entry, err = _acquire_predictor(data)
    if err is not None:
        return err

    with predictor_entry["lock"]:
        _embed(predictor_entry, data, session_id)
        masks, scores, _ = predictor_entry["predictor"].predict(box=box, multimask_output=True)
        return _best_mask_response(
            masks, scores, data, session_id=session_id, predictor_index=predictor_idx
        )


@bp.post("/segment/combined")
def segment_combined():
    data = json_body()
    image_of(data)
    point_coords = None
    point_labels = None
    box = None
    if data.get("points"):
        point_coords = prompt_points(data["points"])
        point_labels = prompt_labels(data.get("labels"), len(point_coords))
    if data.get("box"):
        box = prompt_box(data["box"])

    session_id, predictor_idx, predictor_entry, err = _acquire_predictor(data)
    if err is not None:
        return err

    with predictor_entry["lock"]:
        _embed(predictor_entry, data, session_id)
        masks, scores, _ = predictor_entry["predictor"].predict(
            point_coords=point_coords,
            point_labels=point_labels,
            box=box,
            multimask_output=True,
        )
        return _best_mask_response(
            masks, scores, data, session_id=session_id, predictor_index=predictor_idx
        )
