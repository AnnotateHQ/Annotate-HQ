"""Insights: each sample's events, and which objects were drawn during each.

- A sample is read from its final set, else from its one annotator's work,
  else from what its annotators agree on, by its rule; only a sample too
  large to combine, or left when the time runs out, is left out, with a note.
- The page covers the whole workspace or one dataset.
- An object's presence in an event is counted among the frames with shapes
  inside the event.
- Objects: their stretches, sizes, where they are and which come together.
- Texts, with their frames.
- Managers only.
"""

import uuid

import pytest

from src.config import settings
from src.db.engine import async_session_factory
from src.models.annotation import AnnotationType
from src.services import insights_service
from src.services.agreement_math import WorkBudget
from src.services.insights_service import (
    _Row,
    add_to_grid,
    agreed_rows,
    joined_events,
    kept_events,
    object_stretches,
    presence,
    shape_area,
    size_summary,
)
from tests.helpers import polygon_annotation, save_whole_set, saved_annotations

SQUARE = [[0, 0], [10, 0], [10, 10], [0, 10]]
# Fixed ids, so that labels on the same frames come out in the same order each run.
A, B, TOOL, ORGAN = (uuid.UUID(int=i) for i in range(1, 5))


def test_presence_counts_the_frames_with_shapes_inside_each_event():
    """Event A on frames 0 to 99 and 200 to 299, B on 100 to 199. Shapes on
    frames 10, 20 (tool), 20 (organ), 150 (tool), 250 (organ), 400 (tool,
    outside every event)."""
    spans = [(A, 0, 99), (B, 100, 199), (A, 200, 299)]
    frames = {10: {TOOL}, 20: {TOOL, ORGAN}, 150: {TOOL}, 250: {ORGAN}, 400: {TOOL}}
    out = presence(spans, frames)
    assert out[A] == {"frames": 3, "by_label": {TOOL: 2, ORGAN: 2}}
    assert out[B] == {"frames": 1, "by_label": {TOOL: 1}}


def test_events_on_a_reduced_frame_rate_last_until_the_next_kept_frame():
    """At 1 fps of a 30 fps video, each kept frame is tagged on its own: the
    tags of one label one after the other are one event, which lasts until
    the next kept frame, and the last one until the end of the sample."""
    kept = list(range(0, 300, 30))  # 0, 30, ..., 270
    spans = [(A, 0, 0), (A, 30, 30), (A, 60, 60), (B, 90, 90), (A, 120, 120), (A, 270, 270)]
    assert kept_events(spans, kept, 299) == [
        (A, 0, 89),
        (B, 90, 119),
        (A, 120, 149),
        (A, 270, 299),
    ]
    # A stretch over kept frames ends at the frame before the next kept frame,
    # and joins the tag right after it.
    assert kept_events([(A, 30, 90), (A, 120, 120)], kept, 299) == [(A, 30, 149)]
    assert kept_events(spans, [], 299) == spans


def test_tags_of_a_label_are_one_event_only_when_they_touch():
    """An event goes on from one frame to the next: a frame without the tag
    ends it, whatever else is tagged."""
    # Every 30th frame of a full-rate video tagged: each tag is its own event.
    spans = [(A, 0, 0), (A, 30, 30), (B, 90, 90)]
    assert joined_events(spans) == spans
    # Two people's tags of one label, far apart with nothing between them.
    assert joined_events([(A, 60, 79), (A, 300, 319)]) == [(A, 60, 79), (A, 300, 319)]
    # Tags that touch or overlap are one event, whatever else is there.
    assert joined_events([(A, 0, 10), (B, 5, 6), (A, 11, 20)]) == [(A, 0, 20), (B, 5, 6)]
    assert joined_events([(A, 0, 10), (A, 5, 30), (A, 32, 40)]) == [(A, 0, 30), (A, 32, 40)]
    # Two labels on the same frames: each its own event.
    assert joined_events([(A, 0, 30), (B, 0, 30)]) == [(A, 0, 30), (B, 0, 30)]
    assert joined_events([]) == []


