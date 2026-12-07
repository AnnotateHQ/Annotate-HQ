"""The final set: what review settles on, built from several annotators' work.

The pure rules first (consensus.py: grouping and combining by majority,
intersection or union), then the flow through the API: building the set, the
reviewer in charge of it, approval, and keeping the final set away from
annotators and agreement.
"""

import csv
import io
import json
import math
import zipfile

import pytest

from src.models.annotation import AnnotationSource
from src.services.agreement_math import WorkBudget
from src.services.consensus import (
    Piece,
    Tag,
    _area,
    combine_areas,
    combine_boxes,
    needed,
    plan,
)
from src.services.final_set_service import source_of_shapes
from tests.helpers import (
    final_annotations,
    finish_annotating,
    polygon_annotation,
    square,
    to_review,
    two_annotators,
)


def combine_outlines(outlines: list[list[list[float]]], k: int) -> list[list[list[float]]]:
    """The area covered by at least ``k`` of the outlines, each outline one
    contributor."""
    return combine_areas([[o] for o in outlines], k)


def _shape(aid, rater, frame, pts, kind="polygon", track=None, label="car", group=None):
    return Piece(aid, rater, frame, label, kind, tuple(tuple(p) for p in pts), track, group)


def _budget():
    return WorkBudget(10**9)


# ── rules ──


def test_how_many_annotators_each_rule_needs():
    assert needed("intersection", 3) == 3
    assert needed("majority", 3) == 2
    assert needed("majority", 2) == 2
    assert needed("majority", 4) == 3
    assert needed("union", 3) == 1


def test_combining_two_squares_by_each_rule():
    a, b = square(0, 0, 100), square(50, 0, 100)
    (union,) = combine_outlines([a, b], 1)
    (both,) = combine_outlines([a, b], 2)
    assert abs(_area(union)) == pytest.approx(15_000)
    assert abs(_area(both)) == pytest.approx(5_000)
    assert sorted(map(tuple, both)) == [(50, 0), (50, 100), (100, 0), (100, 100)]


def test_a_combined_outline_ends_where_the_outlines_end():
    """Two outlines both ending at y = 399.97 give a combined polygon that ends
    there too, not at 400.36 (the edge of the last whole-pixel band), below both."""
    a = [[249.49, 199.36], [399.32, 199.36], [399.32, 399.97], [249.49, 399.97]]
    b = [[250.0, 199.5], [399.0, 199.5], [399.0, 399.97], [250.0, 399.97]]
    for k in (1, 2):
        (ring,) = combine_outlines([a, b], k)
        assert max(y for _x, y in ring) <= 399.97 + 1e-9
        assert min(y for _x, y in ring) >= 199.36 - 1e-9


def test_majority_of_three_is_where_two_overlap():
    shapes = [square(0, 0, 90), square(30, 0, 90), square(60, 0, 90)]
    (majority,) = combine_outlines(shapes, 2)
    # Covered by at least two: x from 30 to 120.
    assert abs(_area(majority)) == pytest.approx(90 * 90)


def test_pieces_apart_stay_apart_and_a_hole_is_filled():
    apart = combine_outlines([square(0, 0, 10), square(20, 0, 10)], 1)
    assert len(apart) == 2
    ring = [
        [0, 0],
        [30, 0],
        [30, 30],
        [0, 30],
        [0, 0],
        [10, 10],
        [10, 20],
        [20, 20],
        [20, 10],
        [10, 10],
    ]
    (filled,) = combine_outlines([ring], 1)
    assert abs(_area(filled)) == pytest.approx(900)


def test_a_round_shape_survives_combining_closely():
    circle = [
        [50 + 40 * math.cos(t / 40 * 2 * math.pi), 50 + 40 * math.sin(t / 40 * 2 * math.pi)]
        for t in range(40)
    ]
    (out,) = combine_outlines([circle], 1)
    assert abs(_area(out)) == pytest.approx(abs(_area(circle)), rel=0.02)
    assert len(out) < 80


def test_boxes_stay_boxes():
    boxes = [(0, 0, 10, 10), (5, 5, 15, 15)]
    assert combine_boxes(boxes, 2) == [5, 5, 10, 10]
    assert combine_boxes(boxes, 1) == [0, 0, 15, 15]
    assert combine_boxes([(0, 0, 1, 1), (5, 5, 6, 6)], 2) is None


def test_each_rule_on_two_annotators():
    """Two annotators drew one car nearly alike, and one of them drew a second
    car nobody else drew."""
    shapes = [
        _shape("a1", 0, 0, square(0, 0, 100)),
        _shape("b1", 1, 0, square(10, 0, 100)),
        _shape("a2", 0, 0, square(300, 300, 50)),
    ]
    # Majority of two is both of them, as intersection: the area both drew;
    # the car only one drew is left out.
    for rule in ("majority", "intersection"):
        p = plan(shapes, [], 2, rule, _budget())
        assert [(f.rule, sorted(f.sources)) for f in p.shapes] == [(rule, ["a1", "b1"])]
        assert round(abs(_area(p.shapes[0].points))) == 9_000
    # Union: everything either drew.
    p = plan(shapes, [], 2, "union", _budget())
    assert sorted(round(abs(_area(f.points))) for f in p.shapes) == [2_500, 11_000]


def test_majority_of_three_keeps_what_two_covered():
    shapes = [
        _shape("a", 0, 0, square(0, 0, 90)),
        _shape("b", 1, 0, square(30, 0, 90)),
        _shape("c", 2, 0, square(60, 0, 90)),
        _shape("d", 2, 0, square(500, 500, 40)),  # only the third annotator
    ]
    p = plan(shapes, [], 3, "majority", _budget())
    assert len(p.shapes) == 1
    assert round(abs(_area(p.shapes[0].points))) == 90 * 90
    # Intersection of three: x from 60 to 90.
    p = plan(shapes, [], 3, "intersection", _budget())
    assert [round(abs(_area(f.points))) for f in p.shapes] == [30 * 90]


def test_drawings_with_nothing_in_common_give_nothing_by_intersection():
    shapes = [
        _shape("a", 0, 0, square(0, 0, 100)),
        _shape("b", 1, 0, square(500, 0, 100)),
    ]
    assert plan(shapes, [], 2, "intersection", _budget()).shapes == []
    assert len(plan(shapes, [], 2, "union", _budget()).shapes) == 2


