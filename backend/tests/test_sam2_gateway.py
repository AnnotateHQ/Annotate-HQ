"""Tests for the SAM2 gateway: pure session-id parsing + HTTP error mapping.

The forwarders talk to an external service, so the tests drive them with an
httpx MockTransport (injected via the module's ``_client`` seam) and need no SAM2.
"""

import json

import httpx
import pytest
from fastapi import HTTPException

from src.services import sam2_gateway


def _patch_transport(monkeypatch, handler):
    """Make the gateway use a client backed by a MockTransport.

    Mirrors the production shape (zero-arg ``_client()``; deadlines are set on
    each request), just with the transport swapped out.
    """

    def factory():
        return httpx.AsyncClient(transport=httpx.MockTransport(handler))

    monkeypatch.setattr(sam2_gateway, "_client", factory)


# ── maybe_extract_session_id (pure) ──


def test_extract_session_id_from_json():
    assert sam2_gateway.maybe_extract_session_id(b'{"session_id": "abc"}') == "abc"


def test_extract_session_id_missing_or_wrong_type():
    assert sam2_gateway.maybe_extract_session_id(b'{"foo": 1}') is None
    assert sam2_gateway.maybe_extract_session_id(b'{"session_id": 123}') is None


def test_extract_session_id_non_object_or_garbage():
    assert sam2_gateway.maybe_extract_session_id(b'["not", "a", "dict"]') is None
    assert sam2_gateway.maybe_extract_session_id(b"not json at all") is None


# ── forward_post / forward_get error mapping ──


async def test_forward_post_success_passes_through(monkeypatch):
    _patch_transport(monkeypatch, lambda req: httpx.Response(200, json={"ok": True}))
    resp = await sam2_gateway.forward_post("/segment/point", {"x": 1})
    assert resp.status_code == 200
    assert b'"ok"' in resp.body


async def test_forward_post_connect_error_maps_to_503(monkeypatch):
    def handler(req):
        raise httpx.ConnectError("refused")

    _patch_transport(monkeypatch, handler)
    with pytest.raises(HTTPException) as ei:
        await sam2_gateway.forward_post("/x", {})
    assert ei.value.status_code == 503
    assert getattr(ei.value, "code", None) == "ai_unreachable"


async def test_forward_post_timeout_maps_to_504(monkeypatch):
    def handler(req):
        raise httpx.ReadTimeout("slow")

    _patch_transport(monkeypatch, handler)
    with pytest.raises(HTTPException) as ei:
        await sam2_gateway.forward_post("/x", {})
    assert ei.value.status_code == 504


async def test_an_ai_crash_reaches_the_log_not_the_browser(monkeypatch, caplog):
    """The service answers an unexpected error with the exception's text,
    which can name its files and library versions."""
    crash = "CUDA error at /opt/conda/lib/python3.11/site-packages/torch/x.py"
    _patch_transport(monkeypatch, lambda req: httpx.Response(500, json={"error": crash}))
    with pytest.raises(HTTPException) as ei:
        await sam2_gateway.forward_post("/x", {})
    assert ei.value.status_code == 500
    assert "/opt/" not in ei.value.detail
    assert any(crash in m for m in caplog.messages)

    _patch_transport(monkeypatch, lambda req: httpx.Response(500, json={"error": crash}))
    r = await sam2_gateway.forward_get("/stats")
    assert r.status_code == 500
    assert b"/opt/" not in r.body


async def test_running_out_of_memory_is_reported_without_the_details(monkeypatch):
    """Running out of memory gets its own message. If every crash read "try
    again", a request too big for the free memory would be repeated as it was
    and fail the same way."""
    oom = "CUDA out of memory. Tried to allocate 2.00 GiB (GPU 0; 7.79 GiB total)"
    _patch_transport(
        monkeypatch,
        lambda req: httpx.Response(500, json={"error": oom, "code": "out_of_memory"}),
    )
    with pytest.raises(HTTPException) as ei:
        await sam2_gateway.forward_post("/video/init", {})
    assert "ran out of memory" in ei.value.detail
    assert "GiB" not in ei.value.detail
    assert getattr(ei.value, "code", None) == "out_of_memory"


