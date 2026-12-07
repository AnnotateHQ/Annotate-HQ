"""Video sessions and propagation jobs: what they keep in memory, and for how
long. A stand-in video predictor takes the place of SAM2's."""

import base64
import io
import os
import threading
import time
import types

import numpy as np
import pytest
import torch
from PIL import Image

import app
import memory
import model_loading
import propagation
import video_sessions as vs


def _jpeg(width: int, height: int) -> str:
    buf = io.BytesIO()
    Image.new("RGB", (width, height), (90, 120, 150)).save(buf, format="JPEG")
    return base64.b64encode(buf.getvalue()).decode()


class FakeVideoPredictor:
    """Responds like SAM2's video predictor, with an empty mask. A prompt can
    be made to wait on ``release``; ``events`` records the order of the work."""

    image_size = 1024

    def __init__(self):
        self.events: list[str] = []
        self.release = threading.Event()
        self.release.set()

    def init_state(self, video_path):
        return {"video_path": video_path, "frames": 3}

    def add_new_points_or_box(self, inference_state, frame_idx, obj_id, points, labels, box):
        self.events.append("prompt starts")
        assert self.release.wait(10)
        self.events.append("prompt ends")
        return frame_idx, [obj_id], torch.zeros(1, 1, 4, 4)

    def propagate_in_video(self, inference_state, start_frame_idx=None, reverse=False):
        self.events.append("propagation")
        for i in range(inference_state["frames"]):
            yield i, [1], torch.zeros(1, 1, 4, 4)


@pytest.fixture(autouse=True)
def no_sessions_or_jobs(monkeypatch):
    monkeypatch.setitem(model_loading._loaded, ("video", "large"), FakeVideoPredictor())
    monkeypatch.setattr(memory, "has_memory_headroom", lambda: True)
    vs.video_sessions.clear()
    propagation.prop_jobs.clear()
    yield
    for session_id, session in list(vs.video_sessions.items()):
        vs.destroy_session(session_id, session)
    vs.video_sessions.clear()
    propagation.prop_jobs.clear()


@pytest.fixture
def client():
    return app.app.test_client()


def test_a_session_keeps_the_size_and_count_of_its_frames_not_the_frames(client):
    resp = client.post("/video/init", json={"frames": [_jpeg(64, 48)] * 3})
    assert resp.status_code == 200, resp.get_json()
    body = resp.get_json()
    assert body["num_frames"] == 3
    assert body["frame_size"] == [64, 48]
    session = vs.video_sessions[body["session_id"]]
    assert "frames" not in session
    assert session["frame_size"] == (64, 48)
    assert session["frame_count"] == 3


def _job(status: str, finished_ago: float | None = None, **extra) -> dict:
    now = time.time()
    job = {"job_id": "j", "status": status, "session_id": "s", "created_at": now - 1000, **extra}
    if finished_ago is not None:
        job["finished_at"] = now - finished_ago
    return job


def test_ended_jobs_are_pruned_after_their_grace_period_cancelled_ones_too():
    keep = propagation.PROP_JOB_KEEP_SECONDS
    propagation.prop_jobs.update(
        {
            "done-old": _job("done", keep + 10),
            "error-old": _job("error", keep + 10),
            "cancelled-old": _job("cancelled", keep + 10, results={"1": {}}),
            "cancelled-new": _job("cancelled", 5),
            "running": _job("running"),
            "queued": _job("queued"),
        }
    )
    with propagation.prop_jobs_lock:
        propagation.prune_prop_jobs()
    assert set(propagation.prop_jobs) == {"cancelled-new", "running", "queued"}


def test_a_status_read_prunes_the_ended_jobs(client):
    propagation.prop_jobs["old"] = _job("cancelled", propagation.PROP_JOB_KEEP_SECONDS + 10)
    propagation.prop_jobs["mine"] = _job("running")
    assert client.get("/video/propagate/status/mine").status_code == 200
    assert "old" not in propagation.prop_jobs


