"""Messages from the server name slices on a CT dataset and frames on a video one.

Slices of a scan are numbered from 1, as radiology numbers them, and frames of
a video from 0, as stored (services/media_words.py). Each test makes the same
calls on both kinds of dataset, so it also checks that the video wording stays
the same.
"""

import json
import uuid
from fractions import Fraction

import pytest
import pytest_asyncio
from fastapi.responses import JSONResponse
from sqlalchemy import select

from src.db.engine import async_session_factory
from src.models.dataset import MediaKind
from src.models.detection import DetectionRun
from src.models.sample import Sample
from src.models.tracking import ACTIVE, TrackingStatus
from src.models.user import User
from src.services import detection_service, media_words, sam2_gateway, stream_frames
from src.services.stream_frames import Segment, StreamInfo
from src.services.tracking_ai import AIRefused
from src.workers import detector
from src.workers.tracker_common import VideoBusy

#: 20 frames, or 20 slices of 50 rows of 40 columns.
COUNT = 20
SQUARE = [[1.0, 1.0], [5.0, 1.0], [5.0, 3.0], [1.0, 3.0]]


async def _ready(project: dict, set_dataset_row, kind: str) -> dict:
    ds = project["ds"]["id"]
    if kind == "ct":
        await set_dataset_row(
            ds,
            video_status="ready",
            hls_path="streams",
            media_kind="ct",
            frame_count=COUNT,
            fps=1.0,
            width=40,
            height=50,
            scan_meta=json.dumps(
                {"hounsfield": True, "shape": [COUNT, 50, 40], "spacing": [0.7, 0.7, 2.5]}
            ),
        )
    else:
        await set_dataset_row(
            ds,
            video_status="ready",
            hls_path="streams",
            frame_count=COUNT,
            fps=30.0,
            width=1280,
            height=720,
        )
    return {**project, "sid": project["sample"]["id"], "kind": kind}


@pytest_asyncio.fixture
async def video(project, set_dataset_row):
    return await _ready(project, set_dataset_row, "video")


@pytest_asyncio.fixture
async def scan(ct_project, set_dataset_row):
    return await _ready(ct_project, set_dataset_row, "ct")


# --- The words themselves ---------------------------------------------------


async def test_the_words_follow_the_kind_and_slices_count_from_1():
    class Row:
        media_kind = MediaKind.ct

    for of in (MediaKind.ct, "ct", Row()):
        assert media_words.words(of) is media_words.SCAN
    for of in (MediaKind.video, "video", None, object()):
        assert media_words.words(of) is media_words.VIDEO
    scan, video = media_words.SCAN, media_words.VIDEO
    assert (scan.frame, scan.frames, scan.Frame, scan.video, scan.Video, scan.clip) == (
        "slice",
        "slices",
        "Slice",
        "scan",
        "Scan",
        "slice range",
    )
    assert (video.frame, video.frames, video.Frame, video.video, video.Video, video.clip) == (
        "frame",
        "frames",
        "Frame",
        "video",
        "Video",
        "clip",
    )
    assert (scan.show(0), scan.show(19), video.show(0), video.show(19)) == (1, 20, 0, 19)


async def test_waiting_for_processing_names_the_scan():
    assert str(VideoBusy()) == "Waiting for the video to finish processing…"
    assert str(VideoBusy(media_words.SCAN)) == "Waiting for the scan to finish processing…"


# --- Samples ------------------------------------------------------------------


async def test_a_sample_past_the_end_is_refused_in_slices(scan, video):
    for scene, said in (
        (scan, "The scan has 20 slices (1 to 20): the sample must stay inside them."),
        (video, "The video has 20 frames (0 to 19): the sample must stay inside them."),
    ):
        r = await scene["owner"].post(
            f"/api/samples?dataset_id={scene['ds']['id']}",
            {"name": "Far", "start_frame": 5, "end_frame": 25},
        )
        assert r.status_code == 422, r.text
        assert r.json()["detail"] == said


async def test_ranges_outside_the_scan_make_no_sample(scan, video):
    for scene, said in (
        (scan, "None of those slices are in this scan."),
        (video, "None of those frames are in this video."),
    ):
        r = await scene["owner"].post(
            f"/api/samples?dataset_id={scene['ds']['id']}",
            {"name": "Clips", "sample_type": "clips", "clips": [[30, 40]]},
        )
        assert r.status_code == 400, r.text
        assert r.json()["detail"] == said