async def test_a_crash_that_only_mentions_memory_is_a_plain_failure(monkeypatch):
    """Without the service's code, the words decide nothing."""
    _patch_transport(
        monkeypatch, lambda req: httpx.Response(500, json={"error": "out of memory, say"})
    )
    with pytest.raises(HTTPException) as ei:
        await sam2_gateway.forward_post("/video/init", {})
    assert "could not complete this request" in ei.value.detail
    assert getattr(ei.value, "code", None) is None


async def test_a_read_that_runs_out_of_memory_says_so_with_its_code(monkeypatch):
    _patch_transport(
        monkeypatch,
        lambda req: httpx.Response(
            500, json={"error": "CUDA out of memory", "code": "out_of_memory"}
        ),
    )
    r = await sam2_gateway.forward_get("/stats")
    body = json.loads(r.body)
    assert (r.status_code, body["code"]) == (500, "out_of_memory")
    assert "ran out of memory" in body["error"]


async def test_the_ai_services_own_503_message_is_kept(monkeypatch):
    _patch_transport(
        monkeypatch, lambda req: httpx.Response(503, json={"error": "Video model not loaded"})
    )
    with pytest.raises(HTTPException) as ei:
        await sam2_gateway.forward_post("/x", {})
    assert ei.value.detail == "Video model not loaded"


async def test_forward_get_connect_error_maps_to_503(monkeypatch):
    def handler(req):
        raise httpx.ConnectError("refused")

    _patch_transport(monkeypatch, handler)
    with pytest.raises(HTTPException) as ei:
        await sam2_gateway.forward_get("/stats")
    assert ei.value.status_code == 503


@pytest.mark.parametrize(
    ("said", "offered"),
    [
        ({"finetune_sizes": ["small", "large", "medsam2"]}, ["small", "large", "medsam2"]),
        ({}, ["small", "large"]),
    ],
)
async def test_get_status_lists_the_models_a_fine_tune_may_start_from(monkeypatch, said, offered):
    """MedSAM2 (research only) is offered where the AI service has it enabled;
    an older service, which does not report it, offers small and large."""
    body = {"model_loaded": True, "device": "cuda", "checkpoint": "ready", **said}
    _patch_transport(monkeypatch, lambda req: httpx.Response(200, json=body))
    out = await sam2_gateway.get_status()
    assert out["available"] is True
    assert out["finetune_sizes"] == offered


async def test_get_status_handles_unreachable(monkeypatch):
    def handler(req):
        raise httpx.ConnectError("refused")

    _patch_transport(monkeypatch, handler)
    out = await sam2_gateway.get_status()
    assert out["available"] is False


# ── "busy" must stay distinguishable from "broken" across the hop ──


async def test_a_busy_503_keeps_its_retry_hint(monkeypatch):
    """SAM2 answers "at capacity, retry in 5s"; the browser must still get the 5s.

    The browser never talks to SAM2: every AI call goes through this gateway.
    Re-raising the 503 as a bare HTTPException would replace SAM2's body with
    {"detail": ...} and drop `retry_after`, so the client's retry logic would
    see no hint and give up at once. The hint is therefore sent in the standard
    Retry-After header, which survives the re-raise.
    """

    def handler(request):
        return httpx.Response(
            503,
            json={
                "error": "AI service is at memory capacity. Please retry shortly.",
                "retry_after": 5,
            },
        )

    _patch_transport(monkeypatch, handler)
    with pytest.raises(HTTPException) as exc:
        await sam2_gateway.forward_post("/segment/point", {})
    assert exc.value.status_code == 503
    assert (exc.value.headers or {}).get("Retry-After") == "5"


@pytest.mark.parametrize("code", ["ai_busy", "ai_starting", "model_not_loaded"])
async def test_a_503_passes_on_the_services_code(monkeypatch, code):
    """The page tells "busy" apart from "starting" by this code."""
    _patch_transport(
        monkeypatch, lambda req: httpx.Response(503, json={"error": "words", "code": code})
    )
    with pytest.raises(HTTPException) as exc:
        await sam2_gateway.forward_post("/segment/point", {})
    assert (exc.value.status_code, getattr(exc.value, "code", None)) == (503, code)


async def test_a_broken_503_has_no_retry_hint(monkeypatch):
    """A service that is down, not busy, must not invite a retry.

    Without this the client would wait and re-send against something that is
    not coming back within the wait.
    """

    def handler(request):
        return httpx.Response(503, json={"error": "Video model not loaded"})

    _patch_transport(monkeypatch, handler)
    with pytest.raises(HTTPException) as exc:
        await sam2_gateway.forward_post("/video/propagate", {})
    assert exc.value.status_code == 503
    assert "Retry-After" not in (exc.value.headers or {})


