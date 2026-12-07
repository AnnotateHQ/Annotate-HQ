"""TotalSegmentator on CT samples (segment runs): started for a CT sample in a
CT scans workspace, run by the segment worker against a fake service, and
written as the person's outlines, in the annotation coordinate space, each
structure an object of its own, replacing only what the last run added.
"""

import json
import uuid

import httpx
import pytest_asyncio
from sqlalchemy import select

from src.db.engine import async_session_factory
from src.models.annotation import Annotation, AnnotationSource
from src.models.segment import SegmentRun
from src.models.tracking import ACTIVE, TrackingStatus
from src.services import segment_service
from src.workers import segmenter

#: 20 slices of 50 rows of 40 columns, shown 576 x 720 (720 high).
SHAPE = (20, 50, 40)
SQUARE = [[1.0, 1.0], [5.0, 1.0], [5.0, 3.0], [1.0, 3.0]]


class FakeTotalSegmentator:
    """The service's answers: a run that is busy, runs, then is done."""

    def __init__(self):
        self.started: list[dict] = []
        self.busy = False
        self.fail: str | None = None
        self.polls_left = 1
        self.progress: float | None = None
        self.deleted: list[str] = []
        # A refusal of the start, as (status, body text).
        self.refusal: tuple[int, str] | None = None
        self.result = {
            "shape": list(SHAPE),
            "seconds": 12.5,
            "structures": {
                "liver": {"3": [SQUARE], "4": [SQUARE, SQUARE], "19": [SQUARE]},
                "kidney_left": {"5": [SQUARE]},
                "kidney_right": {"6": [SQUARE]},
            },
        }

    def handler(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if request.method == "GET" and path == "/structures":
            return httpx.Response(
                200, json={"structures": ["spleen", "kidney_right", "kidney_left", "liver"]}
            )
        if request.method == "POST" and path == "/jobs":
            if self.refusal is not None:
                return httpx.Response(self.refusal[0], text=self.refusal[1])
            if self.busy:
                return httpx.Response(409, json={"error": "busy"})
            self.started.append(json.loads(request.content))
            return httpx.Response(202, json={"job_id": "job1"})
        if request.method == "GET" and path == "/jobs/job1":
            if self.fail and self.polls_left == 0:
                return httpx.Response(200, json={"status": "failed", "error": self.fail})
            if self.polls_left > 0:
                self.polls_left -= 1
                return httpx.Response(
                    200,
                    json={
                        "status": "running",
                        "stage": "Finding the organs",
                        "progress": self.progress,
                        "seconds": 3,
                    },
                )
            return httpx.Response(200, json={"status": "done", "stage": "Done", "seconds": 12})
        if request.method == "GET" and path == "/jobs/job1/result":
            return httpx.Response(200, json=self.result)
        if request.method == "DELETE":
            self.deleted.append(path)
            return httpx.Response(200, json={"stopped": True})
        return httpx.Response(404, json={"error": "no"})


@pytest_asyncio.fixture
async def world(ct_project, make_label, set_dataset_row, monkeypatch):
    project = ct_project
    await set_dataset_row(
        project["ds"]["id"],
        video_status="ready",
        hls_path="streams",
        media_kind="ct",
        frame_count=SHAPE[0],
        fps=1.0,
        width=SHAPE[2],
        height=SHAPE[1],
        scan_meta=json.dumps({"hounsfield": True, "shape": list(SHAPE)}),
    )
    monkeypatch.setattr(segmenter, "POLL_SECONDS", 0)
    fake = FakeTotalSegmentator()

    async def structures():
        return ["spleen", "kidney_right", "kidney_left", "liver"]

    monkeypatch.setattr(segment_service, "structures", structures)
    liver = await make_label(project["owner"], project["ws"]["id"], "Liver")
    kidney = await make_label(project["owner"], project["ws"]["id"], "Kidney")
    client = httpx.AsyncClient(
        transport=httpx.MockTransport(fake.handler), base_url="http://totalseg"
    )
    yield {
        **project,
        "sid": project["sample"]["id"],
        "liver": liver,
        "kidney": kidney,
        "fake": fake,
        "worker": segmenter.SegmentWorker(client),
        "factory": async_session_factory,
    }
    await client.aclose()


def pairs(world, **chosen):
    return [{"structure": s, "label_id": world[label]["id"]} for s, label in chosen.items()]


async def start(world, expect=201, actor=None, **body):
    actor = actor or world["owner"]
    r = await actor.post(f"/api/segment/samples/{world['sid']}", body)
    assert r.status_code == expect, r.text
    return r.json()


async def run_to_end(world, passes=10) -> SegmentRun:
    for _ in range(passes):
        await world["worker"].one_pass()
        run = await the_run(world)
        if run.status not in ACTIVE:
            return run
    raise AssertionError("the run did not end")


async def the_run(world) -> SegmentRun:
    async with world["factory"]() as db:
        return (
            await db.execute(select(SegmentRun).order_by(SegmentRun.created_at.desc()).limit(1))
        ).scalar_one()


async def outlines(world) -> list[Annotation]:
    async with world["factory"]() as db:
        return list(
            (
                await db.execute(
                    select(Annotation)
                    .where(Annotation.sample_id == uuid.UUID(world["sid"]))
                    .order_by(Annotation.frame_number, Annotation.group_id)
                )
            ).scalars()
        )


async def test_a_run_writes_each_piece_as_an_outline_in_annotation_space(world):
    body = {
        "structures": pairs(world, liver="liver", kidney_left="kidney", kidney_right="kidney"),
        "fast": True,
    }
    started = await start(world, **body)
    assert started["status"] == "queued"
    assert started["start_frame"] == 0
    assert started["end_frame"] == SHAPE[0] - 1

    run = await run_to_end(world)
    assert run.status == TrackingStatus.done, run.error
    assert world["fake"].started == [
        {
            "dataset": world["ds"]["id"],
            "structures": ["liver", "kidney_left", "kidney_right"],
            "fast": True,
        }
    ]
    found = await outlines(world)
    assert run.shapes == len(found) == 6
    assert {a.source for a in found} == {AnnotationSource.segmented}
    # 40 x 50 voxels shown 576 x 720: 14.4 annotation units a voxel each way.
    assert found[0].geometry["points"] == [[14.4, 14.4], [72.0, 14.4], [72.0, 43.2], [14.4, 43.2]]
    assert [a.frame_number for a in found] == [3, 4, 4, 5, 6, 19]
    liver = [a for a in found if str(a.label_id) == world["liver"]["id"]]
    kidneys = [a for a in found if str(a.label_id) == world["kidney"]["id"]]
    # Each structure is one object, slice after slice; both kidneys are two.
    assert len({a.group_id for a in liver}) == 1
    assert {a.instance_id for a in liver} == {1}
    assert sorted(a.instance_id for a in kidneys) == [1, 2]
    assert len({a.group_id for a in kidneys}) == 2
    assert {a.attributes["structure"] for a in kidneys} == {"kidney_left", "kidney_right"}
    assert world["fake"].deleted == ["/jobs/job1"]


async def test_running_again_replaces_its_outlines_and_keeps_the_drawn_shapes(world):
    await start(world, structures=pairs(world, liver="liver"))
    await run_to_end(world)
    owner = world["owner"]
    drawn = await owner.post(
        "/api/annotations",
        {
            "sample_id": world["sid"],
            "label_id": world["liver"]["id"],
            "frame_number": 8,
            "annotation_type": "polygon",
            "geometry": {"points": [[10, 10], [60, 10], [60, 60]]},
        },
    )
    assert drawn.status_code == 201, drawn.text

    world["fake"].polls_left = 0
    world["fake"].result["structures"]["liver"] = {"10": [SQUARE]}
    await start(world, structures=pairs(world, liver="liver"))
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    found = await outlines(world)
    assert [(a.frame_number, a.source) for a in found] == [
        (8, AnnotationSource.manual),
        (10, AnnotationSource.segmented),
    ]


async def test_outlines_stay_within_the_samples_slices(world):
    r = await world["owner"].patch(
        f"/api/samples/{world['sid']}", {"start_frame": 4, "end_frame": 10}
    )
    assert r.status_code == 200, r.text
    await start(world, structures=pairs(world, liver="liver"))
    await run_to_end(world)
    assert [a.frame_number for a in await outlines(world)] == [4, 4]


async def test_a_busy_service_makes_it_wait_and_a_failed_one_gives_the_reason(world):
    world["fake"].busy = True
    await start(world, structures=pairs(world, liver="liver"))
    await world["worker"].one_pass()
    run = await the_run(world)
    assert run.status == TrackingStatus.running
    assert run.waiting_for == "Waiting for TotalSegmentator to finish another scan…"

    world["fake"].busy = False
    world["fake"].fail = "TotalSegmentator reads CT scans in Hounsfield units."
    run = await run_to_end(world)
    assert run.status == TrackingStatus.failed
    assert run.error.startswith("Stopped: TotalSegmentator reads CT scans")
    assert "Your shapes are as they were" in run.error
    assert await outlines(world) == []


async def test_a_stop_ends_it_and_writes_nothing(world):
    run = await start(world, structures=pairs(world, liver="liver"))
    world["fake"].polls_left = 5
    r = await world["owner"].post(f"/api/segment/runs/{run['id']}/stop")
    assert r.status_code == 200
    assert r.json()["status"] == "stopped"
    await world["worker"].one_pass()
    assert (await the_run(world)).status == TrackingStatus.stopped
    assert await outlines(world) == []


async def test_a_late_end_does_not_change_how_a_stopped_run_ended(world):
    run = await start(world, structures=pairs(world, liver="liver"))
    r = await world["owner"].post(f"/api/segment/runs/{run['id']}/stop")
    assert r.status_code == 200
    await segmenter._finish(uuid.UUID(run["id"]), TrackingStatus.failed, "late")
    ended = await the_run(world)
    assert ended.status == TrackingStatus.stopped
    assert ended.error is None


async def test_a_stop_while_it_waits_cancels_the_services_job(world):
    """A run that started its job and then waits (its worker restarting) is
    ended by a worker, which cancels the job in the service."""
    run = await start(world, structures=pairs(world, liver="liver"))
    world["fake"].polls_left = 5
    world["worker"].stopping.set()
    await world["worker"].one_pass()
    waiting = await the_run(world)
    assert waiting.job_id == "job1"
    assert waiting.lease_until is None

    r = await world["owner"].post(f"/api/segment/runs/{run['id']}/stop")
    assert r.status_code == 200
    assert r.json()["stop_requested"] is True
    world["worker"].stopping.clear()
    await world["worker"].one_pass()
    assert (await the_run(world)).status == TrackingStatus.stopped
    assert world["fake"].deleted == ["/jobs/job1"]


async def test_a_scan_that_failed_to_process_stops_the_run(world, set_dataset_row):
    await start(world, structures=pairs(world, liver="liver"))
    await set_dataset_row(world["ds"]["id"], video_status="error")
    run = await run_to_end(world)
    assert run.status == TrackingStatus.failed
    assert run.error == "Stopped: the scan cannot be read."
    assert world["fake"].started == []


async def test_what_is_refused(world, project):
    # A structure TotalSegmentator does not find, or twice; a label of
    # another workspace; nothing at all.
    await start(world, 400, structures=[{"structure": "unicorn", "label_id": world["liver"]["id"]}])
    await start(
        world,
        400,
        structures=[
            {"structure": "liver", "label_id": world["liver"]["id"]},
            {"structure": "liver", "label_id": world["kidney"]["id"]},
        ],
    )
    await start(world, 422, structures=[])
    await start(world, 422, structures=[{"structure": "Liver!", "label_id": world["liver"]["id"]}])
    # One run at a time per person per sample.
    await start(world, structures=pairs(world, liver="liver"))
    await start(world, 409, structures=pairs(world, liver="liver"))


async def test_only_a_ct_scan_in_a_ct_scans_workspace(world, project, make_label, set_dataset_row):
    label = await make_label(project["owner"], project["ws"]["id"], "Liver")
    await set_dataset_row(project["ds"]["id"], video_status="ready", hls_path="x", frame_count=9)
    r = await project["owner"].post(
        f"/api/segment/samples/{project['sample']['id']}",
        {"structures": [{"structure": "liver", "label_id": label["id"]}]},
    )
    assert r.status_code == 400
    assert "CT scans workspace" in r.json()["detail"]


async def test_the_editor_sees_the_structures_and_its_run(world, monkeypatch):
    r = await world["owner"].get("/api/segment/structures")
    assert r.json() == {
        "available": True,
        "structures": ["spleen", "kidney_right", "kidney_left", "liver"],
    }

    async def down():
        return None

    monkeypatch.setattr(segment_service, "structures", down)
    r = await world["owner"].get("/api/segment/structures")
    assert r.json() == {"available": False, "structures": []}

    assert (await world["owner"].get(f"/api/segment/samples/{world['sid']}")).json() is None
    run = await start(world, structures=pairs(world, liver="liver"))
    latest = (await world["owner"].get(f"/api/segment/samples/{world['sid']}")).json()
    assert latest["id"] == run["id"]


async def test_its_progress_is_the_services_share_for_the_bar(world):
    """The run shows its progress in the usual top bar of the other AI tools,
    with a percentage. The service counts nnU-Net's steps, and the run keeps
    its share."""
    assert segmenter.service_progress({"progress": 0.5}) == 0.49
    assert segmenter.service_progress({"progress": 7}) == segmenter.SERVICE_SHARE
    assert segmenter.service_progress({}) is None
    # Halfway, then the service fails: the run keeps how far it got.
    world["fake"].progress = 0.5
    world["fake"].polls_left = 2
    world["fake"].fail = "out of memory"
    await start(world, structures=pairs(world, liver="liver"))
    run = await run_to_end(world)
    assert run.status == TrackingStatus.failed
    assert run.progress == 0.49
    # A run to its end is full.
    world["fake"].fail = None
    world["fake"].polls_left = 1
    started = await start(world, structures=pairs(world, liver="liver"))
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert run.progress == 1.0
    shown = (await world["owner"].get(f"/api/segment/samples/{world['sid']}")).json()
    assert shown["id"] == started["id"]
    assert shown["progress"] == 1.0


async def test_its_time_counts_to_the_end(world, monkeypatch):
    """The service stops counting its seconds while it saves its result (here
    it reports 3 s on every poll while 20 s pass between polls), so the run
    counts its own time, from the first poll to the end of writing the result,
    instead of using the service's figure."""

    class Clock:
        now = 1000.0

        def monotonic(self) -> float:
            self.now += 20.0
            return self.now

    monkeypatch.setattr(segmenter, "time", Clock())
    shown: list[float] = []
    update = segmenter._update

    async def recording(run_id, **values):
        if "seconds" in values:
            shown.append(values["seconds"])
        await update(run_id, **values)

    monkeypatch.setattr(segmenter, "_update", recording)
    world["fake"].polls_left = 3
    await start(world, structures=pairs(world, liver="liver"))
    run = await run_to_end(world)

    assert run.status == TrackingStatus.done
    assert shown == sorted(shown)
    assert len(set(shown)) == len(shown)
    assert shown[0] > 3
    assert run.seconds > shown[-1] > 12.5


async def test_a_refusal_that_is_not_json_still_gives_the_reason(world):
    """A 404 with a page for a body (a proxy's, say) ends the run with the
    usual refusal, not as an unexpected error."""
    world["fake"].refusal = (404, "<html>Not Found</html>")
    await start(world, structures=pairs(world, liver="liver"))
    run = await run_to_end(world)
    assert run.status == TrackingStatus.failed
    assert run.error == "Stopped: TotalSegmentator refused this scan."
