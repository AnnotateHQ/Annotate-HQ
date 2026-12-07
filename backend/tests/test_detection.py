"""Object detection: training a detector goes to the AI service with the
workspace's labels, and a detection run writes the boxes it finds into the
person's layer, a few dozen frames at a time, with a fake AI service and stream.
"""

import uuid
from fractions import Fraction

import pytest
import pytest_asyncio
from fastapi.responses import JSONResponse
from sqlalchemy import delete, select, update

from src.db.engine import async_session_factory
from src.models.annotation import Annotation, AnnotationSource, AnnotationType
from src.models.detection import DetectionRun
from src.models.label import Label
from src.models.sample import Sample, SampleStatus
from src.models.tracking import ACTIVE, TrackingStatus
from src.models.user import User
from src.redis_client import get_queue_redis
from src.services import ai_use, detection_service, sam2_gateway, stream_frames
from src.services.stream_frames import Segment, StreamInfo
from src.services.tracking_ai import AIRefused, AIUnavailable
from src.workers import detector as worker_module

FRAMES = 300
#: What the fake detector finds on every frame, in capture pixels (1024 x 576,
#: a scale of 0.8 from the 1280 x 720 annotation space).
FOUND = [102.4, 51.2, 204.8, 153.6, 0.9, 0]
BOX = [[128.0, 64.0], [256.0, 64.0], [256.0, 192.0], [128.0, 192.0]]


class FakeDetector:
    def __init__(self):
        self.calls: list[tuple] = []
        self.fail: list[Exception] = []
        self.boxes = [FOUND]
        # An action run during the next detect call, as a person might act
        # while the frames are being processed.
        self.meanwhile = None

    async def detect(self, pictures, model_id, confidence, classes):
        if self.meanwhile is not None:
            act, self.meanwhile = self.meanwhile, None
            await act()
        if self.fail:
            raise self.fail.pop(0)
        self.calls.append((len(pictures), model_id, confidence, classes))
        return [[list(b) for b in self.boxes] for _ in pictures]

    async def aclose(self):
        pass


@pytest_asyncio.fixture
async def world(project, make_label, set_dataset_row, monkeypatch):
    await set_dataset_row(
        project["ds"]["id"],
        video_status="ready",
        hls_path="streams",
        frame_count=FRAMES,
        fps=30.0,
        width=1280,
        height=720,
    )
    info = StreamInfo("streams", Fraction(30), 1280, 720, (Segment("a.ts", 0, FRAMES),))

    async def read_frames(_info, first, count, step=1):
        return [b"jpeg"] * count

    monkeypatch.setattr(stream_frames, "open_stream", lambda *a: info)
    monkeypatch.setattr(stream_frames, "read_frames", read_frames)
    tool = await make_label(project["owner"], project["ws"]["id"], "Tool")
    other = await make_label(project["owner"], project["ws"]["id"], "Gauze")
    model_id = str(uuid.uuid4())
    store = {
        "models": [
            {
                "model_id": model_id,
                "kind": "detector",
                "name": "Tools",
                "description": "Instruments only",
                "workspace_id": project["ws"]["id"],
                "classes": [
                    {"label_id": tool["id"], "label_name": "Tool"},
                    {"label_id": other["id"], "label_name": "Gauze"},
                ],
                "num_frames": 14,
                "train_frames": 12,
                "val_frames": 2,
                "created_by": "Owner",
            }
        ]
    }
    posted: list[tuple[str, dict]] = []

    async def fake_get(path, timeout=None):
        if path == "/detector/models":
            return JSONResponse(store)
        return JSONResponse({"error": "not here"}, status_code=404)

    async def fake_post(path, payload, timeout=None):
        posted.append((path, payload))
        return JSONResponse({"job_id": "j1", "model_id": model_id}, status_code=202)

    monkeypatch.setattr(sam2_gateway, "forward_get", fake_get)
    monkeypatch.setattr(sam2_gateway, "forward_post", fake_post)
    ai = FakeDetector()
    yield {
        **project,
        "sid": project["sample"]["id"],
        "tool": tool,
        "other": other,
        "model_id": model_id,
        "store": store,
        "posted": posted,
        "ai": ai,
        "worker": worker_module.DetectWorker(ai),
        "factory": async_session_factory,
    }


