"""Video propagation sessions, and how many frames a new session can have.

A session keeps a clip's frames (written to disk for SAM2's video predictor),
its inference state and the masks found so far."""

from __future__ import annotations

import logging
import os
import shutil
import time
from threading import Lock

import torch

import memory
import model_loading

logger = logging.getLogger(__name__)

video_sessions: dict[str, dict] = {}
video_sessions_lock = Lock()
SESSION_TTL_SECONDS = 600

# Absolute ceiling on frames in a single video session. The working limit is
# computed per request from the video's frame size and the memory free at that
# moment (see video_frame_cap); this ceiling only limits the case where memory
# would allow a range so long that nobody could review the result.
MAX_VIDEO_FRAMES = int(os.environ.get("SAM2_MAX_VIDEO_FRAMES", "1000"))

# Safety factor on the per-frame estimate below. It covers costs the estimate
# leaves out because they do not grow with the frame count: the model's
# rolling memory bank, decoding buffers and allocator overhead.
FRAME_MEM_SAFETY = 1.25


def _per_frame_mb(width: int, height: int) -> tuple[float, float]:
    """Estimated (RAM, VRAM) cost in MB of ONE frame in a video session.

    Two allocations, both proportional to frame count:
      * the float32 model-input tensor at the model's square input size
        (VRAM on a GPU, RAM on a CPU),
      * the per-object output masks the session keeps (about two objects' worth).
    """
    side = model_loading.model_input_side()
    tensor_mb = side * side * 3 * 4 / 2**20
    masks_mb = width * height * 2 / 2**20
    if torch.cuda.is_available():
        return masks_mb * FRAME_MEM_SAFETY, tensor_mb * FRAME_MEM_SAFETY
    return (masks_mb + tensor_mb) * FRAME_MEM_SAFETY, 0.0


def video_frame_cap(width: int, height: int) -> dict:
    """Return how many frames of width x height a NEW video session could have
    right now.

    This is not a constant. It depends on the machine (VRAM on GPU, RAM on
    CPU), on the video (bigger frames cost more per frame), and on what else
    is running (idle sessions count as reclaimable, because /video/init evicts
    them on demand; a propagating session does not). MAX_VIDEO_FRAMES is an
    upper ceiling on top of that.
    """
    ram_per, vram_per = _per_frame_mb(width, height)

    # Idle sessions would be evicted to make room, so their memory is available
    # in practice even though it is not free right now.
    reclaim_ram = reclaim_vram = 0.0
    with video_sessions_lock:
        for s in video_sessions.values():
            if s.get("propagating") or not s.get("frame_count"):
                continue
            s_ram, s_vram = _per_frame_mb(*s["frame_size"])
            reclaim_ram += s["frame_count"] * s_ram
            reclaim_vram += s["frame_count"] * s_vram

    cap = float(MAX_VIDEO_FRAMES)
    limiting = "config"
    if ram_per > 0:
        cap_ram = (memory.free_ram_mb() - memory.MIN_FREE_RAM_MB + reclaim_ram) / ram_per
        if cap_ram < cap:
            cap, limiting = cap_ram, "ram"
    free_vram = memory.free_vram_mb()
    if vram_per > 0 and free_vram != float("inf"):
        cap_vram = (free_vram - memory.MIN_FREE_VRAM_MB + reclaim_vram) / vram_per
        if cap_vram < cap:
            cap, limiting = cap_vram, "vram"

    return {
        "max_frames": max(0, int(cap)),
        "ceiling": MAX_VIDEO_FRAMES,
        "limiting": limiting,
        "per_frame_ram_mb": round(ram_per, 2),
        "per_frame_vram_mb": round(vram_per, 2),
    }


def destroy_session(session_id: str, session: dict) -> None:
    """Release all resources a video session has."""
    temp_dir = session.get("temp_dir")
    if temp_dir and os.path.exists(temp_dir):
        try:
            shutil.rmtree(temp_dir)
        except OSError as e:
            logger.error(f"Failed to remove temp directory {temp_dir}: {e}")
    # Release references so Python + CUDA can free memory
    session.pop("inference_state", None)
    session.pop("masks", None)
    memory.empty_gpu_cache()
    logger.info(f"Destroyed video session {session_id}")


def cleanup_expired_sessions() -> int:
    current_time = time.time()
    expired = []
    with video_sessions_lock:
        for session_id, session in video_sessions.items():
            # A propagating session never expires: its job updates last_access
            # only as it advances, and expiring it would delete the frames and
            # the mask dict while the job thread still uses them.
            if session.get("propagating"):
                continue
            if current_time - session.get("last_access", 0) > SESSION_TTL_SECONDS:
                expired.append(session_id)
        for session_id in expired:
            destroy_session(session_id, video_sessions[session_id])
            del video_sessions[session_id]
    return len(expired)


def active_sessions() -> int:
    with video_sessions_lock:
        return len(video_sessions)
