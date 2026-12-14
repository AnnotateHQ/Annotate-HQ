"""Training exports: a workspace's shapes as a dataset to train a model on.

- The frames are the ones with shapes, read from the stream at the size they
  were drawn on, with the same frame counting as tracking (checked on a real
  stream encoded here).
- The labels are written as text files (boxes or outlines) and COCO, with the
  coordinates as fractions of the picture for the text files and in pixels for
  COCO, both from the same outlines cut at the picture's edges. COCO category
  ids count from 1, the classes of the text files from 0.
- The export can be limited to some samples, and take one frame in N or N
  frames at random.
- The validation set is made of whole videos, never of single frames.
- Managers only; one export under way per workspace; stop and delete.
- The tracking worker makes the export that has waited longest, and an export
  is made once even when two passes reach it.
- Deleting a workspace or an organization deletes its export files.
- An export stops when its disk has less free space than the uploads must
  leave.
"""

import asyncio
import io
import json
import os
import shutil
import subprocess
import uuid
import zipfile
from datetime import UTC, datetime
from fractions import Fraction

import numpy as np
import pytest
from PIL import Image
from sqlalchemy import delete, update

from src.config import settings
from src.models.training_export import TrainingExport
from src.services import sample_clips, stream_frames, training_service
from src.services import training_export_service as svc
from src.services.stream_frames import Segment, StreamInfo, parse_playlist
from src.workers.exporter import ExportWorker
from src.workers.tracker_common import IDLE_SECONDS
from tests.database import async_session_factory
from tests.helpers import needs_ffmpeg, polygon_annotation, saved_annotations

SQUARE = [[100, 100], [300, 100], [300, 260], [100, 260]]


# ── Pure parts ──


def test_videos_not_frames_are_split_and_the_split_does_not_change():
    ids = [f"video-{i}" for i in range(10)]
    val = svc.split_videos(ids, 0.2)
    assert len(val) == 2
    assert val == svc.split_videos(list(reversed(ids)), 0.2)
    # At least one video for validation when there are two or more, never all.
    assert len(svc.split_videos(ids[:2], 0.1)) == 1
    assert len(svc.split_videos(ids[:2], 0.3)) == 1
    assert svc.split_videos(ids[:1], 0.3) == set()
    assert svc.split_videos(ids, 0.0) == set()


def test_a_video_joined_from_clips_goes_to_the_side_of_the_videos_they_come_from():
    """A joined video holds the same pictures as the videos its clips come
    from: it is never in validation while they are in training, nor the other
    way round. So is a second video joined from one of them."""
    ids = [f"video-{i}" for i in range(10)]

    def part(d: str) -> dict:
        return {"dataset_id": d, "dataset_name": d, "at": 0, "frames": 1}

    made = {d: None for d in ids}
    made["video-8"] = {"parts": [part("video-0"), part("video-1")]}
    made["video-9"] = {"parts": [part("video-1")]}
    groups = sample_clips.joined_groups(made)
    together = {"video-0", "video-1", "video-8", "video-9"}
    assert {groups[d] for d in together} == {"video-0"}
    assert all(groups[d] == d for d in set(ids) - together)
    for share in (0.1, 0.2, 0.3, 0.5):
        val = svc.split_videos(ids, share, groups)
        assert together <= val or not together & val
        assert 0 < len(val) < len(ids)
    # The group alone is larger than the share: the rest gives the validation.
    assert svc.split_videos(["a", "b", "c"], 0.3, {"a": "a", "b": "a", "c": "c"}) == {"c"}
    # Without groups the split is the one it always was.
    assert svc.split_videos(ids, 0.2, sample_clips.joined_groups(dict.fromkeys(ids))) == (
        svc.split_videos(ids, 0.2)
    )


def test_frames_are_read_in_groups_close_together():
    frames = [*range(0, 70), 5000, 5001, 9000]
    groups = svc.frame_groups(frames)
    assert [len(g) for g in groups] == [60, 10, 2, 1]
    assert all(g[-1] - g[0] < svc.READ_SPAN for g in groups)


def test_text_label_lines_are_fractions_of_the_picture():
    rings = [[[100, 100], [300, 100], [300, 260], [100, 260]]]
    [box] = svc.text_label_lines(2, rings, 1280, 720, "boxes")
    cls, cx, cy, w, h = box.split()
    assert cls == "2"
    assert float(cx) == pytest.approx(200 / 1280)
    assert float(cy) == pytest.approx(180 / 720)
    assert float(w) == pytest.approx(200 / 1280)
    assert float(h) == pytest.approx(160 / 720)
    [outline] = svc.text_label_lines(0, rings, 1280, 720, "outlines")
    values = [float(v) for v in outline.split()[1:]]
    assert len(values) == 8
    assert values[:2] == pytest.approx([100 / 1280, 100 / 720])
    # A shape past the edge is cut there; an object with no extent inside gives nothing.
    [clipped] = svc.text_label_lines(
        0, [[[-50, -50], [100, -50], [100, 100], [-50, 100]]], 200, 200, "boxes"
    )
    assert [float(v) for v in clipped.split()[1:]] == pytest.approx([0.25, 0.25, 0.5, 0.5])
    triangle_outside = [[[300, 300], [400, 300], [400, 400]]]
    assert svc.text_label_lines(0, triangle_outside, 200, 200, "boxes") == []
    assert svc.text_label_lines(0, triangle_outside, 200, 200, "outlines") == []


