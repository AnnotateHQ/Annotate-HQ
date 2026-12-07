"""A sample made of clips: stretches of its dataset's video, under their own frame
numbers, with nothing between them part of the sample."""

import pytest
import pytest_asyncio
from sqlalchemy import func, select

from src.models.dataset import Dataset
from src.models.sample import SampleType
from src.services import sample_clips
from src.services.video_pipeline import _fit_samples_to_video


def test_stretches_become_clips_in_order_and_apart():
    clips = sample_clips.merged_clips([[400, 499], [100, 199], [150, 250], [251, 260]], 0, 999)
    assert clips == [(100, 260), (400, 499)]


def test_a_stretch_is_kept_inside_the_frames_and_may_come_backwards():
    assert sample_clips.merged_clips([[20, 10], [90, 150], [200, 300]], 0, 99) == [
        (10, 20),
        (90, 99),
    ]


def test_which_clip_contains_a_frame():
    clips = [(10, 20), (40, 50)]
    assert sample_clips.clip_holding(clips, 10) == (10, 20)
    assert sample_clips.clip_holding(clips, 50) == (40, 50)
    for frame in (9, 21, 39, 51):
        assert sample_clips.clip_holding(clips, frame) is None


def test_one_annotation_stays_in_one_clip():
    clips = [(10, 20), (40, 50)]
    assert sample_clips.outside_clip(clips, [12, 12, 18]) == []
    assert sample_clips.outside_clip(clips, [12, 12, 45]) == [45]
    assert sample_clips.outside_clip(clips, [30]) == [30]


CLIPS = [[100, 199], [400, 499], [700, 799]]


@pytest_asyncio.fixture
async def scene(project, make_label, set_dataset_row):
    await set_dataset_row(project["ds"]["id"], video_status="ready", frame_count=1000, fps=30.0)
    return {
        **project,
        "label": await make_label(project["owner"], project["ws"]["id"]),
        "url": f"/api/samples?dataset_id={project['ds']['id']}",
    }


async def make(scene, **over):
    body = {"name": "Bleeding clips", "sample_type": "clips", "clips": CLIPS, **over}
    return await scene["owner"].post(scene["url"], body)


async def test_clips_make_a_sample_of_the_same_video(scene, db_session):
    before = (await db_session.execute(select(func.count()).select_from(Dataset))).scalar_one()
    r = await make(
        scene, clips=[[700, 799], [100, 199], [150, 250], [5000, 5100]], event="Bleeding"
    )
    assert r.status_code == 201, r.text
    made = r.json()
    assert made["dataset_id"] == scene["ds"]["id"]
    assert made["sample_type"] == SampleType.clips.value
    assert made["keyframes"] == {"clips": [[100, 250], [700, 799]], "event": "Bleeding"}
    assert (made["start_frame"], made["end_frame"]) == (100, 799)
    after = (await db_session.execute(select(func.count()).select_from(Dataset))).scalar_one()
    assert after == before
    listed = (await scene["owner"].get(scene["url"])).json()
    assert made["id"] in [s["id"] for s in listed]


async def test_only_those_who_manage_the_dataset_make_one(scene, make_user, add_member):
    annotator = await make_user("Ann")
    await add_member(scene["owner"], scene["org"]["slug"], annotator, "annotator")
    body = {"name": "x", "sample_type": "clips", "clips": CLIPS}
    assert (await annotator.post(scene["url"], body)).status_code == 403


@pytest.mark.parametrize(
    "body",
    [
        {"sample_type": "clips"},
        {"sample_type": "clips", "clips": []},
        {"sample_type": "frame_range", "clips": CLIPS},
        {"clips": CLIPS},
    ],
)
async def test_clips_go_with_a_sample_of_clips_and_only_there(scene, body):
    r = await scene["owner"].post(scene["url"], {"name": "x", **body})
    assert r.status_code == 422


async def test_frames_that_are_not_in_the_video_make_no_sample(scene):
    r = await make(scene, clips=[[5000, 5100]])
    assert r.status_code == 400
    assert "None of those frames" in r.json()["detail"]


async def test_a_video_not_processed_yet_has_no_frames_to_take(scene, set_dataset_row):
    await set_dataset_row(scene["ds"]["id"], frame_count=None)
    r = await make(scene)
    assert r.status_code == 400
    assert "not available yet" in r.json()["detail"]