def test_tags_on_kept_frames_one_after_the_other_are_one_event():
    """At 1 fps of a 30 fps video, tags on 60, 90 and 120 are one event up to
    149; with frame 90 left untagged they are two."""
    kept = list(range(0, 300, 30))
    assert joined_events(kept_events([(A, 60, 60), (A, 90, 90), (A, 120, 120)], kept, 299)) == [
        (A, 60, 149)
    ]
    assert joined_events(kept_events([(A, 60, 60), (A, 120, 120)], kept, 299)) == [
        (A, 60, 89),
        (A, 120, 149),
    ]


def test_overlapping_events_of_one_label_count_a_frame_once():
    out = presence([(A, 0, 50), (A, 40, 90)], {45: {TOOL}, 80: {TOOL}})
    assert out[A] == {"frames": 2, "by_label": {TOOL: 2}}


def test_an_object_stretch_ends_on_a_frame_with_shapes_that_lacks_it():
    """Shapes every 25 frames: the tool on 0, 25, 50, then 100 (75 has only
    the organ), and alone on 400 after a long gap with nothing drawn."""
    frames = {
        0: {TOOL},
        25: {TOOL, ORGAN},
        50: {TOOL, ORGAN},
        75: {ORGAN},
        100: {TOOL},
        400: {TOOL},
    }
    assert object_stretches(frames) == [
        (TOOL, 0, 50),
        (ORGAN, 25, 75),
        (TOOL, 100, 100),
        (TOOL, 400, 400),
    ]
    # Tracked on every frame: one stretch.
    assert object_stretches({f: {TOOL} for f in range(10, 20)}) == [(TOOL, 10, 19)]
    assert object_stretches({}) == []
    # In a sample of clips a stretch ends with its clip: the frames between two clips are not
    # in the sample.
    two = {70: {TOOL}, 310: {TOOL}}
    assert object_stretches(two) == [(TOOL, 70, 310)]
    assert object_stretches(two, [(60, 79), (300, 319)]) == [(TOOL, 70, 70), (TOOL, 310, 310)]
    assert object_stretches(two, [(60, 319)]) == [(TOOL, 70, 310)]


def test_sizes_and_places_of_objects():
    assert shape_area(AnnotationType.polygon, [[0, 0], [10, 0], [10, 10], [0, 10]]) == 100
    assert shape_area(AnnotationType.polygon, [[0, 0], [10, 0], [0, 10]]) == 50
    assert shape_area(AnnotationType.bounding_box, [[2, 2], [6, 2], [6, 4], [2, 4]]) == 8
    assert shape_area(AnnotationType.point, [[1, 1]]) is None
    assert shape_area(AnnotationType.polyline, [[0, 0], [5, 5], [9, 0]]) is None
    assert size_summary([]) is None
    assert size_summary([0.1, 0.2, 0.3, 0.4, 0.5])["median"] == 0.3
    # A 4 x 2 grid on a 400 x 200 image: a box over the left half's top row.
    grid = [[0] * 4 for _ in range(2)]
    add_to_grid(grid, (0, 0, 150, 90), 400, 200)
    assert grid == [[1, 1, 0, 0], [0, 0, 0, 0]]
    # Out of the image: kept to its edge.
    add_to_grid(grid, (390, 190, 900, 900), 400, 200)
    assert grid[1][3] == 1


def tag(sid, label, first, last):
    return {
        "sample_id": sid,
        "label_id": label,
        "frame_number": first,
        "annotation_type": "tag",
        "geometry": {"points": [], "frame_start": first, "frame_end": last},
    }