def test_a_cancelled_jobs_results_are_given_once(client):
    results = {"1": {"7": {"area": 3, "polygons": [[[0, 0], [1, 0], [1, 1]]]}}}
    propagation.prop_jobs["stopped"] = _job("cancelled", 1, results=results, num_frames=1)
    first = client.get("/video/propagate/status/stopped").get_json()
    assert first["status"] == "cancelled"
    assert first["results"] == results
    second = client.get("/video/propagate/status/stopped").get_json()
    assert second["status"] == "cancelled"
    assert "results" not in second


def test_a_finished_jobs_results_can_be_read_again_within_the_grace_period(client):
    # A poll whose response was lost on the way is repeated.
    propagation.prop_jobs["done"] = _job("done", 1, results={"1": {}}, num_frames=1)
    assert client.get("/video/propagate/status/done").get_json()["results"] == {"1": {}}
    assert client.get("/video/propagate/status/done").get_json()["results"] == {"1": {}}


def test_destroying_a_session_releases_its_state():
    session = {"inference_state": object(), "masks": {1: {0: np.zeros((2, 2), bool)}}}
    vs.destroy_session("s", session)
    assert "inference_state" not in session
    assert "masks" not in session


class _MemoryAttention(torch.nn.Module):
    """The shape of SAM2's memory attention: a projection of the memory."""

    def __init__(self):
        super().__init__()
        self.v_proj = torch.nn.Linear(4, 4)

    def forward(self, curr, memory, curr_pos=None, memory_pos=None, num_obj_ptr_tokens=0):
        return self.v_proj(memory) + (0 if memory_pos is None else self.v_proj(memory_pos))


def test_bfloat16_memory_enters_the_memory_attention_in_the_frames_precision():
    model = types.SimpleNamespace(memory_attention=_MemoryAttention())
    frame = [torch.zeros(2, 1, 4)]
    memory = torch.zeros(3, 1, 4, dtype=torch.bfloat16)
    with pytest.raises(RuntimeError, match="dtype"):
        model.memory_attention(curr=frame, memory=memory)
    model_loading.keep_memory_in_working_precision(model)
    out = model.memory_attention(curr=frame, memory=memory, memory_pos=memory.clone())
    assert out.dtype == torch.float32


def test_a_propagation_waits_for_a_prompt_being_added_and_a_second_prompt_is_refused(client):
    predictor = FakeVideoPredictor()
    model_loading._loaded[("video", "large")] = predictor
    sid = client.post("/video/init", json={"frames": [_jpeg(16, 16)] * 3}).get_json()["session_id"]
    prompt = {"session_id": sid, "frame_idx": 0, "object_id": 1, "points": [[2, 2]]}
    predictor.release.clear()
    answers = []
    first = threading.Thread(
        target=lambda: answers.append(client.post("/video/add_prompt", json=prompt))
    )
    first.start()
    while predictor.events != ["prompt starts"]:
        time.sleep(0.01)

    second = client.post("/video/add_prompt", json={**prompt, "object_id": 2})
    assert second.status_code == 409
    job = client.post(
        "/video/propagate", json={"session_id": sid, "object_ids": [1], "direction": "forward"}
    ).get_json()
    time.sleep(0.3)
    assert predictor.events == ["prompt starts"]  # the propagation waits

    predictor.release.set()
    first.join(10)
    assert answers[0].status_code == 200
    for _ in range(100):
        status = client.get(f"/video/propagate/status/{job['job_id']}").get_json()
        if status["status"] == "done":
            break
        time.sleep(0.05)
    assert status["status"] == "done"
    assert predictor.events == ["prompt starts", "prompt ends", "propagation"]


