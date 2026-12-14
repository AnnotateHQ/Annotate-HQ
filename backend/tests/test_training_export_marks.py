"""Events and text in a training export (services/training_marks,
services/training_export_service):

- a sample with events gives every one of its own frames, at its own rate, as
  pictures in frames/ (slices/ on a CT scan), with a table of 0/1 per event
  label and a list of the events in ActivityNet's layout;
- a text gives the sample's frames it is written on, and a line of JSON;
- shapes stay in images/, on the frames with shapes only;
- the layer is chosen per sample as for shapes.
"""

import io
import json
import shutil
import uuid
import zipfile
from fractions import Fraction

import pytest
from PIL import Image

from src.models.sample import Sample, SampleType
from src.models.user import User
from src.services import stream_frames, training_marks
from src.services import training_export_service as svc
from src.services.stream_frames import Segment, StreamInfo
from tests.database import async_session_factory
from tests.helpers import polygon_annotation, saved_annotations, to_review, two_annotators

SQUARE = [[100, 100], [300, 100], [300, 260], [100, 260]]


@pytest.fixture
def fake_stream(monkeypatch):
    """The stream read as test_training_export's fixture reads it: grey
    pictures, and the frames asked for, call by call."""
    info = StreamInfo("streams", Fraction(25), 1280, 720, (Segment("a.ts", 0, 1000),))
    read: list[list[int]] = []
    buffer = io.BytesIO()
    Image.new("RGB", (1280, 720), (90, 90, 90)).save(buffer, "JPEG")
    picture = buffer.getvalue()

    async def read_frames_at(_info, frames, size=None):
        read.append(list(frames))
        return [picture for _ in frames]

    monkeypatch.setattr(stream_frames, "open_stream", lambda *a: info)
    monkeypatch.setattr(stream_frames, "read_frames_at", read_frames_at)
    yield read
    shutil.rmtree(svc.export_dir(), ignore_errors=True)


async def _label(owner, ws_id, name, kind):
    r = await owner.post(
        "/api/labels",
        {"workspace_id": ws_id, "name": name, "color": "#00aa00", "label_type": kind},
    )
    assert r.status_code == 201, r.text
    return r.json()


def _mark(sid, label, first, last=None, kind="tag", words=None):
    geometry: dict = {"points": []}
    if last is not None and last != first:
        geometry |= {"frame_start": first, "frame_end": last}
    if words:
        geometry["text"] = words
    return {
        "sample_id": sid,
        "label_id": label["id"],
        "frame_number": first,
        "annotation_type": kind,
        "geometry": geometry,
    }


async def _video(project, set_dataset_row, frames=1000, fps=25.0):
    await set_dataset_row(
        project["ds"]["id"],
        video_status="ready",
        frame_count=frames,
        fps=fps,
        width=1280,
        height=720,
    )


async def _one_fps_sample(owner, ds_id, end=99, name="1 fps"):
    r = await owner.post(
        f"/api/samples?dataset_id={ds_id}",
        {
            "name": name,
            "sample_type": "reduced_fps",
            "sampling_mode": "fps",
            "sampling_fps": 1,
            "start_frame": 0,
            "end_frame": end,
        },
    )
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def _zip(owner, made):
    r = await owner.get(f"/api/training-exports/{made['id']}/download")
    assert r.status_code == 200, r.text
    zf = zipfile.ZipFile(io.BytesIO(r.content))
    root = zf.namelist()[0].split("/")[0]
    return zf, root


async def _export(owner, ws_id, label_ids, **over):
    r = await owner.post(
        "/api/training-exports", {"workspace_id": ws_id, "label_ids": label_ids, **over}
    )
    assert r.status_code == 201, r.text
    made = r.json()
    await svc.build(uuid.UUID(made["id"]))
    return made


