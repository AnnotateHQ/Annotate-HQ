"""The tracking worker's calls to the AI service.

Nothing here handles a person's request: nothing reachable from the browser
goes through this file, and the service's answers are read as the worker needs
them. Failures are sorted by what the worker does about them
(workers/tracker.py): wait for the service, use fewer frames, or stop with a
reason.
"""

import asyncio
import base64
import logging
import uuid
from collections.abc import Awaitable, Callable
from typing import Any

import httpx

from src import error_codes
from src.config import settings
from src.services import sam2_gateway

logger = logging.getLogger(__name__)

# Long enough for a chunk's frames to go up and be decoded on a busy machine.
_TIMEOUT = httpx.Timeout(connect=5.0, read=900.0, write=300.0, pool=30.0)
_POLL_SECONDS = 1.0
# How long to wait for a stopped job to return the frames it has done: it
# notices the stop after its current frame, which takes seconds on a CPU.
_STOP_WAIT_SECONDS = 30.0


class AIUnavailable(Exception):
    """The service cannot be reached, or is busy: try again later."""


class AIOutOfMemory(Exception):
    """This chunk does not fit in memory: try again with fewer frames.
    ``asked`` and ``fits`` are the frames sent and the number the service
    reported would fit, when it reported them (it checks its free memory
    again when a chunk arrives)."""

    def __init__(self, *args: object, asked: int | None = None, fits: int | None = None):
        super().__init__(*args)
        self.asked = asked
        self.fits = fits


class SessionLost(Exception):
    """The service dropped the chunk's session (after a restart, or evicted to
    make room): the chunk starts again."""


class ModelGone(SessionLost):
    """The fine-tuned model a chunk asked for no longer exists (deleted since
    the run looked it up), and the service opened the session with its base
    model. The chunk starts again; the run then finds the model gone and
    records that its label continues with the base model."""


class AIRefused(Exception):
    """The service refused the request. A worker tries the chunk again a few
    times (tracker_common.MAX_ATTEMPTS) before it stops the run with a plain
    reason. ``code`` is the service's code for the refusal (src/error_codes.py),
    when it gave one."""

    def __init__(self, *args: object, code: str | None = None):
        super().__init__(*args)
        self.code = code


class Interrupted(Exception):
    """The worker was told to stop what it is doing (raised by `keep_going`)."""


class StoppedEarly(Exception):
    """Raised by a `keep_going` callback that wants what was tracked before the
    stop. `propagate` cancels the job and raises it again with the frames the
    job had done in `results` (by object, then frame, in the same form as a
    finished job's results; empty when the service returned nothing in
    time)."""

    def __init__(self, *args: object) -> None:
        super().__init__(*args)
        self.results: dict[str, dict[str, dict]] = {}


#: The codes of a request or job that did not fit in the service's memory,
#: which fewer frames may avoid.
_MEMORY_CODES = (error_codes.OUT_OF_MEMORY, error_codes.TOO_MANY_FRAMES)
#: The codes of a session or job the service no longer knows: it restarted, or
#: dropped it to make room.
_LOST_CODES = (error_codes.SESSION_NOT_FOUND, error_codes.JOB_NOT_FOUND)


def _code_of(said: dict) -> str | None:
    code = said.get("code")
    return code if isinstance(code, str) else None


def _room_said(said: dict) -> dict[str, int]:
    """The frames sent and the number the service reported would fit, as far
    as its refusal gave them ("frames" and "max_frames")."""
    room: dict[str, int] = {}
    for key, name in (("frames", "asked"), ("max_frames", "fits")):
        if isinstance(said.get(key), int):
            room[name] = said[key]
    return room


def _body_of(response: httpx.Response) -> dict:
    """The JSON body of an error response, or {} when it has none."""
    try:
        body = response.json()
    except ValueError:
        return {}
    return body if isinstance(body, dict) else {}


def _error_of(response: httpx.Response, said: dict) -> str:
    if not said:
        return response.text[:300]
    return str(said.get("error", ""))[:300]