def test_an_outline_is_cut_at_the_edges_not_squashed_onto_them():
    # A triangle with a corner far right of a 100 x 100 picture. Moving that
    # corner onto the edge would give a triangle reaching (100, 100); the part
    # inside is a quadrilateral with the area of what is inside.
    ring = [[0, 0], [1000, 50], [0, 100]]
    cut = svc.clip_ring(ring, 100, 100)
    assert cut is not None
    assert all(0 <= x <= 100 and 0 <= y <= 100 for x, y in cut)
    corners = [v for point in sorted(map(tuple, cut)) for v in point]
    assert corners == pytest.approx([0, 0, 0, 100, 100, 5, 100, 95])
    obj = svc.coco_object([ring], 100, 100)
    assert obj["area"] == pytest.approx(9500)
    assert obj["bbox"] == [0, 0, 100, 100]
    # Entirely outside, or with no area: nothing.
    assert svc.clip_ring([[200, 0], [300, 0], [300, 50]], 100, 100) is None
    assert svc.clip_ring([[0, 0], [50, 50], [100, 100]], 100, 100) is None


def test_the_text_labels_and_coco_give_the_same_box_and_outlines():
    ring = [[-40, 30], [700, 10], [650, 400], [20, 380]]
    obj = svc.coco_object([ring], 640, 360)
    [box] = svc.text_label_lines(0, [ring], 640, 360, "boxes")
    _, cx, cy, w, h = (float(v) for v in box.split())
    x, y, bw, bh = obj["bbox"]
    assert (cx * 640, cy * 360, w * 640, h * 360) == pytest.approx(
        (x + bw / 2, y + bh / 2, bw, bh), abs=0.01
    )
    [outline] = svc.text_label_lines(0, [ring], 640, 360, "outlines")
    fractions = [float(v) for v in outline.split()[1:]]
    pixels = [v * (640 if i % 2 == 0 else 360) for i, v in enumerate(fractions)]
    assert pixels == pytest.approx(obj["segmentation"][0], abs=0.01)


def test_the_coco_box_is_exactly_the_bounds_of_the_points_written():
    # 0.004 and 10.006 are written 0.0 and 10.01: the box is 10.01 wide, as
    # the points are, not round(10.002) = 10.0.
    ring = [[0.004, 0.004], [10.006, 0.004], [10.006, 10.006], [0.004, 10.006]]
    obj = svc.coco_object([ring], 100, 100)
    assert obj is not None
    [seg] = obj["segmentation"]
    xs, ys = seg[0::2], seg[1::2]
    assert obj["bbox"] == [
        min(xs),
        min(ys),
        round(max(xs) - min(xs), 2),
        round(max(ys) - min(ys), 2),
    ]
    assert obj["bbox"] == [0.0, 0.0, 10.01, 10.01]


def test_overlapping_pieces_of_one_object_are_counted_once_in_its_area():
    a = [[0, 0], [100, 0], [100, 100], [0, 100]]
    b = [[50, 0], [150, 0], [150, 100], [50, 100]]
    far = [[300, 0], [400, 0], [400, 100], [300, 100]]
    assert svc.coco_object([a, b], 640, 360)["area"] == 15000
    assert svc.coco_object([a, far], 640, 360)["area"] == 20000
    # Two pieces, two outlines; in the text labels, one line per piece.
    assert len(svc.coco_object([a, far], 640, 360)["segmentation"]) == 2
    assert len(svc.text_label_lines(0, [a, far], 640, 360, "outlines")) == 2


def test_frames_at_random_are_that_many_and_the_same_each_time():
    ids = [uuid.UUID(int=1), uuid.UUID(int=2)]
    given = {d: np.ones(100, dtype=bool) for d in ids}
    given[ids[1]][::2] = False  # frames 1, 3, ..., 99
    picked = svc.pick_at_random(given, 30)
    assert sum(len(f) for f in picked.values()) == 30
    for d, frames in picked.items():
        assert frames == sorted(set(frames))
        assert all(given[d][f] for f in frames)
    assert picked == svc.pick_at_random(given, 30)
    # Fewer frames than asked: all of them.
    assert svc.pick_at_random(given, 500) == {
        ids[0]: list(range(100)),
        ids[1]: list(range(1, 100, 2)),
    }