async def test_events_and_text_have_their_own_pictures_and_files(
    project, set_dataset_row, fake_stream
):
    await _video(project, set_dataset_row)
    owner, ws_id = project["owner"], project["ws"]["id"]
    sid = await _one_fps_sample(owner, project["ds"]["id"])  # frames 0, 25, 50, 75
    tool = await _label(owner, ws_id, "Tool", "shape")
    cut = await _label(owner, ws_id, "Incision", "event")
    burn = await _label(owner, ws_id, "Coagulation", "event")
    note = await _label(owner, ws_id, "Note", "text")
    await saved_annotations(
        owner,
        sid,
        [
            polygon_annotation(
                sid, tool["id"], SQUARE, 25, geometry={"points": SQUARE, "text": "left hand"}
            ),
            _mark(sid, cut, 25, 75),
            _mark(sid, burn, 50),
            _mark(sid, note, 50, kind="text", words="Moderate bleeding"),
            _mark(sid, note, 75, kind="text"),
        ],
    )
    made = await _export(
        owner, ws_id, [tool["id"], cut["id"], burn["id"], note["id"]], sample_ids=[sid]
    )
    [row] = (await owner.get(f"/api/training-exports?workspace_id={ws_id}")).json()
    assert row["status"] == "ready", row
    # Every frame of the sample, at its own rate, read once.
    assert fake_stream == [[0, 25, 50, 75]]
    assert row["frames_total"] == 4
    zf, root = await _zip(owner, made)
    names = zf.namelist()
    images = sorted(n for n in names if "/images/" in n)
    held = sorted(n for n in names if "/frames/" in n)
    # Shapes only where there are shapes: a picture with none would teach a
    # detector that nothing is there.
    assert [n.rsplit("_", 1)[1] for n in images] == ["000025.jpg"]
    assert [n.rsplit("/", 1)[1] for n in held] == [
        "000000.jpg",
        "000025.jpg",
        "000050.jpg",
        "000075.jpg",
    ]
    stem = held[0].split("/")[3]
    assert all(n.startswith(f"{root}/frames/train/{stem}/") for n in held)

    table = zf.read(f"{root}/labels/events_train.csv").decode().splitlines()
    assert table[0] == "image,video,sample,frame,seconds,Incision,Coagulation"
    assert [line.split(",")[3:] for line in table[1:]] == [
        ["0", "0.0", "0", "0"],
        ["25", "1.0", "1", "0"],
        ["50", "2.0", "1", "1"],
        ["75", "3.0", "1", "0"],
    ]
    assert table[1].split(",")[0] == f"frames/train/{stem}/000000.jpg"
    assert table[1].split(",")[2] == "1 fps"

    events = json.loads(zf.read(f"{root}/annotations/events_train.json"))
    assert events["labels"] == ["Incision", "Coagulation"]
    [entry] = events["database"].values()
    assert entry["sample"] == "1 fps"
    assert entry["subset"] == "training"
    assert entry["layer"] == "mine"
    assert entry["folder"] == f"frames/train/{stem}"
    assert entry["frames"] == [0, 25, 50, 75]
    assert (entry["fps"], entry["duration"]) == (25.0, 40.0)
    assert entry["annotations"] == [
        {"label": "Incision", "frames": [25, 75], "segment": [1.0, 3.04]},
        {"label": "Coagulation", "frames": [50, 50], "segment": [2.0, 2.04]},
    ]

    texts = [json.loads(x) for x in zf.read(f"{root}/annotations/text_train.jsonl").splitlines()]
    assert [(t["label"], t["text"], t["frames"], t["images"]) for t in texts] == [
        ("Note", "Moderate bleeding", [50, 50], [f"frames/train/{stem}/000050.jpg"]),
        ("Note", None, [75, 75], [f"frames/train/{stem}/000075.jpg"]),
    ]
    assert texts[0]["seconds"] == [2.0, 2.04]

    coco = json.loads(zf.read(f"{root}/annotations/instances_train.json"))
    assert [a.get("text") for a in coco["annotations"]] == ["left hand"]
    readme = zf.read(f"{root}/README.txt").decode()
    assert all(len(line) <= svc.README_WIDTH for line in readme.splitlines()), readme
    words = " ".join(readme.split())
    assert "1 picture with shapes (1 for training, 0 for validation), with 1 object;" in words
    # A folder's description is cut only where the width ends.
    assert "annotated on (1280 x 720)" in readme
    assert "and one line per object" in readme
    assert "4 pictures in frames/" in words
    assert "with 2 events and 2 texts" in words
    assert "Incision, Coagulation" in readme
    assert "Labels of the texts: Note" in readme
    assert 'object (such as "left hand") are in its COCO entry, in "text".' in readme
    assert "yolo" not in readme.lower()
    assert "\N{EM DASH}" not in readme