class PassRecordingPredictor:
    """Walks frames as SAM2's propagate_in_video does: a start of None is the
    earliest prompted frame, a reverse pass goes down to frame 0 and yields
    nothing when it starts there. Records each pass and each frame yielded;
    ``on_frame`` is called before a frame is yielded."""

    image_size = 1024

    def __init__(self, num_frames: int = 0, prompted: tuple[int, ...] = (), on_frame=None):
        self.num_frames = num_frames
        self.prompted = set(prompted)
        self.on_frame = on_frame
        self.passes: list[tuple[int, bool]] = []
        self.yielded: list[tuple[int, bool]] = []

    def init_state(self, video_path):
        self.num_frames = len(os.listdir(video_path))
        return {"video_path": video_path}

    def add_new_points_or_box(self, inference_state, frame_idx, obj_id, points, labels, box):
        self.prompted.add(frame_idx)
        return frame_idx, [obj_id], torch.ones(1, 1, 4, 4)

    def propagate_in_video(self, inference_state, start_frame_idx=None, reverse=False):
        start = min(self.prompted) if start_frame_idx is None else start_frame_idx
        self.passes.append((start, reverse))
        if reverse:
            order = range(start, -1, -1) if start > 0 else range(0)
        else:
            order = range(start, self.num_frames)
        for frame_idx in order:
            if self.on_frame is not None:
                self.on_frame(frame_idx, reverse)
            self.yielded.append((frame_idx, reverse))
            yield frame_idx, [1], torch.ones(1, 1, 4, 4)


FIRST_FRAME = 1720


def _propagate(predictor, direction, num_frames, monkeypatch=None, job_id="job", pick_up=None):
    """Run one propagation job to its end, inline, on a session over frames
    FIRST_FRAME onwards. Returns the job record, the progress values it
    reported (when given ``monkeypatch``) and the session."""
    session = {
        "inference_state": {},
        "predictor": predictor,
        "frame_indices": list(range(FIRST_FRAME, FIRST_FRAME + num_frames)),
        "lock": threading.Lock(),
        "masks": {},
        "propagating": True,
        "last_access": time.time(),
    }
    vs.video_sessions["sid"] = session
    propagation.prop_jobs[job_id] = {
        "job_id": job_id,
        "status": "queued",
        "progress": 0,
        "session_id": "sid",
        "created_at": time.time(),
    }
    progress: list[int] = []
    if monkeypatch is not None:
        real_set = propagation._prop_set

        def recording_set(jid, **patch):
            if "progress" in patch:
                progress.append(patch["progress"])
            real_set(jid, **patch)

        monkeypatch.setattr(propagation, "_prop_set", recording_set)
    propagation.run_propagation(job_id, "sid", [1], direction, False, None, pick_up)
    return propagation.prop_jobs[job_id], progress, session


def _frames_of(job) -> list[int]:
    return sorted(int(f) for f in job["results"]["1"])


def test_both_goes_forward_then_back_from_the_prompted_frame():
    predictor = PassRecordingPredictor(num_frames=81, prompted=(60,))
    job, _, session = _propagate(predictor, "both", 81)
    assert predictor.passes == [(60, False), (60, True)]
    assert job["status"] == "done"
    assert job["num_frames"] == 81
    assert _frames_of(job) == list(range(FIRST_FRAME, FIRST_FRAME + 81))
    assert sorted(session["masks"][1]) == list(range(81))


def test_both_keeps_the_prompted_frame_once_and_every_frame_once():
    predictor = PassRecordingPredictor(num_frames=81, prompted=(80,))
    job, _, _ = _propagate(predictor, "both", 81)
    # The reverse pass starts on the prompted frame again; it is not stored twice.
    assert predictor.yielded.count((80, False)) == 1
    assert (80, True) in predictor.yielded
    assert _frames_of(job) == list(range(FIRST_FRAME, FIRST_FRAME + 81))
    assert job["num_frames"] == 81


