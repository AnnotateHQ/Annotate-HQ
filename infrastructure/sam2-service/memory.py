"""Free memory measurements, and the minimum amounts of memory kept free.

Concurrency is limited by free memory. A new image predictor or video session
is admitted only while free VRAM and free RAM are both at or above their
minimum (the "floor"). Otherwise the service evicts idle sessions and, if that
is not enough, returns "busy, retry" (503) instead of running out of memory.
Setting a floor to 0 turns its guard off. The image predictor pool also has a
fixed ceiling (predictor_pool.MAX_IMAGE_PREDICTORS).
"""

from __future__ import annotations

import logging
import os
from pathlib import Path

import psutil
import torch

logger = logging.getLogger(__name__)


_MB = 1024 * 1024
# Where Linux shows the container's own memory limit and use (cgroup v2, which
# Docker uses on current systems).
_CGROUP = Path("/sys/fs/cgroup")


def _container_ram_mb() -> tuple[float, float] | None:
    """Return the container's memory limit and how much of it is still free,
    in MB, or None when the container has no limit (or the system does not
    say).

    A compose mem_limit applies to the container only, while psutil reports
    the whole machine. Without this, the guard would see the machine's free
    memory and keep admitting sessions until the kernel stopped the container
    at its limit. Page cache the kernel can drop (inactive_file) counts as
    free, as it does in psutil's figure.
    """
    try:
        raw = (_CGROUP / "memory.max").read_text().strip()
        if raw == "max":
            return None
        limit = int(raw)
        used = int((_CGROUP / "memory.current").read_text())
        for line in (_CGROUP / "memory.stat").read_text().splitlines():
            key, _, value = line.partition(" ")
            if key == "inactive_file":
                used -= int(value)
                break
    except (OSError, ValueError):
        return None
    return limit / _MB, max(0, limit - used) / _MB


def _total_ram_mb() -> float:
    """Total RAM in MB: the machine's, or the container's limit when lower."""
    total = psutil.virtual_memory().total / _MB
    container = _container_ram_mb()
    return min(total, container[0]) if container else total


def _total_vram_mb() -> float:
    """Total GPU memory in MB, or 0 on CPU / when the query fails."""
    if not torch.cuda.is_available():
        return 0.0
    try:
        _, total_bytes = torch.cuda.mem_get_info()
        return total_bytes / (1024 * 1024)
    except Exception:  # noqa: BLE001 a failed CUDA query counts as no GPU
        return 0.0


def _memory_floor_mb(env_name: str, total_mb: float, share: float, lo: int, hi: int) -> int:
    """Return how much memory to keep free, as a share of the machine's capacity.

    An explicit environment variable always wins, including "0", which is the
    documented way to turn a guard off.

    Otherwise the floor scales with the hardware, because a fixed number fits
    only one machine size: 1000 MB is most of the headroom on an 8 GB machine
    and negligible on a 64 GB one, and it is rarely retuned per deployment. The
    share is bounded at both ends because the floor protects the peak memory of
    ONE session, which depends on the model rather than on the machine. An
    unbounded percentage would reserve far too much on a large host and still
    too little on a small one.
    """
    raw = os.environ.get(env_name)
    if raw is not None and raw.strip() != "":
        try:
            return int(raw)
        except ValueError:
            # A typo in .env must not take the service down. This runs at import
            # time, where an exception kills gunicorn's worker before it binds,
            # and `restart: always` then turns one bad character into a crash
            # loop while the rest of the stack still looks healthy.
            logger.warning(
                "%s=%r is not a number; using the computed default instead", env_name, raw
            )
    if total_mb <= 0:
        return lo
    return int(max(lo, min(hi, total_mb * share)))


# 15% of total memory, at least 1 GB and at most 4 GB. On a 16 GB machine that
# is about 2.4 GB. This matters on hosts without swap (EC2 images have none by
# default): there, running out of RAM brings the OOM killer, which ends the
# process without warning.
MIN_FREE_VRAM_MB = _memory_floor_mb("SAM2_MIN_FREE_VRAM_MB", _total_vram_mb(), 0.15, 1000, 4000)
MIN_FREE_RAM_MB = _memory_floor_mb("SAM2_MIN_FREE_RAM_MB", _total_ram_mb(), 0.15, 1000, 4000)


def free_vram_mb() -> float:
    """Free GPU memory in MB. Returns +inf on CPU or if the query fails, so the
    headroom check never blocks when there's no GPU to run out of."""
    if not torch.cuda.is_available():
        return float("inf")
    try:
        free_bytes, _ = torch.cuda.mem_get_info()
        return free_bytes / (1024 * 1024)
    except Exception:  # noqa: BLE001 a failed CUDA query counts as no GPU
        return float("inf")


def empty_gpu_cache() -> None:
    """Give the GPU memory torch keeps cached back to the device. For cleanup
    code: a failure is logged, not raised, so that the cleanup after it (a
    training slot released, a folder removed) still runs when the GPU no
    longer works."""
    if not torch.cuda.is_available():
        return
    try:
        torch.cuda.empty_cache()
    except Exception:
        # The device may be unusable; the caller's cleanup must go on.
        logger.warning("Could not empty the GPU cache", exc_info=True)


def free_ram_mb() -> float:
    """Free RAM in MB: the machine's, or what is left under the container's
    limit when that is less."""
    free = psutil.virtual_memory().available / _MB
    container = _container_ram_mb()
    return min(free, container[1]) if container else free


def has_memory_headroom() -> bool:
    """True if there is enough free VRAM *and* RAM to allocate another predictor
    or video session right now."""
    vram_ok = MIN_FREE_VRAM_MB <= 0 or free_vram_mb() >= MIN_FREE_VRAM_MB
    ram_ok = MIN_FREE_RAM_MB <= 0 or free_ram_mb() >= MIN_FREE_RAM_MB
    return vram_ok and ram_ok


def is_out_of_memory(exc: BaseException) -> bool:
    """Whether a failure is the device running out of memory. PyTorch raises
    its OutOfMemoryError for CUDA, but some of its other devices report the
    same failure as a plain RuntimeError that says so only in its text."""
    return isinstance(exc, torch.cuda.OutOfMemoryError) or (
        isinstance(exc, RuntimeError) and "out of memory" in str(exc).lower()
    )