def test_coco_objects_have_a_box_outlines_and_an_area_in_pixels():
    obj = svc.coco_object([SQUARE], 1280, 720)
    assert obj["bbox"] == [100, 100, 200, 160]
    assert obj["segmentation"] == [[100, 100, 300, 100, 300, 260, 100, 260]]
    assert obj["area"] == 200 * 160
    assert obj["iscrowd"] == 0
    # Drawn partly outside the picture: the outline, its box and its area are what is inside.
    out = svc.coco_object([[[-50, -50], [100, -50], [100, 100], [-50, 100]]], 1280, 720)
    assert out["bbox"] == [0, 0, 100, 100]
    assert sorted(zip(out["segmentation"][0][::2], out["segmentation"][0][1::2], strict=True)) == [
        (0, 0),
        (0, 100),
        (100, 0),
        (100, 100),
    ]
    assert out["area"] == 100 * 100


# ── Reading chosen frames from a real stream ──


@needs_ffmpeg
async def test_chosen_frames_are_the_same_pictures_as_reading_them_in_a_row(tmp_path):
    """Frames 3, 30 and 61 read by themselves are the pictures reading frames 0
    to 69 in a row gives at those positions, across segment boundaries."""
    folder = tmp_path / "stream"
    folder.mkdir()
    subprocess.run(
        [
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=320x180:rate=25",
            "-t",
            "3",
            "-c:v",
            "libx264",
            "-g",
            "25",
            "-keyint_min",
            "25",
            "-sc_threshold",
            "0",
            "-f",
            "hls",
            "-hls_time",
            "1",
            "-hls_playlist_type",
            "vod",
            str(folder / "playlist.m3u8"),
        ],
        check=True,
    )
    rate = Fraction(25)
    segments = parse_playlist((folder / "playlist.m3u8").read_text(), rate)
    assert len(segments) >= 3
    info = StreamInfo(str(folder), rate, 320, 180, segments)
    row = await stream_frames.read_frames(info, 0, 70)
    chosen = await stream_frames.read_frames_at(info, [3, 30, 61])

    def pixels(jpeg: bytes) -> list[int]:
        return list(Image.open(io.BytesIO(jpeg)).convert("L").resize((80, 45)).getdata())

    for picture, frame in zip(chosen, [3, 30, 61], strict=True):
        assert Image.open(io.BytesIO(picture)).size == (320, 180)
        same = pixels(row[frame])
        diff = sum(abs(a - b) for a, b in zip(pixels(picture), same, strict=True)) / len(same)
        assert diff < 3, f"frame {frame} differs by {diff:.1f}"
        # And it is not the next frame's picture (testsrc2 moves every frame).
        nxt = pixels(row[frame + 1])
        assert sum(abs(a - b) for a, b in zip(pixels(picture), nxt, strict=True)) / len(nxt) > diff


def test_frames_must_be_ascending_and_inside_the_stream():
    info = StreamInfo("s", Fraction(25), 320, 180, (Segment("a.ts", 0, 50),))
    with pytest.raises(ValueError, match="ascending"):
        stream_frames.frames_at_command(info, [5, 5], (320, 180), "out/%06d.jpg")
    with pytest.raises(stream_frames.StreamUnreadable):
        stream_frames.frames_at_command(info, [10, 60], (320, 180), "out/%06d.jpg")


# ── The whole export ──


def _jpeg(width: int, height: int) -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", (width, height), (90, 90, 90)).save(buffer, "JPEG")
    return buffer.getvalue()


@pytest.fixture
def fake_stream(monkeypatch):
    info = StreamInfo("streams", Fraction(25), 1280, 720, (Segment("a.ts", 0, 1000),))
    read: list[list[int]] = []

    async def read_frames_at(_info, frames, size=None):
        read.append(list(frames))
        return [_jpeg(1280, 720) for _ in frames]

    monkeypatch.setattr(stream_frames, "open_stream", lambda *a: info)
    monkeypatch.setattr(stream_frames, "read_frames_at", read_frames_at)
    # The export is made below, by calling the worker's function.
    yield read
    shutil.rmtree(svc.export_dir(), ignore_errors=True)


async def _setup(project, make_label, set_dataset_row):
    await set_dataset_row(
        project["ds"]["id"],
        video_status="ready",
        frame_count=1000,
        fps=25.0,
        width=1280,
        height=720,
    )
    owner, sid = project["owner"], project["sample"]["id"]
    tool = await make_label(owner, project["ws"]["id"], name="Tool")
    other = await make_label(owner, project["ws"]["id"], name="Organ")
    await saved_annotations(
        owner,
        sid,
        [
            polygon_annotation(sid, tool["id"], SQUARE, 10),
            polygon_annotation(sid, tool["id"], SQUARE, 20),
            polygon_annotation(sid, other["id"], [[0, 0], [640, 0], [640, 720], [0, 720]], 20),
        ],
    )
    return tool, other


