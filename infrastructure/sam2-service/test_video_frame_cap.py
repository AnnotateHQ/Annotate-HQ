"""How many frames a propagation may span.

The limit is arithmetic over what varies (frame size, the model's input size,
free RAM and VRAM, the sessions already open), bounded by a configured
ceiling. These tests pin that arithmetic.
"""

import base64
import io
import time
import types

import pytest
import torch
from PIL import Image

import app
import memory
import model_loading
import video_sessions as vs
from image_utils import image_size


@pytest.fixture(autouse=True)
def fixed_limits(monkeypatch, fake_sam2_predictor):
    """Limits that make the arithmetic checkable by hand, and no sessions."""
    monkeypatch.setattr(memory, "MIN_FREE_RAM_MB", 2000)
    monkeypatch.setattr(memory, "MIN_FREE_VRAM_MB", 2000)
    monkeypatch.setattr(vs, "MAX_VIDEO_FRAMES", 1000)
    monkeypatch.setattr(vs, "FRAME_MEM_SAFETY", 1.25)
    monkeypatch.setattr(model_loading, "_loaded", {})
    vs.video_sessions.clear()
    yield
    vs.video_sessions.clear()


@pytest.fixture
def cpu(monkeypatch):
    """A machine with no GPU and the given free RAM (MB)."""

    def set_free_ram(free_mb: float) -> None:
        monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
        monkeypatch.setattr(memory, "free_ram_mb", lambda: float(free_mb))
        monkeypatch.setattr(memory, "free_vram_mb", lambda: float("inf"))

    return set_free_ram


@pytest.fixture
def gpu(monkeypatch):
    """A machine with a GPU and the given free RAM and VRAM (MB)."""

    def set_free(ram_mb: float, vram_mb: float) -> None:
        monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
        monkeypatch.setattr(memory, "free_ram_mb", lambda: float(ram_mb))
        monkeypatch.setattr(memory, "free_vram_mb", lambda: float(vram_mb))

    return set_free


def test_the_per_frame_estimate_on_a_cpu(cpu):
    # 1024x576: masks 1.125 MB + model input 12 MB, times 1.25.
    cpu(10_000)
    ram_per, vram_per = vs._per_frame_mb(1024, 576)
    assert abs(ram_per - 16.40625) < 0.01
    assert vram_per == 0.0


def test_on_a_gpu_the_model_input_moves_to_vram(cpu, gpu):
    cpu(10_000)
    ram_cpu, _ = vs._per_frame_mb(1024, 576)
    gpu(100_000, 100_000)
    ram_gpu, vram_gpu = vs._per_frame_mb(1024, 576)
    assert vram_gpu == 15.0
    assert ram_gpu < ram_cpu


def test_on_a_cpu_the_cap_is_set_by_ram(cpu):
    cpu(10_000)  # 8000 MB to spend above the 2000 MB floor
    ram_per, _ = vs._per_frame_mb(1024, 576)
    cap = vs.video_frame_cap(1024, 576)
    assert cap["limiting"] == "ram"
    assert cap["max_frames"] == int(8000 / ram_per)


def test_on_a_gpu_the_cap_is_set_by_vram(gpu):
    gpu(100_000, 8_000)  # 6000 MB of VRAM to spend above the floor
    cap = vs.video_frame_cap(1024, 576)
    assert cap["limiting"] == "vram"
    assert cap["max_frames"] == 400


def test_with_memory_to_spare_the_ceiling_applies(gpu):
    gpu(100_000, 100_000)
    cap = vs.video_frame_cap(1024, 576)
    assert cap["max_frames"] == 1000
    assert cap["limiting"] == "config"


def test_bigger_frames_lower_the_cap(cpu):
    cpu(10_000)
    small = vs.video_frame_cap(640, 360)["max_frames"]
    large = vs.video_frame_cap(1024, 576)["max_frames"]
    assert large < small


def test_an_idle_session_counts_as_free_and_a_propagating_one_does_not(cpu):
    cpu(4_000)  # 2000 MB to spend: about 108 frames
    base = vs.video_frame_cap(1024, 576)["max_frames"]
    vs.video_sessions["idle"] = {
        "frame_size": (1024, 576),
        "frame_count": 3,
        "last_access": time.time(),
    }
    assert vs.video_frame_cap(1024, 576)["max_frames"] == base + 3
    vs.video_sessions["idle"]["propagating"] = True
    assert vs.video_frame_cap(1024, 576)["max_frames"] == base


def test_with_no_memory_left_the_cap_is_zero(cpu):
    cpu(500)  # below the 2000 MB floor
    assert vs.video_frame_cap(1024, 576)["max_frames"] == 0


def test_the_model_input_side_is_read_from_a_loaded_predictor(monkeypatch):
    model_loading._loaded[("video", "large")] = types.SimpleNamespace(image_size=512)
    assert model_loading.model_input_side() == 512
    model_loading._loaded.clear()
    assert model_loading.model_input_side() == 1024


def _png(width: int, height: int) -> str:
    buf = io.BytesIO()
    Image.new("RGB", (width, height)).save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode()


def test_image_size_reads_the_header():
    assert image_size(_png(31, 17)) == (31, 17)


def test_every_frame_must_have_the_size_the_cap_was_computed_for(cpu):
    # The cap is computed from the first frame's size: a clip that mixes sizes
    # is refused before anything is decoded.
    cpu(64_000)
    client = app.app.test_client()
    resp = client.post("/video/init", json={"frames": [_png(16, 16), _png(640, 480)]})
    assert resp.status_code == 400
    assert "same dimensions" in resp.get_json()["error"]
    resp = client.post("/video/init", json={"frames": [_png(16, 16), "bm90IGFuIGltYWdl"]})
    assert resp.status_code == 400
    assert len(vs.video_sessions) == 0