async def test_as_many_clips_as_a_sample_takes_and_no_more(scene, set_dataset_row):
    await set_dataset_row(scene["ds"]["id"], frame_count=100_000)
    apart = [[i * 3, i * 3] for i in range(sample_clips.MAX_CLIPS + 1)]
    r = await make(scene, clips=apart)
    assert r.status_code == 400
    assert "At most 2,000" in r.json()["detail"]
    r = await make(scene, clips=apart[:-1])
    assert r.status_code == 201, r.text
    assert len(r.json()["keyframes"]["clips"]) == sample_clips.MAX_CLIPS


async def annotate(scene, sample_id, frame, **geometry):
    return await scene["owner"].post(
        "/api/annotations",
        {
            "sample_id": sample_id,
            "label_id": scene["label"]["id"],
            "frame_number": frame,
            "annotation_type": "tag",
            "geometry": {"points": [], **geometry},
        },
    )


async def test_annotations_keep_to_the_clips(scene):
    sid = (await make(scene)).json()["id"]
    assert (await annotate(scene, sid, 150)).status_code == 201
    r = await annotate(scene, sid, 300)
    assert r.status_code in (400, 422)
    assert "its clips" in r.text


async def test_a_tag_stays_within_one_clip(scene):
    sid = (await make(scene)).json()["id"]
    r = await annotate(scene, sid, 120, frame_start=120, frame_end=180)
    assert r.status_code == 201, r.text
    r = await annotate(scene, sid, 150, frame_start=150, frame_end=450)
    assert r.status_code in (400, 422)
    # Frame 450 is in the sample, in another clip: the refusal states that, not
    # that it is outside the sample.
    assert "from one clip into another" in r.json()["detail"]
    assert "frame 450, in another clip" in r.json()["detail"]
    r = await annotate(scene, sid, 150, frame_start=150, frame_end=300)
    assert r.status_code in (400, 422)
    assert "its clips" in r.text


async def test_an_issue_goes_on_a_frame_of_a_clip(scene):
    sid = (await make(scene)).json()["id"]
    owner = scene["owner"]
    r = await owner.post("/api/reviews", {"sample_id": sid, "text": "here", "frame_number": 420})
    assert r.status_code < 300, r.text
    r = await owner.post("/api/reviews", {"sample_id": sid, "text": "there", "frame_number": 300})
    assert r.status_code == 422
    assert "not in a clip" in r.text


async def test_the_frames_of_a_sample_of_clips_are_fixed(scene):
    sid = (await make(scene)).json()["id"]
    r = await scene["owner"].patch(f"/api/samples/{sid}", {"end_frame": 900})
    assert r.status_code == 409
    assert "made of clips" in r.text
    r = await scene["owner"].patch(f"/api/samples/{sid}", {"name": "Bleeding again"})
    assert r.status_code == 200
    assert r.json()["keyframes"]["clips"] == CLIPS


async def test_a_shorter_video_keeps_what_is_left_of_the_clips(scene, db_session):
    sid = (await make(scene)).json()["id"]
    gone = (await make(scene, clips=[[700, 799]])).json()["id"]
    await _fit_samples_to_video(db_session, scene["ds"]["id"], 450)
    kept = (await scene["owner"].get(f"/api/samples/{sid}")).json()
    assert kept["keyframes"]["clips"] == [[100, 199], [400, 449]]
    assert (kept["start_frame"], kept["end_frame"]) == (100, 449)
    last = (await scene["owner"].get(f"/api/samples/{gone}")).json()
    assert last["keyframes"]["clips"] == [[449, 449]]
    assert (last["start_frame"], last["end_frame"]) == (449, 449)


async def test_a_tracking_run_between_two_clips_is_refused_at_once(scene, set_dataset_row):
    """It is refused when started, rather than accepted and then failing with
    "Nothing to track"."""
    await set_dataset_row(scene["ds"]["id"], hls_path="streams")
    sid = (await make(scene)).json()["id"]
    r = await scene["owner"].post(
        "/api/tracking/runs", {"sample_id": sid, "start_frame": 250, "end_frame": 350}
    )
    assert r.status_code == 400
    assert "No frame of this sample" in r.json()["detail"]
