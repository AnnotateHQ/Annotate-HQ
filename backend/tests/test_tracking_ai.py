"""What the tracking worker makes of the AI service's answers: wait, use fewer
frames, try again, or stop. The answers (words and codes) are the service's
own; the codes decide."""

import json

import httpx
import pytest

from src.services.tracking_ai import (
    AIOutOfMemory,
    AIRefused,
    AIUnavailable,
    Interrupted,
    ModelGone,
    SessionLost,
    StoppedEarly,
    TrackingAI,
)


def ai_answering(handler) -> TrackingAI:
    return TrackingAI(
        httpx.AsyncClient(base_url="http://sam2", transport=httpx.MockTransport(handler))
    )


def always(status, body):
    return ai_answering(lambda _r: httpx.Response(status, json=body))


async def carry_on():
    pass


@pytest.mark.parametrize(
    ("status", "body"),
    [
        # /video/init loading the frames onto the GPU.
        (500, {"error": "CUDA out of memory. Tried to allocate 2.00 GiB", "code": "out_of_memory"}),
        # /video/init: more frames than fit now.
        (
            400,
            {
                "error": "Too many frames (500). At this video size, about 300 fit in the "
                "server's free memory right now.",
                "code": "too_many_frames",
                "frames": 500,
                "max_frames": 300,
            },
        ),
    ],
)
async def test_out_of_memory_means_fewer_frames(status, body):
    with pytest.raises(AIOutOfMemory):
        await always(status, body).open_session([b"x"], [0], "large", None)


async def test_words_about_memory_without_the_code_are_a_refusal():
    with pytest.raises(AIRefused):
        await always(500, {"error": "CUDA out of memory"}).open_session([b"x"], [0], "large", None)


@pytest.mark.parametrize("status", [502, 503, 504])
async def test_a_service_busy_or_away_is_waited_for(status):
    with pytest.raises(AIUnavailable):
        await always(status, {"error": "Video model not loaded"}).open_session(
            [b"x"], [0], "large", None
        )


async def test_a_service_full_for_now_is_waited_for_not_shrunk_for():
    """Other sessions are using the memory and will release it, so fewer frames
    would not help, and a run halved down to nothing would fail."""
    full = always(503, {"error": "Not enough free memory for a new video session."})
    with pytest.raises(AIUnavailable):
        await full.open_session([b"x"], [0], "large", None)


async def test_no_connection_is_waited_for():
    def refuse(_request):
        raise httpx.ConnectError("connection refused")

    with pytest.raises(AIUnavailable):
        await ai_answering(refuse).frame_limit(1024, 576)


async def test_a_lost_session_starts_the_chunk_again():
    with pytest.raises(SessionLost):
        await always(
            404, {"error": "Session not found or expired", "code": "session_not_found"}
        ).seed_mask("s", 0, 1, "m")


async def test_a_job_the_service_no_longer_knows_starts_the_chunk_again():
    def answer(request):
        if request.url.path == "/video/propagate":
            return httpx.Response(202, json={"job_id": "j"})
        return httpx.Response(404, json={"error": "Job not found", "code": "job_not_found"})

    with pytest.raises(SessionLost):
        await ai_answering(answer).propagate("s", [1], carry_on)


async def test_any_other_refusal_is_a_refusal():
    with pytest.raises(AIRefused):
        await always(400, {"error": "All frames must have the same dimensions"}).open_session(
            [b"x"], [0], "large", None
        )


async def test_a_404_of_something_else_is_a_refusal_that_keeps_its_code():
    with pytest.raises(AIRefused) as refused:
        await always(404, {"error": "Model not found", "code": "model_not_found"}).detect(
            [b"x"], "m", 0.5, [0]
        )
    assert refused.value.code == "model_not_found"


async def test_a_job_out_of_memory_means_fewer_frames():
    def answer(request):
        if request.url.path == "/video/propagate":
            return httpx.Response(202, json={"job_id": "j"})
        return httpx.Response(
            200, json={"status": "error", "error": "CUDA out of memory.", "code": "out_of_memory"}
        )

    with pytest.raises(AIOutOfMemory):
        await ai_answering(answer).propagate("s", [1], carry_on)