def test_an_object_drawn_in_pieces_is_one_object():
    """Propagation writes one polygon per piece of an object, on one track.
    Both pieces are that annotator's one drawing of it, combined as one."""
    left, right = square(0, 0, 40), square(60, 0, 40)
    pieces = [
        _shape(f"a{f}-{n}", 0, f, sq, track="TA")
        for f in range(5)
        for n, sq in enumerate((left, right))
    ]
    # The other annotator drew the same object as one outline around both:
    # one object in the final set (union), its pieces under one key.
    whole = [_shape(f"b{f}", 1, f, [[0, 0], [100, 0], [100, 40], [0, 40]]) for f in range(5)]
    p = plan(pieces + whole, [], 2, "union", _budget())
    assert len({f.object_key for f in p.shapes}) == 1
    assert {round(abs(_area(f.points))) for f in p.shapes} == {4000}
    # Intersection: the two pieces, still one object.
    p = plan(pieces + whole, [], 2, "intersection", _budget())
    assert len({f.object_key for f in p.shapes}) == 1
    assert {round(abs(_area(f.points))) for f in p.shapes} == {1600}


def test_a_final_object_keeps_one_track_across_frames():
    """A tracked object by one annotator, drawn on one of its frames by the
    other too: one final track on every frame, not a new one where the
    second annotator joined."""
    pieces = [_shape(f"a{f}", 0, f, square(0, 0, 50), track="TA") for f in range(3)]
    pieces.append(_shape("b1", 1, 1, square(2, 0, 50), track="TB"))
    p = plan(pieces, [], 2, "union", _budget())
    assert sorted(f.frame for f in p.shapes) == [0, 1, 2]
    assert len({f.track for f in p.shapes}) == 1
    assert len({f.object_key for f in p.shapes}) == 1
    # Intersection keeps only the frame both drew.
    p = plan(pieces, [], 2, "intersection", _budget())
    assert [f.frame for f in p.shapes] == [1]


def test_events_by_rule():
    tags = [Tag("t1", 0, "mov", 0, 9), Tag("t2", 1, "mov", 0, 4), Tag("t3", 2, "mov", 3, 6)]
    p = plan([], tags, 3, "majority", _budget())
    assert [(t.first, t.last) for t in p.tags] == [(0, 6)]
    p = plan([], tags, 3, "intersection", _budget())
    assert [(t.first, t.last) for t in p.tags] == [(3, 4)]
    p = plan([], tags, 3, "union", _budget())
    assert [(t.first, t.last) for t in p.tags] == [(0, 9)]
    assert sorted(p.tags[0].sources) == ["t1", "t2", "t3"]


def test_points_meet_by_distance():
    shapes = [
        _shape("a", 0, 0, [[100, 100]], kind="point"),
        _shape("b", 1, 0, [[104, 103]], kind="point"),
    ]
    p = plan(shapes, [], 2, "majority", _budget())
    assert [(f.kind, f.points) for f in p.shapes] == [("point", [[102.0, 101.5]])]


def test_lines_meet_by_how_far_apart_they_run():
    """Two lines crossing in an X are two lines, however much the boxes round
    them overlap; the same line drawn a few pixels off is one."""
    cross = [
        _shape("a", 0, 0, [[0, 0], [100, 100]], kind="polyline"),
        _shape("b", 1, 0, [[0, 100], [100, 0]], kind="polyline"),
    ]
    p = plan(cross, [], 2, "intersection", _budget())
    assert p.shapes == []
    assert len(plan(cross, [], 2, "union", _budget()).shapes) == 2
    flat = [
        _shape("a", 0, 0, [[0, 50], [300, 50]], kind="polyline"),
        _shape("b", 1, 0, [[3, 53], [302, 52]], kind="polyline"),
    ]
    p = plan(flat, [], 2, "intersection", _budget())
    assert len(p.shapes) == 1


def test_two_objects_crossing_stay_two_tracks():
    """Two people cross; on the frame where they meet, one annotator's track
    of the first is grouped with the other's track of the second. Joined,
    both people would be one final object."""
    shapes = []
    for f in range(6):
        x1, x2 = f * 40, 200 - f * 40  # they pass each other at frame 2-3
        shapes += [
            _shape(f"a1-{f}", 0, f, square(x1, 0, 60), track="A1"),
            _shape(f"a2-{f}", 0, f, square(x2, 0, 60), track="A2"),
            _shape(f"b1-{f}", 1, f, square(x1 + 2, 0, 60), track="B1"),
            _shape(f"b2-{f}", 1, f, square(x2 + 2, 0, 60), track="B2"),
        ]
    p = plan(shapes, [], 2, "union", _budget())
    per_frame: dict[int, set] = {}
    for f in p.shapes:
        per_frame.setdefault(f.frame, set()).add(f.track)
    # Wherever the two show as two shapes, they are two tracks.
    for frame, tracks in per_frame.items():
        shown = [f for f in p.shapes if f.frame == frame]
        assert len(tracks) == len(shown), (frame, tracks)
    assert len({f.track for f in p.shapes}) == 2


def test_one_object_is_in_one_place_on_a_frame():
    """Rater A's box stays put; rater B's (the same track) drifts away on the
    last frame. Union keeps both boxes there, but not as one object."""
    shapes = [_shape(f"a{f}", 0, f, square(0, 0, 100), track="TA") for f in range(3)]
    shapes += [_shape(f"b{f}", 1, f, square(2, 0, 100), track="TB") for f in range(2)]
    shapes.append(_shape("b2", 1, 2, square(500, 0, 100), track="TB"))
    p = plan(shapes, [], 2, "union", _budget())
    last = [f for f in p.shapes if f.frame == 2]
    assert len(last) == 2
    assert len({f.track for f in last}) == 2
    assert len({f.object_key for f in last}) == 2


# ── through the API ──


async def _box(actor, sid, label, x, frame=0):
    r = await actor.post(
        "/api/annotations",
        {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": frame,
            "annotation_type": "bounding_box",
            "geometry": {"points": [[x, 0], [x + 100, 0], [x + 100, 100], [x, 100]]},
        },
    )
    assert r.status_code == 201, r.text
    return r.json()