async def test_a_scan_has_no_frame_rate_to_sample_by(scan, video):
    """The page offers no fps for a CT scan, and a request asking for it is
    refused rather than sampling slices "per second". Random and even sampling
    of slices are fine, and fps still works on a video."""
    for body in (
        {"name": "Fps", "sampling_mode": "fps", "sampling_fps": 2},
        {
            "name": "Reduced",
            "sample_type": "reduced_fps",
            "sampling_mode": "fps",
            "sampling_fps": 2,
        },
    ):
        r = await scan["owner"].post(f"/api/samples?dataset_id={scan['ds']['id']}", body)
        assert r.status_code in (400, 422), r.text
        assert (
            r.json()["detail"] == "A scan has no frame rate: sample its slices at random or evenly."
        )
    r = await scan["owner"].post(
        f"/api/samples?dataset_id={scan['ds']['id']}",
        {"name": "Even", "sampling_mode": "even", "sampling_percent": 50},
    )
    assert r.status_code == 201, r.text
    r = await video["owner"].post(
        f"/api/samples?dataset_id={video['ds']['id']}",
        {"name": "Fps", "sampling_mode": "fps", "sampling_fps": 2},
    )
    assert r.status_code == 201, r.text


# --- Tracking and detection -----------------------------------------------------


async def test_tracking_past_the_sample_names_its_slices(scan, video):
    for scene, said in (
        (scan, "This sample has slices 1 to 20."),
        (video, "This sample has frames 0 to 19."),
    ):
        r = await scene["owner"].post(
            "/api/tracking/runs", {"sample_id": scene["sid"], "start_frame": 0, "end_frame": 25}
        )
        assert r.status_code == 400, r.text
        assert r.json()["detail"] == said


async def test_tracking_a_sample_of_separate_slices_is_refused_in_slices(scan, video):
    for scene, said in (
        (scan, "Tracking needs slices in a row: this sample is separate slices."),
        (video, "Tracking needs video: this sample is separate frames."),
    ):
        r = await scene["owner"].post(
            f"/api/samples?dataset_id={scene['ds']['id']}",
            {"name": "some", "sampling_mode": "even", "sampling_percent": 50},
        )
        assert r.status_code == 201, r.text
        r = await scene["owner"].post("/api/tracking/runs", {"sample_id": r.json()["id"]})
        assert r.status_code == 400, r.text
        assert r.json()["detail"] == said


async def test_detecting_past_the_sample_names_its_slices(scan, video, db_session):
    for scene, said in (
        (scan, "This sample has slices 1 to 20."),
        (video, "This sample has frames 0 to 19."),
    ):
        sample = await db_session.get(Sample, uuid.UUID(scene["sid"]))
        user = await db_session.get(User, uuid.UUID(scene["owner"].id))
        assert sample is not None
        assert user is not None
        with pytest.raises(detection_service.DetectionRefused) as refused:
            await detection_service.start_run(
                db_session, sample, user, [{"model_id": "m", "classes": []}], None, 0, 25, 1, 0.5
            )
        assert str(refused.value) == said
        await db_session.rollback()


# --- Issues and annotations -------------------------------------------------------


async def test_an_issue_outside_the_sample_names_the_slice_from_1(scan, video):
    for scene, said in (
        (scan, "Slice 26 is not part of this sample (slices 1 to 20)."),
        (video, "Frame 25 is not part of this sample (frames 0 to 19)."),
    ):
        r = await scene["owner"].post(
            "/api/reviews", {"sample_id": scene["sid"], "text": "x", "frame_number": 25}
        )
        assert r.status_code == 422, r.text
        assert r.json()["detail"] == said


async def test_an_annotation_outside_the_sample_names_the_slice_from_1(scan, video, make_label):
    for scene, said in (
        (scan, "Annotations on slices outside this sample (slices 1 to 20): 26."),
        (video, "Annotations on frames outside this sample (frames 0 to 19): 25."),
    ):
        label = await make_label(scene["owner"], scene["ws"]["id"])
        r = await scene["owner"].post(
            "/api/annotations",
            {
                "sample_id": scene["sid"],
                "label_id": label["id"],
                "frame_number": 25,
                "annotation_type": "polygon",
                "geometry": {"points": SQUARE},
            },
        )
        assert r.status_code in (400, 422), r.text
        assert r.json()["detail"] == said


async def test_a_save_while_the_scan_is_processed_names_the_scan(
    scan, video, make_label, set_dataset_row
):
    for scene, said in (
        (
            scan,
            "This dataset's scan is being processed. Annotations, and issues pinned to a "
            "slice, can be saved once it is ready.",
        ),
        (
            video,
            "This dataset's video is being processed. Annotations, and issues pinned to a "
            "frame, can be saved once it is ready.",
        ),
    ):
        label = await make_label(scene["owner"], scene["ws"]["id"])
        await set_dataset_row(scene["ds"]["id"], video_status="processing", hls_path=None)
        r = await scene["owner"].post(
            "/api/annotations",
            {
                "sample_id": scene["sid"],
                "label_id": label["id"],
                "frame_number": 3,
                "annotation_type": "polygon",
                "geometry": {"points": SQUARE},
            },
        )
        assert r.status_code == 409, r.text
        assert r.json()["detail"] == said


