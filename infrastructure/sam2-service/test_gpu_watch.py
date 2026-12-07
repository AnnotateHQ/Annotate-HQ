"""A GPU that stops working: the worker reports it, answers "restarting" and
exits so that a new one starts; cleanup code still runs; the statistics stay
valid JSON."""

import json
import types

import pytest
import torch

import app
import gpu_watch
import memory


@pytest.fixture
def watch(monkeypatch):
    """A fresh watch whose exit is recorded instead of ending the tests."""
    monkeypatch.setattr(gpu_watch, "_lost", None)
    exits = []
    monkeypatch.setattr(gpu_watch, "_schedule_exit", lambda: exits.append(True))
    return exits


@pytest.fixture
def gpu(monkeypatch):
    """Make the service believe it has a GPU; `broken` makes every CUDA call
    the watch and the cleanup make fail, as after a driver reset."""
    state = types.SimpleNamespace(broken=False)
    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)

    def probe():
        if state.broken:
            raise RuntimeError("CUDA error: unknown error")

    def empty_cache():
        if state.broken:
            raise RuntimeError("CUDA error: unknown error")

    monkeypatch.setattr(gpu_watch, "_probe", probe)
    monkeypatch.setattr(torch.cuda, "empty_cache", empty_cache)
    return state


def test_without_a_gpu_nothing_is_probed(watch, monkeypatch):
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    assert gpu_watch.check_after(RuntimeError("anything")) is False
    assert gpu_watch.lost() is None
    assert watch == []


def test_an_error_on_a_working_gpu_changes_nothing(watch, gpu):
    assert gpu_watch.check_after(RuntimeError("a bad shape")) is False
    assert gpu_watch.lost() is None
    assert watch == []


def test_running_out_of_memory_leaves_the_gpu_in_use(watch, gpu):
    gpu.broken = True  # not even probed
    assert gpu_watch.check_after(torch.cuda.OutOfMemoryError("CUDA out of memory")) is False
    assert gpu_watch.lost() is None


def test_a_gpu_that_stopped_working_is_reported_once_and_the_worker_exits(watch, gpu):
    gpu.broken = True
    assert gpu_watch.check_after(RuntimeError("CUDA error: unknown error")) is True
    assert gpu_watch.check_after(RuntimeError("CUDA error: unknown error")) is True
    assert gpu_watch.lost() == "CUDA error: unknown error"
    assert watch == [True]


def test_health_and_status_say_restarting_once_the_gpu_is_lost(watch, gpu):
    client = app.app.test_client()
    gpu.broken = True
    gpu_watch.check_after(RuntimeError("CUDA error: unknown error"))
    health = client.get("/health")
    assert health.status_code == 503
    assert health.get_json()["status"] == "starting"
    assert health.get_json()["detail"] == gpu_watch.RESTARTING
    assert client.get("/status").get_json()["checkpoint"] == "starting"


def test_a_request_that_fails_on_a_lost_gpu_is_answered_as_starting(watch, gpu, monkeypatch):
    def broken():
        raise RuntimeError("CUDA error: unknown error")

    monkeypatch.setattr(app.propagation, "activity", broken)
    gpu.broken = True
    resp = app.app.test_client().get("/stats")
    assert resp.status_code == 503
    assert resp.get_json() == {
        "error": gpu_watch.RESTARTING,
        "code": "ai_starting",
        "retry_after": 10,
    }
    assert resp.headers["Retry-After"] == "10"
    assert watch == [True]


def test_a_request_that_fails_on_a_working_gpu_is_still_a_500(watch, gpu, monkeypatch):
    def broken():
        raise RuntimeError("a bad shape")

    monkeypatch.setattr(app.propagation, "activity", broken)
    resp = app.app.test_client().get("/stats")
    assert resp.status_code == 500
    assert resp.get_json() == {"error": "The AI service failed."}
    assert watch == []


def test_emptying_the_cache_of_a_lost_gpu_does_not_raise(gpu):
    gpu.broken = True
    memory.empty_gpu_cache()


def _strict(data: bytes) -> dict:
    def refuse(name):
        raise ValueError(f"{name} is not JSON")

    return json.loads(data, parse_constant=refuse)


def test_statistics_stay_valid_json_when_the_gpu_does_not_answer(monkeypatch):
    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(torch.cuda, "current_device", lambda: 0)
    monkeypatch.setattr(torch.cuda, "get_device_name", lambda i: "A GPU")
    monkeypatch.setattr(
        torch.cuda, "get_device_properties", lambda i: types.SimpleNamespace(total_memory=8 << 30)
    )
    monkeypatch.setattr(torch.cuda, "memory_allocated", lambda i: 1 << 30)
    monkeypatch.setattr(torch.cuda, "memory_reserved", lambda i: 2 << 30)
    # What the reader returns when the GPU does not answer.
    monkeypatch.setattr(memory, "free_vram_mb", lambda: float("inf"))
    resp = app.app.test_client().get("/stats")
    assert resp.status_code == 200
    body = _strict(resp.data)
    assert body["vram"]["free_gb"] is None
    assert body["vram"]["used_gb"] == 1.0