async def start(world, expect=201, **body):
    r = await world["owner"].post(
        "/api/detection/runs",
        {
            "sample_id": world["sid"],
            "workspace_id": world["ws"]["id"],
            "model_id": world["model_id"],
            **body,
        },
    )
    assert r.status_code == expect, r.text
    return r.json()


async def run_to_end(world, passes=60) -> DetectionRun:
    for _ in range(passes):
        await world["worker"].one_pass()
        run = await the_run(world)
        if run.status not in ACTIVE:
            return run
    raise AssertionError("the run did not end")


async def the_run(world) -> DetectionRun:
    async with world["factory"]() as db:
        return (
            await db.execute(select(DetectionRun).order_by(DetectionRun.created_at.desc()).limit(1))
        ).scalar_one()


async def boxes(world) -> list[Annotation]:
    async with world["factory"]() as db:
        return list(
            (
                await db.execute(
                    select(Annotation)
                    .where(Annotation.sample_id == uuid.UUID(world["sid"]))
                    .order_by(Annotation.frame_number)
                )
            )
            .scalars()
            .all()
        )


async def test_a_run_writes_a_box_per_frame_in_annotation_space(world):
    await start(world, start_frame=0, end_frame=99, confidence=0.6)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert run.frames_done == run.frames_total == 100
    assert run.boxes == 100
    found = await boxes(world)
    assert [a.frame_number for a in found] == list(range(100))
    a = found[0]
    assert a.annotation_type == AnnotationType.bounding_box
    assert a.source == AnnotationSource.detected
    assert a.confidence == pytest.approx(0.9)
    assert a.geometry["points"] == BOX
    assert str(a.label_id) == world["tool"]["id"]
    assert str(a.created_by_id) == world["owner"].id
    assert len({b.group_id for b in found}) == 100
    # 32 frames to a request, the classes of both labels, the confidence asked.
    assert [c[0] for c in world["ai"].calls] == [32, 32, 32, 4]
    assert world["ai"].calls[0][1:] == (world["model_id"], 0.6, [0, 1])


async def test_all_frames_every_tenth_and_one_label_only(world):
    world["ai"].boxes = [FOUND, [*FOUND[:5], 1]]
    await start(world, step=10, label_ids=[world["other"]["id"]])
    run = await run_to_end(world)
    assert run.frames_total == 30
    found = await boxes(world)
    assert [a.frame_number for a in found] == list(range(0, FRAMES, 10))
    assert {str(a.label_id) for a in found} == {world["other"]["id"]}
    assert world["ai"].calls[0][3] == [1]


async def test_running_again_replaces_the_found_boxes_and_keeps_the_drawn_ones(world):
    r = await world["owner"].post(
        "/api/annotations",
        {
            "sample_id": world["sid"],
            "label_id": world["tool"]["id"],
            "frame_number": 5,
            "annotation_type": "bounding_box",
            "geometry": {"points": BOX},
        },
    )
    assert r.status_code == 201, r.text
    await start(world, start_frame=0, end_frame=9)
    await run_to_end(world)
    await start(world, start_frame=0, end_frame=9)
    await run_to_end(world)
    found = await boxes(world)
    # Only the second run's boxes, plus the drawn box unchanged. A found box in
    # the same place as the drawn one is kept too: model output is never
    # filtered.
    assert sum(a.source == AnnotationSource.detected for a in found) == 10
    assert sum(a.source == AnnotationSource.manual for a in found) == 1
    assert sorted(a.frame_number for a in found) == [*range(6), 5, *range(6, 10)]


async def test_a_sample_of_clips_is_detected_on_its_clips_only(world):
    r = await world["owner"].post(
        f"/api/samples?dataset_id={world['ds']['id']}",
        {"name": "Clips", "sample_type": "clips", "clips": [[10, 19], [100, 104]]},
    )
    assert r.status_code == 201, r.text
    world["sid"] = r.json()["id"]
    await start(world)
    run = await run_to_end(world)
    assert run.frames_total == 15
    assert [a.frame_number for a in await boxes(world)] == [*range(10, 20), *range(100, 105)]