async def test_a_nonsense_retry_hint_is_ignored_not_forwarded(monkeypatch):
    """Whatever the service sends, the Retry-After header the gateway sends is valid."""

    def handler(request):
        return httpx.Response(503, json={"error": "busy", "retry_after": "soon"})

    _patch_transport(monkeypatch, handler)
    with pytest.raises(HTTPException) as exc:
        await sam2_gateway.forward_post("/segment/point", {})
    assert "Retry-After" not in (exc.value.headers or {})


# ── A model file someone uploads ──


async def test_an_uploaded_file_goes_on_whole_and_a_refusal_keeps_its_reason(monkeypatch):
    seen: dict = {}

    def handler(req):
        seen["body"], seen["length"] = req.read(), req.headers.get("content-length")
        if req.url.params.get("model_size") == "large":
            return httpx.Response(
                400,
                json={
                    "error": "These weights do not fit SAM2 Large (3 missing). They look like SAM2 Small."
                },
            )
        return httpx.Response(201, json={"model": {"model_id": "m"}})

    _patch_transport(monkeypatch, handler)

    async def body():
        yield b"ab"
        yield b"cd"

    r = await sam2_gateway.forward_upload(
        "/finetune/models/upload", {"model_size": "small"}, body(), 4
    )
    assert r.status_code == 201
    assert seen["body"] == b"abcd"
    assert seen["length"] == "4"
    with pytest.raises(HTTPException) as ei:
        await sam2_gateway.forward_upload(
            "/finetune/models/upload", {"model_size": "large"}, body(), 4
        )
    assert ei.value.status_code == 400
    assert "look like SAM2 Small" in ei.value.detail


async def test_an_upload_whose_connection_drops_is_a_502(monkeypatch):
    def handler(req):
        raise httpx.ReadError("Connection reset by peer")

    _patch_transport(monkeypatch, handler)

    async def body():
        yield b"ab"

    with pytest.raises(HTTPException) as ei:
        await sam2_gateway.forward_upload("/finetune/models/upload", {}, body(), 2)
    assert ei.value.status_code == 502
    assert ei.value.detail == "The connection to the AI service dropped. Try again."


# ── The model lists ──


@pytest.mark.parametrize(
    ("status", "body", "expected"),
    [
        (404, {"error": "not here"}, 502),
        (500, {"error": "boom"}, 502),
        (503, {"error": "starting"}, 503),
        (200, {"something": "else"}, 502),
    ],
)
async def test_a_model_list_that_fails_is_not_an_empty_store(monkeypatch, status, body, expected):
    """An error answer would otherwise read as "no models", and a model that
    exists would be refused as not found."""

    def handler(req):
        return httpx.Response(status, json=body)

    _patch_transport(monkeypatch, handler)
    with pytest.raises(HTTPException) as ei:
        await sam2_gateway.workspace_models("finetune", "ws")
    assert ei.value.status_code == expected
    monkeypatch.setattr(sam2_gateway, "_model_workspace", {})
    monkeypatch.setattr(sam2_gateway, "_last_store_scan", 0.0)
    sam2_gateway._scan_task = None
    with pytest.raises(HTTPException) as ei:
        await sam2_gateway.model_workspace("some-model")
    assert ei.value.status_code == expected


# ── purge when a workspace or organization is deleted ──


async def test_the_purge_counts_only_what_the_service_deleted(monkeypatch, caplog):
    """A model the service refuses to delete, or fails on, is logged and not
    counted."""
    caplog.set_level("WARNING")
    models = {
        "finetune": [
            {"model_id": "a1", "workspace_id": "ws"},
            {"model_id": "a2", "workspace_id": "ws"},
            {"model_id": "a3", "workspace_id": "other"},
        ],
        "detector": [{"model_id": "d1", "workspace_id": "ws"}],
    }
    deleted: list[str] = []
    choices: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        kind = req.url.path.split("/")[1]
        if req.method == "POST":
            return httpx.Response(200, json={"cancelled": 0})
        if req.method == "GET":
            return httpx.Response(200, json={"models": models[kind]})
        if req.url.path == "/finetune/choice":
            choices.append(json.loads(req.content)["workspace_id"])
            return httpx.Response(200, json={"deleted": True})
        model_id = req.url.path.rsplit("/", 1)[1]
        if model_id == "a2":
            return httpx.Response(409, json={"error": "in use"})
        deleted.append(model_id)
        return httpx.Response(200, json={"deleted": True})

    _patch_transport(monkeypatch, handler)
    assert await sam2_gateway.purge_workspace_models(["ws"]) == 2
    assert sorted(deleted) == ["a1", "d1"]
    assert any("a2" in m and "409" in m for m in caplog.messages)
    # The SAM2 choice too, which keeps sizes of plain SAM2 even with no model.
    assert choices == ["ws"]