def test_both_from_the_first_frame_is_a_forward_run():
    predictor = PassRecordingPredictor(num_frames=20, prompted=(0,))
    job, _, _ = _propagate(predictor, "both", 20)
    assert predictor.passes == [(0, False), (0, True)]
    assert all(not reverse for _, reverse in predictor.yielded)
    assert _frames_of(job) == list(range(FIRST_FRAME, FIRST_FRAME + 20))


def test_forward_runs_once_from_the_clips_first_frame():
    predictor = PassRecordingPredictor(num_frames=30, prompted=(0, 12))
    job, _, _ = _propagate(predictor, "forward", 30)
    assert predictor.passes == [(0, False)]
    assert _frames_of(job) == list(range(FIRST_FRAME, FIRST_FRAME + 30))


def test_backward_runs_once_in_reverse_from_the_prompted_frame():
    predictor = PassRecordingPredictor(num_frames=30, prompted=(12,))
    job, _, _ = _propagate(predictor, "backward", 30)
    assert predictor.passes == [(12, True)]
    assert _frames_of(job) == list(range(FIRST_FRAME, FIRST_FRAME + 13))


def test_progress_is_one_percent_across_both_passes(monkeypatch):
    at_reverse_start: list[int] = []

    def note_progress(frame_idx, reverse):
        if reverse and frame_idx == 49:
            at_reverse_start.append(propagation.prop_jobs["job"]["progress"])

    predictor = PassRecordingPredictor(num_frames=200, prompted=(50,), on_frame=note_progress)
    _, progress, _ = _propagate(predictor, "both", 200, monkeypatch)
    # Each whole percent once, rising, from the first frame stored to the last.
    assert progress == list(range(101))
    # The forward pass covers 150 frames of 200, and the reverse pass goes on from there.
    assert at_reverse_start == [75]


@pytest.mark.parametrize(
    ("stop_at", "passes"),
    [((70, False), [(40, False)]), ((20, True), [(40, False), (40, True)])],
    ids=["in the forward pass", "in the reverse pass"],
)
def test_a_cancel_mid_pass_stops_at_that_frame_and_keeps_what_was_tracked(stop_at, passes):
    def cancel_there(frame_idx, reverse):
        if (frame_idx, reverse) == stop_at:
            propagation.prop_jobs["job"]["cancelled"] = True

    predictor = PassRecordingPredictor(num_frames=100, prompted=(40,), on_frame=cancel_there)
    job, _, session = _propagate(predictor, "both", 100)
    assert job["status"] == "cancelled"
    assert predictor.passes == passes
    assert predictor.yielded[-1] == stop_at
    tracked = [f for f, reverse in predictor.yielded if not (reverse and f == 40)]
    assert _frames_of(job) == sorted(FIRST_FRAME + f for f in tracked)
    assert job["num_frames"] == len(tracked)
    assert "propagating" not in session


def test_the_propagate_route_runs_both_by_default_from_the_prompt(client):
    predictor = PassRecordingPredictor()
    model_loading._loaded[("video", "large")] = predictor
    init = client.post(
        "/video/init",
        json={"frames": [_jpeg(16, 16)] * 6, "frame_indices": list(range(100, 106))},
    ).get_json()
    sid = init["session_id"]
    prompt = {"session_id": sid, "frame_idx": 4, "object_id": 1, "points": [[2, 2]]}
    assert client.post("/video/add_prompt", json=prompt).status_code == 200
    job = client.post("/video/propagate", json={"session_id": sid, "object_ids": [1]}).get_json()
    for _ in range(100):
        status = client.get(f"/video/propagate/status/{job['job_id']}").get_json()
        if status["status"] == "done":
            break
        time.sleep(0.05)
    assert status["status"] == "done"
    assert predictor.passes == [(4, False), (4, True)]
    assert sorted(int(f) for f in status["results"]["1"]) == list(range(100, 106))