async def test_samples_of_one_video_share_its_pictures(project, set_dataset_row, fake_stream):
    """Several samples of a video give the same frames: each picture is
    written once, each text lists it, and a row of the events table takes the
    events of the first sample with events there."""
    await _video(project, set_dataset_row)
    owner, ws_id, ds_id = project["owner"], project["ws"]["id"], project["ds"]["id"]
    texts_only = await _one_fps_sample(owner, ds_id)  # frames 0, 25, 50, 75
    phases = await _one_fps_sample(owner, ds_id, name="Phases")
    second = await _one_fps_sample(owner, ds_id, name="Second pass")
    cut = await _label(owner, ws_id, "Incision", "event")
    burn = await _label(owner, ws_id, "Coagulation", "event")
    note = await _label(owner, ws_id, "Note", "text")
    await saved_annotations(
        owner, texts_only, [_mark(texts_only, note, 50, kind="text", words="Smoke")]
    )
    await saved_annotations(owner, phases, [_mark(phases, cut, 25, 75)])
    await saved_annotations(owner, second, [_mark(second, burn, 50, 75)])
    made = await _export(owner, ws_id, [cut["id"], burn["id"], note["id"]])
    [row] = (await owner.get(f"/api/training-exports?workspace_id={ws_id}")).json()
    assert row["status"] == "ready", row
    assert fake_stream == [[0, 25, 50, 75]]
    assert row["notes"] == [
        {
            "sample": "Second pass",
            "note": "4 of its frames are also in another sample of the same video; the other "
            "sample's events were used in the events table.",
        }
    ]
    zf, root = await _zip(owner, made)
    assert len([n for n in zf.namelist() if "/frames/" in n]) == 4
    table = zf.read(f"{root}/labels/events_train.csv").decode().splitlines()
    assert [line.split(",")[2:4] + line.split(",")[5:] for line in table[1:]] == [
        ["Phases", "0", "0", "0"],
        ["Phases", "25", "1", "0"],
        ["Phases", "50", "1", "0"],
        ["Phases", "75", "1", "0"],
    ]
    # The events list keeps every sample's events.
    events = json.loads(zf.read(f"{root}/annotations/events_train.json"))
    assert [(e["sample"], e["annotations"]) for e in events["database"].values()] == [
        ("Phases", [{"label": "Incision", "frames": [25, 75], "segment": [1.0, 3.04]}]),
        ("Second pass", [{"label": "Coagulation", "frames": [50, 75], "segment": [2.0, 3.04]}]),
    ]
    [text] = [json.loads(x) for x in zf.read(f"{root}/annotations/text_train.jsonl").splitlines()]
    assert (text["sample"], text["text"]) == ("1 fps", "Smoke")
    assert [p.rsplit("/", 1)[1] for p in text["images"]] == ["000050.jpg"]


async def test_events_alone_need_no_shape_files(project, set_dataset_row, fake_stream):
    await _video(project, set_dataset_row)
    owner, ws_id = project["owner"], project["ws"]["id"]
    sid = await _one_fps_sample(owner, project["ds"]["id"], end=49)  # frames 0, 25
    cut = await _label(owner, ws_id, "Incision", "event")
    await saved_annotations(owner, sid, [_mark(sid, cut, 25)])
    made = await _export(owner, ws_id, [cut["id"]], sample_ids=[sid])
    zf, root = await _zip(owner, made)
    names = zf.namelist()
    assert not [n for n in names if "/images/" in n or n.endswith("data.yaml")]
    assert not [n for n in names if "instances_" in n]
    assert len([n for n in names if "/frames/" in n]) == 2
    readme = zf.read(f"{root}/README.txt").decode()
    assert "No video was kept out for validation." in readme
    assert "data.yaml" not in readme