async def test_a_job_failing_otherwise_reports_it():
    def answer(request):
        if request.url.path == "/video/propagate":
            return httpx.Response(202, json={"job_id": "j"})
        return httpx.Response(200, json={"status": "error", "error": "index out of range"})

    with pytest.raises(AIRefused, match="index out of range"):
        await ai_answering(answer).propagate("s", [1], carry_on)


async def test_a_finished_job_gives_its_results():
    results = {"1": {"5": {"polygons": []}}}

    def answer(request):
        if request.url.path == "/video/propagate":
            return httpx.Response(202, json={"job_id": "j"})
        return httpx.Response(200, json={"status": "done", "results": results})

    assert await ai_answering(answer).propagate("s", [1], carry_on) == results


async def test_stopping_cancels_the_job_on_the_service():
    seen = []

    def answer(request):
        seen.append(request.url.path)
        if request.url.path == "/video/propagate":
            return httpx.Response(202, json={"job_id": "j"})
        return httpx.Response(200, json={"success": True})

    async def stop():
        raise Interrupted

    with pytest.raises(Interrupted):
        await ai_answering(answer).propagate("s", [1], stop)
    assert "/video/propagate/cancel/j" in seen


async def test_a_stopped_job_gives_back_the_frames_it_had_done():
    """A Track run stopped part way keeps what it tracked: the job is
    cancelled, and the frames it got through come back with the stop."""
    done = {"1": {"5": {"polygons": [[[0, 0], [1, 0], [1, 1]]]}}}
    seen = []

    def answer(request):
        seen.append(request.url.path)
        if request.url.path == "/video/propagate":
            return httpx.Response(202, json={"job_id": "j"})
        if request.url.path == "/video/propagate/cancel/j":
            return httpx.Response(200, json={"success": True})
        if "/video/propagate/cancel/j" in seen:
            return httpx.Response(200, json={"status": "cancelled", "results": done})
        return httpx.Response(200, json={"status": "running", "progress": 10})

    async def stop():
        raise StoppedEarly

    with pytest.raises(StoppedEarly) as caught:
        await ai_answering(answer).propagate("s", [1], stop)
    assert caught.value.results == done
    assert seen.count("/video/propagate/cancel/j") == 1


async def test_a_stopped_job_that_does_not_let_go_in_time_gives_nothing(monkeypatch):
    from src.services import tracking_ai

    monkeypatch.setattr(tracking_ai, "_STOP_WAIT_SECONDS", 0.0)

    def answer(request):
        if request.url.path == "/video/propagate":
            return httpx.Response(202, json={"job_id": "j"})
        return httpx.Response(200, json={"status": "running", "progress": 10, "success": True})

    async def stop():
        raise StoppedEarly

    with pytest.raises(StoppedEarly) as caught:
        await ai_answering(answer).propagate("s", [1], stop)
    assert caught.value.results == {}


async def test_only_the_workspaces_own_models_are_listed():
    models = [
        {"workspace_id": "w", "active": True, "label_id": "a", "model_id": "m1"},
        {"workspace_id": "w", "active": False, "label_id": "b", "model_id": "m2"},
        {"workspace_id": "other", "active": True, "label_id": "c", "model_id": "m3"},
    ]
    listed = await always(200, {"models": models}).workspace_models("w")
    assert [m["model_id"] for m in listed] == ["m1", "m2"]


async def test_the_model_choice_is_read_for_the_workspace():
    asked: list[str] = []

    def answer(request):
        asked.append(str(request.url.params))
        body = {
            "all": "m1",
            "labels": {"a": None, "b": "m2", "c": 3},
            "sizes": {"a": "small", "d": 4},
        }
        return httpx.Response(200, json=body)

    choice = await ai_answering(answer).model_choice("w")
    assert asked == ["workspace_id=w"]
    assert choice == {
        "all": "m1",
        "labels": {"a": None, "b": "m2", "c": None},
        "sizes": {"a": "small"},
    }