async def _export(owner, ws_id, label_ids, **over):
    r = await owner.post(
        "/api/training-exports",
        {"workspace_id": ws_id, "label_ids": label_ids, **over},
    )
    assert r.status_code == 201, r.text
    return r.json()


async def test_an_export_holds_the_frames_with_shapes_and_their_labels(
    project, make_label, set_dataset_row, fake_stream
):
    tool, other = await _setup(project, make_label, set_dataset_row)
    owner, ws_id = project["owner"], project["ws"]["id"]
    made = await _export(owner, ws_id, [tool["id"], other["id"]], text_shapes="boxes")
    assert made["status"] == "queued"
    await svc.build(uuid.UUID(made["id"]))

    [row] = (await owner.get(f"/api/training-exports?workspace_id={ws_id}")).json()
    assert row["status"] == "ready", row
    assert (row["frames_total"], row["frames_done"], row["objects"], row["videos"]) == (2, 2, 3, 1)
    # Frames 10 and 20, read together.
    assert fake_stream == [[10, 20]]

    r = await owner.get(f"/api/training-exports/{made['id']}/download")
    assert r.status_code == 200
    assert "training-data-" in r.headers["content-disposition"]
    zf = zipfile.ZipFile(io.BytesIO(r.content))
    names = zf.namelist()
    root = names[0].split("/")[0]
    # One video: everything is for training, and data.yaml validates on it too.
    pictures = sorted(n for n in names if n.endswith(".jpg"))
    assert [n.rsplit("_", 1)[1] for n in pictures] == ["000010.jpg", "000020.jpg"]
    assert all("/images/train/" in n for n in pictures)
    yaml = zf.read(f"{root}/data.yaml").decode()
    assert "val: images/train" in yaml
    assert '0: "Tool"' in yaml
    assert '1: "Organ"' in yaml
    label20 = zf.read(pictures[1].replace("images", "labels").replace(".jpg", ".txt")).decode()
    lines = sorted(label20.split("\n")[:-1])
    assert lines[0].startswith("0 ")
    assert lines[1].startswith("1 ")
    assert [float(v) for v in lines[1].split()[1:]] == pytest.approx([0.25, 0.5, 0.5, 1.0])
    coco = json.loads(zf.read(f"{root}/annotations/instances_train.json"))
    assert list(coco) == ["info", "licenses", "images", "annotations", "categories"]
    # COCO category ids count from 1, the text labels' classes from 0.
    assert [(c["id"], c["name"]) for c in coco["categories"]] == [(1, "Tool"), (2, "Organ")]
    assert len(coco["images"]) == 2
    assert coco["images"][0]["width"] == 1280
    assert len(coco["annotations"]) == 3
    assert sorted(a["category_id"] for a in coco["annotations"]) == [1, 1, 2]
    readme = zf.read(f"{root}/README.txt").decode()
    assert "1  0  Tool\n2  1  Organ" in readme
    assert "data.yaml gives the training pictures as the validation set too." in " ".join(
        readme.split()
    )
    assert "yolo" not in readme.lower()
    assert "ultralytics" not in readme.lower()
    assert "\N{EM DASH}" not in readme

    # Deleting removes the file.
    assert (await owner.delete(f"/api/training-exports/{made['id']}")).status_code == 204
    assert not os.path.exists(svc.export_path(uuid.UUID(made["id"])))


async def test_outlines_in_the_text_labels(project, make_label, set_dataset_row, fake_stream):
    tool, _ = await _setup(project, make_label, set_dataset_row)
    owner, ws_id = project["owner"], project["ws"]["id"]
    made = await _export(owner, ws_id, [tool["id"]], text_shapes="outlines")
    assert made["text_shapes"] == "outlines"
    await svc.build(uuid.UUID(made["id"]))
    r = await owner.get(f"/api/training-exports/{made['id']}/download")
    zf = zipfile.ZipFile(io.BytesIO(r.content))
    label = next(n for n in zf.namelist() if n.endswith("000010.txt"))
    [line] = zf.read(label).decode().split("\n")[:-1]
    assert len(line.split()) == 1 + 8
    readme = zf.read(next(n for n in zf.namelist() if n.endswith("README.txt"))).decode()
    words = " ".join(readme.split())
    assert "An object drawn in several pieces has one line per piece." in words


async def test_nothing_to_export_says_so(project, make_label, set_dataset_row, fake_stream):
    await set_dataset_row(project["ds"]["id"], video_status="ready", frame_count=1000, fps=25.0)
    owner, ws_id = project["owner"], project["ws"]["id"]
    empty = await make_label(owner, ws_id, name="Unused")
    made = await _export(owner, ws_id, [empty["id"]])
    await svc.build(uuid.UUID(made["id"]))
    [row] = (await owner.get(f"/api/training-exports?workspace_id={ws_id}")).json()
    assert row["status"] == "failed"
    assert row["error"] == "There are no shapes of these labels to export in these videos."