async def test_shape_labels_with_no_shapes_add_no_shape_files(
    project, set_dataset_row, fake_stream
):
    await _video(project, set_dataset_row)
    owner, ws_id = project["owner"], project["ws"]["id"]
    sid = await _one_fps_sample(owner, project["ds"]["id"], end=49)  # frames 0, 25
    tool = await _label(owner, ws_id, "Tool", "shape")
    cut = await _label(owner, ws_id, "Incision", "event")
    await saved_annotations(owner, sid, [_mark(sid, cut, 25)])
    made = await _export(owner, ws_id, [tool["id"], cut["id"]], sample_ids=[sid])
    zf, root = await _zip(owner, made)
    names = zf.namelist()
    assert not [n for n in names if "/images/" in n or n.endswith("data.yaml")]
    assert not [n for n in names if "instances_" in n]
    readme = zf.read(f"{root}/README.txt").decode()
    assert "images/" not in readme
    assert "data.yaml" not in readme
    assert "with shapes" not in readme


def test_data_yaml_and_the_readme_agree_on_validation():
    """Validation videos with events but no shapes: data.yaml validates on
    the training pictures, and the README says so."""
    from types import SimpleNamespace

    plan = svc.Plan(
        [SimpleNamespace(name="Tool")],
        {},
        {},
        [],
        event_labels=[SimpleNamespace(name="Incision")],
    )
    export = SimpleNamespace(source="mine", random_frames=None, frame_step=1, text_shapes="boxes")
    counts = {
        "videos": 2,
        "train_images": 3,
        "val_images": 0,
        "objects": 3,
        "train_frames": 10,
        "val_frames": 4,
        "events": 2,
        "texts": 0,
        "shape_words": 0,
    }
    words = " ".join(svc._readme(export, plan, counts, {(1280, 720)}).split())
    assert (
        "No video with shapes was kept out for validation: data.yaml gives the training "
        "pictures as the validation set too." in words
    )
    assert "val: images/train" in svc._data_yaml(plan, counts["val_images"] > 0)


def test_the_readme_says_a_joined_video_is_in_the_set_of_its_sources():
    from types import SimpleNamespace

    def video(name, made_from=None):
        return SimpleNamespace(name=name, made_from=made_from)

    a, b, j, k = uuid.uuid4(), uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    parts = [
        {"dataset_id": str(a), "dataset_name": "Case A"},
        {"dataset_id": str(b), "dataset_name": ""},
    ]
    datasets = {
        a: video("Case A"),
        b: video("Case B"),
        j: video("Smoke joined", {"parts": parts}),
        # Not in the export: not named.
        k: video("Other joined", {"parts": parts[:1]}),
    }
    frames: dict = {a: {}, b: {}, j: {}}
    plan = svc.Plan([SimpleNamespace(name="Tool")], frames, datasets, [])
    export = SimpleNamespace(source="mine", random_frames=None, frame_step=1, text_shapes="boxes")
    counts = {"videos": 3, "train_images": 3, "val_images": 1, "objects": 4, "shape_words": 0}
    words = " ".join(svc._readme(export, plan, counts, {(1280, 720)}).split())
    assert (
        "All the frames of a video are in the same set. A video made of clips of other videos "
        "is in the same set as they are: Smoke joined (clips from Case A and a deleted video)."
        in words
    )
    assert "Other joined" not in words
    plan = svc.Plan([SimpleNamespace(name="Tool")], {a: {}}, {a: datasets[a]}, [])
    assert "made of clips" not in svc._readme(export, plan, counts, {(1280, 720)})


def test_data_yaml_keeps_every_label_name():
    """An emoji was written as two escaped halves, which a YAML reader takes
    for two broken characters. Names stay as they are, and what YAML reads as
    a line break or does not allow in a file is escaped."""
    from types import SimpleNamespace

    names = ["Tool 🔧", "Grasper: left", 'a"b', "x\u0085y", "a\u2028b", "odd\uffff"]
    plan = svc.Plan([SimpleNamespace(name=n) for n in names], {}, {}, [])
    lines = svc._data_yaml(plan, True).splitlines()[4:]
    assert lines == [
        '  0: "Tool 🔧"',
        '  1: "Grasper: left"',
        '  2: "a\\"b"',
        '  3: "x\\u0085y"',
        '  4: "a\\u2028b"',
        '  5: "odd\\uffff"',
    ]