async def _tag(actor, sid, label, frame):
    r = await actor.post(
        "/api/annotations",
        {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": frame,
            "annotation_type": "tag",
            "geometry": {"points": []},
        },
    )
    assert r.status_code == 201, r.text
    return r.json()


async def test_build_and_approve(project, make_user, add_member, make_label):
    owner, a1, a2, rev, sid, label = await two_annotators(
        project, make_user, add_member, make_label
    )
    await _box(a1, sid, label, 0)
    await _box(a2, sid, label, 5)  # the same box, a little off
    await _box(a1, sid, label, 400)  # only Ann One drew this one
    await to_review(owner, sid)

    r = await rev.post(f"/api/samples/{sid}/final/build", {})
    assert r.status_code == 200, r.text
    body = r.json()
    # Majority of two is both: the area both drew; Ann One's other box is out.
    assert body["rule"] == "majority"
    assert body["workspace_rule"] == "majority"
    assert body["sample_rule"] is None
    assert body["result"] == {"rule": "majority", "annotators": 2, "shapes": 1, "events": 0}
    assert (body["final_shapes"], body["final_events"]) == (1, 0)

    # The reviewer's editor sees the final set as theirs.
    (final,) = await final_annotations(rev, sid)
    assert final["created_by_id"] == rev.id
    assert sorted({p[0] for p in final["geometry"]["points"]}) == [5, 100]

    r = await rev.put(f"/api/samples/{sid}/status", {"status": "approved"})
    assert r.status_code == 200, r.text


async def test_events_are_combined_by_the_rule(project, make_user, add_member, make_label):
    owner, a1, a2, rev, sid, _label = await two_annotators(
        project, make_user, add_member, make_label
    )
    moving = (
        await owner.post(
            "/api/labels",
            {
                "workspace_id": project["ws"]["id"],
                "name": "Moving",
                "color": "#00ff00",
                "label_type": "event",
            },
        )
    ).json()
    for f in (0, 1, 2):
        await _tag(a1, sid, moving, f)
    for f in (1, 2, 3):
        await _tag(a2, sid, moving, f)

    async def tagged(rule, rebuild):
        r = await owner.patch(f"/api/samples/{sid}", {"overlap_rule": rule})
        assert r.status_code == 200, r.text
        body = (await rev.post(f"/api/samples/{sid}/final/build", {"rebuild": rebuild})).json()
        assert body["rule"] == rule
        frames = set()
        for t in await final_annotations(rev, sid):
            first = t["geometry"].get("frame_start", t["frame_number"])
            last = t["geometry"].get("frame_end", t["frame_number"])
            frames |= set(range(first, last + 1))
        return frames

    assert await tagged("intersection", False) == {1, 2}
    assert await tagged("union", True) == {0, 1, 2, 3}
    assert await tagged("majority", True) == {1, 2}


async def test_the_final_set_stays_away_from_annotators_and_agreement(
    project, make_user, add_member, make_label
):
    owner, a1, a2, rev, sid, label = await two_annotators(
        project, make_user, add_member, make_label
    )
    await _box(a1, sid, label, 0)
    await _box(a2, sid, label, 5)
    # Built by a manager who is not the sample's reviewer: agreement leaves
    # reviewers out anyway, so only the final set's own rule keeps the
    # manager's final rows from counting as a third annotator.
    assert (await owner.post(f"/api/samples/{sid}/final/build", {})).status_code == 200

    seen = (await a1.get(f"/api/annotations?sample_id={sid}")).json()
    assert len(seen) == 1
    assert not seen[0]["is_final"]
    assert (await a1.get(f"/api/samples/{sid}/final")).status_code == 403
    assert (await a1.post(f"/api/samples/{sid}/final/build", {})).status_code == 403

    agreement = (await rev.get(f"/api/agreement/{sid}")).json()
    assert agreement["annotator_count"] == 2

    # An annotator cannot make anything final.
    r = await a1.post(
        "/api/annotations",
        {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": 1,
            "annotation_type": "point",
            "geometry": {"points": [[1, 1]]},
            "is_final": True,
        },
    )
    assert r.status_code == 403


async def test_a_save_that_does_not_mention_the_final_set_keeps_it(
    project, make_user, add_member, make_label
):
    """An editor that knows nothing of is_final sends its rows back without
    it; that must not take them out of the final set."""
    _owner, a1, a2, rev, sid, label = await two_annotators(
        project, make_user, add_member, make_label
    )
    await _box(a1, sid, label, 0)
    await _box(a2, sid, label, 5)
    await rev.post(f"/api/samples/{sid}/final/build", {})
    finals = await final_annotations(rev, sid)
    payload = [
        {
            "id": a["id"],
            "sample_id": sid,
            "label_id": a["label_id"],
            "frame_number": a["frame_number"],
            "annotation_type": a["annotation_type"],
            "geometry": a["geometry"],
        }
        for a in finals
    ]
    r = await rev.put(
        f"/api/annotations/save/{sid}",
        {"annotations": payload, "known_ids": [a["id"] for a in finals]},
    )
    assert r.status_code == 200, r.text
    assert all(a["is_final"] for a in r.json())