async def test_one_export_at_a_time_and_it_can_be_stopped(
    project, make_label, set_dataset_row, fake_stream
):
    tool, _ = await _setup(project, make_label, set_dataset_row)
    owner, ws_id = project["owner"], project["ws"]["id"]
    made = await _export(owner, ws_id, [tool["id"]])
    r = await owner.post(
        "/api/training-exports", {"workspace_id": ws_id, "label_ids": [tool["id"]]}
    )
    assert r.status_code == 400
    assert "being made" in r.json()["detail"]
    # Deleting waits for a stop; a queued export stops at once.
    assert (await owner.delete(f"/api/training-exports/{made['id']}")).status_code == 409
    stopped = (await owner.post(f"/api/training-exports/{made['id']}/stop")).json()
    assert stopped["status"] == "stopped"
    # The worker then does nothing with it.
    await svc.build(uuid.UUID(made["id"]))
    async with async_session_factory() as db:
        row = await db.get(TrainingExport, uuid.UUID(made["id"]))
        assert row.status == "stopped"
    await _export(owner, ws_id, [tool["id"]])


async def test_the_worker_makes_the_export_that_waited_longest(
    project, make_label, set_dataset_row, fake_stream
):
    tool, _ = await _setup(project, make_label, set_dataset_row)
    owner, ws_id = project["owner"], project["ws"]["id"]
    made = await _export(owner, ws_id, [tool["id"]])
    worker = ExportWorker(stopping=asyncio.Event())
    assert await worker.one_pass() == 0.0
    [row] = (await owner.get(f"/api/training-exports?workspace_id={ws_id}")).json()
    assert row["id"] == made["id"]
    assert row["status"] == "ready", row
    # Nothing left to make: the worker waits before looking again.
    assert await worker.one_pass() == IDLE_SECONDS


async def test_an_export_is_made_once(project, make_label, set_dataset_row, fake_stream):
    tool, _ = await _setup(project, make_label, set_dataset_row)
    owner, ws_id = project["owner"], project["ws"]["id"]
    made = await _export(owner, ws_id, [tool["id"]])
    await asyncio.gather(svc.build(uuid.UUID(made["id"])), svc.build(uuid.UUID(made["id"])))
    assert fake_stream == [[10, 20]]
    [row] = (await owner.get(f"/api/training-exports?workspace_id={ws_id}")).json()
    assert row["status"] == "ready", row


async def test_deleting_the_workspace_deletes_the_export_files(
    project, make_label, set_dataset_row, fake_stream, password
):
    tool, _ = await _setup(project, make_label, set_dataset_row)
    owner, ws_id = project["owner"], project["ws"]["id"]
    made = await _export(owner, ws_id, [tool["id"]])
    await svc.build(uuid.UUID(made["id"]))
    path = svc.export_path(uuid.UUID(made["id"]))
    assert os.path.exists(path)
    r = await owner.delete(f"/api/workspaces/{ws_id}", json={"password": password})
    assert r.status_code == 204, r.text
    assert not os.path.exists(path)


async def test_deleting_the_organization_deletes_the_export_files(
    project, make_label, set_dataset_row, fake_stream, password
):
    tool, _ = await _setup(project, make_label, set_dataset_row)
    owner, ws_id = project["owner"], project["ws"]["id"]
    made = await _export(owner, ws_id, [tool["id"]])
    await svc.build(uuid.UUID(made["id"]))
    path = svc.export_path(uuid.UUID(made["id"]))
    assert os.path.exists(path)
    slug = project["org"]["slug"]
    r = await owner.delete(f"/api/organizations/{slug}", json={"password": password})
    assert r.status_code == 204, r.text
    assert not os.path.exists(path)


async def test_an_export_deleted_as_its_file_is_finished_leaves_no_file(
    project, make_label, set_dataset_row, fake_stream, monkeypatch
):
    tool, _ = await _setup(project, make_label, set_dataset_row)
    owner, ws_id = project["owner"], project["ws"]["id"]
    made = await _export(owner, ws_id, [tool["id"]])
    export_id = uuid.UUID(made["id"])
    write = svc._write

    async def write_then_delete(export, plan):
        # The workspace is deleted after the export's last progress write.
        size = await write(export, plan)
        async with async_session_factory() as db:
            await db.execute(delete(TrainingExport).where(TrainingExport.id == export_id))
            await db.commit()
        return size

    monkeypatch.setattr(svc, "_write", write_then_delete)
    await svc.build(export_id)
    assert not os.path.exists(svc.export_path(export_id))