async def test_free_text_on_a_scan_is_for_writing_on_slices(scan, video):
    for scene, word in ((scan, "slices"), (video, "frames")):
        url = f"/api/labels/free-text?workspace_id={scene['ws']['id']}"
        free = (await scene["owner"].post(url, {})).json()
        r = await scene["owner"].delete(f"/api/labels/{free['id']}")
        assert r.status_code == 409, r.text
        assert r.json()["detail"] == (
            f"Free text is always there for writing on {word}, so it cannot be deleted. "
            "It can be renamed."
        )


# --- The detection worker on a scan ------------------------------------------------


class FakeDetector:
    """One box on every picture; or a refusal, as many times as asked."""

    def __init__(self):
        self.fail: list[Exception] = []

    async def detect(self, pictures, model_id, confidence, classes):
        if self.fail:
            raise self.fail.pop(0)
        return [[[4.0, 4.0, 20.0, 20.0, 0.9, 0]] for _ in pictures]

    async def aclose(self):
        pass


@pytest_asyncio.fixture
async def detecting(scan, make_label, monkeypatch):
    info = StreamInfo("streams", Fraction(1), 576, 720, (Segment("volume.npy", 0, COUNT),))

    async def read_frames(_info, first, count, step=1):
        return [b"jpeg"] * count

    monkeypatch.setattr(stream_frames, "open_stream", lambda *a: info)
    monkeypatch.setattr(stream_frames, "read_frames", read_frames)
    organ = await make_label(scan["owner"], scan["ws"]["id"], "Liver")
    model_id = str(uuid.uuid4())
    models = {
        "models": [
            {
                "model_id": model_id,
                "kind": "detector",
                "name": "Organs",
                "workspace_id": scan["ws"]["id"],
                "classes": [{"label_id": organ["id"], "label_name": "Liver"}],
                "created_by": "Owner",
            }
        ]
    }

    async def fake_get(path, timeout=None):
        if path == "/detector/models":
            return JSONResponse(models)
        return JSONResponse({"error": "not here"}, status_code=404)

    monkeypatch.setattr(sam2_gateway, "forward_get", fake_get)
    ai = FakeDetector()
    yield {
        **scan,
        "model_id": model_id,
        "ai": ai,
        "worker": detector.DetectWorker(ai),
        "factory": async_session_factory,
    }


async def _start(scene, **body) -> None:
    r = await scene["owner"].post(
        "/api/detection/runs",
        {
            "sample_id": scene["sid"],
            "workspace_id": scene["ws"]["id"],
            "model_id": scene["model_id"],
            **body,
        },
    )
    assert r.status_code == 201, r.text


async def _the_run(scene) -> DetectionRun:
    async with scene["factory"]() as db:
        return (
            await db.execute(select(DetectionRun).order_by(DetectionRun.created_at.desc()).limit(1))
        ).scalar_one()


async def test_a_detection_run_on_a_scan_names_slices_when_it_stops(detecting, monkeypatch):
    monkeypatch.setattr(detection_service, "MAX_OWN_PER_SAMPLE", 5)
    await _start(detecting, start_frame=0, end_frame=9)
    for _ in range(10):
        await detecting["worker"].one_pass()
        run = await _the_run(detecting)
        if run.status not in ACTIVE:
            break
    assert run.status == TrackingStatus.failed
    # Stored frames 0 to 4 kept: the last is slice 5.
    assert run.error is not None
    assert run.error.startswith("Stopped at slice 5: ")
    assert run.error.endswith("raise the confidence or detect on fewer slices.")


async def test_a_detection_run_on_a_scan_waits_for_and_fails_on_the_scan(
    detecting, set_dataset_row
):
    await _start(detecting, start_frame=0, end_frame=9)
    await set_dataset_row(detecting["ds"]["id"], video_status="processing")
    assert await detecting["worker"].one_pass() == detector.WAIT_SECONDS
    assert (await _the_run(detecting)).waiting_for == "Waiting for the scan to finish processing…"
    await set_dataset_row(detecting["ds"]["id"], video_status="ready")
    detecting["ai"].fail = [AIRefused("no")] * detector.MAX_ATTEMPTS
    for _ in range(detector.MAX_ATTEMPTS):
        await detecting["worker"].one_pass()
    run = await _the_run(detecting)
    assert run.status == TrackingStatus.failed
    assert run.error == (
        "Stopped: part of the scan could not be searched. Boxes found so far are kept."
    )