async def test_each_rule_and_a_samples_own(project, make_user, add_member, make_label):
    owner, a1, a2, _, sid, label = await two_annotators(
        project, make_user, add_member, make_label, reviewer=False
    )
    a3 = await make_user("Ann Three")
    await add_member(owner, project["org"]["slug"], a3, "annotator")
    await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a1.id, a2.id, a3.id], "reviewer_ids": []},
    )
    await _box(a1, sid, label, 0)
    await _box(a2, sid, label, 10)
    await _box(a3, sid, label, 900)  # nobody else drew this one

    # Majority (the default) of three is two: covered by both, x 10 to 100.
    body = (await owner.post(f"/api/samples/{sid}/final/build", {})).json()
    assert body["rule"] == "majority"
    assert body["result"]["shapes"] == 1
    (final,) = await final_annotations(owner, sid)
    assert final["annotation_type"] == "bounding_box"
    assert sorted({p[0] for p in final["geometry"]["points"]}) == [10, 100]

    # The workspace's rule changes it, on the next build.
    r = await owner.patch(f"/api/workspaces/{project['ws']['id']}", {"overlap_rule": "union"})
    assert r.status_code == 200, r.text
    assert r.json()["overlap_rule"] == "union"
    # Until then, the set keeps the rule it was built with and reports it. A
    # rule change alone does not make the set out of date; only changed work does.
    body = (await owner.get(f"/api/samples/{sid}/final")).json()
    assert (body["rule"], body["built_rule"], body["stale"]) == ("union", "majority", False)
    body = (await owner.post(f"/api/samples/{sid}/final/build", {"rebuild": True})).json()
    assert (body["built_rule"], body["stale"]) == ("union", False)
    assert (body["rule"], body["workspace_rule"], body["result"]["shapes"]) == ("union", "union", 2)

    # A sample can have a rule of its own, and go back to the workspace's.
    r = await owner.patch(f"/api/samples/{sid}", {"overlap_rule": "intersection"})
    assert r.status_code == 200, r.text
    body = (await owner.post(f"/api/samples/{sid}/final/build", {"rebuild": True})).json()
    assert (body["rule"], body["sample_rule"], body["workspace_rule"]) == (
        "intersection",
        "intersection",
        "union",
    )
    assert body["result"]["shapes"] == 0  # nothing all three drew
    r = await owner.patch(f"/api/samples/{sid}", {"overlap_rule": None})
    assert r.status_code == 200, r.text
    body = (await owner.get(f"/api/samples/{sid}/final")).json()
    assert (body["rule"], body["sample_rule"]) == ("union", None)
    assert (body["built_rule"], body["stale"]) == ("intersection", False)


async def test_another_reviewer_takes_the_final_set_over(
    project, make_user, add_member, make_label
):
    owner, a1, a2, rev, sid, label = await two_annotators(
        project, make_user, add_member, make_label
    )
    await _box(a1, sid, label, 0)
    await _box(a2, sid, label, 5)
    await rev.post(f"/api/samples/{sid}/final/build", {})
    r = await owner.post(f"/api/samples/{sid}/final/claim", {})
    assert r.status_code == 200, r.text
    assert r.json()["holder_id"] == owner.id
    finals = await final_annotations(owner, sid)
    assert finals
    assert all(a["created_by_id"] == owner.id for a in finals)


async def test_a_sample_with_no_final_set_built_can_be_approved(project):
    owner, sid = project["owner"], project["sample"]["id"]
    await to_review(owner, sid)
    r = await owner.put(f"/api/samples/{sid}/status", {"status": "approved"})
    assert r.status_code == 200, r.text


async def test_the_export_gives_the_final_set_or_every_layer(
    project, make_user, add_member, make_label, set_dataset_row
):
    owner, a1, a2, rev, sid, label = await two_annotators(
        project, make_user, add_member, make_label
    )
    await _box(a1, sid, label, 0)
    await _box(a2, sid, label, 5)
    await set_dataset_row(project["ds"]["id"], width=1920, height=1080)

    # Nothing built yet: the final set is empty, and the file states it is not built.
    coco = (await rev.get(f"/api/exports/sample/{sid}/coco?content=final")).json()
    assert coco["annotations"] == []
    assert coco["info"]["final_set"]["built"] is False

    await rev.post(f"/api/samples/{sid}/final/build", {})
    coco = (await rev.get(f"/api/exports/sample/{sid}/coco?content=final")).json()
    assert len(coco["annotations"]) == 1
    assert coco["annotations"][0]["final"] is True
    assert coco["info"]["content"] == "final"
    assert coco["info"]["final_set"] == {
        **coco["info"]["final_set"],
        "built": True,
        "rule": "majority",
    }

    every = (await rev.get(f"/api/exports/sample/{sid}/coco")).json()
    assert sorted(a["final"] for a in every["annotations"]) == [False, False, True]

    # The dataset ZIP takes the same choice, and lists which samples' final
    # sets are built.
    r = await owner.get(f"/api/exports/{project['ds']['id']}/download?content=final")
    assert r.status_code == 200, r.text
    zf = zipfile.ZipFile(io.BytesIO(r.content))
    names = set(zf.namelist())
    assert {"final_set_status.csv", "README.txt"} <= names
    rows = list(csv.DictReader(io.StringIO(zf.read("final_set_status.csv").decode())))
    (row,) = [x for x in rows if x["sample_id"] == sid]
    assert (row["final_set_built"], row["rule"]) == ("yes", "majority")
    (entry,) = names - {"final_set_status.csv", "README.txt"}
    assert len(json.loads(zf.read(entry))["annotations"]) == 1


async def test_only_the_reviewer_in_charge_adds_to_the_final_set(
    project, make_user, add_member, make_label
):
    """Two reviewers each adding their own final rows would split the set in
    two, and the export would contain objects twice. So only the reviewer in
    charge of the set adds to it, and a second reviewer takes it over first."""
    owner, a1, a2, rev, sid, label = await two_annotators(
        project, make_user, add_member, make_label
    )
    await _box(a1, sid, label, 0)
    await _box(a2, sid, label, 5)
    await rev.post(f"/api/samples/{sid}/final/build", {})

    new_final = {
        "sample_id": sid,
        "label_id": label["id"],
        "frame_number": 3,
        "annotation_type": "point",
        "geometry": {"points": [[5, 5]]},
        "is_final": True,
    }
    r = await owner.post("/api/annotations", new_final)
    assert r.status_code == 403
    assert "is editing this sample's final set" in r.text
    assert (await rev.post("/api/annotations", new_final)).status_code == 201

    # A final row is edited by the person in charge of the set, never corrected
    # by someone else.
    final = (await final_annotations(rev, sid))[0]
    r = await owner.post(
        "/api/annotations",
        {**new_final, "is_final": False, "adjudicates_id": final["id"]},
    )
    assert r.status_code == 400
    assert "can't be corrected" in r.text


async def test_an_approved_samples_final_set_stays_as_approved(
    project, make_user, add_member, make_label
):
    owner, a1, a2, rev, sid, label = await two_annotators(
        project, make_user, add_member, make_label
    )
    await _box(a1, sid, label, 0)
    await _box(a2, sid, label, 5)
    await to_review(owner, sid)
    await rev.post(f"/api/samples/{sid}/final/build", {})
    assert (await rev.put(f"/api/samples/{sid}/status", {"status": "approved"})).status_code == 200
    r = await rev.post(f"/api/samples/{sid}/final/build", {"rebuild": True})
    assert r.status_code == 409
    assert "approved" in r.text