async def test_a_failed_model_list_skips_the_purge_and_logs_it(monkeypatch, caplog):
    caplog.set_level("WARNING")

    def handler(req: httpx.Request) -> httpx.Response:
        if req.method == "GET":
            return httpx.Response(500, text="Traceback ...")
        return httpx.Response(200, json={})

    _patch_transport(monkeypatch, handler)
    assert await sam2_gateway.purge_workspace_models(["ws"]) == 0
    assert any("the list answered 500" in m for m in caplog.messages)


@pytest.mark.parametrize(
    "failure",
    [httpx.ConnectError("no route"), httpx.ReadTimeout("no answer")],
    ids=["unreachable", "timed out"],
)
async def test_a_service_that_does_not_answer_stops_the_purge_at_once(monkeypatch, caplog, failure):
    """With the AI service down, each call waits before failing. Deleting an
    organization made five calls per workspace in turn, and took longer than
    the browser waits (30 s) with two workspaces. The first unanswered call now
    ends the purge."""
    caplog.set_level("WARNING")
    calls: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        calls.append(f"{req.method} {req.url.path}")
        raise type(failure)(str(failure), request=req)

    _patch_transport(monkeypatch, handler)
    assert await sam2_gateway.purge_workspace_models(["w1", "w2", "w3"]) == 0
    assert calls == ["POST /finetune/cancel-workspace"]
    assert any("did not answer" in m for m in caplog.messages)


async def test_a_refusal_from_the_service_does_not_stop_the_purge(monkeypatch):
    """A service that answers, even with an error, is up: the purge goes on."""
    deleted: list[str] = []

    def handler(req: httpx.Request) -> httpx.Response:
        if req.method == "POST":
            return httpx.Response(503, json={"error": "busy"})
        if req.method == "GET":
            kind = req.url.path.split("/")[1]
            return httpx.Response(
                200, json={"models": [{"model_id": f"{kind}-1", "workspace_id": "ws"}]}
            )
        deleted.append(req.url.path)
        return httpx.Response(200, json={"deleted": True})

    _patch_transport(monkeypatch, handler)
    assert await sam2_gateway.purge_workspace_models(["ws"]) == 2
    assert sorted(deleted) == [
        "/detector/models/detector-1",
        "/finetune/choice",
        "/finetune/models/finetune-1",
    ]


async def test_every_call_of_the_purge_has_the_short_timeout(monkeypatch):
    """Not the default 300 s read timeout: a service that accepts connections
    but never answers would otherwise keep a delete waiting for minutes."""
    timeouts: set[float] = set()

    def handler(req: httpx.Request) -> httpx.Response:
        timeouts.add(req.extensions["timeout"]["read"])
        if req.method == "GET":
            return httpx.Response(200, json={"models": [{"model_id": "m1", "workspace_id": "ws"}]})
        return httpx.Response(200, json={})

    _patch_transport(monkeypatch, handler)
    await sam2_gateway.purge_workspace_models(["ws"])
    assert timeouts == {sam2_gateway.PURGE_TIMEOUT.read}


async def test_the_lists_of_models_wait_30_s_at_most(monkeypatch):
    """Not the default 300 s read timeout: the browser stops waiting after
    30 s, and a stuck service would keep each request open for minutes."""
    timeouts: list[float] = []

    def handler(req: httpx.Request) -> httpx.Response:
        timeouts.append(req.extensions["timeout"]["read"])
        return httpx.Response(200, json={"models": []})

    _patch_transport(monkeypatch, handler)
    await sam2_gateway.forward_get("/finetune/models")
    await sam2_gateway.forward_get("/finetune/choice?workspace_id=ws")
    await sam2_gateway.workspace_models("detector", "ws")
    assert timeouts == [30.0, 30.0, 30.0]