# --- Exports ---------------------------------------------------------------------


async def test_a_coco_file_of_a_scan_names_its_slices(scan, video, make_label):
    """The file keeps the keys the importer reads (frame_number from 0); a
    scan is described by a "scan" block (slices and their spacing, no fps or
    seconds), and its notes use the words slices and slice marks."""
    for scene in (scan, video):
        label = await make_label(scene["owner"], scene["ws"]["id"], "Liver")
        r = await scene["owner"].post(
            "/api/annotations",
            {
                "sample_id": scene["sid"],
                "label_id": label["id"],
                "frame_number": 4,
                "annotation_type": "polygon",
                "geometry": {"points": [[1, 1], [9, 1], [9, 9]]},
            },
        )
        assert r.status_code == 201, r.text
    coco = (await scan["owner"].get(f"/api/exports/sample/{scan['sid']}/coco")).json()
    info = coco["info"]
    assert info["media"] == "ct"
    assert coco["images"][0]["frame_number"] == 4
    assert coco["images"][0]["file_name"].endswith("_slice_005.jpg")
    assert "video" not in info
    assert "event_tags" not in info
    block = info["scan"]
    assert not {"fps", "source_fps", "duration_seconds"} & set(block)
    assert block["slice_count"] == 20
    assert block["pixel_spacing_mm"] == [0.7, 0.7]
    assert block["slice_spacing_mm"] == 2.5
    assert "axial slices" in block["frame_numbers"]
    assert "slice = frame_number + 1" in block["frame_numbers"]
    assert info["slice_marks"].startswith("A slice mark")
    assert "onto the native slices" in info["coordinate_space"]["note"]
    words = " ".join([block["frame_numbers"], info["slice_marks"], info["text_annotations"]])
    assert " video" not in words
    assert " fps" not in words

    coco = (await video["owner"].get(f"/api/exports/sample/{video['sid']}/coco")).json()
    assert coco["info"]["media"] == "video"
    assert coco["images"][0]["file_name"].endswith("_frame_000004.jpg")
    assert coco["info"]["event_tags"].startswith("An event tag")
    assert coco["info"]["video"]["fps"] == 30.0
    assert "scan" not in coco["info"]


# --- Which frames a sample contains, in its COCO file ---------------------------


async def test_a_samples_coco_lists_the_frames_or_slices_in_the_sample(scan, video):
    """The images list has only the frames with annotations, so info.sample
    states which frames or slices the sample contains. Otherwise a reader could
    not tell a frame of the sample with nothing on it from one that was never
    part of the work."""

    async def info_of(scene, body):
        owner = scene["owner"]
        r = await owner.post(f"/api/samples?dataset_id={scene['ds']['id']}", body)
        assert r.status_code == 201, r.text
        r = await owner.get(f"/api/exports/sample/{r.json()['id']}/coco")
        assert r.status_code == 200, r.text
        return r.json()["info"]["sample"]

    held = await info_of(
        video, {"name": "Range", "sample_type": "frame_range", "start_frame": 5, "end_frame": 14}
    )
    assert (held["type"], held["first_frame"], held["last_frame"]) == ("frame_range", 5, 14)
    assert "frames" not in held
    assert held["frames_held"].startswith("The sample has the frames from first_frame")

    held = await info_of(
        video, {"name": "Every other", "sampling_mode": "even", "sampling_percent": 50}
    )
    assert held["type"] == "keyframes"
    assert held["frames"] == list(range(0, 20, 2))
    assert "only those in frames:" in held["frames_held"]

    held = await info_of(
        video,
        {
            "name": "10 fps",
            "sample_type": "reduced_fps",
            "sampling_mode": "fps",
            "sampling_fps": 10,
        },
    )
    assert held["type"] == "reduced_fps"
    assert held["stride"] == 3
    assert held["frames"] == list(range(0, 20, 3))
    assert "(1 frame in 3)" in held["frames_held"]

    held = await info_of(
        scan,
        {"name": "Slices 4 to 13", "sample_type": "frame_range", "start_frame": 3, "end_frame": 12},
    )
    assert (held["first_frame"], held["last_frame"]) == (3, 12)
    assert (
        "slices from first_frame to last_frame (as frame_number, slice = frame_number + 1)"
        in (held["frames_held"])
    )

    held = await info_of(video, {"name": "Whole"})
    assert (held["type"], held["first_frame"], held["last_frame"]) == ("full_video", 0, 19)