async def test_a_manager_annotating_the_sample_works_blind(
    project, make_user, add_member, make_label
):
    """A manager assigned to annotate sees no final set, as they see no other layer."""
    owner, a1, _a2, rev, sid, label = await two_annotators(
        project, make_user, add_member, make_label
    )
    await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a1.id, owner.id], "reviewer_ids": [rev.id]},
    )
    await _box(a1, sid, label, 0)
    await _box(owner, sid, label, 5)
    assert (await owner.post(f"/api/samples/{sid}/final/build", {})).status_code == 403
    await rev.post(f"/api/samples/{sid}/final/build", {})
    seen = (await owner.get(f"/api/annotations?sample_id={sid}")).json()
    assert len(seen) == 1
    assert not seen[0]["is_final"]
    # Nor through anything else that shows the sample's other work.
    for path in (
        f"/api/exports/sample/{sid}/coco",
        f"/api/agreement/{sid}",
        f"/api/agreement/{sid}/annotators",
    ):
        assert (await owner.get(path)).status_code == 403, path
    logs = (await owner.get(f"/api/samples/{sid}/time-logs")).json()
    assert all(row["user_id"] == owner.id for row in logs)
    # And their work is locked under review like any annotator's. The manager,
    # as an annotator, moves the sample to completed; the reviewer starts the
    # review.
    await finish_annotating(sid)
    for who, status in ((owner, "in_progress"), (owner, "completed"), (rev, "review")):
        r = await who.put(f"/api/samples/{sid}/status", {"status": status})
        assert r.status_code == 200, r.text
    r = await owner.post(
        "/api/annotations",
        {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": 1,
            "annotation_type": "bounding_box",
            "geometry": {"points": [[0, 0], [10, 0], [10, 10], [0, 10]]},
        },
    )
    assert r.status_code == 409, r.text


async def test_an_approved_final_set_is_not_changed_by_saves_or_edits(
    project, make_user, add_member, make_label
):
    owner, a1, a2, rev, sid, label = await two_annotators(
        project, make_user, add_member, make_label
    )
    await _box(a1, sid, label, 0)
    await _box(a2, sid, label, 5)
    await to_review(owner, sid)
    await rev.post(f"/api/samples/{sid}/final/build", {})
    assert (await rev.put(f"/api/samples/{sid}/status", {"status": "approved"})).status_code == 200
    (final,) = [
        a for a in (await rev.get(f"/api/annotations?sample_id={sid}")).json() if a["is_final"]
    ]

    # Deleted by a save that leaves it out, or on its own.
    r = await rev.put(
        f"/api/annotations/save/{sid}", {"annotations": [], "known_ids": [final["id"]]}
    )
    assert r.status_code == 409
    assert "approved" in r.text
    r = await rev.delete(f"/api/annotations/{final['id']}")
    assert r.status_code == 409
    # Reshaped.
    moved = {
        "id": final["id"],
        "sample_id": sid,
        "label_id": final["label_id"],
        "frame_number": final["frame_number"],
        "annotation_type": final["annotation_type"],
        "geometry": {"points": [[0, 0], [50, 0], [50, 50], [0, 50]]},
        "source": final["source"],
        "track_id": final["track_id"],
        "group_id": final["group_id"],
        "instance_id": final["instance_id"],
        "is_final": True,
    }
    r = await rev.put(
        f"/api/annotations/save/{sid}", {"annotations": [moved], "known_ids": [final["id"]]}
    )
    assert r.status_code == 409
    # Named twice, the second entry would be a new row: an addition, refused.
    same = {**moved, "geometry": final["geometry"]}
    r = await rev.put(
        f"/api/annotations/save/{sid}",
        {"annotations": [same, same], "known_ids": [final["id"]]},
    )
    assert r.status_code == 409
    assert len(await final_annotations(rev, sid)) == 1
    # Saved as it is, refused all the same: nothing is saved on an approved sample.
    r = await rev.put(
        f"/api/annotations/save/{sid}", {"annotations": [same], "known_ids": [final["id"]]}
    )
    assert r.status_code == 409, r.text
    assert len(await final_annotations(rev, sid)) == 1


async def test_approval_waits_for_a_final_set_built_from_the_work_as_it_is(
    project, make_user, add_member, make_label
):
    """Built, then sent back: what the annotators change afterwards is not in
    the final set, so approval waits for a new build. Approving the old set
    would vouch for work nobody reviewed."""
    owner, a1, a2, rev, sid, label = await two_annotators(
        project, make_user, add_member, make_label
    )
    await _box(a1, sid, label, 0)
    await _box(a2, sid, label, 5)
    await to_review(owner, sid)
    await rev.post(f"/api/samples/{sid}/final/build", {})
    assert (await rev.get(f"/api/samples/{sid}/final")).json()["stale"] is False

    assert (
        await rev.put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    ).status_code == 200
    await _box(a2, sid, label, 600, frame=3)
    await finish_annotating(sid)  # sent back: they finish again
    assert (
        await owner.put(f"/api/samples/{sid}/status", {"status": "completed"})
    ).status_code == 200
    assert (await rev.put(f"/api/samples/{sid}/status", {"status": "review"})).status_code == 200

    assert (await rev.get(f"/api/samples/{sid}/final")).json()["stale"] is True
    r = await rev.put(f"/api/samples/{sid}/status", {"status": "approved"})
    assert r.status_code == 409
    assert "changed after the final set was built" in r.text

    body = (await rev.post(f"/api/samples/{sid}/final/build", {"rebuild": True})).json()
    assert body["stale"] is False
    assert (await rev.put(f"/api/samples/{sid}/status", {"status": "approved"})).status_code == 200