async def test_nothing_to_export_says_annotations(project, set_dataset_row, fake_stream):
    await _video(project, set_dataset_row)
    owner, ws_id = project["owner"], project["ws"]["id"]
    cut = await _label(owner, ws_id, "Incision", "event")
    made = await _export(owner, ws_id, [cut["id"]])
    [row] = (await owner.get(f"/api/training-exports?workspace_id={ws_id}")).json()
    assert row["status"] == "failed"
    assert row["error"] == "There are no annotations of these labels to export in these videos."
    assert made["label_ids"] == [cut["id"]]


async def test_events_and_texts_follow_the_layer(
    project, make_user, add_member, make_label, set_dataset_row
):
    owner, a1, a2, rev, sid, _ = await two_annotators(project, make_user, add_member, make_label)
    await _video(project, set_dataset_row, frames=200)
    ws_id = project["ws"]["id"]
    cut = await _label(owner, ws_id, "Incision", "event")
    note = await _label(owner, ws_id, "Note", "text")
    await saved_annotations(
        a1,
        sid,
        [_mark(sid, cut, 10, 60), _mark(sid, note, 40, kind="text", words="Small vessel")],
    )
    await saved_annotations(
        a2,
        sid,
        [
            _mark(sid, cut, 30, 80),
            _mark(sid, note, 40, kind="text", words="Small vessel"),
            _mark(sid, note, 50, kind="text", words="Clip"),
        ],
    )

    async def layer(source):
        async with async_session_factory() as db:
            user = await db.get(User, uuid.UUID(owner.id))
            [sm] = await training_marks.marks(
                db, uuid.UUID(ws_id), [uuid.UUID(cut["id"]), uuid.UUID(note["id"])], source, user
            )
            return sm

    # No final set: what the workspace's rule (majority: with two annotators,
    # both) keeps.
    both = await layer("auto")
    assert (both.source, both.rule, both.layers) == ("rule", "majority", 2)
    assert [(e.first, e.last) for e in both.events] == [(30, 60)]
    # The same text written twice is one text; a text by one of them is kept.
    assert [(t.first, t.words) for t in both.texts] == [(40, "Small vessel"), (50, "Clip")]
    # A full-video sample with events gives all of its frames.
    assert both.runs == [range(200)]
    every = await layer("all")
    assert sorted((e.first, e.last) for e in every.events) == [(10, 60), (30, 80)]
    assert len(every.texts) == 2
    # The caller drew nothing: their own layer gives nothing to list.
    async with async_session_factory() as db:
        user = await db.get(User, uuid.UUID(owner.id))
        assert (
            await training_marks.marks(db, uuid.UUID(ws_id), [uuid.UUID(cut["id"])], "mine", user)
            == []
        )

    # With a final set, "auto" takes it.
    await to_review(owner, sid)
    r = await rev.post(f"/api/samples/{sid}/final/build", {})
    assert r.status_code == 200, r.text
    final = await layer("auto")
    assert final.source == "final"
    assert [(e.first, e.last) for e in final.events] == [(30, 60)]
    assert sorted(t.words for t in final.texts) == ["Clip", "Small vessel"]

    # The list the export form shows, managers only.
    url = (
        f"/api/training-exports/marks?workspace_id={ws_id}"
        f"&label_ids={cut['id']}&label_ids={note['id']}"
    )
    r = await owner.get(url)
    assert r.status_code == 200, r.text
    [listed] = r.json()
    assert (listed["events"], listed["texts"], listed["source"], listed["layers"]) == (
        1,
        2,
        "final",
        None,
    )
    assert listed["runs"] == [[0, 199, 1]]
    assert (await a1.get(url)).status_code == 403


