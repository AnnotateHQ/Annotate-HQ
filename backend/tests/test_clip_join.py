"""A new dataset made of an event's clips in every video of a workspace, joined
into one video (clip_join).

The videos are made here with ffmpeg, every frame encoding its number in its
brightness and colour, so the joined video can be read back frame by frame and
each frame traced to the frame of its source."""

import asyncio
import math
import os
import subprocess
import uuid
from datetime import UTC, datetime, timedelta
from fractions import Fraction

import pytest

from src.config import settings
from src.routes import media as media_route
from src.services import clip_join, disk_space, stored_upload, video_pipeline
from src.services.clip_join import Source, kept_count, kept_frames, plan, rate_of
from src.services.media_service import extract_video_metadata, transcode_to_hls
from src.workers import video_tasks
from tests.helpers import PASSWORD, needs_ffmpeg
from tests.test_workspace_clips import new_sample, save, tag


def _coded(rate: int, size: str) -> str:
    return (
        f"color=black:s={size}:r={rate},format=yuv420p,"
        "geq=lum='16+mod(N\\,20)*10':cb='16+floor(N/20)*10':cr=128"
    )


def _make(path: str, rate: int, size: str, frames: int) -> None:
    subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi",
         "-i", _coded(rate, size), "-frames:v", str(frames),
         "-c:v", "libx264", "-preset", "ultrafast", "-crf", "10", "-pix_fmt", "yuv420p", path],
        check=True,
    )  # fmt: skip