async def test_a_run_stops_where_a_save_could_no_longer_take_the_layer(world, monkeypatch):
    monkeypatch.setattr(detection_service, "MAX_OWN_PER_SAMPLE", 40)
    await start(world, start_frame=0, end_frame=99)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.failed
    assert "Stopped at frame 39" in run.error
    assert len(await boxes(world)) == 40
    assert run.frontier == 39
    assert run.frames_done == 40


async def test_what_is_refused(world, make_user, add_member):
    await start(world, expect=400, label_ids=[str(uuid.uuid4())])
    await start(world, expect=404, model_id=str(uuid.uuid4()))
    await start(world, expect=400, start_frame=0, end_frame=FRAMES)
    await start(world, expect=422, confidence=0.01)
    world["store"]["models"][0]["workspace_id"] = str(uuid.uuid4())
    await start(world, expect=404)
    world["store"]["models"][0]["workspace_id"] = world["ws"]["id"]
    await start(world)
    await start(world, expect=409)


async def second_detector(world, label_ids: list[str], name="Clamps") -> str:
    model_id = str(uuid.uuid4())
    world["store"]["models"].append(
        {
            "model_id": model_id,
            "kind": "detector",
            "name": name,
            "workspace_id": world["ws"]["id"],
            "classes": [{"label_id": lid, "label_name": "?"} for lid in label_ids],
            "created_by": "Owner",
        }
    )
    return model_id


async def test_one_run_uses_several_detectors_on_the_same_frames(world, make_label):
    """One run can use several detectors, so finding every object does not
    take one run per detector."""
    clamp = await make_label(world["owner"], world["ws"]["id"], "Clamp")
    second = await second_detector(world, [clamp["id"]])
    world["ai"].boxes = [FOUND, [*FOUND[:5], 1]]
    await start(world, model_id=None, model_ids=[world["model_id"], second], end_frame=39)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert run.model_name == "Tools, Clamps"
    assert run.model_id == world["model_id"]
    # Each chunk goes to each detector, with its own classes.
    assert [c[1:2] + c[3:] for c in world["ai"].calls] == [
        (world["model_id"], [0, 1]),
        (second, [0]),
        (world["model_id"], [0, 1]),
        (second, [0]),
    ]
    found = await boxes(world)
    # The first detector's two objects and the second's one, on every frame.
    assert run.boxes == len(found) == 120
    names = {world["tool"]["id"]: "Tool", world["other"]["id"]: "Gauze", clamp["id"]: "Clamp"}
    on_first = sorted(names[str(a.label_id)] for a in found if a.frame_number == 0)
    assert on_first == ["Clamp", "Gauze", "Tool"]


async def test_a_label_two_detectors_find_gets_the_boxes_of_both(world):
    """What a model finds is not filtered, even what another found too."""
    second = await second_detector(world, [world["tool"]["id"]], name="Tools 2")
    await start(world, model_id=None, model_ids=[world["model_id"], second], end_frame=9)
    await run_to_end(world)
    found = await boxes(world)
    tools = [a for a in found if str(a.label_id) == world["tool"]["id"]]
    assert len(tools) == 20
    assert sorted(a.instance_id for a in tools if a.frame_number == 3) == [1, 2]
    # Running again replaces both detectors' boxes, as for one.
    await start(world, model_id=None, model_ids=[world["model_id"], second], end_frame=9)
    await run_to_end(world)
    assert len(await boxes(world)) == 20


async def test_a_label_asked_for_leaves_out_the_detectors_that_do_not_find_it(world, make_label):
    clamp = await make_label(world["owner"], world["ws"]["id"], "Clamp")
    second = await second_detector(world, [clamp["id"]])
    await start(
        world,
        model_id=None,
        model_ids=[world["model_id"], second],
        label_ids=[clamp["id"]],
        end_frame=9,
    )
    run = await run_to_end(world)
    assert {c[1] for c in world["ai"].calls} == {second}
    assert run.model_id == second
    assert run.model_name == "Clamps"
    r = await world["owner"].post(
        "/api/detection/runs",
        {
            "sample_id": world["sid"],
            "workspace_id": world["ws"]["id"],
            "model_ids": [world["model_id"], second],
            "label_ids": [str(uuid.uuid4())],
        },
    )
    assert r.status_code == 400
    assert "None of these detectors" in r.text