def test_a_samples_own_frames():
    full = Sample(sample_type=SampleType.full_video, start_frame=0, end_frame=None)
    assert training_marks.sample_runs(full, 10, 0, 99) == [range(10)]
    assert training_marks.sample_runs(full, 10, 3, 5) == [range(3, 6)]
    # A video of unknown length: none.
    assert training_marks.sample_runs(full, None, 0, 99) == []
    ranged = Sample(sample_type=SampleType.frame_range, start_frame=4, end_frame=6)
    assert training_marks.sample_runs(ranged, 10, 0, 9) == [range(4, 7)]
    slow = Sample(
        sample_type=SampleType.reduced_fps,
        start_frame=0,
        end_frame=90,
        keyframes={"frames": [0, 30, 60, 90], "stride": 30},
    )
    assert training_marks.sample_runs(slow, 100, 0, 99) == [range(0, 91, 30)]
    assert training_marks.sample_runs(slow, 100, 31, 90) == [range(60, 91, 30)]
    clips = Sample(
        sample_type=SampleType.clips,
        start_frame=2,
        end_frame=8,
        keyframes={"clips": [[2, 3], [7, 8]]},
    )
    assert training_marks.sample_runs(clips, 10, 0, 9) == [range(2, 4), range(7, 9)]
    # Clips that overlap or touch give one run.
    touching = Sample(
        sample_type=SampleType.clips,
        start_frame=0,
        end_frame=20,
        keyframes={"clips": [[5, 9], [0, 3], [4, 4], [8, 12]]},
    )
    assert training_marks.sample_runs(touching, 30, 2, 10) == [range(2, 11)]
    # Texts on frames that overlap give each frame once.
    lid = uuid.uuid4()
    texts = [
        training_marks.Mark(lid, 10, 20),
        training_marks.Mark(lid, 15, 30),
        training_marks.Mark(lid, 31, 31),
        training_marks.Mark(lid, 50, 52),
    ]
    assert training_marks._text_runs(full, 100, texts) == [range(10, 32), range(50, 53)]


def test_frames_as_runs():
    assert training_marks.as_runs([]) == []
    assert training_marks.as_runs([7]) == [range(7, 8)]
    assert training_marks.as_runs([0, 30, 60, 90]) == [range(0, 91, 30)]
    frames = [0, 1, 2, 10, 20, 21, 50]
    runs = training_marks.as_runs(frames)
    assert [f for r in runs for f in r] == frames
    assert training_marks.runs_size(runs) == len(frames)
    assert [f for f in range(60) if training_marks.in_runs(runs, f)] == frames


async def test_a_long_video_with_events_is_never_listed_frame_by_frame(
    project, set_dataset_row, fake_stream
):
    """A sample with events on a video of two million frames: the form's list
    gives its frames as one run, and the export counts and picks them without
    listing them."""
    await _video(project, set_dataset_row, frames=2_000_000)
    owner, ws_id, sid = project["owner"], project["ws"]["id"], project["sample"]["id"]
    cut = await _label(owner, ws_id, "Incision", "event")
    note = await _label(owner, ws_id, "Note", "text")
    await saved_annotations(
        owner,
        sid,
        [_mark(sid, cut, 1000, 1_500_000), _mark(sid, note, 10, 12, kind="text", words="Smoke")],
    )
    url = (
        f"/api/training-exports/marks?workspace_id={ws_id}"
        f"&label_ids={cut['id']}&label_ids={note['id']}"
    )
    r = await owner.get(url)
    assert r.status_code == 200, r.text
    [listed] = r.json()
    assert listed["runs"] == [[0, 1_999_999, 1]]

    async def only_row():
        [row] = (await owner.get(f"/api/training-exports?workspace_id={ws_id}")).json()
        return row

    def rows_of(zf, root):
        table = zf.read(f"{root}/labels/events_train.csv").decode().splitlines()
        return [(int(line.split(",")[3]), line.split(",")[-1]) for line in table[1:]]

    made = await _export(owner, ws_id, [cut["id"], note["id"]], random_frames=50)
    row = await only_row()
    assert (row["status"], row["frames_total"]) == ("ready", 50), row
    read = sorted(f for group in fake_stream for f in group)
    assert len(set(read)) == 50
    assert read[-1] < 2_000_000
    zf, root = await _zip(owner, made)
    rows = rows_of(zf, root)
    assert [f for f, _ in rows] == read
    assert all(on == str(int(1000 <= f <= 1_500_000)) for f, on in rows)

    # One frame in 100,000.
    assert (await owner.delete(f"/api/training-exports/{made['id']}")).status_code == 204
    fake_stream.clear()
    made = await _export(owner, ws_id, [cut["id"]], frame_step=100_000)
    assert (await only_row())["status"] == "ready"
    assert [f for group in fake_stream for f in group] == list(range(0, 2_000_000, 100_000))
    zf, root = await _zip(owner, made)
    assert rows_of(zf, root)[:3] == [(0, "0"), (100_000, "1"), (200_000, "1")]

    # Every frame: more than one export takes, and none is read.
    assert (await owner.delete(f"/api/training-exports/{made['id']}")).status_code == 204
    fake_stream.clear()
    await _export(owner, ws_id, [cut["id"]])
    row = await only_row()
    assert row["status"] == "failed"
    assert row["error"] == "2,000,000 frames chosen. One export takes at most 20,000."
    assert fake_stream == []