def _codes(path: str) -> list[int]:
    """The number encoded in each frame of a video, in order."""
    w, h = 32, 24
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", path, "-map", "0:v:0", "-fps_mode", "passthrough",
         "-vf", f"scale={w}:{h}:flags=area", "-pix_fmt", "yuv420p", "-f", "rawvideo", "-"],
        capture_output=True,
        check=True,
    ).stdout  # fmt: skip
    size, quarter = w * h * 3 // 2, (w // 2) * (h // 2)
    codes = []
    for i in range(len(raw) // size):
        frame = raw[i * size : (i + 1) * size]
        luma = sum(frame[: w * h]) / (w * h)
        blue = sum(frame[w * h : w * h + quarter]) / quarter
        codes.append(round((blue - 16) / 10) * 20 + round((luma - 16) / 10))
    return codes


def _stored(dataset_id: str, rate: int, size: str, frames: int) -> str:
    """A video kept as a dataset's upload."""
    path = stored_upload.new_upload_path(dataset_id, "video.mp4")
    _make(path, rate, size, frames)
    return path


async def _always() -> bool:
    return True


# ── The plan ──


def test_a_stored_rate_is_the_fraction_its_stream_is_built_at():
    assert rate_of(30000 / 1001) == Fraction(30000, 1001)
    assert rate_of(25.0) == 25
    assert rate_of(59.94005994005994) == Fraction(60000, 1001)


@pytest.mark.parametrize(
    "step", [Fraction(1), Fraction(25, 30), Fraction(10, 30), Fraction(24000, 1001 * 30)]
)
def test_a_clip_brought_to_a_lower_rate_keeps_one_frame_per_step(step):
    for frames in (1, 2, 7, 30, 31, 300):
        kept = kept_frames(100, 100 + frames - 1, step)
        assert len(kept) == kept_count(frames, step)
        assert kept[0] == 100
        # One frame for each step at the lower rate: frame j of the clip is
        # kept when a new step begins at it.
        assert [k - 100 for k in kept] == [
            j for j in range(frames) if j == 0 or math.floor(j * step) > math.floor((j - 1) * step)
        ]


def test_the_plan_takes_every_frame_of_videos_at_one_rate_at_the_largest_size():
    joined = plan(
        [
            Source("a", "A", 30.0, 1920, 1080, ((0, 29), (100, 100))),
            Source("b", "B", 30.0, 1281, 721, ((10, 34),)),
        ]
    )
    assert joined.rate == 30
    assert (joined.width, joined.height) == (1920, 1080)
    assert [
        (p["dataset_name"], p["first"], p["last"], p["at"], p["frames"]) for p in joined.parts
    ] == [("A", 0, 29, 0, 30), ("A", 100, 100, 30, 1), ("B", 10, 34, 31, 25)]
    assert all("step" not in p for p in joined.parts)
    assert joined.frames == 56
    record = joined.record("Smoke")
    assert (record["event"], record["fps"], record["width"]) == ("Smoke", 30.0, 1920)


def test_the_plan_of_samples_at_one_rate_in_videos_at_two_takes_the_frames_they_have():
    # A sample at 1 fps of a video at 30 fps (one frame in 30), and every
    # frame of a video at 1 fps: the video made is at 1 fps.
    joined = plan(
        [
            Source("a", "A", 30.0, 1920, 1080, ((60, 149), (300, 329)), 30),
            Source("b", "B", 1.0, 1280, 720, ((4, 8),)),
        ]
    )
    assert joined.rate == 1
    assert [
        (p["dataset_name"], p["first"], p["last"], p["at"], p["frames"], p.get("step"))
        for p in joined.parts
    ] == [
        # Frames 60, 90, 120; then 300.
        ("A", 60, 149, 0, 3, 30),
        ("A", 300, 329, 3, 1, 30),
        ("B", 4, 8, 4, 5, None),
    ]
    assert joined.frames == 9
    assert joined.record("Smoke")["fps"] == 1.0


def test_the_size_has_even_sides():
    joined = plan([Source("a", "A", 30.0, 641, 481, ((0, 0),))])
    assert (joined.width, joined.height) == (640, 480)


# ── The video made ──


@needs_ffmpeg
async def test_the_joined_video_has_each_clip_frame_by_frame():
    """Two videos at one rate, one smaller: every frame of every clip, once,
    in order, at the larger size."""
    a, b = str(uuid.uuid4()), str(uuid.uuid4())
    _stored(a, 30, "160x120", 90)
    _stored(b, 30, "80x60", 60)
    joined = plan(
        [
            Source(a, "A", 30.0, 160, 120, ((10, 19), (40, 44))),
            Source(b, "B", 30.0, 80, 60, ((5, 9),)),
        ]
    )
    sources = {
        a: {"name": "A", "ready": True, "width": 160, "height": 120, "target_fps": None},
        b: {"name": "B", "ready": True, "width": 80, "height": 60, "target_fps": None},
    }
    out = stored_upload.new_upload_path(str(uuid.uuid4()), "joined.mp4")
    await clip_join.join("new", joined.record("Smoke"), sources, out, _always)

    assert _codes(out) == [*range(10, 20), *range(40, 45), *range(5, 10)]
    meta = await extract_video_metadata(out)
    assert (meta["width"], meta["height"], meta["fps"]) == (160, 120, 30)
    assert meta["frame_count"] == joined.frames == 20
    assert meta["gapless"]


@needs_ffmpeg
async def test_clips_of_videos_at_other_rates_are_the_frames_their_streams_show(tmp_path):
    """A 30 fps video, a 25 fps one, and a 30 fps one whose stream was
    brought down to 10 fps: joined at 10 fps, each clip keeps one frame per
    tenth of a second, and the last one's frames are those of its stream."""
    a, b, c = (str(uuid.uuid4()) for _ in range(3))
    _stored(a, 30, "160x120", 90)
    _stored(b, 25, "160x120", 50)
    c_path = _stored(c, 30, "160x120", 60)
    # C's stream, as annotators see it.
    meta_c = await extract_video_metadata(c_path)
    hls = str(tmp_path / "hls")
    await transcode_to_hls(
        c_path,
        "c",
        stream_quality="720p",
        source_width=160,
        source_height=120,
        duration_seconds=meta_c["duration_seconds"],
        target_fps=10,
        out_base=hls,
        source_rate=meta_c["rate"],
    )
    rung = tmp_path / "hls" / "120p"
    if not rung.exists():
        rung = next(p for p in (tmp_path / "hls").iterdir() if p.is_dir())
    segments = [
        line
        for line in (rung / "playlist.m3u8").read_text().splitlines()
        if line and not line.startswith("#")
    ]
    whole = tmp_path / "c-stream.ts"
    whole.write_bytes(b"".join((rung / s).read_bytes() for s in segments))
    c_stream = _codes(str(whole))

    joined = plan(
        [
            # One frame in 3 of A, as a sample at 10 fps has; every frame of C.
            Source(a, "A", 30.0, 160, 120, ((10, 19),), 3),
            Source(c, "C", 10.0, 160, 120, ((2, 4),)),
        ]
    )
    assert joined.rate == 10
    sources = {
        a: {"name": "A", "ready": True, "width": 160, "height": 120, "target_fps": None},
        b: {"name": "B", "ready": True, "width": 160, "height": 120, "target_fps": None},
        c: {"name": "C", "ready": True, "width": 160, "height": 120, "target_fps": 10.0},
    }
    out = stored_upload.new_upload_path(str(uuid.uuid4()), "joined.mp4")
    await clip_join.join("new", joined.record("Smoke"), sources, out, _always)

    assert (
        _codes(out)
        == [
            *kept_frames(10, 19, Fraction(1, 3)),  # 10, 13, 16, 19
            *c_stream[2:5],
        ]
    )
    meta = await extract_video_metadata(out)
    assert meta["fps"] == 10
    assert meta["frame_count"] == joined.frames == 7


@needs_ffmpeg
async def test_many_clips_of_one_video():
    """More clips than ffmpeg takes in an expression nested term after term
    (fewer than 200): 220 clips of one frame."""
    a = str(uuid.uuid4())
    _stored(a, 30, "160x120", 440)
    clips = tuple((f, f) for f in range(0, 440, 2))
    joined = plan([Source(a, "A", 30.0, 160, 120, clips)])
    out = stored_upload.new_upload_path(str(uuid.uuid4()), "joined.mp4")
    await clip_join.join(
        "new",
        joined.record("Smoke"),
        {a: {"name": "A", "ready": True, "width": 160, "height": 120, "target_fps": None}},
        out,
        _always,
    )
    assert _codes(out) == list(range(0, 440, 2))


@needs_ffmpeg
async def test_a_video_whose_file_is_gone_stops_the_join_and_leaves_nothing():
    a = str(uuid.uuid4())
    joined = plan([Source(a, "A", 30.0, 160, 120, ((0, 9),))])
    out = stored_upload.new_upload_path(str(uuid.uuid4()), "joined.mp4")
    with pytest.raises(clip_join.JoinFailed, match="The file of A is not on the server any more"):
        await clip_join.join(
            "new",
            joined.record("Smoke"),
            {a: {"name": "A", "ready": True, "width": 160, "height": 120, "target_fps": None}},
            out,
            _always,
        )
    assert not os.path.exists(out)
    assert not os.path.exists(clip_join.work_dir("new"))


# ── The page's request ──


async def _ready_video(owner, ws_id, name, set_dataset_row, *, rate=30, size="160x120", frames=90):
    r = await owner.post(f"/api/datasets?workspace_id={ws_id}", {"name": name})
    assert r.status_code == 201, r.text
    ds = r.json()
    w, h = (int(x) for x in size.split("x"))
    _stored(ds["id"], rate, size, frames)
    await set_dataset_row(
        ds["id"],
        video_status="ready",
        frame_count=frames,
        fps=float(rate),
        width=w,
        height=h,
        video_filename="video.mp4",
    )
    r = await owner.post(f"/api/samples?dataset_id={ds['id']}", {"name": "All"})
    assert r.status_code == 201, r.text
    return ds, r.json()


@pytest.fixture
def queued(monkeypatch):
    """The join jobs the API queues, instead of a queue."""
    jobs = []
    monkeypatch.setattr(
        video_tasks.join_clips_task,
        "apply_async",
        lambda args, retry: jobs.append(args),
    )
    return jobs


@needs_ffmpeg
async def test_join_makes_a_dataset_that_is_processed_like_an_upload(
    project, make_label, set_dataset_row, queued
):
    owner, ws = project["owner"], project["ws"]
    smoke = await make_label(owner, ws["id"], name="Smoke")
    _b, b_sample = await _ready_video(owner, ws["id"], "B case", set_dataset_row, size="80x60")
    _a, a_sample = await _ready_video(owner, ws["id"], "A case", set_dataset_row)
    await save(owner, a_sample["id"], [tag(a_sample["id"], smoke["id"], 10, 19)])
    await save(owner, b_sample["id"], [tag(b_sample["id"], smoke["id"], 30, 34)])

    r = await owner.post(
        f"/api/workspaces/{ws['id']}/event-clips/dataset",
        {"label_id": smoke["id"], "name": "Smoke clips"},
    )
    assert r.status_code == 201, r.text
    made = r.json()
    assert (made["name"], made["videos"], made["clips"], made["frames"], made["fps"]) == (
        "Smoke clips",
        2,
        2,
        15,
        30.0,
    )
    ds = (await owner.get(f"/api/datasets/{made['dataset_id']}")).json()
    assert ds["video_status"] == "uploading"
    # In video name order: A, then B.
    assert [
        (p["dataset_name"], p["first"], p["last"], p["at"], p["frames"])
        for p in ds["made_from"]["parts"]
    ] == [("A case", 10, 19, 0, 10), ("B case", 30, 34, 10, 5)]
    assert ds["made_from"]["event"] == "Smoke"
    ((dataset_id, run_id),) = queued
    assert dataset_id == made["dataset_id"]

    # The worker's job: the join, then the processing of an upload.
    await clip_join.run_join(dataset_id, run_id)
    ds = (await owner.get(f"/api/datasets/{dataset_id}")).json()
    assert ds["video_status"] == "ready", ds.get("video_error")
    assert (ds["frame_count"], ds["fps"], ds["width"], ds["height"]) == (15, 30.0, 160, 120)
    joined = stored_upload.newest_upload(dataset_id)
    assert joined is not None
    assert joined.endswith("_Smoke clips.mp4")
    assert _codes(joined) == [*range(10, 20), *range(30, 35)]


@needs_ffmpeg
async def test_a_sample_at_1_fps_and_a_video_at_1_fps_are_joined_at_1_fps(
    project, make_label, set_dataset_row, queued
):
    """Both are annotated at one frame a second, in a video at 30 fps and in
    one at 1 fps. The video made is at 1 fps, with the frames the sample at
    1 fps has, and the event tagged on each of them is one tag over them."""
    owner, ws = project["owner"], project["ws"]
    smoke = await make_label(owner, ws["id"], name="Smoke")
    tool = await make_label(owner, ws["id"], name="Tool")

    def box(sid, frame):
        return {
            "sample_id": sid,
            "label_id": tool["id"],
            "frame_number": frame,
            "annotation_type": "bounding_box",
            "geometry": {"points": [[10, 20], [40, 20], [40, 60], [10, 60]]},
        }

    a, _all = await _ready_video(owner, ws["id"], "A case", set_dataset_row)
    slow = await new_sample(
        owner,
        a["id"],
        {"name": "1 fps", "sample_type": "reduced_fps", "sampling_mode": "fps", "sampling_fps": 1},
    )
    assert slow["keyframes"]["frames"] == [0, 30, 60]
    # As the editor tags an event at 1 fps: one tag on each frame it is seen on.
    await save(
        owner,
        slow["id"],
        [
            {**tag(slow["id"], smoke["id"], 30), "group_id": 1, "instance_id": 1},
            {**tag(slow["id"], smoke["id"], 60), "group_id": 1, "instance_id": 1},
            box(slow["id"], 60),
        ],
    )
    _b, whole = await _ready_video(owner, ws["id"], "B case", set_dataset_row, rate=1, frames=20)
    await save(owner, whole["id"], [tag(whole["id"], smoke["id"], 10, 14), box(whole["id"], 12)])

    r = await owner.get(f"/api/workspaces/{ws['id']}/event-clips")
    [event] = [e for e in r.json() if e["name"] == "Smoke"]
    assert [
        (s["dataset_name"], s["sample_name"], s["rate"], s["clips"]) for s in event["samples"]
    ] == [
        ("A case", "1 fps", "1 fps", [[30, 89]]),
        ("B case", "All", "1 fps", [[10, 14]]),
    ]
    r = await owner.post(
        f"/api/workspaces/{ws['id']}/event-clips/dataset",
        {"label_id": smoke["id"], "name": "Smoke at 1 fps"},
    )
    assert r.status_code == 201, r.text
    made = r.json()
    assert (made["videos"], made["clips"], made["frames"], made["fps"]) == (2, 2, 7, 1.0)
    ds = (await owner.get(f"/api/datasets/{made['dataset_id']}")).json()
    assert [
        (p["dataset_name"], p["first"], p["last"], p["at"], p["frames"], p.get("step"))
        for p in ds["made_from"]["parts"]
    ] == [("A case", 30, 89, 0, 2, 30), ("B case", 10, 14, 2, 5, None)]
    # Each clip names the sample of its video it comes from.
    assert [p["samples"] for p in ds["made_from"]["parts"]] == [
        [{"id": slow["id"], "name": "1 fps"}],
        [{"id": whole["id"], "name": "All"}],
    ]

    # Its sample has every frame of the video made.
    [sample] = (await owner.get(f"/api/samples?dataset_id={made['dataset_id']}")).json()
    assert (sample["name"], sample["sample_type"], sample["keyframes"]) == (
        "Full video",
        "full_video",
        None,
    )
    rows = (await owner.get(f"/api/annotations?sample_id={sample['id']}")).json()
    assert sorted(
        (
            a["annotation_type"],
            a["frame_number"],
            a["geometry"].get("frame_start"),
            a["geometry"].get("frame_end"),
        )
        for a in rows
    ) == [
        # The box of frame 60 of A, and of frame 12 of B.
        ("bounding_box", 1, None, None),
        ("bounding_box", 4, None, None),
        # The two tags of A are one event over its two frames; then B's.
        ("tag", 0, 0, 1),
        ("tag", 2, 2, 6),
    ]

    ((dataset_id, run_id),) = queued
    await clip_join.run_join(dataset_id, run_id)
    ds = (await owner.get(f"/api/datasets/{dataset_id}")).json()
    assert ds["video_status"] == "ready", ds.get("video_error")
    assert (ds["frame_count"], ds["fps"]) == (7, 1.0)
    joined = stored_upload.newest_upload(dataset_id)
    assert joined is not None
    assert _codes(joined) == [30, 60, *range(10, 15)]

    # The COCO file says which frame of its video each frame is.
    r = await owner.get(f"/api/exports/sample/{sample['id']}/coco")
    assert r.status_code == 200, r.text
    assert [
        (
            p["frame_start"],
            p["frame_end"],
            p["video_name"],
            p["video_frame_start"],
            p["video_frame_end"],
            p.get("video_frame_step"),
        )
        for p in r.json()["info"]["clips_from"]["parts"]
    ] == [(0, 1, "A case", 30, 89, 30), (2, 6, "B case", 10, 14, None)]
    assert [
        [x["name"] for x in p["video_samples"]] for p in r.json()["info"]["clips_from"]["parts"]
    ] == [["1 fps"], ["All"]]


async def test_join_refusals(
    project, ct_project, make_label, make_user, add_member, set_dataset_row, queued
):
    owner, ws = project["owner"], project["ws"]
    smoke = await make_label(owner, ws["id"], name="Smoke")
    url = f"/api/workspaces/{ws['id']}/event-clips/dataset"
    body = {"label_id": smoke["id"], "name": "Joined"}

    # Nothing tagged yet.
    r = await owner.post(url, body)
    assert r.status_code == 400
    assert r.json()["detail"] == "No clips of this label in the chosen samples."

    # A video whose file is not on the server.
    ds = project["ds"]
    await set_dataset_row(
        ds["id"], video_status="ready", frame_count=100, fps=30.0, width=160, height=120
    )
    sid = project["sample"]["id"]
    await save(owner, sid, [tag(sid, smoke["id"], 1, 5)])
    r = await owner.post(url, body)
    assert r.status_code == 409
    assert r.json()["detail"] == "The file of DS is not on the server any more."

    # Managers only.
    annotator = await make_user("Ann")
    await add_member(owner, project["org"]["slug"], annotator, "annotator")
    assert (await annotator.post(url, body)).status_code == 403

    # Not for scans.
    ct_owner, ct_ws = ct_project["owner"], ct_project["ws"]
    mark = await make_label(ct_owner, ct_ws["id"], name="Liver")
    r = await ct_owner.post(
        f"/api/workspaces/{ct_ws['id']}/event-clips/dataset", {"label_id": mark["id"], "name": "x"}
    )
    assert r.status_code == 400
    assert r.json()["detail"] == "The slices of several scans cannot be joined into one scan."
    assert queued == []


@needs_ffmpeg
async def test_join_takes_the_chosen_samples_and_layer(
    project, make_label, set_dataset_row, queued
):
    owner, ws = project["owner"], project["ws"]
    smoke = await make_label(owner, ws["id"], name="Smoke")
    _a, a_sample = await _ready_video(owner, ws["id"], "A case", set_dataset_row)
    _b, b_sample = await _ready_video(owner, ws["id"], "B case", set_dataset_row)
    await save(owner, a_sample["id"], [tag(a_sample["id"], smoke["id"], 10, 19)])
    await save(owner, b_sample["id"], [tag(b_sample["id"], smoke["id"], 30, 34)])
    url = f"/api/workspaces/{ws['id']}/event-clips/dataset"

    r = await owner.post(
        url, {"label_id": smoke["id"], "name": "Only B", "sample_ids": [b_sample["id"]]}
    )
    assert r.status_code == 201, r.text
    made = r.json()
    assert (made["videos"], made["clips"], made["frames"]) == (1, 1, 5)
    ds = (await owner.get(f"/api/datasets/{made['dataset_id']}")).json()
    assert [(p["dataset_name"], p["first"], p["last"]) for p in ds["made_from"]["parts"]] == [
        ("B case", 30, 34)
    ]
    # One person's layer needs the person.
    r = await owner.post(url, {"label_id": smoke["id"], "name": "x", "source": "person"})
    assert r.status_code == 400
    assert r.json()["detail"] == "Choose whose tags to use."
    # The final set: none built, so nothing to join.
    r = await owner.post(url, {"label_id": smoke["id"], "name": "x", "source": "final"})
    assert r.status_code == 400
    assert r.json()["detail"] == "No clips of this label in the chosen samples."
    assert len(queued) == 1


# ── After the dataset is made ──


async def _joined(owner, ws, make_label, set_dataset_row, *, names=("A case", "B case")):
    """A dataset made of the Smoke clips of two videos, its join queued and
    not run: frames 10 to 19 of the first video, 30 to 34 of the second."""
    smoke = await make_label(owner, ws["id"], name="Smoke")
    videos = []
    for name, (first, last) in zip(names, ((10, 19), (30, 34)), strict=False):
        ds, sample = await _ready_video(owner, ws["id"], name, set_dataset_row)
        await save(owner, sample["id"], [tag(sample["id"], smoke["id"], first, last)])
        videos.append(ds)
    r = await owner.post(
        f"/api/workspaces/{ws['id']}/event-clips/dataset",
        {"label_id": smoke["id"], "name": "Smoke clips"},
    )
    assert r.status_code == 201, r.text
    return r.json()["dataset_id"], videos


async def _row(owner, dataset_id):
    r = await owner.get(f"/api/datasets/{dataset_id}")
    assert r.status_code == 200, r.text
    return r.json()


def _leftovers(dataset_id):
    """The files of a dataset on disk: uploads, and the parts of a join."""
    found = list(stored_upload.upload_paths(dataset_id))
    work = clip_join.work_dir(dataset_id)
    if os.path.isdir(work):
        found += os.listdir(work) or [work]
    return found


@pytest.fixture
def processed(monkeypatch):
    """The datasets whose video run_join handed to the processing of uploads."""
    seen = []

    async def spy(dataset_id, path, run_id=None, **kw):
        seen.append(dataset_id)

    monkeypatch.setattr(video_pipeline, "process_video", spy)
    return seen


@needs_ffmpeg
@pytest.mark.parametrize("during", ["first part", "only part"])
async def test_a_dataset_deleted_while_its_clips_are_joined_leaves_nothing(
    project, make_label, set_dataset_row, queued, processed, monkeypatch, during
):
    owner, ws = project["owner"], project["ws"]
    names = ("A case", "B case") if during == "first part" else ("A case",)
    dataset_id, _ = await _joined(owner, ws, make_label, set_dataset_row, names=names)
    real_part = clip_join._part
    calls = []

    async def part_then_delete(*args):
        made = await real_part(*args)
        if not calls:
            r = await owner.delete(f"/api/datasets/{dataset_id}", {"password": PASSWORD})
            assert r.status_code == 204, r.text
        calls.append(args)
        return made

    monkeypatch.setattr(clip_join, "_part", part_then_delete)
    ((_, run_id),) = queued
    await clip_join.run_join(dataset_id, run_id)
    assert len(calls) == 1
    assert processed == []
    assert _leftovers(dataset_id) == []


@needs_ffmpeg
async def test_a_join_cut_off_starts_again_with_reset_then_reprocess(
    project, make_label, set_dataset_row, queued
):
    """The worker stopped before the join was done: no file to process
    again, so Reprocess joins the clips again."""
    owner, ws = project["owner"], project["ws"]
    dataset_id, _ = await _joined(owner, ws, make_label, set_dataset_row)
    # A part made before the worker stopped.
    os.makedirs(clip_join.work_dir(dataset_id), exist_ok=True)
    _make(os.path.join(clip_join.work_dir(dataset_id), "part00000.mp4"), 30, "160x120", 3)

    r = await owner.post(f"/api/media/{dataset_id}/reset-status")
    assert r.status_code == 200, r.text
    assert r.json()["detail"] == "Joining the clips can be restarted with Reprocess"
    ds = await _row(owner, dataset_id)
    assert (ds["video_status"], ds["video_error_retryable"]) == ("error", True)
    assert (
        ds["video_error"] == "Joining the clips was interrupted before it finished: use Reprocess."
    )

    # Its annotations, copied in when it was made, keep their frames: another
    # frame rate would move them.
    r = await owner.post(f"/api/media/{dataset_id}/reprocess", {"target_fps": 10})
    assert r.status_code == 409, r.text
    r = await owner.post(f"/api/media/{dataset_id}/reprocess", {"stream_quality": "1080p"})
    assert r.status_code == 200, r.text
    assert r.json()["detail"] == "Joining the clips again"
    ds = await _row(owner, dataset_id)
    assert (ds["video_status"], ds["stream_quality"]) == ("uploading", "1080p")
    (_, first_run), (_, second_run) = queued
    assert first_run != second_run

    # The first job, delivered late, does nothing.
    await clip_join.run_join(dataset_id, first_run)
    assert (await _row(owner, dataset_id))["video_status"] == "uploading"
    await clip_join.run_join(dataset_id, second_run)
    ds = await _row(owner, dataset_id)
    assert ds["video_status"] == "ready", ds.get("video_error")
    assert _codes(stored_upload.newest_upload(dataset_id)) == [*range(10, 20), *range(30, 35)]
    assert not os.path.exists(clip_join.work_dir(dataset_id))


@needs_ffmpeg
async def test_without_the_job_queue(project, make_label, set_dataset_row, monkeypatch):
    """A server reports it on the dataset and Reprocess starts it once the
    queue is back; development joins the clips in the API itself."""
    owner, ws = project["owner"], project["ws"]
    jobs = []

    def down(args, retry):
        raise ConnectionError("queue down")

    monkeypatch.setattr(video_tasks.join_clips_task, "apply_async", down)
    monkeypatch.setattr(settings, "inprocess_fallback", False)
    smoke = await make_label(owner, ws["id"], name="Smoke")
    _a, a_sample = await _ready_video(owner, ws["id"], "A case", set_dataset_row)
    await save(owner, a_sample["id"], [tag(a_sample["id"], smoke["id"], 10, 19)])
    url = f"/api/workspaces/{ws['id']}/event-clips/dataset"

    r = await owner.post(url, {"label_id": smoke["id"], "name": "On a server"})
    assert r.status_code == 503
    assert r.json()["detail"] == (
        "The dataset is saved, but joining its clips could not be queued: the video job "
        "queue is not answering. Use Reprocess in a few minutes."
    )
    made = next(
        d
        for d in (await owner.get(f"/api/datasets?workspace_id={ws['id']}")).json()
        if d["name"] == "On a server"
    )
    assert (made["video_status"], made["video_error_retryable"]) == ("error", True)
    assert made["video_error"] == (
        "The clips could not be queued for joining: the video job queue was not answering. "
        "Use Reprocess."
    )
    monkeypatch.setattr(
        video_tasks.join_clips_task, "apply_async", lambda args, retry: jobs.append(args)
    )
    r = await owner.post(f"/api/media/{made['id']}/reprocess")
    assert r.status_code == 200, r.text
    ((dataset_id, run_id),) = jobs
    await clip_join.run_join(dataset_id, run_id)
    assert (await _row(owner, dataset_id))["video_status"] == "ready"

    # Development: joined and processed in the API, after the reply.
    monkeypatch.setattr(video_tasks.join_clips_task, "apply_async", down)
    monkeypatch.setattr(settings, "inprocess_fallback", True)
    # (From A only: the dataset made above has the clips' tags too.)
    r = await owner.post(
        url, {"label_id": smoke["id"], "name": "In development", "sample_ids": [a_sample["id"]]}
    )
    assert r.status_code == 201, r.text
    ds = await _row(owner, r.json()["dataset_id"])
    assert ds["video_status"] == "ready", ds.get("video_error")
    assert ds["frame_count"] == 10


@needs_ffmpeg
async def test_a_failed_join_says_whether_reprocess_can_help(
    project, make_label, set_dataset_row, queued, monkeypatch
):
    owner, ws = project["owner"], project["ws"]
    dataset_id, (a, b) = await _joined(owner, ws, make_label, set_dataset_row)

    async def outcome():
        ds = await _row(owner, dataset_id)
        return ds["video_status"], ds["video_error"], ds["video_error_retryable"]

    async def again():
        r = await owner.post(f"/api/media/{dataset_id}/reprocess")
        assert r.status_code == 200, r.text
        return queued[-1][1]

    # A video still being processed: worth trying again.
    await set_dataset_row(a["id"], video_status="processing")
    await clip_join.run_join(dataset_id, queued[-1][1])
    assert await outcome() == ("error", "A case is not ready.", True)
    await set_dataset_row(a["id"], video_status="ready")

    # A full disk: worth trying again.
    full = [True]
    monkeypatch.setattr(disk_space, "below_floor", lambda path: full[0])
    await clip_join.run_join(dataset_id, await again())
    assert await outcome() == ("error", "The server does not have enough free disk space.", True)
    full[0] = False

    # A video deleted since: not worth trying again.
    r = await owner.delete(f"/api/datasets/{b['id']}", {"password": PASSWORD})
    assert r.status_code == 204, r.text
    await clip_join.run_join(dataset_id, await again())
    assert await outcome() == ("error", "B case was deleted.", False)
    assert _leftovers(dataset_id) == []


@needs_ffmpeg
async def test_tags_on_every_kind_of_sample_are_joined_as_tagged(
    project, make_label, set_dataset_row, queued
):
    """Tags saved as the editor saves them on a sample at 1 fps, a frame
    range, a sample of clips and evenly sampled frames. Samples at different
    rates are not joined together; each rate is joined on its own, and the
    first sample of a join of sampled frames has the frames that were
    sampled."""
    owner, ws = project["owner"], project["ws"]
    smoke = await make_label(owner, ws["id"], name="Smoke")

    async def video(name, body):
        ds, _ = await _ready_video(owner, ws["id"], name, set_dataset_row)
        return await new_sample(owner, ds["id"], body)

    fps1 = await video(
        "A 1 fps",
        {"name": "1", "sample_type": "reduced_fps", "sampling_mode": "fps", "sampling_fps": 1},
    )
    assert fps1["keyframes"]["frames"] == [0, 30, 60]
    await save(owner, fps1["id"], [tag(fps1["id"], smoke["id"], 30)])
    ranged = await video(
        "B range", {"name": "R", "sample_type": "frame_range", "start_frame": 20, "end_frame": 79}
    )
    await save(owner, ranged["id"], [tag(ranged["id"], smoke["id"], 25, 29)])
    clipped = await video(
        "C clips", {"name": "C", "sample_type": "clips", "clips": [[10, 19], [50, 59]]}
    )
    await save(
        owner,
        clipped["id"],
        [tag(clipped["id"], smoke["id"], 15, 19), tag(clipped["id"], smoke["id"], 50, 52)],
    )
    even = await video("D even", {"name": "E", "sampling_mode": "even", "sampling_percent": 10})
    picked = even["keyframes"]["frames"]
    await save(owner, even["id"], [tag(even["id"], smoke["id"], picked[1])])

    r = await owner.post(
        f"/api/workspaces/{ws['id']}/event-clips/dataset",
        {"label_id": smoke["id"], "name": "Every kind"},
    )
    assert r.status_code == 400, r.text
    assert r.json()["detail"] == (
        "Only samples at the same frame rate can be joined. "
        "These are at 30 fps, 1 fps, 10% evenly spaced."
    )
    assert queued == []

    async def joined(name, ids):
        r = await owner.post(
            f"/api/workspaces/{ws['id']}/event-clips/dataset",
            {"label_id": smoke["id"], "name": name, "sample_ids": ids},
        )
        assert r.status_code == 201, r.text
        dataset_id, run_id = queued[-1]
        await clip_join.run_join(dataset_id, run_id)
        ds = await _row(owner, dataset_id)
        assert ds["video_status"] == "ready", ds.get("video_error")
        (first,) = (await owner.get(f"/api/samples?dataset_id={dataset_id}")).json()
        return _codes(stored_upload.newest_upload(dataset_id)), first

    codes, first = await joined("Every frame", [ranged["id"], clipped["id"]])
    assert codes == [*range(25, 30), *range(15, 20), *range(50, 53)]
    assert (first["name"], first["sample_type"]) == ("Full video", "full_video")
    # The sampled frame 30, up to the next one sampled: one frame of the 1 fps
    # sample, the first of the joined video.
    codes, first = await joined("At 1 fps", [fps1["id"]])
    assert codes == [*range(30, 60)]
    assert (first["name"], first["sample_type"]) == ("Full video", "reduced_fps")
    assert first["keyframes"]["frames"] == [0]
    codes, first = await joined("Even", [even["id"]])
    assert codes == [*range(picked[1], picked[2])]
    assert first["name"] == "Full video"
    assert first["keyframes"]["frames"] == [0]


@needs_ffmpeg
async def test_the_joined_video_is_processed_again_from_its_own_file(
    project, make_label, set_dataset_row, queued, monkeypatch
):
    """Once made, the joined video is the dataset's upload: another quality
    rebuilds the streams from it, without joining the clips again."""
    owner, ws = project["owner"], project["ws"]
    dataset_id, _ = await _joined(owner, ws, make_label, set_dataset_row)
    await clip_join.run_join(dataset_id, queued[0][1])
    assert (await _row(owner, dataset_id))["video_status"] == "ready"
    dispatched = []

    async def capture(background_tasks, dataset_id, upload_path, reuse_rungs=False, **kw):
        dispatched.append(upload_path)

    monkeypatch.setattr(media_route, "_dispatch_processing", capture)
    r = await owner.post(f"/api/media/{dataset_id}/reprocess", {"stream_quality": "1080p"})
    assert r.status_code == 200, r.text
    assert r.json()["detail"] == "Reprocessing started"
    assert dispatched == [stored_upload.newest_upload(dataset_id)]
    assert len(queued) == 1


@needs_ffmpeg
async def test_a_join_cut_off_then_deleted_leaves_nothing(
    project, make_label, set_dataset_row, queued
):
    owner, ws = project["owner"], project["ws"]
    dataset_id, _ = await _joined(owner, ws, make_label, set_dataset_row)
    os.makedirs(clip_join.work_dir(dataset_id), exist_ok=True)
    _make(os.path.join(clip_join.work_dir(dataset_id), "part00000.mp4"), 30, "160x120", 3)
    r = await owner.delete(f"/api/datasets/{dataset_id}", {"password": PASSWORD})
    assert r.status_code == 204, r.text
    assert _leftovers(dataset_id) == []


@needs_ffmpeg
async def test_a_long_join_keeps_its_dataset_alive_for_the_page(
    project, make_label, set_dataset_row, queued, processed, monkeypatch
):
    """The page reads a waiting dataset's idle seconds and, past a limit,
    calls its job stopped. A part that takes long still touches the row."""
    owner, ws = project["owner"], project["ws"]
    dataset_id, _ = await _joined(owner, ws, make_label, set_dataset_row)
    monkeypatch.setattr(clip_join, "HEARTBEAT_SECONDS", 0.3)
    real_part = clip_join._part
    idle = []

    async def slow_part(*args):
        for _ in range(4):
            await asyncio.sleep(1)
            idle.append((await _row(owner, dataset_id))["processing_idle_seconds"])
        return await real_part(*args)

    monkeypatch.setattr(clip_join, "_part", slow_part)
    await set_dataset_row(dataset_id, updated_at=datetime.now(UTC) - timedelta(minutes=10))
    assert (await _row(owner, dataset_id))["processing_idle_seconds"] >= 600
    await clip_join.run_join(dataset_id, queued[0][1])
    assert len(idle) == 8
    assert max(idle) <= 1
    assert processed == [dataset_id]


# ── Reading the files ──


@needs_ffmpeg
async def test_the_frame_count_of_a_file_with_side_data(tmp_path):
    """ffprobe follows the count with the stream's side data, here a
    rotation; a phone's HDR video gives its viewing environment."""
    plain = str(tmp_path / "plain.mp4")
    _make(plain, 30, "160x120", 12)
    turned = str(tmp_path / "turned.mp4")
    subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-y",
            "-display_rotation",
            "90",
            "-i",
            plain,
            "-c",
            "copy",
            turned,
        ],
        check=True,
    )
    assert await clip_join._count_frames(turned) == 12