def test_a_tracking_run_with_hundreds_of_objects_is_propagated(client):
    # The tracker sends all the objects of one model in one call.
    predictor = PassRecordingPredictor()
    model_loading._loaded[("video", "large")] = predictor
    sid = client.post("/video/init", json={"frames": [_jpeg(16, 16)] * 6}).get_json()["session_id"]
    prompt = {"session_id": sid, "frame_idx": 0, "object_id": 1, "points": [[2, 2]]}
    assert client.post("/video/add_prompt", json=prompt).status_code == 200
    resp = client.post(
        "/video/propagate", json={"session_id": sid, "object_ids": list(range(1, 301))}
    )
    assert resp.status_code < 400
    for _ in range(100):
        status = client.get(f"/video/propagate/status/{resp.get_json()['job_id']}").get_json()
        if status["status"] == "done":
            break
        time.sleep(0.05)
    assert status["status"] == "done"
    assert len(status["results"]) == 300


@pytest.mark.parametrize(
    ("raised", "shown", "code"),
    [
        (
            RuntimeError(
                "CUDA out of memory. Tried to allocate 2.00 GiB. GPU 0 has a total capacity "
                "of 23.53 GiB. Process 4242 has 22.40 GiB memory in use."
            ),
            "The AI service ran out of memory.",
            "out_of_memory",
        ),
        (
            RuntimeError("failed in /app/sam2/modeling/x.py"),
            "The propagation failed on the AI service.",
            None,
        ),
    ],
)
def test_a_failed_propagation_reports_a_fixed_message_not_the_error_text(raised, shown, code):
    """The error's own text can name the GPU, its memory and other processes."""

    def fail(frame_idx, reverse):
        raise raised

    predictor = PassRecordingPredictor(num_frames=3, prompted=(0,), on_frame=fail)
    job, _, _ = _propagate(predictor, "forward", 3, job_id="job-fail")
    assert job["status"] == "error"
    assert job["error"] == shown
    assert job.get("code") == code


# --- Shapes taken on the way -------------------------------------------------


def _mask(*cells: tuple[int, int]) -> np.ndarray:
    """A 4x4 mask with these cells inside."""
    m = np.zeros((4, 4), dtype=bool)
    for y, x in cells:
        m[y, x] = True
    return m


TOP_LEFT = _mask((0, 0), (0, 1), (1, 0), (1, 1))
BOTTOM_RIGHT = _mask((2, 2), (2, 3), (3, 2), (3, 3))


class PickingPredictor(PassRecordingPredictor):
    """Tracks the object in the top left corner, or nowhere (``empty``), and
    records the masks given to it."""

    def __init__(self, num_frames, prompted, empty=False):
        super().__init__(num_frames=num_frames, prompted=prompted)
        self.empty = empty
        self.masks_given: list[int] = []
        self.shapes_given: list[np.ndarray] = []
        self.boxes_given: list[tuple[int, list[float]]] = []

    def add_new_points_or_box(self, inference_state, frame_idx, obj_id, points, labels, box):
        if box is not None:
            self.boxes_given.append((frame_idx, [float(v) for v in box]))
        return super().add_new_points_or_box(
            inference_state, frame_idx, obj_id, points, labels, box
        )

    def add_new_mask(self, inference_state, frame_idx, obj_id, mask):
        self.masks_given.append(frame_idx)
        self.shapes_given.append(mask)
        self.prompted.add(frame_idx)
        return frame_idx, [obj_id], torch.ones(1, 1, 4, 4)

    def propagate_in_video(self, inference_state, start_frame_idx=None, reverse=False):
        found = torch.zeros(1, 1, 4, 4) if self.empty else torch.from_numpy(TOP_LEFT)[None, None]
        for frame_idx, obj_ids, _ in super().propagate_in_video(
            inference_state, start_frame_idx, reverse
        ):
            yield frame_idx, obj_ids, found.float() * 2 - 1