async def test_what_is_refused_with_several_detectors(world):
    second = await second_detector(world, [world["tool"]["id"]])
    await start(world, expect=422, model_ids=[second])
    await start(world, expect=422, model_id=None)
    await start(world, expect=422, model_id=None, model_ids=[second, second])
    await start(world, expect=422, model_id=None, model_ids=[])
    gone = await start(world, expect=404, model_id=None, model_ids=[second, str(uuid.uuid4())])
    # The panel reloads the detector list on this code.
    assert gone["code"] == "model_not_found"


def pair(model_id: str, label: dict) -> dict:
    return {"model_id": model_id, "label_id": label["id"]}


async def test_each_label_is_found_by_its_own_detector(world):
    """With the workspace's detector for each label, a label two detectors
    find gets the boxes of the one chosen for it only."""
    second = await second_detector(world, [world["tool"]["id"]], name="Tools 2")
    # Each detector finds a box of its classes 0 and 1 on every frame.
    world["ai"].boxes = [FOUND, [*FOUND[:5], 1]]
    await start(
        world,
        model_id=None,
        pairs=[pair(world["model_id"], world["other"]), pair(second, world["tool"])],
        end_frame=9,
    )
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert run.model_name == "Tools, Tools 2"
    # The first detector looks for Gauze only (its class 1), the second for Tool.
    assert [c[1:2] + c[3:] for c in world["ai"].calls] == [
        (world["model_id"], [1]),
        (second, [0]),
    ]
    found = await boxes(world)
    assert sorted({str(a.label_id) for a in found}) == sorted(
        [world["tool"]["id"], world["other"]["id"]]
    )
    assert len([a for a in found if str(a.label_id) == world["tool"]["id"]]) == 10


async def test_what_is_refused_with_a_detector_for_each_label(world):
    second = await second_detector(world, [world["tool"]["id"]])
    # A detector chosen for a label it does not find.
    r = await start(world, expect=400, model_id=None, pairs=[pair(second, world["other"])])
    assert "does not find the label" in r["detail"]
    # Pairs with another way of naming the detectors or the labels, or a label twice.
    await start(world, expect=422, pairs=[pair(second, world["tool"])])
    await start(
        world,
        expect=422,
        model_id=None,
        pairs=[pair(second, world["tool"])],
        label_ids=[world["tool"]["id"]],
    )
    await start(
        world,
        expect=422,
        model_id=None,
        pairs=[pair(second, world["tool"]), pair(world["model_id"], world["tool"])],
    )
    await start(world, expect=422, model_id=None, pairs=[])
    gone = await start(
        world, expect=404, model_id=None, pairs=[pair(str(uuid.uuid4()), world["tool"])]
    )
    assert gone["code"] == "model_not_found"