async def _event_label(owner, ws_id, name):
    r = await owner.post(
        "/api/labels",
        {"workspace_id": ws_id, "name": name, "color": "#00f", "label_type": "event"},
    )
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def test_the_page_gets_each_samples_events_and_objects(project, make_label, set_dataset_row):
    await set_dataset_row(project["ds"]["id"], frame_count=1000, fps=25.0)
    owner, ws_id, sid = project["owner"], project["ws"]["id"], project["sample"]["id"]
    prep = await _event_label(owner, ws_id, "Preparation")
    clip = await _event_label(owner, ws_id, "Clipping")
    tool = (await make_label(owner, ws_id, name="Clipper"))["id"]
    await saved_annotations(
        owner,
        sid,
        [
            tag(sid, prep, 0, 499),
            tag(sid, clip, 500, 999),
            polygon_annotation(sid, tool, SQUARE, 600),
            polygon_annotation(sid, tool, SQUARE, 700),
        ],
    )
    r = await owner.get(f"/api/insights?workspace_id={ws_id}")
    assert r.status_code == 200, r.text
    data = r.json()
    assert [lab["name"] for lab in data["event_labels"]] == ["Preparation", "Clipping"]
    assert [lab["name"] for lab in data["shape_labels"]] == ["Clipper"]
    [sample] = data["samples"]
    assert sample["layer"] == "one"
    assert (sample["fps"], sample["start"], sample["end"]) == (25.0, 0, 999)
    assert (sample["kind"], sample["clips"], sample["kept_frames"]) == ("full_video", None, None)
    assert sample["events"] == [
        {"label_id": prep, "start": 0, "end": 499},
        {"label_id": clip, "start": 500, "end": 999},
    ]
    assert data["presence"][clip] == {"frames": 2, "by_label": {tool: 2}}
    # No shapes during Preparation: it has no frames to measure on.
    assert data["presence"][prep] == {"frames": 0, "by_label": {}}


async def test_a_sample_at_a_reduced_frame_rate_sends_its_events_as_stretches(
    project, set_dataset_row
):
    """At 1 fps of a 30 fps video, the frames 0, 30 and 60 tagged one by one
    are one event of three seconds."""
    await set_dataset_row(project["ds"]["id"], video_status="ready", frame_count=300, fps=30.0)
    owner, ws_id, ds = project["owner"], project["ws"]["id"], project["ds"]["id"]
    r = await owner.post(
        f"/api/samples?dataset_id={ds}",
        {"name": "1 fps", "sample_type": "reduced_fps", "sampling_mode": "fps", "sampling_fps": 1},
    )
    assert r.status_code == 201, r.text
    sid = r.json()["id"]
    bloody = await _event_label(owner, ws_id, "Bloody")
    done = await _event_label(owner, ws_id, "Finished")
    await saved_annotations(
        owner,
        sid,
        [
            tag(sid, bloody, 0, 0),
            tag(sid, bloody, 30, 30),
            tag(sid, bloody, 60, 60),
            tag(sid, done, 90, 90),
        ],
    )
    r = await owner.get(f"/api/insights?workspace_id={ws_id}")
    assert r.status_code == 200, r.text
    [sample] = [s for s in r.json()["samples"] if s["sample_id"] == sid]
    assert sample["events"] == [
        {"label_id": bloody, "start": 0, "end": 89},
        {"label_id": done, "start": 90, "end": 119},
    ]


@pytest.mark.parametrize("mode", ["even", "random"])
async def test_a_sample_of_kept_frames_sends_its_events_as_stretches(
    project, set_dataset_row, mode
):
    """Evenly spaced or random frames count as a reduced frame rate does: each
    tagged kept frame lasts until the next kept frame, so the same frames give
    the same length whatever the kind of sample."""
    await set_dataset_row(project["ds"]["id"], video_status="ready", frame_count=300, fps=30.0)
    owner, ws_id, ds = project["owner"], project["ws"]["id"], project["ds"]["id"]
    r = await owner.post(
        f"/api/samples?dataset_id={ds}",
        {"name": mode, "sampling_mode": mode, "sampling_percent": 10},
    )
    assert r.status_code == 201, r.text
    sid = r.json()["id"]
    kept = sorted(r.json()["keyframes"]["frames"])
    assert len(kept) == 30
    if mode == "even":
        assert kept[:8] == [0, 10, 20, 30, 40, 50, 60, 70]
    bloody = await _event_label(owner, ws_id, "Bloody")
    done = await _event_label(owner, ws_id, "Finished")
    await saved_annotations(
        owner,
        sid,
        [tag(sid, bloody, f, f) for f in kept[3:6]] + [tag(sid, done, kept[6], kept[6])],
    )
    r = await owner.get(f"/api/insights?workspace_id={ws_id}")
    assert r.status_code == 200, r.text
    [sample] = [s for s in r.json()["samples"] if s["sample_id"] == sid]
    assert sample["events"] == [
        {"label_id": bloody, "start": kept[3], "end": kept[6] - 1},
        {"label_id": done, "start": kept[6], "end": kept[7] - 1},
    ]