def test_a_shape_drawn_on_the_object_further_on_is_taken_and_the_pass_goes_on_from_it():
    predictor = PickingPredictor(num_frames=81, prompted=(60,))
    job, _, _ = _propagate(predictor, "both", 81, pick_up={1: {70: [TOP_LEFT]}})
    assert predictor.masks_given == [70]
    assert predictor.passes == [(60, False), (70, False), (60, True)]
    assert job["picked"] == {"1": {str(FIRST_FRAME + 70): 0}}
    # Every frame once.
    assert _frames_of(job) == list(range(FIRST_FRAME, FIRST_FRAME + 81))
    assert sorted(predictor.yielded).count((70, False)) == 1


def test_the_job_names_which_of_the_shapes_on_a_frame_was_taken():
    predictor = PickingPredictor(num_frames=81, prompted=(60,))
    job, _, _ = _propagate(predictor, "both", 81, pick_up={1: {70: [BOTTOM_RIGHT, TOP_LEFT]}})
    assert job["picked"] == {"1": {str(FIRST_FRAME + 70): 1}}
    assert (predictor.shapes_given[0] == TOP_LEFT).all()


def test_a_shape_before_the_prompt_is_taken_on_the_way_back():
    predictor = PickingPredictor(num_frames=81, prompted=(60,))
    job, _, _ = _propagate(predictor, "both", 81, pick_up={1: {50: [TOP_LEFT]}})
    assert predictor.passes == [(60, False), (60, True), (50, True)]
    assert job["picked"] == {"1": {str(FIRST_FRAME + 50): 0}}
    assert _frames_of(job) == list(range(FIRST_FRAME, FIRST_FRAME + 81))


def test_a_shape_elsewhere_is_another_object_and_is_left():
    predictor = PickingPredictor(num_frames=81, prompted=(60,))
    job, _, _ = _propagate(predictor, "both", 81, pick_up={1: {70: [BOTTOM_RIGHT]}})
    assert predictor.masks_given == []
    assert predictor.passes == [(60, False), (60, True)]
    assert job["picked"] == {}


def test_where_the_object_is_out_of_sight_only_a_lone_shape_is_taken():
    predictor = PickingPredictor(num_frames=81, prompted=(60,), empty=True)
    job, _, _ = _propagate(predictor, "both", 81, pick_up={1: {70: [BOTTOM_RIGHT]}})
    assert job["picked"] == {"1": {str(FIRST_FRAME + 70): 0}}
    predictor = PickingPredictor(num_frames=81, prompted=(60,), empty=True)
    job, _, _ = _propagate(
        predictor, "both", 81, pick_up={1: {70: [BOTTOM_RIGHT, TOP_LEFT]}}, job_id="two"
    )
    assert job["picked"] == {}


def test_a_box_around_the_object_further_on_is_given_as_a_box_and_the_pass_goes_on_from_it():
    predictor = PickingPredictor(num_frames=81, prompted=(60,))
    box = propagation.PickUpBox((0.0, 0.0, 2.0, 2.0))
    job, _, _ = _propagate(predictor, "both", 81, pick_up={1: {70: [box]}})
    assert predictor.boxes_given == [(70, [0.0, 0.0, 2.0, 2.0])]
    assert predictor.masks_given == []
    assert predictor.passes == [(60, False), (70, False), (60, True)]
    assert job["picked"] == {"1": {str(FIRST_FRAME + 70): 0}}
    assert _frames_of(job) == list(range(FIRST_FRAME, FIRST_FRAME + 81))


def test_a_box_elsewhere_is_another_object_and_is_left():
    predictor = PickingPredictor(num_frames=81, prompted=(60,))
    box = propagation.PickUpBox((2.0, 2.0, 4.0, 4.0))
    job, _, _ = _propagate(predictor, "both", 81, pick_up={1: {70: [box]}})
    assert predictor.boxes_given == []
    assert job["picked"] == {}