async def test_the_raters_are_the_assigned_annotators(project, make_user, add_member, make_label):
    """An assigned annotator who drew nothing still counts (a majority of two
    is both of them, so nothing is in the final set without them); a
    manager's own drawing on the sample does not make them an annotator."""
    owner, a1, a2, rev, sid, label = await two_annotators(
        project, make_user, add_member, make_label
    )
    await _box(a1, sid, label, 0)
    await _box(owner, sid, label, 2)  # the manager, not assigned
    body = (await rev.post(f"/api/samples/{sid}/final/build", {})).json()
    assert body["result"]["annotators"] == 2
    assert body["result"]["shapes"] == 0
    drawn = {a["id"]: a["annotations"] for a in body["annotators"]}
    assert drawn == {a1.id: 1, a2.id: 0}


async def test_the_summary_names_the_labels_the_rule_keeps_nothing_of(
    project, make_user, add_member, make_label
):
    """A label drawn by fewer annotators than the rule needs comes out empty;
    the summary names it, with how many drew it and who drew none. A label
    nobody drew is not listed, and nothing is under the union."""
    owner, a1, a2, _, sid, liver = await two_annotators(
        project, make_user, add_member, make_label, reviewer=False
    )
    a3 = await make_user("Ann Three")
    await add_member(owner, project["org"]["slug"], a3, "annotator")
    await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a1.id, a2.id, a3.id], "reviewer_ids": []},
    )
    ws = project["ws"]["id"]
    spleen = await make_label(owner, ws, "Spleen")
    kidney = await make_label(owner, ws, "Kidney")
    await make_label(owner, ws, "Bladder")  # nobody drew it
    moving = (
        await owner.post(
            "/api/labels",
            {"workspace_id": ws, "name": "Moving", "color": "#00ff00", "label_type": "event"},
        )
    ).json()
    for a in (a1, a2, a3):
        await _box(a, sid, liver, 0)
    await _box(a1, sid, spleen, 0)
    await _box(a2, sid, spleen, 0)
    await _box(a1, sid, kidney, 0)
    await _tag(a3, sid, moving, 4)

    async def short(rule):
        r = await owner.patch(f"/api/samples/{sid}", {"overlap_rule": rule})
        assert r.status_code == 200, r.text
        return (await owner.get(f"/api/samples/{sid}/final")).json()["short_labels"]

    # Majority of three is two.
    assert await short("majority") == [
        {"label": "Kidney", "drawn_by": 1, "missing": ["Ann Three", "Ann Two"]},
        {"label": "Moving", "drawn_by": 1, "missing": ["Ann One", "Ann Two"]},
    ]
    # The intersection needs all three. Labels come in the order of the
    # Labels list, where a new label goes last.
    assert await short("intersection") == [
        {"label": "Spleen", "drawn_by": 2, "missing": ["Ann Three"]},
        {"label": "Kidney", "drawn_by": 1, "missing": ["Ann Three", "Ann Two"]},
        {"label": "Moving", "drawn_by": 1, "missing": ["Ann One", "Ann Two"]},
    ]
    assert await short("union") == []


async def test_a_set_someone_is_in_charge_of_is_not_rebuilt_by_another(
    project, make_user, add_member, make_label
):
    owner, a1, a2, rev, sid, label = await two_annotators(
        project, make_user, add_member, make_label
    )
    await _box(a1, sid, label, 0)
    await _box(a2, sid, label, 5)
    assert (await rev.post(f"/api/samples/{sid}/final/build", {})).status_code == 200

    # A first build sent from a page that had not seen the reviewer's build.
    r = await owner.post(f"/api/samples/{sid}/final/build", {})
    assert r.status_code == 409
    assert "built the final set in the meantime" in r.text
    r = await owner.post(f"/api/samples/{sid}/final/build", {"rebuild": True})
    assert r.status_code == 409
    assert "Take it over" in r.text

    assert (await owner.post(f"/api/samples/{sid}/final/claim", {})).status_code == 200
    r = await owner.post(f"/api/samples/{sid}/final/build", {"rebuild": True})
    assert r.status_code == 200, r.text


async def test_a_forced_save_does_not_bring_back_a_rebuilt_final_set(
    project, make_user, add_member, make_label
):
    _owner, a1, a2, rev, sid, label = await two_annotators(
        project, make_user, add_member, make_label
    )
    await _box(a1, sid, label, 0)
    await _box(a2, sid, label, 5)
    await rev.post(f"/api/samples/{sid}/final/build", {})
    (old,) = [
        a for a in (await rev.get(f"/api/annotations?sample_id={sid}")).json() if a["is_final"]
    ]
    await rev.post(f"/api/samples/{sid}/final/build", {"rebuild": True})
    stale = {
        "id": old["id"],
        "sample_id": sid,
        "label_id": old["label_id"],
        "frame_number": old["frame_number"],
        "annotation_type": old["annotation_type"],
        "geometry": old["geometry"],
        "is_final": True,
        "base_updated_at": old["updated_at"],
    }
    r = await rev.put(
        f"/api/annotations/save/{sid}",
        {"annotations": [stale], "known_ids": [old["id"]], "force": True},
    )
    assert r.status_code == 403
    assert "changed since this page loaded it" in r.text
    finals = [
        a for a in (await rev.get(f"/api/annotations?sample_id={sid}")).json() if a["is_final"]
    ]
    assert len(finals) == 1
    assert finals[0]["id"] != old["id"]


async def test_someone_annotating_the_sample_cannot_write_its_final_set(
    project, make_user, add_member, make_label
):
    """A manager assigned to annotate works blind: they cannot write final
    rows, whoever is in charge of the set."""
    owner, a1, _a2, rev, sid, label = await two_annotators(
        project, make_user, add_member, make_label
    )
    await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a1.id, owner.id], "reviewer_ids": [rev.id]},
    )
    r = await owner.post(
        "/api/annotations",
        {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": 0,
            "annotation_type": "point",
            "geometry": {"points": [[5, 5]]},
            "is_final": True,
        },
    )
    assert r.status_code == 403


# ── Drawing order: the shape drawn last wins in a 3D mask ──


