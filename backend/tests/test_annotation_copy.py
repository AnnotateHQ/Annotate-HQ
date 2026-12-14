"""Annotations copied into a sample made of clips, and into the full-video
sample of a dataset whose video is clips of other videos joined
(annotation_copy): every person's annotations and the final set inside the
clips, each keeping its author."""

import uuid

import pytest
from sqlalchemy import select

from src.models.annotation import Annotation
from src.models.dataset import Dataset
from src.services.annotation_copy import placement
from src.workers import video_tasks
from tests.helpers import needs_ffmpeg, to_review, two_annotators
from tests.test_clip_join import _ready_video
from tests.test_workspace_clips import save, tag


@pytest.fixture
def queued(monkeypatch):
    """The join jobs the API queues, instead of a queue."""
    jobs = []
    monkeypatch.setattr(
        video_tasks.join_clips_task, "apply_async", lambda args, retry: jobs.append(args)
    )
    return jobs


def box(sid, label_id, frame, x=10, **extra):
    return {
        "sample_id": sid,
        "label_id": label_id,
        "frame_number": frame,
        "annotation_type": "bounding_box",
        "geometry": {"points": [[x, 20], [x + 30, 20], [x + 30, 60], [x, 60]]},
        **extra,
    }


async def post(actor, body):
    r = await actor.post("/api/annotations", body)
    assert r.status_code == 201, r.text
    return r.json()


async def rows_of(db_session, sample_id):
    return (
        (
            await db_session.execute(
                select(Annotation)
                .where(Annotation.sample_id == uuid.UUID(sample_id))
                .order_by(Annotation.frame_number, Annotation.created_at)
                .execution_options(populate_existing=True)
            )
        )
        .scalars()
        .all()
    )


def test_a_picture_of_another_shape_is_placed_as_the_join_scales_it():
    # The same shape: nothing moves, whatever the size.
    assert placement(160, 120, 160, 120) is None
    assert placement(80, 60, 160, 120) is None
    # 4:3 in 16:9: 240 by 180 in the middle of 320 by 180, 40 pixels of black
    # on each side. The annotation spaces are 960 by 720 and 1280 by 720.
    place = placement(160, 120, 320, 180)
    assert place is not None
    assert place(0, 0) == (160, 0)
    assert place(960, 720) == (1120, 720)
    assert place(480, 360) == (640, 360)
    # 16:9 in 4:3: bars above and below.
    place = placement(320, 180, 160, 120)
    assert place is not None
    x, y = place(0, 0)
    assert x == 0
    assert y == pytest.approx(720 * 14 / 120)