async def test_a_full_rate_sample_sends_tags_with_a_gap_as_events_of_their_own(
    project, set_dataset_row
):
    """On a sample of every frame, tags of a label are one event only when
    they touch: tagged every 30th frame, each tag is an event."""
    await set_dataset_row(project["ds"]["id"], video_status="ready", frame_count=300, fps=30.0)
    owner, ws_id, ds = project["owner"], project["ws"]["id"], project["ds"]["id"]
    r = await owner.post(f"/api/samples?dataset_id={ds}", {"name": "Full video"})
    assert r.status_code == 201, r.text
    sid = r.json()["id"]
    bloody = await _event_label(owner, ws_id, "Bloody")
    done = await _event_label(owner, ws_id, "Finished")
    await saved_annotations(
        owner,
        sid,
        [tag(sid, bloody, f, f) for f in (0, 30, 60)]
        + [tag(sid, done, 90, 99), tag(sid, done, 100, 120)],
    )
    r = await owner.get(f"/api/insights?workspace_id={ws_id}")
    assert r.status_code == 200, r.text
    [sample] = [s for s in r.json()["samples"] if s["sample_id"] == sid]
    assert sample["events"] == [
        {"label_id": bloody, "start": 0, "end": 0},
        {"label_id": bloody, "start": 30, "end": 30},
        {"label_id": bloody, "start": 60, "end": 60},
        {"label_id": done, "start": 90, "end": 120},
    ]


def test_what_annotators_agree_on_is_combined_by_the_rule():
    """Two annotators: the same square on frame 5 (one object, not two), a
    square only the first drew on frame 6, events on 0 to 50 and 0 to 60, and
    the same text twice."""
    a, b = uuid.uuid4(), uuid.uuid4()
    square = [[0, 0], [100, 0], [100, 100], [0, 100]]

    def row(who, kind, frame, n, **kw):
        return _Row(
            TOOL if kind == AnnotationType.polygon else A,
            kind,
            frame,
            kw.get("start"),
            kw.get("end"),
            who,
            False,
            None,
            kw.get("points"),
            kw.get("text"),
            f"{who}-{n}",
        )

    rows = [
        row(a, AnnotationType.polygon, 5, 1, points=square),
        row(b, AnnotationType.polygon, 5, 2, points=square),
        row(a, AnnotationType.polygon, 6, 3, points=square),
        row(a, AnnotationType.tag, 0, 4, start=0, end=50),
        row(b, AnnotationType.tag, 0, 5, start=0, end=60),
        row(a, AnnotationType.text, 9, 6, start=9, end=9, text="Bleeding"),
        row(b, AnnotationType.text, 9, 7, start=9, end=9, text="Bleeding"),
    ]
    raters = sorted([a, b], key=str)
    both = agreed_rows(rows, raters, "majority", 0, 99, WorkBudget(10**9))
    shapes = [r for r in both if r.kind == AnnotationType.polygon]
    assert [r.frame for r in shapes] == [5]
    assert shape_area(AnnotationType.polygon, shapes[0].points) == 10_000
    assert [(r.start, r.end) for r in both if r.kind == AnnotationType.tag] == [(0, 50)]
    assert [r.text for r in both if r.kind == AnnotationType.text] == ["Bleeding"]
    anyone = agreed_rows(rows, raters, "union", 0, 99, WorkBudget(10**9))
    assert sorted(r.frame for r in anyone if r.kind == AnnotationType.polygon) == [5, 6]
    assert [(r.start, r.end) for r in anyone if r.kind == AnnotationType.tag] == [(0, 60)]