async def test_an_export_stops_when_the_disk_has_less_free_space_than_uploads_leave(
    project, make_label, set_dataset_row, fake_stream, monkeypatch
):
    tool, _ = await _setup(project, make_label, set_dataset_row)
    owner, ws_id = project["owner"], project["ws"]["id"]
    made = await _export(owner, ws_id, [tool["id"]])
    # More than any disk has free.
    monkeypatch.setattr(settings, "min_free_disk_gb", 10_000)
    await svc.build(uuid.UUID(made["id"]))
    [row] = (await owner.get(f"/api/training-exports?workspace_id={ws_id}")).json()
    assert (row["status"], row["error"]) == (
        "failed",
        "The server does not have enough free disk space for this export.",
    )
    assert fake_stream == []
    path = svc.export_path(uuid.UUID(made["id"]))
    assert not os.path.exists(path)
    assert not os.path.exists(path + ".partial")


async def test_managers_only_and_only_this_workspaces_labels(
    project, make_label, make_user, add_member, set_dataset_row, fake_stream
):
    tool, _ = await _setup(project, make_label, set_dataset_row)
    owner, ws_id = project["owner"], project["ws"]["id"]
    annotator = await make_user("Ann")
    await add_member(owner, project["org"]["slug"], annotator, "annotator")
    r = await annotator.post(
        "/api/training-exports", {"workspace_id": ws_id, "label_ids": [tool["id"]]}
    )
    assert r.status_code == 403
    assert (await annotator.get(f"/api/training-exports?workspace_id={ws_id}")).status_code == 403
    r = await owner.post(
        "/api/training-exports",
        {"workspace_id": ws_id, "label_ids": [tool["id"]], "val_share": 0.5},
    )
    assert r.status_code == 400
    r = await owner.post(
        "/api/training-exports",
        {"workspace_id": ws_id, "label_ids": ["00000000-0000-0000-0000-000000000001"]},
    )
    assert r.status_code == 400
    assert "not labels of this workspace" in r.json()["detail"]


async def test_an_export_marked_failed_while_planned_stays_failed(
    project, make_label, set_dataset_row, fake_stream, monkeypatch
):
    """Planning a large workspace can take longer than an export may go
    without writing its progress: the export is then marked failed
    (mark_stale), and the worker, once planned, leaves it so."""
    tool, _ = await _setup(project, make_label, set_dataset_row)
    owner, ws_id = project["owner"], project["ws"]["id"]
    made = await _export(owner, ws_id, [tool["id"]])
    plan_export = svc.plan_export

    async def slow(db, export, user):
        plan = await plan_export(db, export, user)
        async with async_session_factory() as other:
            await other.execute(
                update(TrainingExport)
                .where(TrainingExport.id == export.id)
                .values(updated_at=datetime.now(UTC) - svc.STALE_AFTER * 2)
            )
            await svc.mark_stale(other, export.workspace_id)
            await other.commit()
        return plan

    monkeypatch.setattr(svc, "plan_export", slow)
    await svc.build(uuid.UUID(made["id"]))
    [row] = (await owner.get(f"/api/training-exports?workspace_id={ws_id}")).json()
    assert (row["status"], row["error"]) == (
        "failed",
        "The export stopped before it ended. Make it again.",
    )
    assert fake_stream == []
    assert not os.path.exists(svc.export_path(uuid.UUID(made["id"])))


async def test_an_export_stopped_while_planned_is_stopped(
    project, make_label, set_dataset_row, fake_stream, monkeypatch
):
    """Stopped while it was planned: stopped, even when nothing is found."""
    await _setup(project, make_label, set_dataset_row)
    owner, ws_id = project["owner"], project["ws"]["id"]
    unused = await make_label(owner, ws_id, name="Unused")
    made = await _export(owner, ws_id, [unused["id"]])
    plan_export = svc.plan_export

    async def stopped(db, export, user):
        plan = await plan_export(db, export, user)
        r = await owner.post(f"/api/training-exports/{export.id}/stop")
        assert r.status_code == 200, r.text
        return plan

    monkeypatch.setattr(svc, "plan_export", stopped)
    await svc.build(uuid.UUID(made["id"]))
    [row] = (await owner.get(f"/api/training-exports?workspace_id={ws_id}")).json()
    assert row["status"] == "stopped"


async def test_a_signed_link_downloads_the_file_without_the_header(
    project, make_label, set_dataset_row, fake_stream, client
):
    tool, _ = await _setup(project, make_label, set_dataset_row)
    owner, ws_id = project["owner"], project["ws"]["id"]
    made = await _export(owner, ws_id, [tool["id"]])
    await svc.build(uuid.UUID(made["id"]))
    url = (await owner.post(f"/api/training-exports/{made['id']}/link")).json()["url"]
    # A plain request, as the browser makes for a link: no sign-in header.
    r = await client.get(url)
    assert r.status_code == 200, r.text
    assert zipfile.ZipFile(io.BytesIO(r.content)).namelist()
    # A changed signature, or another export's id, is refused.
    assert (await client.get(url[:-4] + "0000")).status_code == 403
    other = url.replace(made["id"], "00000000-0000-0000-0000-000000000002")
    assert (await client.get(other)).status_code == 403


