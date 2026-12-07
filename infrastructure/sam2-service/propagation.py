"""Propagation jobs: track a session's objects across its clip in a background
thread that the client polls.

Propagating across a clip can take minutes. Run inline, it would occupy a
gunicorn thread for the whole computation, and any proxy between the browser
and here can cut a long-open connection (an AWS load balancer defaults to 60
seconds). So a job runs in a thread and the client polls a short status
route. One lock keeps propagations to one at a time on the GPU, so jobs never
race on a shared video predictor.
"""

from __future__ import annotations

import logging
import math
import time
from dataclasses import dataclass
from threading import Lock

import cv2
import numpy as np
import torch

import gpu_watch
import memory
from error_codes import OUT_OF_MEMORY
from image_utils import encode_mask, mask_to_outlines, mask_to_polygons
from video_sessions import video_sessions, video_sessions_lock

logger = logging.getLogger(__name__)

prop_jobs: dict[str, dict] = {}
prop_jobs_lock = Lock()
# One propagation on the GPU at a time (the fine-tune evaluation takes it too).
prop_active = Lock()

# How long an ended job and its results stay available to be read, in seconds.
PROP_JOB_KEEP_SECONDS = 120


def _prop_set(job_id: str, **patch) -> None:
    with prop_jobs_lock:
        if job_id in prop_jobs:
            prop_jobs[job_id].update(patch)


def prune_prop_jobs() -> None:
    """Drop ended jobs once their grace period is over. The caller must have
    taken prop_jobs_lock."""
    now = time.time()
    stale = [
        jid
        for jid, j in prop_jobs.items()
        if j["status"] in ("done", "error", "cancelled")
        and now - j.get("finished_at", now) > PROP_JOB_KEEP_SECONDS
    ]
    for jid in stale:
        prop_jobs.pop(jid, None)


def _clear_propagating(session_id: str) -> None:
    """Let a session be evicted again once its job is no longer running."""
    with video_sessions_lock:
        sess = video_sessions.get(session_id)
        if sess is not None:
            sess["propagating"] = False
            sess["last_access"] = time.time()


def _cancel_if_asked(job_id: str, **with_fields) -> bool:
    """Mark a job cancelled if its owner asked to cancel it, and return whether
    the job was cancelled."""
    with prop_jobs_lock:
        job = prop_jobs.get(job_id)
        abandoned = bool(job and job.get("cancelled"))
        if abandoned and job is not None:
            job.update(status="cancelled", finished_at=time.time(), **with_fields)
    return abandoned


def tracking_precision():
    """Return a bfloat16 autocast context on a GPU, the precision SAM2 is
    designed for, and full precision on a CPU. On surgical video with two
    objects, bfloat16 runs at 8.4 frames per second against 2.3 in float32,
    with masks 99% identical."""
    return torch.autocast(
        device_type="cuda", dtype=torch.bfloat16, enabled=torch.cuda.is_available()
    )


def propagation_passes(direction: str) -> list[tuple[int | None, bool]]:
    """Return the passes over the clip for a direction, in order, each as
    SAM2's (start_frame_idx, reverse). A start of None means SAM2's default:
    the earliest frame an object was prompted on."""
    if direction == "forward":
        # The Track worker seeds objects on several frames of a chunk, its
        # first frame included, and needs every frame up to the chunk's end.
        return [(0, False)]
    if direction == "backward":
        return [(None, True)]
    # A forward pass that starts before the prompted frame gives empty masks
    # on the frames before the prompt, so "both" starts from the prompted frame
    # and goes each way. The forward pass comes first, so the frames after the
    # prompt get the same masks as in a forward-only run.
    return [(None, False), (None, True)]


#: A shape is taken as the object when the object's mask on the frame before
#: covers this share of the smaller of the two, as a Track run matches a drawn
#: shape to a tracked object (tracking_plan.MIN_OVERLAP in the backend).
PICK_UP_OVERLAP = 0.15


@dataclass(frozen=True)
class PickUpBox:
    """A box the person drew (or a detector found) on a frame further on,
    [x1, y1, x2, y2] in the pixels of the clip's frames. When it is taken, SAM2
    is given the box, as for a box a run starts from, and finds the object
    inside it."""

    box: tuple[float, float, float, float]

    def mask_like(self, current: np.ndarray) -> np.ndarray:
        """The box as a mask on the grid of ``current``, a mask of the frame."""
        height, width = current.shape
        x1, y1, x2, y2 = self.box
        left, top = max(0, math.floor(x1)), max(0, math.floor(y1))
        right, bottom = min(width, math.ceil(x2)), min(height, math.ceil(y2))
        mask = np.zeros((height, width), dtype=bool)
        if right > left and bottom > top:
            mask[top:bottom, left:right] = True
        return mask