async def test_a_sample_of_clips_starts_with_everyones_annotations_inside_them(
    project, make_user, add_member, make_label, set_dataset_row, db_session
):
    owner, a1, a2, rev, sid, label = await two_annotators(
        project, make_user, add_member, make_label
    )
    ds = project["ds"]
    await set_dataset_row(
        ds["id"], video_status="ready", frame_count=1000, fps=30.0, width=160, height=120
    )
    # Union, so every annotator's work is in the final set.
    r = await owner.patch(f"/api/samples/{sid}", {"overlap_rule": "union"})
    assert r.status_code == 200, r.text
    track = str(uuid.uuid4())
    await post(a1, box(sid, label["id"], 5))  # before the clips
    kept1 = await post(a1, box(sid, label["id"], 105, track_id=track, group_id=1, instance_id=1))
    kept2 = await post(a1, box(sid, label["id"], 410, track_id=track, group_id=1, instance_id=1))
    other = await post(a2, box(sid, label["id"], 120, x=50))
    # One tag over both clips and the frames between them.
    await post(a1, tag(sid, label["id"], 100, 450))
    await to_review(owner, sid)
    r = await rev.post(f"/api/samples/{sid}/final/build", {})
    assert r.status_code == 200, r.text
    fix = await post(rev, box(sid, label["id"], 120, x=52, adjudicates_id=other["id"]))

    r = await owner.post(
        f"/api/samples?dataset_id={ds['id']}",
        {
            "name": "Clips",
            "sample_type": "clips",
            "clips": [[100, 199], [400, 449]],
            "event": "Cut",
            "copy_from": sid,
        },
    )
    assert r.status_code == 201, r.text
    made = r.json()
    assert made["annotation_counts"] == {"bounding_box": 4, "tag": 2}
    # A new sample: nobody assigned, pending, whoever worked on its source.
    assert made["assignments"] == []
    assert (made["assigned_to_id"], made["reviewer_id"], made["status"]) == (None, None, "pending")
    seen = {
        x["created_by_id"]
        for x in (await owner.get(f"/api/annotations?sample_id={made['id']}")).json()
    }
    assert {a1.id, a2.id, rev.id} <= seen

    source = {str(a.id): a for a in await rows_of(db_session, sid)}
    copied = await rows_of(db_session, made["id"])
    work = [a for a in copied if not a.is_final]
    final = [a for a in copied if a.is_final]

    def shapes(rows):
        return sorted(
            (a.frame_number, str(a.created_by_id), a.annotation_type.value, a.geometry["points"])
            for a in rows
            if a.annotation_type.value != "tag"
        )

    # Every person's work inside the clips, in its place, each keeping its
    # author; frame 5 is left out.
    assert shapes(work) == shapes([source[x["id"]] for x in (kept1, kept2, other, fix)])
    # The tag is cut to each clip.
    tags = sorted(
        (a.geometry["frame_start"], a.geometry["frame_end"], str(a.created_by_id))
        for a in work
        if a.annotation_type.value == "tag"
    )
    assert tags == [(100, 199, a1.id), (400, 449, a1.id)]
    # The correction still corrects the copy of what it corrected.
    by_frame = {(a.frame_number, str(a.created_by_id)): a for a in work}
    assert by_frame[(120, rev.id)].adjudicates_id == by_frame[(120, a2.id)].id
    # Each clip has its own objects: a new track in each, numbered on.
    first, second = by_frame[(105, a1.id)], by_frame[(410, a1.id)]
    assert first.track_id is not None
    assert second.track_id is not None
    assert len({first.track_id, second.track_id, uuid.UUID(track)}) == 3
    assert first.group_id == 1
    # Numbered after every object of the label in the first clip, the final
    # set's included, so no object runs on into the next clip.
    assert second.group_id == 1 + max(
        a.group_id for a in copied if a.group_id is not None and a.frame_number < 400
    )
    # The final set: what was in the clips, with its tags cut the same way.
    source_final = [a for a in source.values() if a.is_final]
    assert shapes(final) == shapes(
        [a for a in source_final if 100 <= a.frame_number <= 199 or 400 <= a.frame_number <= 449]
    )
    assert sorted(
        (a.geometry["frame_start"], a.geometry["frame_end"])
        for a in final
        if a.annotation_type.value == "tag"
    ) == [(100, 199), (400, 449)]
    # It is built, up to date with the copied work, and nobody has it yet.
    summary = (await owner.get(f"/api/samples/{made['id']}/final")).json()
    assert (summary["built"], summary["stale"], summary["holder_id"]) == (True, False, None)
    assert summary["built_rule"] == "union"


async def test_a_sample_of_clips_copies_only_from_its_own_video(project, set_dataset_row):
    owner, ds = project["owner"], project["ds"]
    await set_dataset_row(ds["id"], video_status="ready", frame_count=100, fps=30.0)
    r = await owner.post(f"/api/datasets?workspace_id={project['ws']['id']}", {"name": "Other"})
    other = r.json()
    await set_dataset_row(other["id"], video_status="ready", frame_count=100, fps=30.0)
    clips = {"name": "C", "sample_type": "clips", "clips": [[1, 5]]}
    r = await owner.post(
        f"/api/samples?dataset_id={other['id']}", {**clips, "copy_from": project["sample"]["id"]}
    )
    assert r.status_code == 400
    assert r.json()["detail"] == "That sample is not in this dataset."
    # Only a sample of clips starts with a copy.
    r = await owner.post(
        f"/api/samples?dataset_id={ds['id']}", {"name": "W", "copy_from": project["sample"]["id"]}
    )
    assert r.status_code == 422
    # Without copy_from, a sample of clips starts empty, as before.
    r = await owner.post(f"/api/samples?dataset_id={ds['id']}", clips)
    assert r.status_code == 201, r.text
    assert r.json()["annotation_counts"] == {}