def test_a_link_expires():
    eid, uid = uuid.uuid4(), uuid.uuid4()
    expires, sig = svc.sign_link(eid, uid, 1000.0)
    assert svc.link_valid(eid, uid, expires, sig, 1000.0 + svc.LINK_SECONDS - 1)
    assert not svc.link_valid(eid, uid, expires, sig, 1000.0 + svc.LINK_SECONDS + 1)
    assert not svc.link_valid(eid, uuid.uuid4(), expires, sig, 1001.0)


async def _readme_of(client, made: dict) -> str:
    """The README's words, each line within its width."""
    r = await client.get(f"/api/training-exports/{made['id']}/download")
    zf = zipfile.ZipFile(io.BytesIO(r.content))
    text = zf.read(next(n for n in zf.namelist() if n.endswith("README.txt"))).decode()
    assert all(len(line) <= svc.README_WIDTH for line in text.splitlines()), text
    return " ".join(text.split())


async def test_one_frame_in_n(project, make_label, set_dataset_row, fake_stream):
    await set_dataset_row(
        project["ds"]["id"],
        video_status="ready",
        frame_count=1000,
        fps=25.0,
        width=1280,
        height=720,
    )
    owner, sid, ws_id = project["owner"], project["sample"]["id"], project["ws"]["id"]
    tool = await make_label(owner, ws_id, name="Tool")
    await saved_annotations(
        owner, sid, [polygon_annotation(sid, tool["id"], SQUARE, f) for f in range(0, 50, 2)]
    )
    made = await _export(owner, ws_id, [tool["id"]], frame_step=5)
    await svc.build(uuid.UUID(made["id"]))
    # 25 frames with shapes (0, 2, ..., 48): one in five of them, from the first.
    assert fake_stream == [[0, 10, 20, 30, 40]]
    assert "Frames: one in 5 of each video's frames with shapes." in await _readme_of(owner, made)
    assert (await owner.delete(f"/api/training-exports/{made['id']}")).status_code == 204
    # Any N, not only a few set ones.
    made = await _export(owner, ws_id, [tool["id"]], frame_step=7)
    await svc.build(uuid.UUID(made["id"]))
    assert fake_stream[-1] == [0, 14, 28, 42]


async def test_frames_at_random(project, make_label, set_dataset_row, fake_stream):
    await set_dataset_row(
        project["ds"]["id"],
        video_status="ready",
        frame_count=1000,
        fps=25.0,
        width=1280,
        height=720,
    )
    owner, sid, ws_id = project["owner"], project["sample"]["id"], project["ws"]["id"]
    tool = await make_label(owner, ws_id, name="Tool")
    await saved_annotations(
        owner, sid, [polygon_annotation(sid, tool["id"], SQUARE, f) for f in range(40)]
    )
    made = await _export(owner, ws_id, [tool["id"]], random_frames=12)
    assert made["random_frames"] == 12
    await svc.build(uuid.UUID(made["id"]))
    [row] = (await owner.get(f"/api/training-exports?workspace_id={ws_id}")).json()
    assert row["frames_total"] == 12
    first = sorted(f for group in fake_stream for f in group)
    assert len(first) == 12
    assert set(first) <= set(range(40))
    assert "Frames: 12 at random among those with shapes." in await _readme_of(owner, made)
    # Asked again: the same frames.
    assert (await owner.delete(f"/api/training-exports/{made['id']}")).status_code == 204
    fake_stream.clear()
    made = await _export(owner, ws_id, [tool["id"]], random_frames=12)
    await svc.build(uuid.UUID(made["id"]))
    assert sorted(f for group in fake_stream for f in group) == first
    # More than there are: all of them, and the README says so.
    assert (await owner.delete(f"/api/training-exports/{made['id']}")).status_code == 204
    made = await _export(owner, ws_id, [tool["id"]], random_frames=500)
    await svc.build(uuid.UUID(made["id"]))
    [row] = (await owner.get(f"/api/training-exports?workspace_id={ws_id}")).json()
    assert row["frames_total"] == 40
    assert (
        "Frames: every frame with shapes, as there were fewer than the 500 asked for."
        in await _readme_of(owner, made)
    )


async def test_choosing_the_frames_is_checked(project, make_label, set_dataset_row):
    owner, ws_id = project["owner"], project["ws"]["id"]
    tool = await make_label(owner, ws_id, name="Tool")
    body = {"workspace_id": ws_id, "label_ids": [tool["id"]]}
    r = await owner.post("/api/training-exports", {**body, "frame_step": 5, "random_frames": 10})
    assert r.status_code == 400
    assert r.json()["detail"] == "Choose one frame in N or frames at random, not both."
    for bad in ({"frame_step": 0}, {"random_frames": 0}, {"random_frames": svc.MAX_FRAMES + 1}):
        assert (await owner.post("/api/training-exports", {**body, **bad})).status_code == 422


