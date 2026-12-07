"""Gateway to the SAM2 microservice: HTTP forwarding + Redis session ownership.

Keeps all SAM2/Redis I/O out of the route layer, so ``routes/ai.py`` is just
request shaping + auth. The HTTP client is created lazily and closed by the
FastAPI lifespan hook in ``main.py`` (close_http_client); Redis is the shared
client of src/redis_client.py.
"""

import asyncio
import contextlib
import json
import logging
import time
import uuid
from collections.abc import AsyncIterator, Iterator
from typing import Literal

import httpx
import redis.asyncio as aioredis
from fastapi import HTTPException, Response
from fastapi.responses import JSONResponse, StreamingResponse
from starlette.requests import ClientDisconnect

from src import error_codes
from src.config import settings
from src.content_disposition import attachment
from src.models.user import User
from src.redis_client import REDIS_ERRORS, get_redis
from src.services import one_at_a_time
from src.services.errors import Refusal

logger = logging.getLogger(__name__)

SAM2_URL = settings.sam2_service_url
TIMEOUT = httpx.Timeout(connect=5.0, read=300.0, write=60.0, pool=10.0)
LONG_TIMEOUT = httpx.Timeout(connect=5.0, read=600.0, write=120.0, pool=10.0)
LOAD_TIMEOUT = httpx.Timeout(connect=5.0, read=600.0, write=10.0, pool=10.0)
# Stats is a lightweight poll the editor sends every couple of seconds; it must
# fail fast when SAM2 is stuck instead of keeping a browser connection open for
# minutes.
STATS_TIMEOUT = httpx.Timeout(connect=2.0, read=10.0, write=5.0, pool=5.0)
# For a read (the lists of models, a workspace's choice, a job's status): the
# AI service answers these at once, and the browser stops waiting after 30 s,
# so a stuck service does not keep the request open for minutes.
QUERY_TIMEOUT = httpx.Timeout(connect=5.0, read=30.0, write=10.0, pool=10.0)
# For an uploaded model file: it is forwarded as it arrives (SAM2 large is
# about 900 MB), then checked by the AI service, which builds the model to do so.
UPLOAD_TIMEOUT = httpx.Timeout(connect=5.0, read=600.0, write=600.0, pool=10.0)
#: The largest model file accepted (the AI service refuses larger ones too).
UPLOAD_MAX_BYTES = 2 * 1024**3

# ── Session-ownership store (Redis-backed; falls back to permissive in dev) ──
# Maps SAM2 session_id → owning user_id with a 1-hour TTL.
_SESSION_TTL_SECONDS = 3600
_SESSION_KEY_PREFIX = "annotatehq:sam2:owner:"


async def get_session_redis() -> aioredis.Redis | None:
    """The session-ownership store, or None when no client can be created (a
    malformed URL). With an unreachable Redis, the commands themselves fail,
    and every caller handles that."""
    try:
        return get_redis()
    except ValueError:
        logger.warning("SAM2 sessions: no Redis client (check ANNOTATEHQ_REDIS_URL)")
        return None


async def bind_session(session_id: str, user_id: str) -> None:
    if not session_id:
        return
    r = await get_session_redis()
    if r is None:
        return
    try:
        await r.set(f"{_SESSION_KEY_PREFIX}{session_id}", user_id, ex=_SESSION_TTL_SECONDS)
    except REDIS_ERRORS:
        logger.warning("SAM2 session-bind: Redis SET failed for %s", session_id)