async def _two_annotators(project, make_user, add_member):
    owner, sid = project["owner"], project["sample"]["id"]
    a, b = await make_user("A"), await make_user("B")
    for u in (a, b):
        await add_member(owner, project["org"]["slug"], u, "annotator")
    r = await owner.put(f"/api/samples/{sid}/assignments", {"annotator_ids": [a.id, b.id]})
    assert r.status_code == 200, r.text
    return a, b


async def test_two_annotators_without_a_final_set_count_what_they_agree_on(
    project, make_user, add_member, make_label, set_dataset_row
):
    await set_dataset_row(project["ds"]["id"], frame_count=100, fps=25.0)
    owner, ws_id, sid = project["owner"], project["ws"]["id"], project["sample"]["id"]
    a, b = await _two_annotators(project, make_user, add_member)
    phase = await _event_label(owner, ws_id, "Phase")
    tool = (await make_label(owner, ws_id, name="Grasper"))["id"]
    square = [[0, 0], [100, 0], [100, 100], [0, 100]]
    await saved_annotations(
        a, sid, [tag(sid, phase, 0, 50), polygon_annotation(sid, tool, square, 5)]
    )
    await saved_annotations(
        b, sid, [tag(sid, phase, 0, 60), polygon_annotation(sid, tool, square, 5)]
    )
    data = (await owner.get(f"/api/insights?workspace_id={ws_id}")).json()
    [sample] = data["samples"]
    assert sample["layer"] == "agreed"
    # Majority of two: what both did.
    assert sample["events"] == [{"label_id": phase, "start": 0, "end": 50}]
    # The square both drew is one object.
    assert sample["objects"] == 1
    assert data["shapes"][tool]["objects"] == 1
    assert data["notes"] == []

    # The workspace's rule: union keeps what either did.
    r = await owner.patch(f"/api/workspaces/{ws_id}", {"overlap_rule": "union"})
    assert r.status_code == 200, r.text
    data = (await owner.get(f"/api/insights?workspace_id={ws_id}")).json()
    assert data["samples"][0]["events"] == [{"label_id": phase, "start": 0, "end": 60}]
    # The sample's own rule comes first.
    r = await owner.patch(f"/api/samples/{sid}", {"overlap_rule": "intersection"})
    assert r.status_code == 200, r.text
    data = (await owner.get(f"/api/insights?workspace_id={ws_id}")).json()
    assert data["samples"][0]["events"] == [{"label_id": phase, "start": 0, "end": 50}]

    # Only one of them has drawn: their work is read as it is.
    seen = (await b.get(f"/api/annotations?sample_id={sid}")).json()
    mine = [x["id"] for x in seen if x["created_by_id"] == b.id]
    await saved_annotations(b, sid, [], known_ids=mine)
    data = (await owner.get(f"/api/insights?workspace_id={ws_id}")).json()
    [sample] = data["samples"]
    assert sample["layer"] == "one"
    assert sample["events"][0]["end"] == 50


async def test_a_sample_too_large_or_too_late_to_combine_gets_a_note(
    project, make_user, add_member, set_dataset_row, monkeypatch
):
    await set_dataset_row(project["ds"]["id"], frame_count=100, fps=25.0)
    owner, ws_id, sid = project["owner"], project["ws"]["id"], project["sample"]["id"]
    a, b = await _two_annotators(project, make_user, add_member)
    phase = await _event_label(owner, ws_id, "Phase")
    await saved_annotations(a, sid, [tag(sid, phase, 0, 50)])
    await saved_annotations(b, sid, [tag(sid, phase, 0, 60)])
    monkeypatch.setattr(settings, "insights_combine_seconds", -1.0)
    data = (await owner.get(f"/api/insights?workspace_id={ws_id}")).json()
    assert data["samples"] == []
    assert [n["note"] for n in data["notes"]] == [insights_service.LATE]

    monkeypatch.setattr(settings, "insights_combine_seconds", 60.0)

    def too_large(*args):
        raise insights_service.AgreementTooLarge

    monkeypatch.setattr(insights_service, "agreed_rows", too_large)
    data = (await owner.get(f"/api/insights?workspace_id={ws_id}")).json()
    assert [n["note"] for n in data["notes"]] == [insights_service.TOO_LARGE]