async def test_overlapping_shapes_are_painted_in_the_order_drawn(
    project, make_user, add_member, make_label, set_dataset_row
):
    """A big organ, then a small tumour inside it, drawn on 12 frames and
    saved at once by two annotators: the tumour is on top on every frame, in
    the export and in the mask made from it, and in the final set built (and
    built again) from their work, rather than whichever shape's random id
    sorts last."""
    from src.services.scan_export import label_volume

    owner, a1, a2, rev, sid, organ = await two_annotators(
        project, make_user, add_member, make_label
    )
    tumour = await make_label(owner, project["ws"]["id"], "tumour", "#00ff00")
    await set_dataset_row(project["ds"]["id"], width=1280, height=720, frame_count=20)
    frames = range(12)
    for actor in (a1, a2):
        body = [
            shape
            for f in frames
            for shape in (
                polygon_annotation(sid, organ["id"], square(0, 0, 400), f),
                polygon_annotation(sid, tumour["id"], square(150, 150, 100), f),
            )
        ]
        r = await actor.put(f"/api/annotations/save/{sid}", {"annotations": body})
        assert r.status_code == 200, r.text
    await to_review(owner, sid)

    def painted(coco) -> set[int]:
        ids = {c["name"]: c["id"] for c in coco["categories"]}
        width, height = coco["info"]["coordinate_space"]["width"], 720
        volume = label_volume(coco, {"shape": [20, height // 8, width // 8]})
        # The tumour's middle (200, 200) in a mask of 8 by 8 pixel voxels.
        return {int(volume[f, 25, 25] == ids["tumour"]) for f in frames}

    every = (await rev.get(f"/api/exports/sample/{sid}/coco")).json()
    assert painted(every) == {1}
    for rebuild in (False, True):
        r = await rev.post(f"/api/samples/{sid}/final/build", {"rebuild": rebuild})
        assert r.status_code == 200, r.text
        final = (await rev.get(f"/api/exports/sample/{sid}/coco?content=final")).json()
        assert len(final["annotations"]) == 24
        assert painted(final) == {1}


def test_shapes_saved_at_one_time_keep_their_order_from_build_to_build():
    """Shapes from older saves, which did not stamp shapes in order, all have
    the same time. A final shape counts as drawn with the last of the shapes
    it was built from, and a tie is settled by those shapes' ids, not by the
    final shape's own id, which is new at each build. Otherwise, where a
    tumour lies in an organ, each build of the same work could paint a
    different one of the two on top."""
    import uuid
    from datetime import UTC, datetime

    from src.models.annotation import AnnotationSource, AnnotationType
    from src.services.export_service import ExportedAnnotation, _drawing_order

    at = datetime(2026, 11, 23, 1, 4, 47, tzinfo=UTC)

    def row(rid: str, final_from: list[str] | None = None) -> ExportedAnnotation:
        return ExportedAnnotation(
            id=uuid.UUID(rid),
            label_id=uuid.uuid4(),
            frame_number=0,
            annotation_type=AnnotationType.polygon,
            geometry={"points": []},
            track_id=None,
            confidence=None,
            source=AnnotationSource.manual,
            attributes={"final": {"from": final_from}} if final_from else {},
            group_id=None,
            instance_id=None,
            created_by_id=None,
            adjudicates_id=None,
            is_final=final_from is not None,
            created_at=at,
        )

    organ = [
        row("10000000-0000-4000-8000-000000000000"),
        row("40000000-0000-4000-8000-000000000000"),
    ]
    tumour = [
        row("20000000-0000-4000-8000-000000000000"),
        row("30000000-0000-4000-8000-000000000000"),
    ]
    sources = organ + tumour
    for organ_id, tumour_id in [
        ("f0000000-0000-4000-8000-000000000000", "a0000000-0000-4000-8000-000000000000"),
        ("a0000000-0000-4000-8000-000000000000", "f0000000-0000-4000-8000-000000000000"),
    ]:
        built = [
            row(organ_id, [str(a.id) for a in organ]),
            row(tumour_id, [str(a.id) for a in tumour]),
        ]
        order = sorted(built, key=_drawing_order(sources + built))
        # The organ's last shape (4...) sorts after the tumour's (3...): on top, every build.
        assert [str(a.id) for a in order] == [tumour_id, organ_id]


# ── Approval, workspace rules and the final set's raters ──


async def _two_drew(project, make_user, add_member):
    owner, slug, sid = project["owner"], project["org"]["slug"], project["sample"]["id"]
    a1, a2, rev = await make_user("A1"), await make_user("A2"), await make_user("R")
    for p in (a1, a2, rev):
        await add_member(owner, slug, p, "annotator")
    await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a1.id, a2.id], "reviewer_ids": [rev.id]},
    )
    label = (
        await owner.post(
            "/api/labels",
            {"workspace_id": project["ws"]["id"], "name": "L", "color": "#ff0000"},
        )
    ).json()
    for who in (a1, a2):
        r = await who.post(
            "/api/annotations",
            {
                "sample_id": sid,
                "label_id": label["id"],
                "frame_number": 0,
                "annotation_type": "polygon",
                "geometry": {"points": [[0, 0], [100, 0], [100, 100], [0, 100]]},
            },
        )
        assert r.status_code == 201, r.text
    return owner, a1, a2, rev, sid, label


async def test_an_approved_samples_rule_is_fixed_and_its_frames_stay_in_the_video(
    project, set_dataset_row
):
    owner, sid = project["owner"], project["sample"]["id"]
    await set_dataset_row(project["ds"]["id"], frame_count=100, video_status="ready")
    r = await owner.patch(f"/api/samples/{sid}", {"end_frame": 100})
    assert r.status_code == 422, r.text
    assert (await owner.patch(f"/api/samples/{sid}", {"end_frame": 99})).status_code == 200
    for status in ("in_progress", "completed", "review", "approved"):
        r = await owner.put(f"/api/samples/{sid}/status", {"status": status})
        assert r.status_code == 200, r.text
    r = await owner.patch(f"/api/samples/{sid}", {"overlap_rule": "union"})
    assert r.status_code == 409, r.text
    assert (await owner.patch(f"/api/samples/{sid}", {"name": "Renamed"})).status_code == 200