class TrackingAI:
    def __init__(self, client: httpx.AsyncClient | None = None) -> None:
        self._client = client or httpx.AsyncClient(
            base_url=settings.sam2_service_url,
            timeout=_TIMEOUT,
            limits=sam2_gateway.SAM2_LIMITS,
        )

    async def aclose(self) -> None:
        await self._client.aclose()

    async def _call(self, method: str, path: str, **kwargs: Any) -> dict:
        try:
            response = await self._client.request(method, path, **kwargs)
        except httpx.HTTPError as exc:
            raise AIUnavailable(f"{type(exc).__name__} on {path}") from exc
        if response.status_code < 400:
            try:
                body = response.json()
            except ValueError as exc:
                raise AIRefused(f"{path} did not answer in JSON") from exc
            return body if isinstance(body, dict) else {}
        said = _body_of(response)
        text = _error_of(response, said)
        code = _code_of(said)
        # Checked first: a 503, even about memory, means the service is full
        # for now and will recover.
        if response.status_code in (502, 503, 504):
            raise AIUnavailable(text or f"{response.status_code} on {path}")
        if code in _MEMORY_CODES:
            raise AIOutOfMemory(text, **_room_said(said))
        if response.status_code == 404 and code in _LOST_CODES:
            raise SessionLost(text)
        raise AIRefused(f"{response.status_code} on {path}: {text}", code=code)

    async def detect(
        self, pictures: list[bytes], model_id: str, confidence: float, classes: list[int]
    ) -> list[list[list[float]]]:
        """The boxes an object detector finds on each picture: x1, y1, x2, y2,
        score and class, in the picture's pixels (the detection worker's call)."""
        body = await self._call(
            "POST",
            "/detector/detect",
            json={
                "images": [base64.b64encode(p).decode() for p in pictures],
                "model_id": model_id,
                "confidence": confidence,
                "classes": classes,
            },
        )
        found = body.get("detections")
        if not isinstance(found, list) or len(found) != len(pictures):
            raise AIRefused("/detector/detect did not answer for every picture")
        return found

    async def frame_limit(self, width: int, height: int) -> int:
        """How many frames of this size a session could take right now."""
        body = await self._call("GET", "/video/limit", params={"width": width, "height": height})
        return int(body.get("max_frames") or 0)

    async def workspace_models(self, workspace_id: str) -> list[dict[str, Any]]:
        """The fine-tuned models of a workspace, in use or not."""
        body = await self._call("GET", "/finetune/models")
        return [
            m
            for m in body.get("models") or []
            if isinstance(m, dict) and m.get("workspace_id") == workspace_id and m.get("model_id")
        ]

    async def model_choice(self, workspace_id: str) -> dict[str, Any]:
        """Which fine-tuned model the workspace uses, as AI Segment does:
        "all", the model for every label (None: the base model), "labels",
        each label's own choice in its place (None: the base model), and
        "sizes", the size of the base model for a label on it with a size of
        its own."""
        body = await self._call("GET", "/finetune/choice", params={"workspace_id": workspace_id})
        everything = body.get("all")
        labels = body.get("labels")
        sizes = body.get("sizes")
        return {
            "all": everything if isinstance(everything, str) else None,
            "labels": {
                str(label): model if isinstance(model, str) else None
                for label, model in (labels.items() if isinstance(labels, dict) else ())
            },
            "sizes": {
                str(label): size
                for label, size in (sizes.items() if isinstance(sizes, dict) else ())
                if isinstance(size, str)
            },
        }

    async def open_session(
        self, frames: list[bytes], numbers: list[int], base_model: str, model_id: str | None
    ) -> str:
        payload: dict[str, Any] = {
            "frames": [base64.b64encode(f).decode() for f in frames],
            "frame_indices": numbers,
            "base_model": base_model,
        }
        if model_id:
            payload["finetune_model_id"] = model_id
        body = await self._call("POST", "/video/init", json=payload)
        session = body.get("session_id")
        if not isinstance(session, str):
            raise AIRefused("/video/init gave no session")
        if model_id and body.get("finetuned") is False:
            # The service fell back to the base model. Tracking on would
            # present base-model results as the fine-tuned model's, so the
            # chunk is restarted and the run records the change.
            await self.close_session(session)
            raise ModelGone(f"fine-tuned model {model_id} not found")
        return session

    async def seed_mask(self, session: str, position: int, object_id: int, mask: str) -> None:
        await self._call(
            "POST",
            "/video/add_prompt",
            json={
                "session_id": session,
                "frame_idx": position,
                "object_id": object_id,
                "mask": mask,
            },
        )

    async def seed_box(
        self, session: str, position: int, object_id: int, box: list[float]
    ) -> str | None:
        """Seed with a box. Returns the mask the model found inside it."""
        body = await self._call(
            "POST",
            "/video/add_prompt",
            json={"session_id": session, "frame_idx": position, "object_id": object_id, "box": box},
        )
        mask = body.get("mask")
        return mask if isinstance(mask, str) else None

    async def mask_from_points(
        self,
        picture: bytes,
        points: list[list[float]],
        negatives: list[list[float]],
        min_area: float,
        base_model: str,
        model_id: str | None,
    ) -> str | None:
        """The mask the model makes from a keyframe's points, as a base64 PNG."""
        session = str(uuid.uuid4())
        payload: dict[str, Any] = {
            "image": base64.b64encode(picture).decode(),
            "points": points,
            "negatives": negatives,
            "min_area": min_area,
            "base_model": base_model,
            "session_id": session,
        }
        if model_id:
            payload["finetune_model_id"] = model_id
        try:
            body = await self._call("POST", "/segment/keyframe", json=payload)
        finally:
            # A fine-tuned model takes no predictor from the pool. Otherwise
            # the predictor this call was given is returned at once, whatever
            # the answer, because a run has no further use for it.
            if not model_id:
                await self._release_predictor(session)
        mask = body.get("mask")
        return mask if isinstance(mask, str) else None

    async def _release_predictor(self, session: str) -> None:
        """Return the predictor to the service's pool. Best effort: otherwise
        the service frees an unreleased predictor after ten minutes."""
        try:
            await self._call("POST", "/session/release", json={"session_id": session})
        except Exception:  # noqa: BLE001 best effort, logged
            logger.info("Could not release AI predictor session %s", session)

    async def propagate(
        self,
        session: str,
        object_ids: list[int],
        keep_going: Callable[[], Awaitable[None]],
        outline: dict[str, float] | None = None,
        on_progress: Callable[[int, int], Awaitable[None]] | None = None,
    ) -> dict[str, dict[str, dict]]:
        """Track to the end of the session's frames. Returns results by object,
        then by frame number. ``keep_going`` is awaited on each poll: raising
        there stops the job on the service, so a stop takes effect in about a
        second. ``on_progress`` is called with how far the job has got, 0 to
        100, and how many propagations are ahead of it in the service's
        queue."""
        body = await self._call(
            "POST",
            "/video/propagate",
            json={
                "session_id": session,
                "object_ids": object_ids,
                "direction": "forward",
                "return_polygons": True,
                "outline": outline,
            },
        )
        job = body.get("job_id")
        if not isinstance(job, str):
            raise AIRefused("/video/propagate gave no job")
        try:
            while True:
                await asyncio.sleep(_POLL_SECONDS)
                await keep_going()
                status = await self._call("GET", f"/video/propagate/status/{job}")
                state = status.get("status")
                progress = status.get("progress")
                ahead = status.get("ahead")
                if on_progress is not None and isinstance(progress, int | float):
                    await on_progress(
                        int(progress), int(ahead) if isinstance(ahead, int | float) else 0
                    )
                if state == "done":
                    results = status.get("results")
                    return results if isinstance(results, dict) else {}
                if state == "error":
                    text = str(status.get("error", ""))
                    if _code_of(status) in _MEMORY_CODES:
                        raise AIOutOfMemory(text[:300])
                    raise AIRefused(f"the tracking job failed: {text[:300]}")
                if state == "cancelled":
                    raise SessionLost("the tracking job was cancelled on the service")
        except StoppedEarly as stop:
            stop.results = await self._results_so_far(job)
            raise
        except BaseException:
            try:
                await self._call("POST", f"/video/propagate/cancel/{job}")
            except Exception:  # noqa: BLE001 best effort, logged; the error is still raised
                logger.info("Could not cancel tracking job %s", job)
            raise

    async def _results_so_far(self, job: str) -> dict[str, dict[str, dict]]:
        """Cancel a job, and return what it had done when it stopped."""
        deadline = asyncio.get_running_loop().time() + _STOP_WAIT_SECONDS
        try:
            await self._call("POST", f"/video/propagate/cancel/{job}")
            while True:
                status = await self._call("GET", f"/video/propagate/status/{job}")
                if status.get("status") in ("done", "cancelled", "error"):
                    results = status.get("results")
                    return results if isinstance(results, dict) else {}
                if asyncio.get_running_loop().time() >= deadline:
                    return {}
                await asyncio.sleep(_POLL_SECONDS)
        except Exception:  # noqa: BLE001 best effort, logged
            logger.info("Could not get what tracking job %s had done", job)
            return {}

    async def union_outlines(
        self, frames: list[list], size: tuple[int, int], epsilon_factor: float, min_area: float
    ) -> list[list]:
        """The union of each frame's outlines, as outlines."""
        body = await self._call(
            "POST",
            "/masks/union",
            json={
                "frames": frames,
                "width": size[0],
                "height": size[1],
                "epsilon_factor": epsilon_factor,
                "min_area": min_area,
            },
        )
        answer = body.get("frames")
        if not isinstance(answer, list) or len(answer) != len(frames):
            raise AIRefused("/masks/union did not answer for each frame")
        return answer

    async def mask_at(self, session: str, object_id: int, position: int) -> str:
        """An object's exact mask on a frame of the session, as a base64 PNG."""
        body = await self._call(
            "POST",
            "/video/get_mask",
            json={
                "session_id": session,
                "object_id": object_id,
                "frame_idx": position,
                "return_polygon": False,
            },
        )
        mask = body.get("mask")
        if not isinstance(mask, str):
            raise AIRefused("/video/get_mask gave no mask")
        return mask

    async def close_session(self, session: str) -> None:
        """Close a session. Best effort: each session uses about 3 GB of GPU
        memory, and the service sweeps unclosed sessions after ten minutes."""
        try:
            await self._call("POST", "/video/close", json={"session_id": session})
        except Exception:  # noqa: BLE001 best effort, logged
            logger.info("Could not close AI session %s", session)