async def test_what_annotators_agree_on_is_combined_once_while_unchanged(
    project, make_user, add_member, set_dataset_row, monkeypatch
):
    await set_dataset_row(project["ds"]["id"], frame_count=100, fps=25.0)
    owner, ws_id, sid = project["owner"], project["ws"]["id"], project["sample"]["id"]
    a, b = await _two_annotators(project, make_user, add_member)
    phase = await _event_label(owner, ws_id, "Phase")
    await saved_annotations(a, sid, [tag(sid, phase, 0, 50)])
    await saved_annotations(b, sid, [tag(sid, phase, 0, 60)])
    calls = []
    real = insights_service.agreed_rows

    def counted(*args):
        calls.append(1)
        return real(*args)

    monkeypatch.setattr(insights_service, "agreed_rows", counted)
    for _ in range(2):
        data = (await owner.get(f"/api/insights?workspace_id={ws_id}")).json()
    assert len(calls) == 1
    # A change is combined again.
    r = await save_whole_set(b, sid, [tag(sid, phase, 0, 40)])
    assert r.status_code == 200, r.text
    data = (await owner.get(f"/api/insights?workspace_id={ws_id}")).json()
    assert len(calls) == 2
    assert data["samples"][0]["events"] == [{"label_id": phase, "start": 0, "end": 40}]


async def test_one_dataset_at_a_time(project, set_dataset_row):
    owner, ws_id, sid = project["owner"], project["ws"]["id"], project["sample"]["id"]
    await set_dataset_row(project["ds"]["id"], frame_count=100, fps=25.0)
    r = await owner.post(f"/api/datasets?workspace_id={ws_id}", {"name": "Other"})
    assert r.status_code == 201, r.text
    other = r.json()["id"]
    await set_dataset_row(other, frame_count=100, fps=25.0)
    r = await owner.post(f"/api/samples?dataset_id={other}", {"name": "S2"})
    assert r.status_code == 201, r.text
    sid2 = r.json()["id"]
    phase = await _event_label(owner, ws_id, "Phase")
    await saved_annotations(owner, sid, [tag(sid, phase, 0, 10)])
    await saved_annotations(owner, sid2, [tag(sid2, phase, 0, 20)])
    every = (await owner.get(f"/api/insights?workspace_id={ws_id}")).json()
    assert sorted(s["sample_id"] for s in every["samples"]) == sorted([sid, sid2])
    one = (await owner.get(f"/api/insights?workspace_id={ws_id}&dataset_id={other}")).json()
    assert [s["sample_id"] for s in one["samples"]] == [sid2]
    # A dataset of another workspace gives nothing.
    elsewhere = (
        await owner.get(f"/api/insights?workspace_id={ws_id}&dataset_id={uuid.uuid4()}")
    ).json()
    assert elsewhere["samples"] == []


async def test_managers_only(project, make_user, add_member):
    annotator = await make_user("Ann")
    await add_member(project["owner"], project["org"]["slug"], annotator, "annotator")
    r = await annotator.get(f"/api/insights?workspace_id={project['ws']['id']}")
    assert r.status_code == 403