async def test_the_detector_for_each_label_is_read_by_members_and_set_by_managers(
    world, make_user, add_member, monkeypatch
):
    ann = await annotating(world, make_user, add_member)
    choice = {"labels": {world["tool"]["id"]: world["model_id"]}}
    got: list[str] = []
    posted: list[tuple[str, dict]] = []

    async def fake_get(path, timeout=None):
        got.append(path)
        return JSONResponse(choice)

    async def fake_post(path, payload, timeout=None):
        posted.append((path, payload))
        return JSONResponse(choice)

    monkeypatch.setattr(sam2_gateway, "forward_get", fake_get)
    monkeypatch.setattr(sam2_gateway, "forward_post", fake_post)
    ws = world["ws"]["id"]
    r = await ann.get(f"/api/ai/detector/choice?workspace_id={ws}")
    assert r.status_code == 200, r.text
    assert r.json() == choice
    assert got == [f"/detector/choice?workspace_id={ws}"]

    body = {"workspace_id": ws, "label_id": world["tool"]["id"], "model_id": world["model_id"]}
    r = await ann.put("/api/ai/detector/choice", body)
    assert r.status_code == 403
    r = await world["owner"].put("/api/ai/detector/choice", body)
    assert r.status_code == 200, r.text
    assert posted == [("/detector/choice", body)]
    # None: the label has no detector chosen.
    r = await world["owner"].put("/api/ai/detector/choice", {**body, "model_id": None})
    assert r.status_code == 200, r.text
    assert posted[-1][1]["model_id"] is None

    r = await world["owner"].post(
        "/api/labels",
        {"workspace_id": ws, "name": "Phase", "color": "#00ff00", "label_type": "event"},
    )
    assert r.status_code == 201, r.text
    r = await world["owner"].put("/api/ai/detector/choice", {**body, "label_id": r.json()["id"]})
    assert r.status_code == 422
    r = await world["owner"].put("/api/ai/detector/choice", {**body, "label_id": str(uuid.uuid4())})
    assert r.status_code == 422
    assert len(posted) == 2


async def test_one_of_several_detectors_deleted_ends_the_run_in_words(world):
    second = await second_detector(world, [world["tool"]["id"]])
    await start(world, model_id=None, model_ids=[world["model_id"], second], end_frame=9)
    world["ai"].fail = [
        AIRefused("404 on /detector/detect: Model not found", code="model_not_found")
    ]
    run = await run_to_end(world)
    assert run.status == TrackingStatus.failed
    assert run.error == "Stopped: one of its detectors was deleted. Boxes found so far are kept."


async def test_a_run_whose_classes_name_no_detector_goes_on(world):
    """Its classes name no detector, so the run's model_id is the detector."""
    run = await start(world, end_frame=9)
    await set_row(
        world,
        DetectionRun,
        run["id"],
        classes=[{"class": 0, "label_id": world["tool"]["id"]}],
    )
    ended = await run_to_end(world)
    assert ended.status == TrackingStatus.done
    assert ended.boxes == 10
    # The default confidence is 0.7.
    assert world["ai"].calls[0][1:] == (world["model_id"], 0.7, [0])


async def test_a_run_stopped_keeps_what_it_found(world):
    run = await start(world)
    await world["worker"].one_pass()
    r = await world["owner"].post(f"/api/detection/runs/{run['id']}/stop", {})
    assert r.status_code == 200, r.text
    run = await run_to_end(world)
    assert run.status == TrackingStatus.stopped
    assert len(await boxes(world)) == 32


async def test_a_late_end_does_not_change_how_a_stopped_run_ended(world):
    run = await start(world)
    r = await world["owner"].post(f"/api/detection/runs/{run['id']}/stop", {})
    assert r.status_code == 200, r.text
    assert (await the_run(world)).status == TrackingStatus.stopped
    await worker_module._finish(uuid.UUID(run["id"]), TrackingStatus.failed, "late")
    ended = await the_run(world)
    assert ended.status == TrackingStatus.stopped
    assert ended.error is None


async def test_a_run_stopped_after_its_lease_ran_out_gets_no_boxes_from_the_chunk(world):
    """A chunk that outlasts its lease: Stop ends the run at once, and the
    chunk, when it finishes, writes nothing."""
    run = await start(world)

    async def stopped_meanwhile():
        async with async_session_factory() as db:
            await db.execute(
                update(DetectionRun)
                .where(DetectionRun.id == uuid.UUID(run["id"]))
                .values(status=TrackingStatus.stopped, lease_until=None)
            )
            await db.commit()

    world["ai"].meanwhile = stopped_meanwhile
    await world["worker"].one_pass()
    ended = await the_run(world)
    assert ended.status == TrackingStatus.stopped
    assert ended.frames_done == 0
    assert await boxes(world) == []