async def test_agreement_counts_the_raters_the_final_set_counts(project, make_user, add_member):
    """The owner, not assigned, tries a tool on the sample. Agreement counts the
    same two raters as the final set, rather than making the owner a third
    annotator (IoU 0.33)."""
    owner, _a1, _a2, rev, sid, label = await _two_drew(project, make_user, add_member)
    r = await owner.post(
        "/api/annotations",
        {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": 0,
            "annotation_type": "polygon",
            "geometry": {"points": [[500, 500], [600, 500], [600, 600]]},
        },
    )
    assert r.status_code == 201, r.text
    r = await rev.get(f"/api/agreement/{sid}")
    assert r.status_code == 200, r.text
    assert r.json()["annotator_count"] == 2, r.json()["annotators"]
    # The list naming whoever drew a shape still names the owner: it is for
    # telling authors apart in the editor, not for scoring.
    names = {a["full_name"] for a in (await rev.get(f"/api/agreement/{sid}/annotators")).json()}
    assert "Owner" in names


async def test_the_bulk_agreement_follows_the_blind_rule(project, make_user, add_member):
    owner, a1, a2, rev, sid, _label = await _two_drew(project, make_user, add_member)
    slug = project["org"]["slug"]
    mgr = await make_user("Mgr")
    await add_member(owner, slug, mgr, "manager")
    assert sid in (await mgr.post("/api/agreement/bulk", [sid])).json()
    # Assigned to annotate it: blind there, here as on the single-sample route.
    await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a1.id, a2.id, mgr.id], "reviewer_ids": [rev.id]},
    )
    assert (await mgr.get(f"/api/agreement/{sid}")).status_code == 403
    assert (await mgr.post("/api/agreement/bulk", [sid])).json() == {}
    assert sid in (await rev.post("/api/agreement/bulk", [sid])).json()


async def test_a_workspace_rule_change_leaves_final_sets_as_they_were(
    project, make_user, add_member, make_label
):
    """A set keeps the rule it was built with and reports which; only changed
    work makes it out of date. Otherwise changing the workspace's rule would
    mark every final set out of date, approved ones included, and block
    approval until each was built again."""
    owner, a1, _a2, rev, sid, label = await _two_drew(project, make_user, add_member)
    await finish_annotating(sid)
    for status in ("in_progress", "completed", "review"):
        assert (
            await owner.put(f"/api/samples/{sid}/status", {"status": status})
        ).status_code == 200
    assert (await rev.post(f"/api/samples/{sid}/final/build", {})).status_code == 200
    r = await owner.patch(f"/api/workspaces/{project['ws']['id']}", {"overlap_rule": "union"})
    assert r.status_code == 200, r.text
    body = (await rev.get(f"/api/samples/{sid}/final")).json()
    assert (body["built_rule"], body["rule"], body["stale"]) == ("majority", "union", False)
    r = await rev.put(f"/api/samples/{sid}/status", {"status": "approved"})
    assert r.status_code == 200, r.text
    # Changed work still makes the set out of date.
    assert (await owner.put(f"/api/samples/{sid}/status", {"status": "review"})).status_code == 200
    await owner.put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    await a1.post(
        "/api/annotations",
        {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": 3,
            "annotation_type": "polygon",
            "geometry": {"points": [[0, 0], [9, 0], [0, 9]]},
        },
    )
    assert (await rev.get(f"/api/samples/{sid}/final")).json()["stale"] is True


def test_a_final_shape_takes_the_source_of_the_shapes_it_is_made_from():
    s = AnnotationSource
    assert source_of_shapes([s.sam2, s.sam2]) == s.sam2
    assert source_of_shapes([s.propagated, s.propagated, s.manual]) == s.propagated
    assert source_of_shapes([s.propagated, s.manual]) == s.manual
    assert source_of_shapes([s.propagated, s.sam2]) == s.sam2
    assert source_of_shapes([s.detected, s.propagated]) == s.propagated
    assert source_of_shapes([s.segmented, s.detected]) == s.detected
    # Manual decides a tie only when it is one of the most common.
    tied = [s.manual, s.segmented, s.segmented, s.propagated, s.propagated]
    assert source_of_shapes(tied) == s.propagated
    assert source_of_shapes([]) == s.manual


async def _made_by(actor, sid, label, frame, source, kind="bounding_box", x=0):
    r = await actor.post(
        "/api/annotations",
        {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": frame,
            "annotation_type": kind,
            "geometry": {"points": [] if kind == "tag" else square(x, 0)},
            "source": source,
        },
    )
    assert r.status_code == 201, r.text


async def test_the_final_set_keeps_where_each_shape_came_from(
    project, make_user, add_member, make_label, set_dataset_row
):
    owner, a1, a2, rev, sid, label = await two_annotators(
        project, make_user, add_member, make_label
    )
    await set_dataset_row(project["ds"]["id"], width=1920, height=1080)
    made = {
        0: ("sam2", "sam2"),
        10: ("manual", "sam2"),
        20: ("propagated", "detected"),
        30: ("segmented", "segmented"),
        40: ("detected", "propagated"),
    }
    for frame, (one, two) in made.items():
        await _made_by(a1, sid, label, frame, one)
        await _made_by(a2, sid, label, frame, two, x=4)
    # Events stay manual, whatever made them.
    await _made_by(a1, sid, label, 50, "sam2", kind="tag")
    await _made_by(a2, sid, label, 50, "sam2", kind="tag")
    words = (
        await owner.post(
            "/api/labels",
            {
                "workspace_id": project["ws"]["id"],
                "name": "Note",
                "color": "#0f0",
                "label_type": "text",
            },
        )
    ).json()
    r = await a1.post(
        "/api/annotations",
        {
            "sample_id": sid,
            "label_id": words["id"],
            "frame_number": 60,
            "annotation_type": "text",
            "geometry": {"points": [], "text": "left hand"},
            "source": "sam2",
        },
    )
    assert r.status_code == 201, r.text
    await to_review(owner, sid)
    r = await rev.post(f"/api/samples/{sid}/final/build", {})
    assert r.status_code == 200, r.text

    expected = {
        0: "sam2",
        10: "manual",
        20: "propagated",
        30: "segmented",
        40: "propagated",
        50: "manual",
        60: "sam2",
    }
    finals = await final_annotations(rev, sid)
    assert {a["frame_number"]: a["source"] for a in finals} == expected

    # The COCO file of the final set says the same.
    coco = (await rev.get(f"/api/exports/sample/{sid}/coco?content=final")).json()
    image_frame = {i["id"]: i["frame_number"] for i in coco["images"]}
    assert {image_frame[a["image_id"]]: a["source"] for a in coco["annotations"]} == expected