async def test_get_status_keeps_unexpected_errors_in_the_log(monkeypatch, caplog):
    """Any signed-in user can read the status, so an unexpected error's own
    text stays in the log."""

    def handler(req):
        raise RuntimeError("cannot reach http://sam2.internal:5001/status")

    _patch_transport(monkeypatch, handler)
    out = await sam2_gateway.get_status()
    assert out == {"available": False, "error": "SAM2 service error"}
    assert any("SAM2 status check failed" in m for m in caplog.messages)


# ── Dropped connections, images the service cannot decode, and its paths ──


def _transport(monkeypatch, handler):
    def factory():
        return httpx.AsyncClient(transport=httpx.MockTransport(handler))

    monkeypatch.setattr(sam2_gateway, "_client", factory)


async def test_a_read_is_tried_once_more_on_a_dropped_connection(monkeypatch):
    calls: list[str] = []

    def handler(request):
        calls.append(request.method)
        if len(calls) == 1:
            raise httpx.RemoteProtocolError("Server disconnected without sending a response.")
        return httpx.Response(200, json={"models": []})

    _transport(monkeypatch, handler)
    resp = await sam2_gateway.forward_get("/finetune/models")
    assert resp.status_code == 200
    assert calls == ["GET", "GET"]


async def test_a_read_dropped_twice_is_a_502_and_is_not_tried_a_third_time(monkeypatch):
    calls: list[str] = []

    def handler(request):
        calls.append(request.method)
        raise httpx.ReadError("Connection reset by peer")

    _transport(monkeypatch, handler)
    with pytest.raises(HTTPException) as ei:
        await sam2_gateway.forward_get("/finetune/models")
    assert ei.value.status_code == 502
    assert calls == ["GET", "GET"]


async def test_a_post_is_never_tried_again(monkeypatch):
    """The service may have acted on it (started a training) before the
    connection dropped."""
    calls: list[str] = []

    def handler(request):
        calls.append(request.method)
        raise httpx.RemoteProtocolError("Server disconnected without sending a response.")

    _transport(monkeypatch, handler)
    with pytest.raises(HTTPException) as ei:
        await sam2_gateway.forward_post("/finetune/start", {})
    assert ei.value.status_code == 502
    assert calls == ["POST"]


async def test_an_image_the_ai_service_cannot_decode_is_a_422_not_a_500(monkeypatch):
    """What a header check cannot see (a JPEG cut short) still reaches the
    service, which answers with a 500, its decoder's text and a code."""
    _transport(
        monkeypatch,
        lambda request: httpx.Response(
            500,
            json={
                "error": "cannot identify image file <_io.BytesIO object at 0x7f3a>",
                "code": "bad_image",
            },
        ),
    )
    with pytest.raises(HTTPException) as ei:
        await sam2_gateway.forward_post("/segment/point", {})
    assert ei.value.status_code == 422
    assert "could not be read" in ei.value.detail
    assert getattr(ei.value, "code", None) == "bad_image"


@pytest.mark.parametrize("status", [400, 500])
@pytest.mark.parametrize(
    ("code", "said"),
    [
        ("image_too_large", "The picture is too large"),
        ("bad_image", "The image could not be read"),
        ("frame_not_in_clip", "not in the clip"),
        ("no_prompt", "mask could not be read"),
        ("bad_frame", "frame of the clip could not be read"),
    ],
)
async def test_a_refusal_of_the_input_is_a_plain_422_with_its_code(monkeypatch, status, code, said):
    """The AI service's code, not its wording, decides: the browser gets a
    plain 422 instead of the service's raw text."""
    _transport(
        monkeypatch,
        lambda request: httpx.Response(status, json={"error": "decoder's words", "code": code}),
    )
    with pytest.raises(HTTPException) as ei:
        await sam2_gateway.forward_post("/video/add_prompt", {})
    assert ei.value.status_code == 422
    assert said in ei.value.detail
    assert getattr(ei.value, "code", None) == code


async def test_a_400_without_a_code_of_the_input_is_passed_on(monkeypatch):
    """Its words alone, even a decoder's, do not make it a refusal of the input."""
    said = {"error": "cannot identify image file", "code": "too_many_frames"}
    _transport(monkeypatch, lambda request: httpx.Response(400, json=said))
    r = await sam2_gateway.forward_post("/video/init", {})
    assert r.status_code == 400
    assert json.loads(r.body) == said