async def test_a_chunk_another_worker_wrote_meanwhile_is_not_written_twice(world):
    run = await start(world)

    async def written_by_another_worker():
        async with async_session_factory() as db:
            await db.execute(
                update(DetectionRun)
                .where(DetectionRun.id == uuid.UUID(run["id"]))
                .values(frontier=31, frames_done=32)
            )
            await db.commit()

    world["ai"].meanwhile = written_by_another_worker
    await world["worker"].one_pass()
    ended = await the_run(world)
    assert (ended.frontier, ended.frames_done) == (31, 32)
    assert await boxes(world) == []


async def test_a_stop_asked_during_a_chunk_ends_the_run_with_that_chunk(world):
    """With other runs waiting, a stop asked while a chunk is being read ends
    the run with that chunk, instead of waiting for every other run's next
    chunk, which can take minutes."""
    run = await start(world)

    async def stop():
        r = await world["owner"].post(f"/api/detection/runs/{run['id']}/stop", {})
        assert r.status_code == 200, r.text

    world["ai"].meanwhile = stop
    await world["worker"].one_pass()
    ended = await the_run(world)
    assert ended.status == TrackingStatus.stopped
    assert not ended.stop_requested
    assert ended.frames_done == 32
    assert len(await boxes(world)) == 32


async def test_a_deleted_model_ends_the_run_and_a_busy_service_makes_it_wait(world):
    await start(world, start_frame=0, end_frame=9)
    world["ai"].fail = [AIUnavailable("restarting")]
    assert await world["worker"].one_pass() == worker_module.WAIT_SECONDS
    run = await the_run(world)
    assert run.status == TrackingStatus.running
    assert run.waiting_for
    world["ai"].fail = [
        AIRefused("404 on /detector/detect: Model not found", code="model_not_found")
    ]
    run = await run_to_end(world)
    assert run.status == TrackingStatus.failed
    assert "deleted" in run.error


async def test_the_editor_sees_the_run(world):
    await start(world, start_frame=0, end_frame=9)
    await run_to_end(world)
    r = await world["owner"].get(f"/api/detection/samples/{world['sid']}")
    assert r.status_code == 200
    assert r.json()["boxes"] == 10


async def test_a_save_from_an_editor_that_never_saw_the_boxes_keeps_them(world):
    await start(world, start_frame=0, end_frame=9)
    await run_to_end(world)
    r = await world["owner"].put(
        f"/api/annotations/save/{world['sid']}", {"annotations": [], "known_ids": []}
    )
    assert r.status_code == 200, r.text
    assert len(await boxes(world)) == 10


# ---------------------------------------------------------------------------
# Training
# ---------------------------------------------------------------------------

IMG = "iVBORw0KGgoAAAAAAAAAAA=="


def _frames(cls=0):
    return [
        {"image": IMG, "objects": [{"class": cls, "points": [[1, 1], [20, 1], [20, 20]]}]}
        for _ in range(3)
    ]


async def test_training_names_the_labels_and_the_trainer(world):
    r = await world["owner"].post(
        "/api/ai/detector/start",
        {
            "frames": _frames(1),
            "label_ids": [world["tool"]["id"], world["other"]["id"]],
            "name": "Tools",
            "workspace_id": world["ws"]["id"],
            "size": "m",
        },
    )
    assert r.status_code == 202, r.text
    path, payload = world["posted"][-1]
    assert path == "/detector/start"
    assert payload["classes"] == [
        {"label_id": world["tool"]["id"], "label_name": "Tool"},
        {"label_id": world["other"]["id"], "label_name": "Gauze"},
    ]
    assert payload["model_size"] == "m"
    assert payload["created_by_id"] == world["owner"].id
    assert payload["frames"][0]["objects"][0]["class"] == 1