async def test_workspace_create_clips_copies_from_the_samples_the_clips_come_from(
    project, make_label, set_dataset_row, db_session
):
    owner, ws, sid = project["owner"], project["ws"], project["sample"]["id"]
    cut = await make_label(owner, ws["id"], name="Cut")
    ds = project["ds"]
    await set_dataset_row(
        ds["id"], video_status="ready", frame_count=500, fps=30.0, width=160, height=120
    )
    await save(
        owner,
        sid,
        [tag(sid, cut["id"], 100, 199), box(sid, cut["id"], 150), box(sid, cut["id"], 300)],
    )
    r = await owner.post(
        f"/api/workspaces/{ws['id']}/event-clips", {"label_id": cut["id"], "name": "Cut clips"}
    )
    assert r.status_code == 201, r.text
    ((made,),) = [r.json()["samples"]]
    copied = await rows_of(db_session, str(made["sample_id"]))
    assert sorted((a.annotation_type.value, a.frame_number) for a in copied) == [
        ("bounding_box", 150),
        ("tag", 100),
    ]


async def test_an_annotation_in_two_samples_of_a_video_is_copied_once(
    project, make_label, set_dataset_row, db_session
):
    """A sample of clips holds copies of its sample's annotations. Create
    clips on the workspace page, from both, takes each annotation once, with
    what was drawn in the sample of clips afterwards; so does it from the
    sample of clips alone."""
    owner, ws, sid = project["owner"], project["ws"], project["sample"]["id"]
    cut = await make_label(owner, ws["id"], name="Cut")
    ds = project["ds"]
    await set_dataset_row(
        ds["id"], video_status="ready", frame_count=500, fps=30.0, width=160, height=120
    )
    await save(owner, sid, [tag(sid, cut["id"], 100, 199), box(sid, cut["id"], 150)])
    r = await owner.post(
        f"/api/samples?dataset_id={ds['id']}",
        {
            "name": "Cut clips",
            "sample_type": "clips",
            "clips": [[100, 199]],
            "event": "Cut",
            "copy_from": sid,
        },
    )
    assert r.status_code == 201, r.text
    clips_id = r.json()["id"]
    await post(owner, box(clips_id, cut["id"], 160, x=70))

    url = f"/api/workspaces/{ws['id']}/event-clips"
    for name, ids in (("Both", None), ("Again", [clips_id])):
        body = {"label_id": cut["id"], "name": name, **({"sample_ids": ids} if ids else {})}
        r = await owner.post(url, body)
        assert r.status_code == 201, r.text
        ((made,),) = [r.json()["samples"]]
        copied = await rows_of(db_session, str(made["sample_id"]))
        assert sorted(
            (a.annotation_type.value, a.frame_number, (a.geometry.get("points") or [[None]])[0][0])
            for a in copied
        ) == [("bounding_box", 150, 10), ("bounding_box", 160, 70), ("tag", 100, None)], name


@needs_ffmpeg
async def test_a_joined_video_gets_its_full_video_sample_with_the_annotations(
    project,
    make_label,
    set_dataset_row,
    queued,
    db_session,
):
    owner, ws = project["owner"], project["ws"]
    cut = await make_label(owner, ws["id"], name="Cut")
    # A is 4:3 and B 16:9: the video made is B's size, A in its middle.
    _a, a_sample = await _ready_video(owner, ws["id"], "A case", set_dataset_row, size="160x120")
    _b, b_sample = await _ready_video(owner, ws["id"], "B case", set_dataset_row, size="320x180")
    a_id, b_id = a_sample["id"], b_sample["id"]
    await save(owner, a_id, [tag(a_id, cut["id"], 10, 19), box(a_id, cut["id"], 12, x=0)])
    await save(owner, b_id, [tag(b_id, cut["id"], 30, 34), box(b_id, cut["id"], 31, x=0)])
    r = await owner.post(
        f"/api/workspaces/{ws['id']}/event-clips/dataset", {"label_id": cut["id"], "name": "Cuts"}
    )
    assert r.status_code == 201, r.text
    dataset_id = r.json()["dataset_id"]

    # Its full-video sample is there at once, before the video is made.
    (whole,) = (await owner.get(f"/api/samples?dataset_id={dataset_id}")).json()
    assert (whole["name"], whole["sample_type"]) == ("Full video", "full_video")
    copied = await rows_of(db_session, whole["id"])
    assert [
        (
            a.annotation_type.value,
            a.frame_number,
            a.geometry.get("frame_start"),
            a.geometry.get("frame_end"),
        )
        for a in copied
    ] == [
        ("tag", 0, 0, 9),
        ("bounding_box", 2, None, None),
        ("tag", 10, 10, 14),
        ("bounding_box", 11, None, None),
    ]
    # A's box moves into A's picture inside the wider one; B's stays.
    a_box, b_box = (a for a in copied if a.annotation_type.value == "bounding_box")
    assert a_box.geometry["points"] == [[160, 20], [190, 20], [190, 60], [160, 60]]
    assert b_box.geometry["points"] == [[0, 20], [30, 20], [30, 60], [0, 60]]
    assert {str(a.created_by_id) for a in copied} == {owner.id}