async def test_a_model_gone_since_the_run_looked_starts_the_chunk_again():
    """The model is deleted between the run's lookup and its session, so the
    service opens the session with its base model. The chunk is started again,
    rather than passing the base model's results off as the fine-tuned model's."""
    calls: list[str] = []

    def answer(request):
        calls.append(request.url.path)
        if request.url.path == "/video/init":
            return httpx.Response(200, json={"session_id": "s", "finetuned": False})
        return httpx.Response(200, json={"success": True})

    with pytest.raises(ModelGone):
        await ai_answering(answer).open_session([b"x"], [0], "small", "m-gone")
    assert calls == ["/video/init", "/video/close"]
    # With no model asked for, the base model is the one asked for.
    assert await ai_answering(answer).open_session([b"x"], [0], "small", None) == "s"


async def test_closing_a_session_never_fails_a_chunk():
    def refuse(_request):
        raise httpx.ConnectError("gone")

    await ai_answering(refuse).close_session("s")


async def test_a_keyframe_of_points_gives_up_its_predictor_at_once():
    calls = []

    def handler(request):
        calls.append((request.url.path, json.loads(request.content)))
        return httpx.Response(200, json={"success": True, "session_id": "k", "mask": "cG5n"})

    ai = ai_answering(handler)
    mask = await ai.mask_from_points(b"jpeg", [[10.0, 20.0]], [[50.0, 60.0]], 320.0, "large", None)
    assert mask == "cG5n"
    path, body = calls[0]
    assert path == "/segment/keyframe"
    assert body["points"] == [[10.0, 20.0]]
    assert body["negatives"] == [[50.0, 60.0]]
    assert body["min_area"] == 320.0
    assert "finetune_model_id" not in body
    # The call names its own session, and releases it by that name.
    assert isinstance(body["session_id"], str)
    assert body["session_id"]
    assert calls[1] == ("/session/release", {"session_id": body["session_id"]})


async def test_a_keyframe_that_fails_still_gives_up_its_predictor():
    calls = []

    def handler(request):
        calls.append((request.url.path, json.loads(request.content)))
        if request.url.path == "/segment/keyframe":
            return httpx.Response(500, json={"error": "something broke"})
        return httpx.Response(200, json={"success": True})

    with pytest.raises(AIRefused):
        await ai_answering(handler).mask_from_points(b"j", [[1.0, 2.0]], [], 0.0, "large", None)
    assert [path for path, _ in calls] == ["/segment/keyframe", "/session/release"]
    assert calls[1][1] == {"session_id": calls[0][1]["session_id"]}


async def test_a_release_that_fails_does_not_lose_the_mask():
    def handler(request):
        if request.url.path == "/session/release":
            raise httpx.ConnectError("gone")
        return httpx.Response(200, json={"success": True, "mask": "cG5n"})

    mask = await ai_answering(handler).mask_from_points(b"j", [[1.0, 2.0]], [], 0.0, "large", None)
    assert mask == "cG5n"


async def test_a_keyframe_of_points_uses_the_label_s_own_model():
    calls = []

    def handler(request):
        calls.append(json.loads(request.content))
        return httpx.Response(200, json={"success": True, "mask": "cG5n"})

    await ai_answering(handler).mask_from_points(b"j", [[1.0, 2.0]], [], 0.0, "large", "tuned")
    assert calls[0]["finetune_model_id"] == "tuned"
    assert len(calls) == 1


async def test_a_box_answers_with_what_was_found_inside_it():
    ai = always(200, {"mask": "cGljdHVyZQ=="})
    assert await ai.seed_box("s", 0, 1, [1.0, 2.0, 3.0, 4.0]) == "cGljdHVyZQ=="


async def test_a_run_states_how_it_wants_its_outlines():
    bodies = []

    def handler(request):
        if request.url.path == "/video/propagate":
            bodies.append(json.loads(request.content))
            return httpx.Response(202, json={"job_id": "j"})
        return httpx.Response(200, json={"status": "done", "results": {}})

    ai = ai_answering(handler)
    await ai.propagate("s", [1], carry_on, {"epsilon_factor": 0.002, "min_area": 64.0})
    assert bodies[0]["outline"] == {"epsilon_factor": 0.002, "min_area": 64.0}
