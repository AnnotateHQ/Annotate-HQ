"""When AI was last used from the editor, so that trainings go after the people
using it.

Every request of AI Segment, Propagate, Track and Detect notes the time
(app.py: the routes under EDITOR_ROUTES). Track and Detect runs come from the
backend's workers, through the same routes, so they count as well. A training
starts, and goes on after each batch, only once none of these routes has been
called for IDLE_SECONDS (jobs.wait_for_people).
"""

from __future__ import annotations

import os
import threading
import time

#: How long without AI use from the editor before a training starts or goes
#: on. Three minutes by default; SAM2_TRAINING_IDLE_SECONDS changes it.
IDLE_SECONDS = float(os.environ.get("SAM2_TRAINING_IDLE_SECONDS", "180"))

#: The routes that are AI used from the editor (path prefixes). Training,
#: model lists, statistics and session releases are not.
EDITOR_ROUTES = (
    "/segment/",
    "/video/init",
    "/video/add_prompt",
    "/video/propagate",
    "/detector/detect",
)

_lock = threading.Lock()
_last: float | None = None


def is_editor_route(path: str) -> bool:
    """Return whether a request to ``path`` is AI used from the editor."""
    return path.startswith(EDITOR_ROUTES)


def note(now: float | None = None) -> None:
    """Note that AI is being used from the editor now."""
    global _last
    with _lock:
        _last = time.monotonic() if now is None else now


def in_use(now: float | None = None) -> bool:
    """Return whether AI was used from the editor in the last IDLE_SECONDS."""
    with _lock:
        last = _last
    if last is None:
        return False
    return (time.monotonic() if now is None else now) - last < IDLE_SECONDS


def idle_text() -> str:
    """IDLE_SECONDS as the training view says it: "3 minutes", "20 seconds"."""
    seconds = round(IDLE_SECONDS)
    if seconds >= 60 and seconds % 60 == 0:
        minutes = seconds // 60
        return f"{minutes} minute{'s' if minutes != 1 else ''}"
    return f"{seconds} second{'s' if seconds != 1 else ''}"


def forget() -> None:
    """Forget the last use (tests)."""
    global _last
    with _lock:
        _last = None