def test_a_box_is_compared_as_the_cells_it_covers():
    current = TOP_LEFT
    # A box around the object, larger than it: all of the object is inside.
    assert propagation.pick_from(current, [propagation.PickUpBox((0, 0, 3.5, 3.5))]) == 0
    # A box partly off the frame is cut at its edge.
    assert propagation.pick_from(current, [propagation.PickUpBox((-5, -5, 1, 1))]) == 0
    assert propagation.pick_from(current, [propagation.PickUpBox((2, 2, 9, 9))]) is None
    # Between a mask elsewhere and a box on the object, the box.
    assert propagation.pick_from(current, [BOTTOM_RIGHT, propagation.PickUpBox((0, 0, 2, 2))]) == 1


def test_the_shape_that_overlaps_most_is_taken_from_a_share_of_the_smaller():
    current = TOP_LEFT
    corner = _mask((1, 1))
    assert propagation.pick_from(current, [BOTTOM_RIGHT, corner]) == 1
    # One cell of the four in common: a quarter of the smaller, above 15%.
    edge = _mask((1, 1), (1, 2), (2, 1), (2, 2))
    assert propagation.pick_from(current, [edge]) == 0
    assert propagation.pick_from(current, [BOTTOM_RIGHT]) is None
    # A shape given at another size is compared at the mask's size.
    big = np.zeros((8, 8), dtype=bool)
    big[:4, :4] = True
    assert propagation.pick_from(current, [big]) is not None


def test_the_route_reads_the_shapes_to_take(client):
    buf = io.BytesIO()
    Image.fromarray((TOP_LEFT * 255).astype(np.uint8)).save(buf, format="PNG")
    mask = base64.b64encode(buf.getvalue()).decode()
    seen = {}
    real = propagation.run_propagation

    def recording(*args):
        seen["pick_up"] = args[6]

    propagation.run_propagation = recording
    try:
        vs.video_sessions["sid"] = {
            "masks": {1: {}},
            "last_access": time.time(),
            "frame_count": 3,
        }
        r = client.post(
            "/video/propagate",
            json={
                "session_id": "sid",
                "pick_up": [{"object_id": 1, "frame_idx": 2, "mask": mask}],
            },
        )
        assert r.status_code == 202, r.get_json()
        for _ in range(100):
            if "pick_up" in seen:
                break
            time.sleep(0.01)
        assert list(seen["pick_up"]) == [1]
        assert seen["pick_up"][1][2][0].tolist() == TOP_LEFT.tolist()
        bad = client.post(
            "/video/propagate",
            json={"session_id": "sid", "pick_up": [{"object_id": 1, "frame_idx": 2}]},
        )
        assert bad.status_code in (400, 409)
    finally:
        propagation.run_propagation = real


def test_the_route_reads_boxes_to_take(client):
    seen = {}
    real = propagation.run_propagation

    def recording(*args):
        seen["pick_up"] = args[6]

    propagation.run_propagation = recording
    try:
        vs.video_sessions["sid"] = {
            "masks": {1: {}},
            "last_access": time.time(),
            "frame_count": 3,
        }
        r = client.post(
            "/video/propagate",
            json={
                "session_id": "sid",
                "pick_up": [{"object_id": 1, "frame_idx": 2, "box": [30, 40, 10, 20]}],
            },
        )
        assert r.status_code == 202, r.get_json()
        for _ in range(100):
            if "pick_up" in seen:
                break
            time.sleep(0.01)
        assert seen["pick_up"][1][2] == [propagation.PickUpBox((10.0, 20.0, 30.0, 40.0))]
        for box in ([1, 2, 3], [1, 2, 3, "4"], [1, 2, 3, float("inf")], "box"):
            vs.video_sessions["sid"].pop("propagating", None)
            bad = client.post(
                "/video/propagate",
                json={
                    "session_id": "sid",
                    "pick_up": [{"object_id": 1, "frame_idx": 2, "box": box}],
                },
            )
            assert bad.status_code == 400, (box, bad.get_json())
    finally:
        propagation.run_propagation = real