async def assert_session_owner(session_id: str | None, user: User) -> None:
    """Reject the request if the session_id belongs to a *different* user.

    An id nobody has claimed is claimed by this caller, atomically, instead of
    being refused. This does not weaken the check: the property worth defending
    is that user B cannot reach into user A's session, which contains A's frame
    and its embeddings. An unclaimed id belongs to no one, and claiming it gives
    nothing a caller could not get by starting a session of their own.

    It also has to work this way, because the client creates the id: the editor
    generates a UUID and sends it on its first /segment call. Requiring ids to
    be registered beforehand would make that first call fail, so no session
    would ever be created. The tests cover this first-call path.

    If Redis is unreachable, the check passes in debug mode and fails in
    production.
    """
    if not session_id:
        return
    r = await get_session_redis()
    if r is None:
        if not settings.debug:
            raise HTTPException(503, "Session ownership store unavailable")
        return
    key = f"{_SESSION_KEY_PREFIX}{session_id}"
    try:
        # SET NX is the claim: it succeeds only if the key is absent, so two
        # concurrent first-calls cannot both believe they own the session.
        claimed = await r.set(key, str(user.id), ex=_SESSION_TTL_SECONDS, nx=True)
        if claimed:
            return
        owner = await r.get(key)
    except REDIS_ERRORS as exc:
        if not settings.debug:
            raise HTTPException(503, "Session ownership store unavailable") from exc
        return
    if owner is not None and owner != str(user.id):
        raise HTTPException(403, "Session does not belong to this user")
    # The owner is still using the session: extend the lease again, so it
    # does not expire one hour after the first call however busy the session
    # is, which would let whoever names the id next claim it.
    try:
        await r.expire(key, _SESSION_TTL_SECONDS)
    except REDIS_ERRORS:
        logger.warning("SAM2 session lease refresh failed for %s", session_id)


#: The image sessions one person may have open at once. The AI service keeps a
#: session's predictor for its whole lease (ten minutes) and has 48 of them, so
#: one account opening sessions without releasing them (a script, or an editor
#: that left the tool without releasing its session) could take them all, and
#: AI Segment would answer "at memory capacity" to everybody until the leases
#: ran out. The editor opens one session per object and releases it when the
#: object is done, so a few are enough for two tabs.
MAX_SESSIONS_PER_USER = 3
_USER_SESSIONS_PREFIX = "annotatehq:sam2:user_sessions:"


#: The AI video sessions (a Propagate in the editor) one person may have open
#: at once. A session keeps its clip's frames and what the model remembers of
#: them until it is closed, so a person opening a third closes their own
#: oldest. Tracking and detection runs open sessions of their own, which are
#: not counted.
MAX_VIDEO_SESSIONS_PER_USER = 2
_USER_VIDEO_SESSIONS_PREFIX = "annotatehq:sam2:user_video_sessions:"


async def _cap_sessions(
    prefix: str, limit: int, close_path: str, session_id: str | None, user_id: str
) -> None:
    """Record that ``user_id`` is using ``session_id`` now, and close their
    oldest sessions beyond ``limit`` (by posting to ``close_path``). Best
    effort: without the store nothing is capped (the AI service's own limits
    still apply)."""
    if not session_id:
        return
    r = await get_session_redis()
    if r is None:
        return
    key = f"{prefix}{user_id}"
    try:
        await r.zadd(key, {session_id: time.time()})
        await r.expire(key, _SESSION_TTL_SECONDS)
        surplus = await r.zrange(key, 0, -(limit + 1))
    except REDIS_ERRORS:
        logger.warning("SAM2 session cap: Redis failed for user %s", user_id)
        return
    for old in surplus:
        old_id = old.decode() if isinstance(old, bytes) else str(old)
        try:
            await _client().post(
                f"{SAM2_URL}{close_path}",
                json={"session_id": old_id},
                timeout=httpx.Timeout(10.0),
            )
        except httpx.HTTPError:
            logger.warning("SAM2 session cap: could not close %s", old_id)
        try:
            await r.zrem(key, old_id)
            await r.delete(f"{_SESSION_KEY_PREFIX}{old_id}")
        except REDIS_ERRORS:
            logger.warning("SAM2 session cap: Redis cleanup failed for %s", old_id)


async def _forget(prefix: str, session_id: str | None, user_id: str) -> None:
    if not session_id:
        return
    r = await get_session_redis()
    if r is None:
        return
    try:
        await r.zrem(f"{prefix}{user_id}", session_id)
    except REDIS_ERRORS:
        logger.warning("SAM2 session cap: Redis ZREM failed for %s", session_id)


async def track_user_session(session_id: str | None, user_id: str) -> None:
    """Record that ``user_id`` is using image session ``session_id`` now, and
    release their oldest sessions beyond MAX_SESSIONS_PER_USER."""
    await _cap_sessions(
        _USER_SESSIONS_PREFIX, MAX_SESSIONS_PER_USER, "/session/release", session_id, user_id
    )


async def forget_user_session(session_id: str | None, user_id: str) -> None:
    """Remove a released session from the person's list of sessions."""
    await _forget(_USER_SESSIONS_PREFIX, session_id, user_id)