async def test_slice_marks_on_a_scan(ct_project, set_dataset_row, fake_stream):
    await set_dataset_row(
        ct_project["ds"]["id"],
        video_status="ready",
        frame_count=20,
        fps=1.0,
        width=512,
        height=512,
    )
    owner, sid, ws_id = ct_project["owner"], ct_project["sample"]["id"], ct_project["ws"]["id"]
    tumour = await _label(owner, ws_id, "Tumour", "event")
    await saved_annotations(owner, sid, [_mark(sid, tumour, 10, 12)])
    made = await _export(owner, ws_id, [tumour["id"]])
    zf, root = await _zip(owner, made)
    names = zf.namelist()
    assert len([n for n in names if "/slices/train/" in n]) == 20
    table = zf.read(f"{root}/labels/slice_marks_train.csv").decode().splitlines()
    assert table[0] == "image,scan,sample,slice,Tumour"
    assert [line.rsplit(",", 1)[1] for line in table[1:]] == [
        "1" if 10 <= i <= 12 else "0" for i in range(20)
    ]
    marks = json.loads(zf.read(f"{root}/annotations/slice_marks_train.json"))
    [entry] = marks["database"].values()
    assert entry["annotations"] == [{"label": "Tumour", "slices": [10, 12]}]
    assert "fps" not in entry
    readme = zf.read(f"{root}/README.txt").decode()
    assert "Slice marks" in readme
    assert "1 when a slice mark of that label covers the slice" in " ".join(readme.split())
    for word in ("video", "frame", "second", "event"):
        assert word not in readme.lower(), word


async def test_words_on_shapes_are_kept_when_the_layers_are_combined(
    project, make_user, add_member, make_label, set_dataset_row
):
    from src.services import training_service

    training_service._COMBINED.clear()
    owner, a1, a2, _, sid, label = await two_annotators(project, make_user, add_member, make_label)
    await _video(project, set_dataset_row, frames=50)
    big = [[0, 0], [400, 0], [400, 400], [0, 400]]
    near = [[10, 10], [410, 10], [410, 410], [10, 410]]
    await saved_annotations(
        a1,
        sid,
        [
            polygon_annotation(
                sid, label["id"], big, 5, geometry={"points": big, "text": "left hand"}
            )
        ],
    )
    await saved_annotations(
        a2,
        sid,
        [
            polygon_annotation(
                sid, label["id"], near, 5, geometry={"points": near, "text": "left hand"}
            )
        ],
    )
    async with async_session_factory() as db:
        user = await db.get(User, uuid.UUID(owner.id))
        for source in ("auto", "all"):
            found = await training_service.examples(
                db, uuid.UUID(project["ws"]["id"]), uuid.UUID(label["id"]), "obj", source, user
            )
            [ex] = found.samples
            assert ex.frames, source
            assert set(ex.words.values()) == {"left hand"}, source
            assert all(frame == 5 for frame, _ in ex.words), source