@needs_ffmpeg
async def test_the_coco_file_of_a_joined_video_says_where_its_clips_come_from(
    project, make_label, set_dataset_row, queued
):
    owner, ws = project["owner"], project["ws"]
    cut = await make_label(owner, ws["id"], name="Cut")
    a, a_sample = await _ready_video(owner, ws["id"], "A case", set_dataset_row)
    b, b_sample = await _ready_video(owner, ws["id"], "B case", set_dataset_row)
    await save(owner, a_sample["id"], [tag(a_sample["id"], cut["id"], 10, 19)])
    await save(owner, b_sample["id"], [tag(b_sample["id"], cut["id"], 30, 34)])
    r = await owner.post(
        f"/api/workspaces/{ws['id']}/event-clips/dataset", {"label_id": cut["id"], "name": "Cuts"}
    )
    assert r.status_code == 201, r.text
    dataset_id = r.json()["dataset_id"]
    # As when the join is done.
    await set_dataset_row(
        dataset_id, video_status="ready", frame_count=15, fps=30.0, width=160, height=120
    )
    (whole,) = (await owner.get(f"/api/samples?dataset_id={dataset_id}")).json()

    r = await owner.get(f"/api/exports/sample/{whole['id']}/coco")
    assert r.status_code == 200, r.text
    block = r.json()["info"]["clips_from"]
    assert block["event"] == "Cut"
    assert block["videos"] == [{"id": a["id"], "name": "A case"}, {"id": b["id"], "name": "B case"}]
    assert [
        (
            p["frame_start"],
            p["frame_end"],
            p["video_name"],
            p["video_frame_start"],
            p["video_frame_end"],
        )
        for p in block["parts"]
    ] == [(0, 9, "A case", 10, 19), (10, 14, "B case", 30, 34)]
    assert [p["video_id"] for p in block["parts"]] == [a["id"], b["id"]]
    # A video that is not made of clips has none.
    r = await owner.get(f"/api/exports/sample/{a_sample['id']}/coco")
    assert r.status_code == 200, r.text
    assert "clips_from" not in r.json()["info"]


@needs_ffmpeg
async def test_only_samples_at_the_same_frame_rate_are_joined(
    project, make_label, set_dataset_row, queued
):
    owner, ws = project["owner"], project["ws"]
    cut = await make_label(owner, ws["id"], name="Cut")
    for name, rate in (("A case", 25), ("B case", 30)):
        _ds, sample = await _ready_video(owner, ws["id"], name, set_dataset_row, rate=rate)
        sid = sample["id"]
        await save(owner, sid, [tag(sid, cut["id"], 10, 19)])
    r = await owner.post(
        f"/api/workspaces/{ws['id']}/event-clips/dataset", {"label_id": cut["id"], "name": "x"}
    )
    assert r.status_code == 400
    assert r.json()["detail"] == (
        "Only samples at the same frame rate can be joined. These are at 25 fps, 30 fps."
    )
    assert queued == []


async def test_a_joined_video_takes_only_full_video_samples_and_samples_of_clips(
    project, set_dataset_row, db_session
):
    owner, ds = project["owner"], project["ds"]
    await set_dataset_row(ds["id"], video_status="ready", frame_count=100, fps=30.0)
    row = await db_session.get(Dataset, uuid.UUID(ds["id"]))
    assert row is not None
    row.made_from = {"event": "Cut", "fps": 30, "width": 160, "height": 120, "parts": []}
    await db_session.commit()
    url = f"/api/samples?dataset_id={ds['id']}"
    refused = "A video made of clips takes only full-video samples and samples of clips."
    for body in (
        {"name": "R", "sample_type": "frame_range", "start_frame": 10, "end_frame": 20},
        {"name": "F", "sample_type": "reduced_fps", "sampling_mode": "fps", "sampling_fps": 5},
        {"name": "S", "sampling_mode": "even", "sampling_percent": 10},
        {"name": "W", "start_frame": 10},
    ):
        r = await owner.post(url, body)
        assert r.status_code == 400, body
        assert r.json()["detail"] == refused
    r = await owner.post(url, {"name": "W"})
    assert r.status_code == 201, r.text
    r = await owner.post(url, {"name": "C", "sample_type": "clips", "clips": [[1, 5]]})
    assert r.status_code == 201, r.text
    # Nor does its full-video sample become a range.
    r = await owner.patch(f"/api/samples/{project['sample']['id']}", {"end_frame": 50})
    assert r.status_code == 409
    assert r.json()["detail"] == refused