async def track_video_session(session_id: str | None, user_id: str) -> None:
    """Record that ``user_id`` opened video session ``session_id``, and close
    their oldest beyond MAX_VIDEO_SESSIONS_PER_USER."""
    await _cap_sessions(
        _USER_VIDEO_SESSIONS_PREFIX,
        MAX_VIDEO_SESSIONS_PER_USER,
        "/video/close",
        session_id,
        user_id,
    )


async def forget_video_session(session_id: str | None, user_id: str) -> None:
    """Remove a closed video session from the person's list."""
    await _forget(_USER_VIDEO_SESSIONS_PREFIX, session_id, user_id)


def maybe_extract_session_id(content: bytes | bytearray | memoryview) -> str | None:
    """Pull session_id out of a proxied SAM2 response body, if present.

    Accepts whatever ``Response.body`` is typed as; normalized to ``bytes``
    because ``json.loads`` rejects memoryview.
    """
    try:
        data = json.loads(bytes(content))
    except (json.JSONDecodeError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    sid = data.get("session_id")
    return sid if isinstance(sid, str) else None


# Module-level HTTP client: one connection pool to SAM2 for the process.
# Per-call deadlines are passed per request; the lifespan shutdown hook in
# ``main.py`` closes it (close_http_client).
_http_client: httpx.AsyncClient | None = None

# The AI service (gunicorn) closes a connection idle for 2 s, while httpx keeps
# one for 5 s by default. A request sent on a connection closed in the meantime
# fails before any answer (a 502 for a training start, which is not retried),
# so a connection idle for a second is not reused.
SAM2_LIMITS = httpx.Limits(keepalive_expiry=1.0)


def _client() -> httpx.AsyncClient:
    global _http_client
    if _http_client is None or _http_client.is_closed:
        _http_client = httpx.AsyncClient(limits=SAM2_LIMITS)
    return _http_client


async def close_http_client() -> None:
    """Close the HTTP client (at shutdown)."""
    global _http_client
    if _http_client is not None:
        await _http_client.aclose()
    _http_client = None


# A kept-alive connection the SAM2 service has already closed fails with one of
# these, before any answer: "server disconnected without sending a response"
# (RemoteProtocolError), a reset on reading or writing, or a refused connection.
_STALE_CONNECTION_ERRORS = (
    httpx.RemoteProtocolError,
    httpx.ReadError,
    httpx.WriteError,
    httpx.ConnectError,
)


async def _send_get(path: str, timeout: httpx.Timeout, *, stream: bool = False) -> httpx.Response:
    """GET from the SAM2 service, tried a second time on a dropped connection.

    Only reads are retried: asking again for the same page changes nothing,
    and the second try opens a fresh connection. A POST is never retried here,
    since the service may have acted on the first one (started a training,
    built a session) before the connection dropped."""
    client = _client()
    try:
        return await client.send(
            client.build_request("GET", f"{SAM2_URL}{path}", timeout=timeout), stream=stream
        )
    except _STALE_CONNECTION_ERRORS:
        logger.info("SAM2 GET %s: connection dropped, trying once more", path)
        return await client.send(
            client.build_request("GET", f"{SAM2_URL}{path}", timeout=timeout), stream=stream
        )


# Which workspace each fine-tuned model belongs to, as far as this process has
# looked it up. A model is written once, under one workspace, and never moves,
# so an entry stays valid for as long as the model exists; a deleted model is
# refused by the SAM2 service itself. Bounded so a stream of made-up ids
# cannot grow it (unknown ids are never stored).
_MODEL_WORKSPACE_CACHE_MAX = 2048
_model_workspace: dict[str, str] = {}
# A model the cache does not know triggers a read of the whole model store, and
# the ids come from the client. There is at most one read per second in this
# process, and every lookup waiting in the meantime shares it: made-up ids cost
# one read a second however many arrive, and a model trained a moment ago is
# found by the next read instead of being refused.
_STORE_RESCAN_SECONDS = 1.0
_last_store_scan = 0.0
_scan_task: asyncio.Task[None] | None = None


async def _scan_store() -> None:
    global _last_store_scan
    wait = _STORE_RESCAN_SECONDS - (time.monotonic() - _last_store_scan)
    if wait > 0:
        await asyncio.sleep(wait)
    _last_store_scan = time.monotonic()
    models = parse_models(await forward_get("/finetune/models"))
    if len(_model_workspace) >= _MODEL_WORKSPACE_CACHE_MAX:
        _model_workspace.clear()
    for m in models:
        mid, ws_id = m.get("model_id"), m.get("workspace_id")
        if isinstance(mid, str) and isinstance(ws_id, str):
            _model_workspace[mid] = ws_id


async def model_workspace(model_id: str) -> str | None:
    """The id of the workspace that owns a fine-tuned model, or None if unknown."""
    global _scan_task
    known = _model_workspace.get(model_id)
    if known is not None:
        return known
    if _scan_task is None or _scan_task.done():
        _scan_task = asyncio.create_task(_scan_store())
    # Shielded: one waiter giving up (its client hung up) must not cancel the
    # read the others are waiting on.
    await asyncio.shield(_scan_task)
    return _model_workspace.get(model_id)


def forget_model(model_id: str) -> None:
    """Remove a deleted model (or one the service reports missing) from the
    cache. Otherwise propagation could still try to use it after the delete,
    silently falling back to base SAM2 and then failing with 404, while AI
    Segment already reports it gone."""
    _model_workspace.pop(model_id, None)


#: The two kinds of model the AI service keeps, by the prefix of their routes.
ModelKind = Literal["finetune", "detector"]


def parse_models(resp: Response) -> list[dict]:
    """The models listed in a /finetune/models or /detector/models response.
    Any other answer raises (503 when the service says it is busy or
    starting, else 502): an error is not an empty store, which would show
    "no models" or refuse a model that exists as not found."""
    models: object = None
    if resp.status_code == 200:
        try:
            models = json.loads(bytes(resp.body)).get("models")
        except (json.JSONDecodeError, ValueError, AttributeError):
            models = None
    if not isinstance(models, list):
        logger.warning("The AI service's model list answered %d", resp.status_code)
        raise HTTPException(
            503 if resp.status_code == 503 else 502,
            "The AI service could not list its models. Try again in a moment.",
        )
    return [m for m in models if isinstance(m, dict)]


async def workspace_models(kind: ModelKind, workspace_id: uuid.UUID | str) -> list[dict]:
    """The workspace's models of ``kind`` in the AI service's store."""
    resp = await forward_get(f"/{kind}/models")
    return [m for m in parse_models(resp) if m.get("workspace_id") == str(workspace_id)]


async def workspace_model(
    kind: ModelKind, workspace_id: uuid.UUID | str, model_id: str
) -> dict | None:
    """One model of the workspace, or None when it has no such model."""
    return next(
        (m for m in await workspace_models(kind, workspace_id) if m.get("model_id") == model_id),
        None,
    )


def workspace_job(resp: Response, workspace_id: uuid.UUID | str) -> dict:
    """A training job's status from its /status response, when the job trains
    for ``workspace_id``. Otherwise 404, as for a job that does not exist, so
    a manager of one workspace learns nothing about another's jobs."""
    job = None
    if resp.status_code == 200:
        try:
            job = json.loads(bytes(resp.body))
        except (json.JSONDecodeError, ValueError):
            job = None
    if not isinstance(job, dict) or job.get("workspace_id") != str(workspace_id):
        raise HTTPException(status_code=404, detail="Job not found")
    return job


async def job_of_workspace(kind: ModelKind, job_id: str, workspace_id: uuid.UUID | str) -> dict:
    """The status of training job ``job_id`` of ``kind``, when it trains for
    ``workspace_id`` (workspace_job)."""
    return workspace_job(await forward_get(f"/{kind}/status/{job_id}"), workspace_id)


async def job_status(
    kind: ModelKind, job_id: str, workspace_id: uuid.UUID | str, *, with_traceback: bool
) -> Response:
    """A training job's progress, when it trains for ``workspace_id`` (404
    otherwise). The service's own refusal is passed on unchanged. A failed
    job's status includes the trainer's Python traceback, with the service's
    file paths in it; it is kept only with ``with_traceback`` (for whoever
    operates the server), and everyone else gets only the error message."""
    resp = await forward_get(f"/{kind}/status/{job_id}")
    if resp.status_code != 200:
        return resp
    job = workspace_job(resp, workspace_id)
    if not with_traceback:
        job.pop("traceback", None)
    return JSONResponse(job)


async def download_model(kind: ModelKind, model: dict, model_id: str) -> StreamingResponse:
    """A model's file (a zip of its checkpoint and report), downloaded under
    its name."""
    name = str(model.get("name") or model_id)
    safe = "".join(c if (c.isalnum() or c in "._-") else "_" for c in name)[:60]
    return await forward_download(f"/{kind}/models/{model_id}/download", filename=f"{safe}.zip")


#: The purge's calls are short ones: stop a training, list the models, delete
#: one. A service that answers none of them in this time is taken as down.
PURGE_TIMEOUT = httpx.Timeout(connect=5.0, read=30.0, write=30.0, pool=10.0)


class _ServiceDown(Exception):
    """The AI service did not answer a call of the purge: it could not be
    reached, timed out or dropped the connection. The purge's other calls
    would wait the same way, so they are skipped."""


@contextlib.contextmanager
def _down_if_unanswered() -> Iterator[None]:
    """Turn the AI service not answering (_transport_errors) into _ServiceDown.
    An answer from the service, even a refusal, stays an HTTPException."""
    try:
        yield
    except HTTPException as exc:
        if isinstance(exc.__cause__, httpx.HTTPError):
            raise _ServiceDown(str(exc.detail)) from exc
        raise


async def purge_workspace_models(workspace_ids: list[str]) -> int:
    """Best-effort: delete every fine-tuned model and detector belonging to
    ``workspace_ids`` from the AI service's store (purge_models_of). Returns
    how many models were deleted."""
    deleted, _unfinished = await purge_models_of(workspace_ids)
    return len(deleted)


async def purge_models_of(workspace_ids: list[str]) -> tuple[list[str], set[str]]:
    """Delete every fine-tuned model and detector belonging to
    ``workspace_ids`` from the AI service's store, after stopping their
    trainings, and forget their SAM2 choice. Called when a workspace or
    organization is hard-deleted so checkpoints don't orphan on the model
    volume. Failures are logged and swallowed: deleting an org must not
    depend on the AI service being up. When the service does not answer a
    call, the rest of the purge is skipped, so a delete does not wait on every
    call in turn.

    Returns the models deleted, and the workspaces whose purge did not finish
    (a call was not answered or was refused), for owed_purges to try again. A
    model the service no longer has counts as deleted."""
    if not workspace_ids:
        return [], set()
    wanted = set(workspace_ids)
    deleted: list[str] = []
    unfinished: set[str] = set()
    try:
        await _purge("finetune", wanted, deleted, unfinished)
        await _purge("detector", wanted, deleted, unfinished)
        await _forget_choices(wanted, unfinished)
    except _ServiceDown as exc:
        unfinished = set(wanted)
        logger.warning(
            "Purge of the models of %s stopped, the AI service did not answer: %s",
            sorted(wanted),
            exc,
        )
    if deleted:
        logger.info("Purged %d model(s) for deleted workspaces", len(deleted))
    return deleted, unfinished


async def _forget_choices(wanted: set[str], unfinished: set[str]) -> None:
    """Delete the SAM2 choice of the workspaces in ``wanted``. It can outlive
    their models, as it also keeps each label's size of plain SAM2."""
    for ws_id in sorted(wanted):
        try:
            with _down_if_unanswered():
                resp = await forward_delete(
                    "/finetune/choice", {"workspace_id": ws_id}, PURGE_TIMEOUT
                )
        except HTTPException as exc:
            unfinished.add(ws_id)
            logger.warning("Purge: could not delete the SAM2 choice of %s: %s", ws_id, exc)
            continue
        if resp.status_code >= 300:
            unfinished.add(ws_id)
            logger.warning(
                "Purge: deleting the SAM2 choice of %s answered %d", ws_id, resp.status_code
            )


async def _purge(
    kind: ModelKind, wanted: set[str], deleted: list[str], unfinished: set[str]
) -> None:
    """Delete the models of ``kind`` of the workspaces in ``wanted``, adding
    the id of each deletion the service confirmed to ``deleted``, and each
    workspace a call failed for to ``unfinished``. Their trainings are stopped
    first, since a training left running would write a model after the purge,
    for a workspace that no longer exists."""
    for ws_id in sorted(wanted):
        try:
            with _down_if_unanswered():
                resp = await forward_post(
                    f"/{kind}/cancel-workspace", {"workspace_id": ws_id}, PURGE_TIMEOUT
                )
        except HTTPException as exc:
            unfinished.add(ws_id)
            logger.warning("Purge: could not stop the %s training of %s: %s", kind, ws_id, exc)
            continue
        if resp.status_code >= 300:
            unfinished.add(ws_id)
            logger.warning(
                "Purge: stopping the %s training of %s answered %d", kind, ws_id, resp.status_code
            )
    try:
        with _down_if_unanswered():
            resp = await forward_get(f"/{kind}/models", PURGE_TIMEOUT)
    except HTTPException as exc:
        unfinished.update(wanted)
        logger.warning("Purge of %s models skipped for %s: %s", kind, sorted(wanted), exc)
        return
    try:
        listed = parse_models(resp)
    except HTTPException:
        unfinished.update(wanted)
        logger.warning(
            "Purge of %s models skipped for %s: the list answered %d",
            kind,
            sorted(wanted),
            resp.status_code,
        )
        return
    for m in listed:
        owner, model_id = m.get("workspace_id"), m.get("model_id")
        if owner not in wanted or not model_id:
            continue
        try:
            with _down_if_unanswered():
                answer = await forward_delete(
                    f"/{kind}/models/{model_id}", {"workspace_id": owner}, PURGE_TIMEOUT
                )
        except HTTPException as exc:
            unfinished.add(owner)
            logger.warning("Purge: deleting %s model %s failed: %s", kind, model_id, exc)
            continue
        if answer.status_code < 300 or answer.status_code == 404:
            deleted.append(model_id)
            if kind == "finetune":
                forget_model(model_id)
        else:
            unfinished.add(owner)
            logger.warning(
                "Purge: deleting %s model %s answered %d", kind, model_id, answer.status_code
            )


# The message a browser gets when the AI service fails with an unexpected
# error. The service answers those with the exception's own text, which can
# name its files, its libraries and their versions; that goes to the log, not
# to the person. Its 503s are written for people ("busy", "not loaded") and
# are passed on.
_AI_FAILED = (
    "The AI service could not complete this request. Try again in a moment; "
    "if it keeps happening, tell your administrator."
)
# The one failure a person can do something about: the request needs more
# memory than the AI service has free. The message names it (the service's own
# text, with its sizes and device names, stays in the log), because "try again"
# alone would lead people to repeat a request that fails the same way.
_AI_OUT_OF_MEMORY = (
    "The AI service ran out of memory for this request. Track fewer frames, or "
    "wait for a training in progress to finish, then try again."
)

# A refusal of the input is the sender's mistake, not the service's. The
# service answers some with a 500 or a 400 in its decoder's words (a truncated
# JPEG, a frame past the end of a clip), and its code says which; the browser
# gets a 422 that says what to send instead. The routes check the image
# themselves first (routes/ai.py); this catches what a header check cannot. It
# is handled here, where every answer of the service passes, so each route
# gives the same message.
_INPUT_REFUSALS = {
    error_codes.IMAGE_TOO_LARGE: "The picture is too large. Send a frame of at most 32 megapixels.",
    error_codes.BAD_IMAGE: (
        "The image could not be read. Send the frame as a base64-encoded JPEG or PNG picture."
    ),
    error_codes.FRAME_NOT_IN_CLIP: (
        "That frame is not in the clip being propagated. Start the propagation again."
    ),
    error_codes.NO_PROMPT: "The mask could not be read. Send it as a base64-encoded PNG picture.",
    error_codes.BAD_FRAME: (
        "A frame of the clip could not be read: send JPEG or PNG pictures of at most 32 megapixels."
    ),
}


def _input_refusal(code: str | None) -> Refusal | None:
    """The 422 for a refusal of the input, or None when the input was not the
    cause."""
    if code is None or code not in _INPUT_REFUSALS:
        return None
    return Refusal(422, _INPUT_REFUSALS[code], code)


def _failure(code: str | None) -> tuple[str, str | None]:
    """The message and code a browser gets for a failure of the AI service
    (a 5xx other than 503), from the service's code."""
    if code == error_codes.OUT_OF_MEMORY:
        return _AI_OUT_OF_MEMORY, error_codes.OUT_OF_MEMORY
    return _AI_FAILED, None


def _refused(
    status: int, detail: str, code: str | None, headers: dict[str, str] | None = None
) -> HTTPException:
    """The refusal to raise: with its code when there is one."""
    if code is None:
        return HTTPException(status, detail, headers=headers)
    return Refusal(status, detail, code, headers=headers)


def _said(r: httpx.Response) -> dict:
    """The JSON body of the AI service's error response, or {} when it has
    none."""
    try:
        body = r.json()
    except ValueError:
        return {}
    return body if isinstance(body, dict) else {}


def _code_of(body: dict) -> str | None:
    code = body.get("code")
    return code if isinstance(code, str) else None


def _relay(path: str, r: httpx.Response) -> Response:
    if r.status_code >= 500 and r.status_code != 503:
        logger.error("SAM2 %s returned %d: %s", path, r.status_code, r.text[:500])
        message, code = _failure(_code_of(_said(r)))
        return Response(
            content=json.dumps({"error": message, **({"code": code} if code else {})}),
            status_code=r.status_code,
            media_type="application/json",
        )
    return Response(content=r.content, status_code=r.status_code, media_type="application/json")


@contextlib.contextmanager
def _transport_errors(
    unreachable: str = "SAM2 service not reachable",
    timed_out: str = "SAM2 service timed out",
    dropped: str = "SAM2 service error, please retry",
) -> Iterator[None]:
    """Turn the AI service not answering into the caller's 503, 504 or 502,
    with the messages given."""
    try:
        yield
    except httpx.ConnectError as exc:
        raise Refusal(503, unreachable, error_codes.AI_UNREACHABLE) from exc
    except httpx.TimeoutException as exc:
        raise HTTPException(504, timed_out) from exc
    except httpx.HTTPError as exc:
        # The connection dropped mid-answer ("server disconnected without
        # sending a response", under load): retryable.
        raise HTTPException(502, dropped) from exc


async def forward_get(path: str, timeout: httpx.Timeout = QUERY_TIMEOUT) -> Response:
    with _transport_errors():
        r = await _send_get(path, timeout)
    return _relay(path, r)


async def forward_delete(path: str, payload: dict, timeout: httpx.Timeout = TIMEOUT) -> Response:
    with _transport_errors():
        r = await _client().request("DELETE", f"{SAM2_URL}{path}", json=payload, timeout=timeout)
    return _relay(path, r)


async def forward_download(
    path: str, filename: str, timeout: httpx.Timeout = LONG_TIMEOUT
) -> StreamingResponse:
    """Stream a binary file from the SAM2 service as an attachment download.

    The response must stay open for the life of the stream, so it is closed in
    the generator's ``finally`` (the shared client itself stays open).
    """
    with _transport_errors():
        resp = await _send_get(path, timeout, stream=True)
    if resp.status_code != 200:
        await resp.aclose()
        raise HTTPException(resp.status_code, "Model file download failed")

    async def body():
        try:
            async for chunk in resp.aiter_bytes():
                yield chunk
        finally:
            await resp.aclose()

    return StreamingResponse(
        body(),
        media_type="application/octet-stream",
        headers={"Content-Disposition": attachment(filename)},
    )


async def forward_post(path: str, payload: dict, timeout: httpx.Timeout = TIMEOUT) -> Response:
    with _transport_errors(
        "SAM2 service not reachable. Is the AI service running?",
        f"SAM2 service timed out on {path}",
    ):
        r = await _client().post(f"{SAM2_URL}{path}", json=payload, timeout=timeout)
    if r.status_code >= 500:
        body = _said(r)
        detail = str(body.get("error", r.text[:500]))
        code = _code_of(body)
        refusal = _input_refusal(code) if r.status_code != 503 else None
        if refusal is not None:
            logger.info("SAM2 %s refused the input: %s", path, detail)
            raise refusal
        logger.error("SAM2 %s returned %d: %s", path, r.status_code, detail)
        if r.status_code != 503:
            detail, code = _failure(code)
        # "Busy, retry in N seconds" is a different answer from "broken",
        # and the browser, which never talks to SAM2 directly, must be able
        # to tell them apart. An HTTPException replaces SAM2's body with
        # {"detail": ...}, so the retry hint is passed on as the standard
        # Retry-After header, which survives serialization and is what an
        # HTTP client looks for anyway; the code is passed on with it.
        headers = None
        retry_after = body.get("retry_after")
        if retry_after is not None:
            try:
                headers = {"Retry-After": str(int(retry_after))}
            except (TypeError, ValueError):
                headers = None
        raise _refused(r.status_code, detail, code, headers)
    if r.status_code == 400:
        # The service also refuses some input with a 400 in its decoder's words
        # ("Failed to decode training data: cannot identify image file
        # <_io.BytesIO object at 0x7e...>"): its code gives the plain message.
        refusal = _input_refusal(_code_of(_said(r)))
        if refusal is not None:
            raise refusal
    return Response(content=r.content, status_code=r.status_code, media_type="application/json")


async def forward_upload(
    path: str, params: dict[str, str], body: AsyncIterator[bytes], length: int
) -> Response:
    """Forward an uploaded model file (``body``, ``length`` bytes) to the AI
    service as it arrives, with its description in the query (``params``).
    Returns the service's response when it accepts the file; its refusal (the
    file does not fit, another upload is being checked) is raised as the
    caller's own, with the reason in ``detail``."""
    try:
        with _transport_errors(
            "The AI service is not answering. Try again later.",
            "The AI service took too long to check the file.",
            "The connection to the AI service dropped. Try again.",
        ):
            r = await _client().post(
                f"{SAM2_URL}{path}",
                params=params,
                content=body,
                headers={
                    "Content-Type": "application/octet-stream",
                    "Content-Length": str(length),
                },
                timeout=UPLOAD_TIMEOUT,
            )
    except ClientDisconnect as exc:
        raise HTTPException(400, "The upload stopped before the whole file arrived.") from exc
    if r.status_code >= 500:
        logger.error("SAM2 %s returned %d: %s", path, r.status_code, r.text[:500])
        raise HTTPException(502, "The AI service could not take the file.")
    if r.status_code >= 400:
        try:
            reason = str(r.json().get("error") or "")
        except (ValueError, AttributeError):
            reason = ""
        raise HTTPException(r.status_code, reason or "The file was refused.")
    return Response(content=r.content, status_code=r.status_code, media_type="application/json")


async def forward_model_upload(
    user_id: str, path: str, params: dict[str, str], body: AsyncIterator[bytes], length: int
) -> Response:
    """forward_upload, one model file at a time per person: each file being
    forwarded takes one of the AI service's few request threads until it has
    all arrived, so one person sending several at once would leave none for
    anyone else."""
    try:
        async with one_at_a_time.claim(f"model-upload:{user_id}"):
            return await forward_upload(path, params, body, length)
    except one_at_a_time.Busy:
        raise HTTPException(409, "A model you sent is still being uploaded.") from None


def raise_refusal(resp: Response) -> Response:
    """Raise a 409 from the service, with its reason, as the caller's own 409.
    The service's body puts the reason in ``error``, while the editor reads
    ``detail``, so the editor would otherwise not show it. Any other response
    is returned unchanged."""
    if resp.status_code != 409:
        return resp
    try:
        reason = str(json.loads(bytes(resp.body)).get("error") or "")
    except (ValueError, AttributeError):
        reason = ""
    raise HTTPException(409, reason[:300] or "This cannot be done now.")


async def get_status() -> dict:
    """Liveness + model state for the SAM2 service (never raises; returns a dict)."""
    try:
        r = await _send_get("/status", httpx.Timeout(10.0))
        if r.status_code == 200:
            data = r.json()
            return {
                "available": True,
                "model_loaded": data.get("model_loaded", False),
                "model_config": data.get("model_config"),
                "device": data.get("device", "unknown"),
                # "starting", "ready" or "failed", so a model file that failed
                # its check is not shown as starting forever. The reason itself
                # (a URL, a path, a hash) stays in the service's log.
                "checkpoint": data.get("checkpoint"),
                # The models a SAM2 fine-tune may start from on this service
                # (MedSAM2 too, research only, where the service has research
                # models enabled).
                "finetune_sizes": data.get("finetune_sizes") or ["small", "large"],
                # The SAM2 models an uploaded file may be (empty for a service
                # that does not accept uploads).
                "upload_sizes": data.get("upload_sizes") or [],
            }
        return {"available": False, "error": f"Service returned {r.status_code}"}
    except httpx.ConnectError:
        return {"available": False, "error": "SAM2 service not reachable"}
    except Exception:
        # Every signed-in user can read this response, so the exception's
        # text (hosts, paths) goes to the log only.
        logger.exception("SAM2 status check failed")
        return {"available": False, "error": "SAM2 service error"}