async def test_the_page_gets_objects_and_texts(project, make_label, set_dataset_row):
    await set_dataset_row(project["ds"]["id"], frame_count=1000, fps=25.0, width=1280, height=720)
    owner, ws_id, sid = project["owner"], project["ws"]["id"], project["sample"]["id"]
    tool = (await make_label(owner, ws_id, name="Grasper"))["id"]
    organ = (await make_label(owner, ws_id, name="Liver"))["id"]
    free = (await owner.post(f"/api/labels/free-text?workspace_id={ws_id}", {})).json()["id"]
    small = [[0, 0], [10, 0], [10, 10], [0, 10]]
    big = [[0, 0], [640, 0], [640, 360], [0, 360]]
    await saved_annotations(
        owner,
        sid,
        [
            polygon_annotation(sid, tool, small, 0),
            polygon_annotation(sid, tool, small, 25),
            polygon_annotation(sid, tool, small, 25, instance_id=2),
            polygon_annotation(sid, organ, big, 25),
            polygon_annotation(sid, organ, big, 50),
            {
                "sample_id": sid,
                "label_id": free,
                "frame_number": 100,
                "annotation_type": "text",
                "geometry": {
                    "points": [],
                    "frame_start": 100,
                    "frame_end": 149,
                    "text": "Moderate bleeding",
                },
            },
        ],
    )
    data = (await owner.get(f"/api/insights?workspace_id={ws_id}")).json()
    [sample] = data["samples"]
    assert sample["object_stretches"] == [
        {"label_id": tool, "start": 0, "end": 25},
        {"label_id": organ, "start": 25, "end": 50},
    ]
    assert sample["texts"] == [
        {"label_id": free, "start": 100, "end": 149, "text": "Moderate bleeding"}
    ]
    assert [lab["id"] for lab in data["text_labels"] if lab["free_text"]] == [free]
    g = data["shapes"][tool]
    assert (g["objects"], g["frames"], g["samples"], g["most_on_a_frame"]) == (3, 2, 1, 2)
    # 10 x 10 pixels: small. The liver covers a quarter of the image.
    assert g["small"] == 3
    assert data["shapes"][organ]["sizes"]["median"] == 0.25
    assert data["shapes"][organ]["small"] == 0
    # On frame 25 the tool and the liver are drawn together.
    assert g["together"] == {organ: 1}
    assert data["shapes"][organ]["together"] == {tool: 1}
    # The liver's box covers the top left quarter of the grid.
    grid = data["shapes"][organ]["grid"]
    assert data["image"] == {"width": 1280, "height": 720}
    assert len(grid) == 18
    assert len(grid[0]) == 32
    assert grid[0][0] == 2
    assert grid[8][15] == 2
    assert grid[17][31] == 0


async def test_each_sample_says_its_kind(project, set_dataset_row):
    """A sample of clips sends its clips, a sampled one how many frames it keeps
    and at what rate."""
    await set_dataset_row(project["ds"]["id"], frame_count=1000, fps=25.0)
    owner, ds = project["owner"], project["ds"]["id"]
    clips = (
        await owner.post(
            f"/api/samples?dataset_id={ds}",
            {"name": "Clips", "sample_type": "clips", "clips": [[0, 99], [500, 549]]},
        )
    ).json()
    sampled = (
        await owner.post(
            f"/api/samples?dataset_id={ds}",
            {"name": "Sampled", "sampling_mode": "fps", "sampling_fps": 1},
        )
    ).json()
    from src.models.sample import Sample
    from src.services.insights_service import kind_of

    async with async_session_factory() as db:
        a = kind_of(await db.get(Sample, uuid.UUID(clips["id"])))
        b = kind_of(await db.get(Sample, uuid.UUID(sampled["id"])))
    assert a == {
        "kind": "clips",
        "clips": [[0, 99], [500, 549]],
        "kept_frames": None,
        "kept_fps": None,
    }
    assert (b["kind"], b["kept_frames"], b["kept_fps"]) == ("keyframes", 40, 1.0)