async def test_training_is_refused_for_what_a_detector_cannot_learn(world, make_user, add_member):
    base = {"name": "T", "workspace_id": world["ws"]["id"]}
    r = await world["owner"].post(
        "/api/ai/detector/start",
        {**base, "frames": _frames(3), "label_ids": [world["tool"]["id"]]},
    )
    assert r.status_code == 422
    r = await world["owner"].post(
        "/api/labels",
        {
            "workspace_id": world["ws"]["id"],
            "name": "Bleeding",
            "color": "#00ff00",
            "label_type": "event",
        },
    )
    assert r.status_code == 201, r.text
    r = await world["owner"].post(
        "/api/ai/detector/start", {**base, "frames": _frames(), "label_ids": [r.json()["id"]]}
    )
    assert r.status_code == 422
    assert "Shape" in r.text
    annotator = await make_user("Annotator")
    await add_member(world["owner"], world["org"]["slug"], annotator)
    r = await annotator.post(
        "/api/ai/detector/start",
        {**base, "frames": _frames(), "label_ids": [world["tool"]["id"]]},
    )
    assert r.status_code == 403
    # Anyone in the workspace sees the detectors, without who trained them.
    r = await annotator.get(f"/api/ai/detector/models?workspace_id={world['ws']['id']}")
    assert r.status_code == 200
    seen = r.json()["models"][0]
    assert "created_by" not in seen
    assert seen["description"] == "Instruments only"
    # The counts the card shows: the frames trained on and those kept aside.
    assert (seen["train_frames"], seen["val_frames"]) == (12, 2)


# ---------------------------------------------------------------------------
# Runs under review, stopping runs, frame reading and the box ceiling
# ---------------------------------------------------------------------------


async def annotating(world, make_user, add_member):
    """The sample's only annotator."""
    ann = await make_user("Ann")
    await add_member(world["owner"], world["org"]["slug"], ann, "annotator")
    r = await world["owner"].put(
        f"/api/samples/{world['sid']}/assignments", {"annotator_ids": [ann.id]}
    )
    assert r.status_code == 200, r.text
    return ann


async def start_as(actor, world, **body):
    r = await actor.post(
        "/api/detection/runs",
        {
            "sample_id": world["sid"],
            "workspace_id": world["ws"]["id"],
            "model_id": world["model_id"],
            **body,
        },
    )
    assert r.status_code == 201, r.text
    return r.json()


async def set_row(world, table, row_id, **values):
    async with world["factory"]() as db:
        await db.execute(update(table).where(table.id == uuid.UUID(str(row_id))).values(**values))
        await db.commit()


async def test_a_run_stops_once_the_sample_goes_to_review(world, make_user, add_member):
    """A run that kept going would write into the annotator's layer during
    review and after approval, so Mark Complete with a run going would change
    an approved sample."""
    ann = await annotating(world, make_user, add_member)
    await start_as(ann, world)
    await world["worker"].one_pass()
    await set_row(world, Sample, world["sid"], status=SampleStatus.review)
    run = await run_to_end(world)
    assert run.error == "Stopped: the sample went to review. Boxes found so far are kept."
    assert len(await boxes(world)) == 32


async def test_a_run_stops_when_its_starter_no_longer_works_there(world, make_user, add_member):
    ann = await annotating(world, make_user, add_member)
    await start_as(ann, world)
    await world["worker"].one_pass()
    r = await world["owner"].put(f"/api/samples/{world['sid']}/assignments", {"annotator_ids": []})
    assert r.status_code == 200, r.text
    run = await run_to_end(world)
    assert run.error == "Stopped: you are no longer on this sample. Boxes found so far are kept."
    assert len(await boxes(world)) == 32


async def test_a_run_stops_when_its_starter_is_deactivated(world, make_user, add_member):
    ann = await annotating(world, make_user, add_member)
    await start_as(ann, world)
    await world["worker"].one_pass()
    await set_row(world, User, ann.id, is_active=False)
    run = await run_to_end(world)
    assert run.error == "Stopped: the account was deactivated. Boxes found so far are kept."


async def test_a_manager_can_stop_an_annotators_run(world, make_user, add_member):
    """Otherwise only the person who started it could, and nobody could stop
    the run of someone who has left."""
    ann = await annotating(world, make_user, add_member)
    run = await start_as(ann, world)
    other = await make_user("Other")
    await add_member(world["owner"], world["org"]["slug"], other, "annotator")
    r = await other.post(f"/api/detection/runs/{run['id']}/stop", {})
    assert r.status_code in (403, 404)
    r = await world["owner"].post(f"/api/detection/runs/{run['id']}/stop", {})
    assert r.status_code == 200, r.text
    assert (await the_run(world)).status == TrackingStatus.stopped


