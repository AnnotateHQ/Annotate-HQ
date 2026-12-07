"""Training jobs: SAM2 fine-tunes and YOLOX detectors.

Both kinds keep their jobs in a JobRegistry of the same shape, and both use
the single training slot: the service trains one model at a time, on one GPU.
People using AI from the editor go first: a training waits to start, and
pauses between batches, while they do (wait_for_people).
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable

import editor_use

#: The states in which a run can still be stopped: every state until its model
#: is recorded, including the comparison against the base model.
STOPPABLE = ("queued", "building", "training", "evaluating")
_ENDED = ("done", "error", "cancelled")
#: How long an ended job stays readable before it is pruned.
KEEP_SECONDS = 3600

#: Acquired for the whole of a training run (SAM2 or detector), so that only
#: one model trains at a time.
TRAINING_SLOT = threading.Lock()

#: How often a training waiting for the people using AI looks again.
WAIT_CHECK_SECONDS = 2.0
#: What a training says while it waits, before it starts or between batches.
WAITING_MESSAGES = {
    "start": "Waiting: AI is in use in the editor. Training starts after {idle} without AI use.",
    "pause": "Paused: AI is in use in the editor. Training goes on after {idle} without AI use.",
}
_waiting_lock = threading.Lock()
_waiting: set[str] = set()


def training_now() -> bool:
    """Return whether a model is training now (SAM2 or detector).

    It reads the training slot rather than the job list, because the slot is
    taken for as long as the training runs. A training waiting for the people
    using AI does not count."""
    with _waiting_lock:
        waiting = bool(_waiting)
    return TRAINING_SLOT.locked() and not waiting


def wait_for_people(
    registry: JobRegistry,
    job_id: str,
    when: str,
    on_wait: Callable[[], None] | None = None,
) -> bool:
    """Wait while AI is in use from the editor (editor_use.in_use), before a
    training starts (``when`` = "start") or between two of its batches
    ("pause"). The job's message says so meanwhile, and ``waiting`` is set to
    ``when``; each pause adds one to ``pauses``. ``on_wait`` runs once the wait
    begins (to free GPU memory the training does not need meanwhile).

    Returns False when the training is cancelled during the wait. A request to
    stop and keep the best so far ends the wait, and the caller stops."""
    if not editor_use.in_use():
        return True
    job = registry.get(job_id) or {}
    before = job.get("message")
    registry.set(
        job_id,
        waiting=when,
        message=WAITING_MESSAGES[when].format(idle=editor_use.idle_text()),
        pauses=int(job.get("pauses") or 0) + (1 if when == "pause" else 0),
    )
    with _waiting_lock:
        _waiting.add(job_id)
    try:
        if on_wait is not None:
            on_wait()
        while editor_use.in_use():
            if registry.flag(job_id, "cancel"):
                return False
            if registry.flag(job_id, "finishing"):
                break
            time.sleep(WAIT_CHECK_SECONDS)
        return not registry.flag(job_id, "cancel")
    finally:
        with _waiting_lock:
            _waiting.discard(job_id)
        registry.set(job_id, waiting=None, message=before)


def why_not_finish(job: dict | None) -> str | None:
    """Return why "stop and keep the best so far" is not possible now, or None.

    It is possible only while the model is training and after at least one
    epoch has been scored; before that there is nothing to keep."""
    if not job or job.get("cancel") or job.get("status") != "training":
        return "This works only while the model is training."
    if not job.get("history") and job.get("best_epoch") is None:
        return "Wait until the first epoch ends, or use Stop."
    return None


class JobRegistry:
    """The jobs of one kind of training, keyed by job id and guarded by one lock."""

    def __init__(self, kind: str) -> None:
        self.kind = kind
        self.lock = threading.Lock()
        self.jobs: dict[str, dict] = {}

    def add(self, job_id: str, record: dict) -> None:
        with self.lock:
            self._prune()
            self.jobs[job_id] = record

    def set(self, job_id: str, **fields) -> None:
        with self.lock:
            job = self.jobs.get(job_id)
            if job is None:
                return
            job.update(fields)
            if fields.get("status") in _ENDED:
                job.setdefault("finished_at", time.time())

    def get(self, job_id: str) -> dict | None:
        """Return a copy of the job, or None."""
        with self.lock:
            job = self.jobs.get(job_id)
            return dict(job) if job else None

    def flag(self, job_id: str, name: str) -> bool:
        """Return whether a caller has set a flag (cancel, finishing) on the job."""
        with self.lock:
            return bool(self.jobs.get(job_id, {}).get(name))

    def cancel(self, job_id: str) -> bool:
        with self.lock:
            job = self.jobs.get(job_id)
            if job is None or job["status"] not in STOPPABLE:
                return False
            job["cancel"] = True
            return True

    def finish(self, job_id: str) -> bool:
        """Ask the run to stop training and keep the best epoch so far.

        The training loop sees the flag at its next step and leaves the loop,
        then records the best epoch the same way it does after the last epoch."""
        with self.lock:
            job = self.jobs.get(job_id)
            if job is None or why_not_finish(job) is not None:
                return False
            job["finishing"] = True
            job["message"] = "Stopping, and keeping the best epoch so far…"
            return True

    def why_not_finish(self, job_id: str) -> str | None:
        with self.lock:
            return why_not_finish(self.jobs.get(job_id))

    def cancel_workspace(self, workspace_id: str) -> int:
        """Cancel every stoppable run of a workspace that is being deleted, so
        none of them records a model for it afterwards. Returns the number of
        runs cancelled."""
        stopped = 0
        with self.lock:
            for job in self.jobs.values():
                if job.get("workspace_id") == workspace_id and job["status"] in STOPPABLE:
                    job["cancel"] = True
                    stopped += 1
        return stopped

    def running(self) -> list[dict]:
        """Return copies of the jobs that can still be stopped, each with a
        "kind" field."""
        with self.lock:
            return [
                {"kind": self.kind, **job}
                for job in self.jobs.values()
                if job["status"] in STOPPABLE
            ]

    def _prune(self) -> None:
        """Drop jobs ended longer ago than KEEP_SECONDS. The caller has taken the lock."""
        cutoff = time.time() - KEEP_SECONDS
        for job_id in [
            jid
            for jid, job in self.jobs.items()
            if job["status"] in _ENDED and job.get("finished_at", time.time()) < cutoff
        ]:
            del self.jobs[job_id]


sam2_jobs = JobRegistry("sam2")
detector_jobs = JobRegistry("detector")


def current_job() -> dict | None:
    """Return the training job running now (SAM2 or detector), or None.

    Private fields (the cancel flag, the traceback) are left out."""
    going = sam2_jobs.running() + detector_jobs.running()
    if not going:
        return None
    job = min(going, key=lambda j: j["created_at"])
    for private in ("cancel", "traceback"):
        job.pop(private, None)
    return job


def busy_refusal() -> tuple[dict, int]:
    """Return the 409 response for a training request made while another
    training runs. The message says how long the running one has been going,
    but never who started it."""
    started = [j["created_at"] for j in sam2_jobs.running() + detector_jobs.running()]
    since = ""
    if started:
        minutes = int((time.time() - min(started)) // 60)
        since = (
            " It started less than a minute ago."
            if minutes < 1
            else f" It started {minutes} minute{'s' if minutes != 1 else ''} ago."
        )
    return {
        "error": "The AI service is already training a model, and it trains one at a time "
        f"(SAM2 or YOLOX).{since} Try again when it has finished."
    }, 409