@needs_ffmpeg
async def test_every_file_the_join_reads_is_read_with_the_guard(
    project, make_label, set_dataset_row, queued, processed, monkeypatch
):
    """Local files only, in the formats an upload or a part may be: as
    every other read of an uploaded file (media_service.SOURCE_INPUT_GUARD)."""
    owner, ws = project["owner"], project["ws"]
    dataset_id, _ = await _joined(owner, ws, make_label, set_dataset_row)
    real_run = clip_join.run_command
    runs = []

    async def recorded(cmd, **kw):
        runs.append(cmd)
        return await real_run(cmd, **kw)

    monkeypatch.setattr(clip_join, "run_command", recorded)
    await clip_join.run_join(dataset_id, queued[0][1])
    assert processed == [dataset_id]

    def inputs(cmd):
        if cmd[0] == "ffprobe":
            return [len(cmd) - 1]
        return [i + 1 for i, a in enumerate(cmd) if a == "-i"]

    assert [c[0] for c in runs].count("ffmpeg") == 3  # two parts, then the join
    for cmd in runs:
        for at in inputs(cmd):
            before = cmd[:at]
            assert before[before.index("-protocol_whitelist") + 1] == "file", cmd
            formats = before[before.index("-format_whitelist") + 1]
            assert set(formats.split(",")) <= {*media_service_formats(), "concat"}, cmd