async def test_every_fifth_frame_is_read_as_one_stretch(world, monkeypatch):
    """Reading each frame alone, with its own ffmpeg process and seek, would
    make every fifth frame slower than every frame."""
    reads: list[tuple[int, int, int]] = []

    async def read_frames(_info, first, count, step=1):
        reads.append((first, count, step))
        return [b"jpeg"] * count

    monkeypatch.setattr(stream_frames, "read_frames", read_frames)
    await start(world, start_frame=0, end_frame=159, step=5)
    await world["worker"].one_pass()
    assert reads == [(0, 32, 5)]


async def test_a_rerun_replaces_only_the_frames_it_looks_at_as_it_reaches_them(world):
    """If a run removed all the found boxes of its stretch when it started, a
    run on every fifth frame would empty the four frames between, and stopping
    it at once would lose them all."""
    await start(world, start_frame=0, end_frame=19)
    await run_to_end(world)
    await start(world, start_frame=0, end_frame=19, step=5)
    await run_to_end(world)
    assert sorted(a.frame_number for a in await boxes(world)) == list(range(20))
    run = await start(world, start_frame=0, end_frame=19)
    r = await world["owner"].post(f"/api/detection/runs/{run['id']}/stop", {})
    assert r.status_code == 200, r.text
    assert len(await boxes(world)) == 20


async def test_a_label_deleted_mid_run_stops_it_in_words(world):
    await start(world, start_frame=0, end_frame=99, label_ids=[world["tool"]["id"]])
    await world["worker"].one_pass()
    async with world["factory"]() as db:
        await db.execute(delete(Label).where(Label.id == uuid.UUID(world["tool"]["id"])))
        await db.commit()
    run = await run_to_end(world)
    assert run.status == TrackingStatus.stopped
    assert run.error == "Stopped: its labels were deleted. Boxes found so far are kept."


async def test_the_ceiling_keeps_whole_frames(world, monkeypatch):
    """With room for 5 boxes and two objects a frame, the run stops after
    frames 0 and 1: frame 2 would fit only one of its two boxes, and only whole
    frames are kept."""
    world["ai"].boxes = [FOUND, [600.0, 300.0, 700.0, 400.0, 0.8, 1]]
    monkeypatch.setattr(detection_service, "MAX_OWN_PER_SAMPLE", 5)
    await start(world, start_frame=0, end_frame=9)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.failed
    assert "Stopped at frame 1" in run.error
    assert sorted(a.frame_number for a in await boxes(world)) == [0, 0, 1, 1]


async def test_frames_past_the_ceiling_keep_the_boxes_found_before(world, monkeypatch):
    """A run repeated near the ceiling: the frames that do not fit keep the
    boxes of the previous run. Removing those for the whole chunk before the
    new ones are counted would leave such frames with none."""
    monkeypatch.setattr(detection_service, "MAX_OWN_PER_SAMPLE", 6)
    await start(world, start_frame=0, end_frame=4)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert sorted(a.frame_number for a in await boxes(world)) == [0, 1, 2, 3, 4]
    # Now two boxes a frame: there is room for frame 0 only, whose new boxes
    # replace the one it had.
    world["ai"].boxes = [FOUND, [600.0, 300.0, 700.0, 400.0, 0.8, 1]]
    await start(world, start_frame=0, end_frame=4)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.failed
    assert "Stopped at frame 0" in run.error
    assert sorted(a.frame_number for a in await boxes(world)) == [0, 0, 1, 2, 3, 4]


async def test_a_run_waits_between_batches_while_someone_uses_ai(world):
    """People go first, as for tracking runs (test_people_go_first.py)."""
    await start(world, start_frame=0, end_frame=99, confidence=0.6)
    await ai_use.note_use(uuid.uuid4())
    assert await world["worker"].one_pass() == ai_use.CHECK_SECONDS
    run = await the_run(world)
    assert run.waiting_for == "Paused: 1 person is using AI Segment or Propagate"
    assert world["ai"].calls == []

    await get_queue_redis().delete(ai_use._KEY)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert run.waiting_for is None
    assert world["ai"].calls