def pick_from(current: np.ndarray, shapes: list) -> int | None:
    """The index of the shape on the next frame that is the object whose mask
    on this frame is ``current``, or None. It is the one that overlaps the mask most, by at
    least PICK_UP_OVERLAP of the smaller of the two. When the object is out of
    sight (an empty mask), the only shape on the frame is taken, as a Track run
    gives a shape to an object of its label that is out of sight. A shape is a
    mask or a PickUpBox."""
    area = int(current.sum())
    if area == 0:
        return 0 if len(shapes) == 1 else None
    best, best_share = None, PICK_UP_OVERLAP
    for index, shape in enumerate(shapes):
        if isinstance(shape, PickUpBox):
            shape = shape.mask_like(current)
        elif shape.shape != current.shape:
            shape = (
                cv2.resize(
                    shape.astype(np.uint8),
                    (current.shape[1], current.shape[0]),
                    interpolation=cv2.INTER_NEAREST,
                )
                > 0
            )
        smaller = min(area, int(shape.sum()))
        if smaller == 0:
            continue
        share = int(np.logical_and(current, shape).sum()) / smaller
        if share >= best_share:
            best, best_share = index, share
    return best


def propagated_frames(predictor, inference_state, direction, pick_up=None, picked=None):
    """Yield SAM2's (frame_idx, obj_ids, mask_logits) for each frame the
    direction covers, once per frame, in the order the passes reach them.

    ``pick_up`` holds shapes the person drew on other frames, {object id:
    {frame: [mask or PickUpBox, ...]}}. Before each frame, an object's mask on
    the frame just done is compared with the shapes on the next one
    (pick_from). A shape that is the object is given to SAM2 there, a mask as
    the object's mask and a box as a box prompt, and the pass goes on from that
    frame, so the object follows the person's shape instead of drifting, as in
    a Track run. ``picked`` gets, by object, the frames taken and the index of
    the shape taken on each."""
    seen: set[int] = set()
    for start_frame_idx, reverse in propagation_passes(direction):
        start = start_frame_idx
        while True:
            again = None
            frames = predictor.propagate_in_video(
                inference_state, start_frame_idx=start, reverse=reverse
            )
            try:
                for frame_idx, obj_ids, mask_logits in frames:
                    # Both passes of "both" start on the prompted frame, so it
                    # is yielded only once.
                    if frame_idx not in seen:
                        seen.add(frame_idx)
                        yield frame_idx, obj_ids, mask_logits
                    following = frame_idx - 1 if reverse else frame_idx + 1
                    if not pick_up or following in seen:
                        continue
                    taken = _take(pick_up, following, obj_ids, mask_logits)
                    if taken:
                        again = following
                        break
            finally:
                frames.close()
            if again is not None:
                for obj_id, index in taken:
                    shape = pick_up[obj_id][again][index]
                    if isinstance(shape, PickUpBox):
                        predictor.add_new_points_or_box(
                            inference_state=inference_state,
                            frame_idx=again,
                            obj_id=obj_id,
                            points=None,
                            labels=None,
                            box=np.array(shape.box, dtype=np.float32),
                        )
                    else:
                        predictor.add_new_mask(
                            inference_state=inference_state,
                            frame_idx=again,
                            obj_id=obj_id,
                            mask=shape,
                        )
                    if picked is not None:
                        picked.setdefault(obj_id, {})[again] = index
            if again is None:
                break
            start = again


def _take(pick_up, frame_idx, obj_ids, mask_logits) -> list:
    """The (object id, shape index) pairs to give SAM2 on ``frame_idx``, from
    each object's mask on the frame before."""
    taken = []
    for i, obj_id in enumerate(obj_ids):
        shapes = pick_up.get(obj_id, {}).get(frame_idx)
        if not shapes:
            continue
        current = (mask_logits[i, 0].float() > 0.0).cpu().numpy()
        index = pick_from(current, shapes)
        if index is not None:
            taken.append((obj_id, index))
    return taken