def media_service_formats():
    from src.services.media_service import SOURCE_INPUT_GUARD

    return SOURCE_INPUT_GUARD[SOURCE_INPUT_GUARD.index("-format_whitelist") + 1].split(",")


@needs_ffmpeg
async def test_a_video_that_cannot_be_read_any_more_is_named(
    project, make_label, set_dataset_row, queued, processed
):
    owner, ws = project["owner"], project["ws"]
    dataset_id, (_a, b) = await _joined(owner, ws, make_label, set_dataset_row)
    with open(stored_upload.newest_upload(b["id"]), "wb") as f:
        f.write(b"not a video any more" * 100)
    await clip_join.run_join(dataset_id, queued[0][1])
    ds = await _row(owner, dataset_id)
    assert ds["video_status"] == "error"
    assert ds["video_error"]
    assert ds["video_error_retryable"] is False
    assert processed == []
    assert _leftovers(dataset_id) == []


@needs_ffmpeg
async def test_a_part_left_out_of_the_join_stops_it(
    project, make_label, set_dataset_row, queued, processed, monkeypatch
):
    """ffmpeg ends without an error when it cannot open a part: here one not
    in MP4, which the join reads in no other format."""
    owner, ws = project["owner"], project["ws"]
    dataset_id, _ = await _joined(owner, ws, make_label, set_dataset_row)
    real_part = clip_join._part
    calls = []

    async def second_in_ts(source_path, ds, clips, rate, width, height, out, work, every=1):
        made = await real_part(source_path, ds, clips, rate, width, height, out, work, every)
        calls.append(out)
        if len(calls) == 2:
            ts = out + ".ts"
            subprocess.run(
                ["ffmpeg", "-v", "error", "-y", "-i", out, "-c", "copy", "-f", "mpegts", ts],
                check=True,
            )
            os.replace(ts, out)
        return made

    monkeypatch.setattr(clip_join, "_part", second_in_ts)
    await clip_join.run_join(dataset_id, queued[0][1])
    ds = await _row(owner, dataset_id)
    assert (ds["video_status"], ds["video_error"], ds["video_error_retryable"]) == (
        "error",
        "The clips could not be joined.",
        True,
    )
    assert processed == []
    assert _leftovers(dataset_id) == []