async def test_an_export_of_some_samples_only(
    project, make_label, set_dataset_row, fake_stream, monkeypatch
):
    tool, _ = await _setup(project, make_label, set_dataset_row)
    asked: list = []
    examples = training_service.examples

    async def watched(*args, **kwargs):
        asked.append(kwargs.get("sample_ids"))
        return await examples(*args, **kwargs)

    monkeypatch.setattr(training_service, "examples", watched)
    owner, ws_id = project["owner"], project["ws"]["id"]
    r = await owner.post(f"/api/samples?dataset_id={project['ds']['id']}", {"name": "Later"})
    assert r.status_code == 201, r.text
    later = r.json()["id"]
    await saved_annotations(owner, later, [polygon_annotation(later, tool["id"], SQUARE, 500)])
    made = await _export(owner, ws_id, [tool["id"]], sample_ids=[later])
    assert made["sample_ids"] == [later]
    await svc.build(uuid.UUID(made["id"]))
    # Only the chosen sample's frame, not frames 10 and 20 of the first sample.
    assert fake_stream == [[500]]
    # Only the chosen samples are read and combined: the time the combining
    # may take is not spent on the others.
    assert asked == [[uuid.UUID(later)]]
    # Samples must be of this workspace, and at least one.
    body = {"workspace_id": ws_id, "label_ids": [tool["id"]]}
    r = await owner.post("/api/training-exports", {**body, "sample_ids": [str(uuid.uuid4())]})
    assert r.json()["detail"] == "Some of the samples are not in this workspace."
    r = await owner.post("/api/training-exports", {**body, "sample_ids": []})
    assert r.json()["detail"] == "Choose at least one sample."


async def test_a_frame_in_two_samples_is_written_once(
    project, make_label, set_dataset_row, fake_stream
):
    tool, _ = await _setup(project, make_label, set_dataset_row)
    owner, ws_id = project["owner"], project["ws"]["id"]
    r = await owner.post(f"/api/samples?dataset_id={project['ds']['id']}", {"name": "Zeta"})
    assert r.status_code == 201, r.text
    other = r.json()["id"]
    await saved_annotations(owner, other, [polygon_annotation(other, tool["id"], SQUARE, 10)])
    made = await _export(owner, ws_id, [tool["id"]])
    await svc.build(uuid.UUID(made["id"]))
    [row] = (await owner.get(f"/api/training-exports?workspace_id={ws_id}")).json()
    assert row["frames_total"] == 2
    assert row["notes"] == [
        {
            "sample": "Zeta",
            "note": "1 of its frames is also in another sample of the same video; "
            "the other sample's shapes were used there.",
        }
    ]


async def test_a_scan_export_speaks_of_scans_and_slices(
    ct_project, make_label, set_dataset_row, fake_stream
):
    await set_dataset_row(
        ct_project["ds"]["id"],
        video_status="ready",
        frame_count=100,
        fps=1.0,
        width=512,
        height=512,
    )
    owner, sid, ws_id = ct_project["owner"], ct_project["sample"]["id"], ct_project["ws"]["id"]
    liver = await make_label(owner, ws_id, name="Liver")
    empty = await make_label(owner, ws_id, name="Unused")
    await saved_annotations(
        owner, sid, [polygon_annotation(sid, liver["id"], SQUARE, f) for f in (10, 11)]
    )
    made = await _export(owner, ws_id, [liver["id"]], text_shapes="outlines")
    await svc.build(uuid.UUID(made["id"]))
    r = await owner.get(f"/api/training-exports/{made['id']}/download")
    zf = zipfile.ZipFile(io.BytesIO(r.content))
    readme = zf.read(next(n for n in zf.namelist() if n.endswith("README.txt"))).decode()
    assert "2 pictures from 1 scan (2 for training, 0 for validation), with 2 objects." in readme
    assert "the slices, as JPEG pictures" in readme
    assert "the editor's slice is that number + 1." in " ".join(readme.split())
    assert "Slices: every slice with shapes." in readme
    assert "video" not in readme
    assert "frame" not in readme
    coco_file = next(n for n in zf.namelist() if n.endswith("instances_train.json"))
    coco = json.loads(zf.read(coco_file))
    assert [image["slice"] for image in coco["images"]] == [10, 11]
    assert "frame" not in zf.read(coco_file).decode()
    assert (await owner.delete(f"/api/training-exports/{made['id']}")).status_code == 204

    nothing = await _export(owner, ws_id, [empty["id"]])
    await svc.build(uuid.UUID(nothing["id"]))
    [row] = (await owner.get(f"/api/training-exports?workspace_id={ws_id}")).json()
    assert row["error"] == "There are no shapes of these labels to export in these scans."
    r = await owner.post(
        "/api/training-exports",
        {"workspace_id": ws_id, "label_ids": [liver["id"]], "dataset_ids": []},
    )
    assert r.json()["detail"] == "Choose at least one scan."
