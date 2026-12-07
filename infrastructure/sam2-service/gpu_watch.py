"""Start a new worker when the GPU stops working.

After some CUDA failures (the driver resetting the GPU, an illegal memory
access), every later CUDA call in the same process fails with the same error.
The process cannot recover from that: each request would fail while /health
still said the service was healthy. So after an error on the GPU, a tiny GPU
operation tells whether the device still works. When it does not, /health
reports that the service is restarting and the worker process exits a few
seconds later; gunicorn then starts a new worker with a fresh CUDA context
(without gunicorn, Docker's restart policy starts the container again).
"""

import logging
import os
import threading

import torch

import memory

logger = logging.getLogger(__name__)

# Seconds between finding the GPU unusable and exiting: time for the failed
# request's reply and the jobs' error states to be written.
EXIT_DELAY_S = 3.0

# What people read while the worker restarts.
RESTARTING = "The GPU stopped working, so the AI service is restarting. Try again in a minute."

_lock = threading.Lock()
_lost: str | None = None


def lost() -> str | None:
    """The error that made the GPU unusable, or None while it works."""
    with _lock:
        return _lost


def check_after(exc: BaseException) -> bool:
    """After a failure, find out whether the GPU still works. When it does not,
    record it and start the worker's exit. Returns True when the GPU is
    unusable."""
    if lost() is not None:
        return True
    # Running out of memory leaves the device usable.
    if not torch.cuda.is_available() or memory.is_out_of_memory(exc):
        return False
    try:
        _probe()
    except Exception as probe_error:  # noqa: BLE001 any failure of the probe means the device is unusable
        _mark_lost(probe_error)
        return True
    return False


def _probe() -> None:
    """Run a tiny operation on the GPU and wait for it; raises when the device
    no longer works."""
    torch.zeros(1, device="cuda").add_(1)
    torch.cuda.synchronize()


def _mark_lost(error: BaseException) -> None:
    global _lost
    with _lock:
        if _lost is not None:
            return
        _lost = str(error) or type(error).__name__
    logger.critical(
        "The GPU stopped working (%s); the worker exits in %.0f s so that a new one starts",
        _lost,
        EXIT_DELAY_S,
    )
    _schedule_exit()


def _schedule_exit() -> None:
    timer = threading.Timer(EXIT_DELAY_S, _exit)
    timer.daemon = True
    timer.start()


def _exit() -> None:
    # A normal exit would wait for the job threads, whose CUDA calls can no
    # longer finish. Exit code 1 makes gunicorn start a new worker (codes 3
    # and 4 would stop gunicorn itself).
    os._exit(1)