@needs_ffmpeg
async def test_a_file_uploaded_after_a_failed_join_is_refused(
    project, make_label, set_dataset_row, queued, monkeypatch, tmp_path
):
    """A dataset of joined clips has the clips' annotations from the start
    (annotation_copy), so another file cannot take the place of its video:
    the annotations would be on frames of another video."""
    owner, ws = project["owner"], project["ws"]
    dataset_id, (_a, b) = await _joined(owner, ws, make_label, set_dataset_row)
    r = await owner.delete(f"/api/datasets/{b['id']}", {"password": PASSWORD})
    assert r.status_code == 204, r.text
    await clip_join.run_join(dataset_id, queued[0][1])
    assert (await _row(owner, dataset_id))["video_status"] == "error"

    async def no_dispatch(*args, **kw):
        return None

    monkeypatch.setattr(media_route, "_dispatch_processing", no_dispatch)
    other = tmp_path / "other.mp4"
    _make(str(other), 30, "160x120", 20)
    r = await owner.post(
        f"/api/media/{dataset_id}/upload",
        files={"file": ("other.mp4", other.read_bytes(), "video/mp4")},
        data={},
    )
    assert r.status_code == 409, r.text
    ds = await _row(owner, dataset_id)
    assert ds["video_status"] == "error"
    assert ds["made_from"] is not None


async def test_no_room_on_the_disks_refuses_the_join(
    project, make_label, set_dataset_row, queued, monkeypatch
):
    owner, ws = project["owner"], project["ws"]
    smoke = await make_label(owner, ws["id"], name="Smoke")
    _a, a_sample = await _ready_video(owner, ws["id"], "A case", set_dataset_row)
    await save(owner, a_sample["id"], [tag(a_sample["id"], smoke["id"], 10, 19)])
    monkeypatch.setattr(disk_space, "upload_room", lambda: 0)
    r = await owner.post(
        f"/api/workspaces/{ws['id']}/event-clips/dataset",
        {"label_id": smoke["id"], "name": "Full"},
    )
    assert r.status_code == 507
    assert r.json()["detail"] == "The server does not have enough free disk space."
    assert queued == []