async def test_ct_scans_show_where_objects_are_from_the_front_and_the_side(
    ct_project, make_label, set_dataset_row
):
    """A scan of 100 slices of 64 x 64 voxels, 2 mm across and 1 mm apart:
    128 mm wide, 100 mm long, so 25 rows of 4 slices. An organ in the top left
    of slices 0 to 49 (annotation pixels 0 to 360 across, 0 to 180 down, of
    720), and a second one of the same label on slice 10, on the right."""
    import json

    owner, ws_id, sid = ct_project["owner"], ct_project["ws"]["id"], ct_project["sample"]["id"]
    await set_dataset_row(
        ct_project["ds"]["id"],
        video_status="ready",
        hls_path="streams",
        media_kind="ct",
        frame_count=100,
        fps=1.0,
        width=64,
        height=64,
        scan_meta=json.dumps({"hounsfield": True, "shape": [100, 64, 64], "spacing": [2, 2, 1]}),
    )
    organ = (await make_label(owner, ws_id, name="Liver"))["id"]
    left = [[0, 0], [360, 0], [360, 180], [0, 180]]
    right = [[400, 0], [720, 0], [720, 180], [400, 180]]
    await saved_annotations(
        owner,
        sid,
        [polygon_annotation(sid, organ, left, f) for f in range(50)]
        + [polygon_annotation(sid, organ, right, 10, instance_id=2)],
    )
    data = (await owner.get(f"/api/insights?workspace_id={ws_id}")).json()
    assert data["scan"] == {
        "width_mm": 128.0,
        "depth_mm": 128.0,
        "height_mm": 100.0,
        "slices": [4] * 25,
    }
    side = data["shapes"][organ]["side"]
    front, profile = side["coronal"], side["sagittal"]
    assert (len(front), len(front[0])) == (25, 32)
    # Slices 0 to 3 in the top row, 48 and 49 in row 12, none below.
    assert front[0][0] == 4
    assert front[12][0] == 2
    assert front[13][0] == 0
    assert front[0][16] == 0
    # The second organ, on slice 10 only.
    assert front[2][20] == 1
    # From the side, both cover the top: a slice counts once.
    assert profile[2][0] == 4
    assert profile[0][7] == 4
    assert profile[0][8] == 0


async def test_slice_marks_of_a_ct_scan_join_only_when_they_touch(
    ct_project, make_label, set_dataset_row
):
    """On a scan, a slice left unmarked between two marks of a label is a slice
    without the finding, so the two marks are not joined as tags on a video
    are. Marks that touch, as when each slice is marked one by one, are one."""
    owner, ws_id, sid = ct_project["owner"], ct_project["ws"]["id"], ct_project["sample"]["id"]
    await set_dataset_row(
        ct_project["ds"]["id"], video_status="ready", media_kind="ct", frame_count=100, fps=1.0
    )
    cyst = await _event_label(owner, ws_id, "Cyst")
    await saved_annotations(
        owner,
        sid,
        [tag(sid, cyst, 10, 20), tag(sid, cyst, 40, 45)]
        + [tag(sid, cyst, f, f) for f in range(60, 66)],
    )
    r = await owner.get(f"/api/insights?workspace_id={ws_id}")
    assert r.status_code == 200, r.text
    [sample] = [s for s in r.json()["samples"] if s["sample_id"] == sid]
    assert sample["events"] == [
        {"label_id": cyst, "start": 10, "end": 20},
        {"label_id": cyst, "start": 40, "end": 45},
        {"label_id": cyst, "start": 60, "end": 65},
    ]


async def test_videos_have_no_side_views(project, make_label, set_dataset_row):
    await set_dataset_row(project["ds"]["id"], frame_count=100, fps=25.0, width=1280, height=720)
    owner, ws_id, sid = project["owner"], project["ws"]["id"], project["sample"]["id"]
    tool = (await make_label(owner, ws_id, name="Grasper"))["id"]
    await saved_annotations(owner, sid, [polygon_annotation(sid, tool, SQUARE, 3)])
    data = (await owner.get(f"/api/insights?workspace_id={ws_id}")).json()
    assert data["scan"] is None
    assert data["shapes"][tool]["side"] is None