def run_propagation(
    job_id, session_id, object_ids, direction, return_polygons, outline=None, pick_up=None
):
    # A job cancelled before its turn is skipped, so it does not delay the jobs
    # queued behind it or spend compute on a result nobody is waiting for.
    if _cancel_if_asked(job_id):
        _clear_propagating(session_id)
        logger.info(f"Propagation {job_id[:8]} was cancelled before it started")
        return

    # A queued job waits here without keeping any HTTP connection open.
    with prop_active:
        if _cancel_if_asked(job_id):
            _clear_propagating(session_id)
            return
        _prop_set(job_id, status="running")
        try:
            with video_sessions_lock:
                session = video_sessions.get(session_id)
                if not session:
                    raise RuntimeError("Session not found or expired")
                inference_state = session["inference_state"]
                predictor = session["predictor"]
                frame_indices = session["frame_indices"]
                session_lock = session["lock"]
            results: dict = {str(obj_id): {} for obj_id in object_ids}
            # Looked up for every object on every frame.
            wanted = frozenset(object_ids)
            total = len(frame_indices) or 1
            processed = 0
            last_pct = -1
            # The frames where a shape the person drew was taken as the object.
            picked: dict[int, dict[int, int]] = {}
            # Acquiring the session lock waits for a prompt that is still being
            # added, so that prompt is propagated too.
            with session_lock, tracking_precision():
                for frame_idx, obj_ids, mask_logits in propagated_frames(
                    predictor, inference_state, direction, pick_up, picked
                ):
                    if (
                        _store_frame(
                            job_id,
                            session_id,
                            session,
                            wanted,
                            frame_idx,
                            obj_ids,
                            mask_logits,
                            frame_indices,
                            results,
                            return_polygons,
                            outline,
                        )
                        is None
                    ):
                        return  # the finally below has nothing left to clear
                    processed += 1
                    # Counted against all the clip's frames, so the percentage
                    # rises once across all passes, not once per pass.
                    pct = min(100, processed * 100 // total)
                    # Checked on every frame, so a cancelled job frees the queue
                    # within about one frame. The results so far are returned
                    # with the cancellation, because a tracking run that is
                    # stopped keeps them.
                    if _cancel_if_asked(job_id, results=results, num_frames=processed):
                        logger.info(f"Propagation {job_id[:8]} cancelled at {pct}%")
                        return  # the finally below clears `propagating`
                    # Progress once per whole-percent change.
                    if pct != last_pct:
                        _prop_set(job_id, progress=pct)
                        last_pct = pct
                        # Count progress as session activity. The client polls
                        # the job, not the session, so otherwise the session
                        # could be removed as idle the moment the job ends,
                        # before the masks are accepted.
                        session["last_access"] = time.time()
            _prop_set(
                job_id,
                status="done",
                results=results,
                # By object, the frames (as numbered in the video) where one of
                # the person's own shapes was taken as the object, and the
                # index of that shape among the ones given for the frame.
                picked={
                    str(obj_id): {
                        str(frame_indices[f] if f < len(frame_indices) else f): index
                        for f, index in sorted(frames.items())
                    }
                    for obj_id, frames in picked.items()
                },
                num_frames=len(frame_indices),
                finished_at=time.time(),
            )
            logger.info(f"Propagation job {job_id} complete (session {session_id})")
        except Exception as e:
            with video_sessions_lock:
                gone = video_sessions.get(session_id) is None
            if gone:
                # The session was closed while the job ran, so the job failed
                # inside the predictor. Report a cancellation, not an error.
                logger.info(f"Propagation {job_id[:8]} stopped: its session was closed")
                _prop_set(job_id, status="cancelled", finished_at=time.time())
            else:
                logger.exception("Propagation job failed")
                gpu_watch.check_after(e)
                # The code lets the backend tell a lack of memory, which fewer
                # frames may avoid, apart from other failures.
                # The exception's own text (logged above) can name the GPU, its
                # memory and other processes, so the page gets a fixed message.
                if memory.is_out_of_memory(e):
                    error, code = "The AI service ran out of memory.", {"code": OUT_OF_MEMORY}
                else:
                    error, code = "The propagation failed on the AI service.", {}
                _prop_set(job_id, status="error", error=error, finished_at=time.time(), **code)
        finally:
            with video_sessions_lock:
                s = video_sessions.get(session_id)
                if s:
                    s.pop("propagating", None)


def _store_frame(
    job_id,
    session_id,
    session,
    object_ids,
    frame_idx,
    obj_ids,
    mask_logits,
    frame_indices,
    results,
    return_polygons,
    outline=None,
):
    """Store one frame's masks in the session and in ``results``. Returns None
    when the session has been closed, else True."""
    for i, obj_id in enumerate(obj_ids):
        if obj_id not in object_ids:
            continue
        # .float(): numpy cannot take half-precision numbers.
        mask = (mask_logits[i, 0].float() > 0.0).cpu().numpy()
        with video_sessions_lock:
            # /video/close does not wait for a running job: a session closed
            # meanwhile has no masks dict left to store into.
            closed = video_sessions.get(session_id) is not session
            if not closed:
                session["masks"].setdefault(obj_id, {})[frame_idx] = mask
        if closed:
            _prop_set(job_id, status="cancelled", finished_at=time.time())
            logger.info(f"Propagation {job_id[:8]} stopped: its session was closed")
            return None
        # The mask's area in pixels. It is sent separately because outlines
        # leave out the smallest parts, so a small object can have an area but
        # no outline.
        frame_result: dict = {"area": int(mask.sum())}
        if return_polygons:
            # A tracking run passes its own outline settings; the editor uses
            # the default.
            polygons = (
                mask_to_outlines(mask, outline["epsilon_factor"], outline["min_area"])
                if outline
                else mask_to_polygons(mask)
            )
            frame_result["polygon"] = polygons[0] if polygons else []
            frame_result["polygons"] = polygons
        else:
            frame_result["mask"] = encode_mask(mask)
        actual = frame_indices[frame_idx] if frame_idx < len(frame_indices) else frame_idx
        results[str(obj_id)][str(actual)] = frame_result
    return True


def activity() -> dict:
    """Return the running job's percentage and how many jobs are queued behind
    it, for the editor's stats bar."""
    with prop_jobs_lock:
        running = next((j for j in prop_jobs.values() if j["status"] == "running"), None)
        queued = sum(
            1 for j in prop_jobs.values() if j["status"] == "queued" and not j.get("cancelled")
        )
    return {
        "active": running is not None,
        "progress": running.get("progress", 0) if running else 0,
        "queued": queued,
    }