async def test_a_sample_of_clips_of_a_1_fps_sample_is_at_1_fps(
    project, make_user, add_member, make_label, set_dataset_row, db_session
):
    """From a sample at 1 fps, the editor's Create clips makes a sample at
    1 fps, on the frames of the sample inside the clips, so every annotation
    is on one of its frames."""
    owner, a1, _a2, rev, _sid, label = await two_annotators(
        project, make_user, add_member, make_label
    )
    ds = project["ds"]
    await set_dataset_row(ds["id"], video_status="ready", frame_count=300, fps=30.0)
    r = await owner.post(
        f"/api/samples?dataset_id={ds['id']}",
        {"name": "1 fps", "sample_type": "reduced_fps", "sampling_mode": "fps", "sampling_fps": 1},
    )
    assert r.status_code == 201, r.text
    fps1 = r.json()["id"]
    r = await owner.put(
        f"/api/samples/{fps1}/assignments", {"annotator_ids": [a1.id], "reviewer_ids": [rev.id]}
    )
    assert r.status_code == 200, r.text
    await post(a1, box(fps1, label["id"], 60))
    await post(a1, box(fps1, label["id"], 120))
    r = await owner.post(
        f"/api/samples?dataset_id={ds['id']}",
        {
            "name": "Clips",
            "sample_type": "clips",
            "clips": [[60, 89], [150, 209]],
            "event": "Cut",
            "copy_from": fps1,
        },
    )
    assert r.status_code == 201, r.text
    made = r.json()
    assert made["sample_type"] == "reduced_fps"
    meta = made["keyframes"]
    assert (meta["frames"], meta["clips"], meta["fps"], meta["event"]) == (
        [60, 150, 180],
        [[60, 89], [150, 209]],
        1.0,
        "Cut",
    )
    assert [a.frame_number for a in await rows_of(db_session, made["id"])] == [60]
    assert made["assignments"] == []


@needs_ffmpeg
async def test_a_joined_video_starts_with_nobody_assigned(
    project, make_user, add_member, make_label, set_dataset_row, queued
):
    """Its first sample is a new sample: nobody assigned and pending, though
    the samples its clips come from have annotators and reviewers (one person
    annotating one and reviewing the other)."""
    owner, ws = project["owner"], project["ws"]
    cut = await make_label(owner, ws["id"], name="Cut")
    ann, both, rev = [await make_user(n) for n in ("Ann", "Both", "Rev")]
    for u in (ann, both, rev):
        await add_member(owner, project["org"]["slug"], u, "annotator")
    _a, a_sample = await _ready_video(owner, ws["id"], "A case", set_dataset_row)
    _b, b_sample = await _ready_video(owner, ws["id"], "B case", set_dataset_row)
    for sample, people in (
        (a_sample, {"annotator_ids": [ann.id, both.id], "reviewer_ids": [rev.id]}),
        (b_sample, {"annotator_ids": [ann.id], "reviewer_ids": [both.id]}),
    ):
        r = await owner.put(f"/api/samples/{sample['id']}/assignments", people)
        assert r.status_code == 200, r.text
        await save(owner, sample["id"], [tag(sample["id"], cut["id"], 10, 19)])
    r = await owner.post(
        f"/api/workspaces/{ws['id']}/event-clips/dataset", {"label_id": cut["id"], "name": "Cuts"}
    )
    assert r.status_code == 201, r.text
    (whole,) = (await owner.get(f"/api/samples?dataset_id={r.json()['dataset_id']}")).json()
    assert whole["assignments"] == []
    assert (whole["assigned_to_id"], whole["reviewer_id"], whole["status"]) == (
        None,
        None,
        "pending",
    )
