"""The agreement figures say what the work is: shapes and events apart.

- Shapes. Only annotators who both drew on a frame are compared there. A
  frame one annotator drew alone has no score in the main figure (one
  person's shapes alone say nothing about agreement): it is counted and
  listed apart. A second figure counts those frames as 0.
  With three annotators or more, a compared frame some of them left empty is
  scored between those who drew, and counted.
- Events. The share of tagged frames on which the annotators chose the same
  events, beside the coefficients, and the same share on the frames two
  annotators or more tagged.
- Overall. Still given, from the shape scores above, for the API and the
  statistics export.

The numbers can be worked out on paper.
"""

import pytest

from src.services.agreement_math import WorkBudget
from src.services.agreement_service import _compute
from tests.helpers import polygon_annotation, saved_annotations

SQUARE = [[0, 0], [10, 0], [10, 10], [0, 10]]
# The left half of SQUARE: IoU 0.5 with it.
HALF = [[0, 0], [5, 0], [5, 10], [0, 10]]


def _shape(label: str = "x", points: list = SQUARE) -> tuple[str, bool, list]:
    return (label, False, points)


# ── Shapes, two annotators ──


def test_a_frame_drawn_by_one_annotator_only_is_counted_apart_not_scored_0():
    """Frames 0 and 1 drawn by both, identically; frames 5 to 7 and 9 by A
    alone. The score is 1.0 over the two compared frames (scoring the four
    lone frames 0 would give 2 / 6 = 0.33)."""
    shapes = {
        0: {0: [_shape()], 1: [_shape()]},
        1: {0: [_shape()], 1: [_shape()]},
        5: {0: [_shape()]},
        6: {0: [_shape()]},
        7: {0: [_shape()]},
        9: {0: [_shape()]},
    }
    spatial = _compute(2, [], shapes)["spatial_agreement"]
    assert spatial["mean_iou"] == 1.0
    assert spatial["per_frame"] == {"0": 1.0, "1": 1.0}
    assert spatial["frames_compared"] == 2
    assert spatial["frames_one_annotator"] == 4
    assert spatial["one_annotator_ranges"] == [[5, 7], [9, 9]]
    # With two annotators, a compared frame always has both.
    assert spatial["frames_some_empty"] == 0
    assert spatial["some_empty_ranges"] == []
    # The second figure counts the four lone frames as 0: 2 / 6.
    assert spatial["mean_iou_all"] == pytest.approx(2 / 6, abs=1e-4)


def test_a_label_only_one_of_two_drew_on_a_shared_frame_still_counts_0():
    """Both drew on the frame, so it is compared: X agrees exactly, Y was drawn
    by A only, (1 + 0) / 2."""
    shapes = {0: {0: [_shape("x"), _shape("y")], 1: [_shape("x")]}}
    spatial = _compute(2, [], shapes)["spatial_agreement"]
    assert spatial["mean_iou"] == pytest.approx(0.5)
    assert spatial["frames_one_annotator"] == 0


def test_no_frame_drawn_by_both_gives_no_score_and_the_counts():
    shapes = {0: {0: [_shape()]}, 3: {1: [_shape()]}}
    spatial = _compute(2, [], shapes)["spatial_agreement"]
    assert spatial["mean_iou"] is None
    assert "not_computed" not in spatial
    assert (spatial["frames_compared"], spatial["frames_one_annotator"]) == (0, 2)
    # Counting the lone frames, nothing overlaps.
    assert spatial["mean_iou_all"] == 0.0
    assert spatial["one_annotator_ranges"] == [[0, 0], [3, 3]]


def test_the_counts_are_given_when_the_shapes_are_too_costly_to_compare():
    """Who drew where does not depend on the comparison: the counts stay when
    the score is not computed."""
    box = ("x", True, [[0, 0], [10, 10]])
    shapes = {0: {0: [box], 1: [box]}, 1: {0: [box]}}
    spatial = _compute(2, [], shapes, WorkBudget(1))["spatial_agreement"]
    assert spatial["mean_iou"] is None
    assert "not_computed" in spatial
    assert (spatial["frames_compared"], spatial["frames_one_annotator"]) == (1, 1)
    # Not 0: the lone frame would otherwise give a score for shapes never compared.
    assert spatial["mean_iou_all"] is None


# ── Shapes, three annotators ──


def test_three_annotators_compare_only_those_who_drew_on_each_frame():
    """Frame 0: all three drew, A and B the square, C its half: pairs AB 1,
    AC 0.5, BC 0.5, frame 2 / 3. Frame 1: A and B drew the square, C nothing:
    only AB, 1.0, and the frame is one some annotators left empty. Frame 2:
    C alone. Mean over the two compared frames: (2 / 3 + 1) / 2."""
    shapes = {
        0: {0: [_shape()], 1: [_shape()], 2: [_shape(points=HALF)]},
        1: {0: [_shape()], 1: [_shape()]},
        2: {2: [_shape()]},
    }
    spatial = _compute(3, [], shapes, WorkBudget(10**9))["spatial_agreement"]
    assert spatial["per_frame"]["0"] == pytest.approx(2 / 3, abs=0.005)
    assert spatial["per_frame"]["1"] == 1.0
    assert "2" not in spatial["per_frame"]
    assert spatial["mean_iou"] == pytest.approx((2 / 3 + 1) / 2, abs=0.005)
    assert spatial["frames_compared"] == 2
    assert spatial["frames_some_empty"] == 1
    assert spatial["some_empty_ranges"] == [[1, 1]]
    assert spatial["frames_one_annotator"] == 1
    assert spatial["one_annotator_ranges"] == [[2, 2]]
    # Frame 2 (C alone) counts 0 in the second figure.
    assert spatial["mean_iou_all"] == pytest.approx((2 / 3 + 1 + 0) / 3, abs=0.005)


def test_no_shapes_give_no_score_with_or_without_lone_frames():
    spatial = _compute(2, [], {})["spatial_agreement"]
    assert spatial["mean_iou"] is None
    assert spatial["mean_iou_all"] is None


# ── Events ──


def test_events_figure_is_the_share_of_tagged_frames_with_the_same_events():
    """One slice mark each: A on 21 to 343, B on 150 to 170. 323 tagged
    frames, the same events on 21 of them."""
    tag = _compute(2, [(0, "phase", 21, 343), (1, "phase", 150, 170)], {})["tag_agreement"]
    assert (tag["tagged_frames"], tag["same_events_frames"]) == (323, 21)
    assert tag["same_events"] == pytest.approx(21 / 323, abs=1e-4)
    # On the 21 frames both tagged, they chose the same events.
    assert (tag["shared_tagged_frames"], tag["same_events_shared_frames"]) == (21, 21)
    assert tag["same_events_shared"] == 1.0


def test_events_figure_needs_every_annotator_to_choose_the_same_events():
    """Frames 0 to 9: all three chose X. Frames 10 to 19: A and B chose X, C
    chose Y. Frames 20 to 29: all three chose X and Y. The same events on 20 of
    30 tagged frames."""
    spans = [
        (0, "x", 0, 29),
        (1, "x", 0, 29),
        (2, "x", 0, 9),
        (2, "y", 10, 19),
        (2, "x", 20, 29),
        (0, "y", 20, 29),
        (1, "y", 20, 29),
        (2, "y", 20, 29),
    ]
    tag = _compute(3, spans, {})["tag_agreement"]
    assert (tag["tagged_frames"], tag["same_events_frames"]) == (30, 20)
    assert tag["same_events"] == pytest.approx(2 / 3, abs=1e-4)
    # All three tagged every frame, so the second figure is the same.
    assert tag["same_events_shared"] == pytest.approx(2 / 3, abs=1e-4)


def test_events_shared_figure_compares_those_who_tagged():
    """Three annotators. Frames 0 to 9: A and B chose X, C nothing (compared
    between A and B: the same). Frames 10 to 19: A chose X, B chose Y, C
    nothing (not the same). Frames 20 to 29: A alone (left out). The same
    events on 10 of the 20 frames two or more tagged."""
    spans = [(0, "x", 0, 29), (1, "x", 0, 9), (1, "y", 10, 19)]
    tag = _compute(3, spans, {})["tag_agreement"]
    assert (tag["shared_tagged_frames"], tag["same_events_shared_frames"]) == (20, 10)
    assert tag["same_events_shared"] == 0.5
    # The first figure counts every tagged frame, C's empty choice included: none agree.
    assert (tag["tagged_frames"], tag["same_events_frames"]) == (30, 0)


def test_no_event_on_a_tagged_frame_is_a_different_choice():
    """A tags frames 0 to 9, B nothing: the same events on none of them."""
    tag = _compute(2, [(0, "x", 0, 9)], {})["tag_agreement"]
    assert tag["same_events"] == 0.0
    assert (tag["tagged_frames"], tag["same_events_frames"]) == (10, 0)
    # No frame tagged by both: no second figure.
    assert tag["shared_tagged_frames"] == 0
    assert tag["same_events_shared"] is None


def test_no_tags_give_no_events_figure():
    tag = _compute(2, [], {0: {0: [_shape()], 1: [_shape()]}})["tag_agreement"]
    assert tag["same_events"] is None
    assert tag["tagged_frames"] == 0


def test_too_many_tags_give_no_events_figure():
    tag = _compute(2, [(0, "x", 0, 9), (1, "x", 0, 9)], {}, WorkBudget(1))["tag_agreement"]
    assert tag["not_computed"]
    assert tag["same_events"] is None
    assert tag["tagged_frames"] is None
    assert tag["same_events_shared"] is None
    assert tag["shared_tagged_frames"] is None


# ── Overall, from the new shape scores ──


def test_overall_leaves_out_frames_drawn_by_one_annotator_only():
    """Frame 0 compared, 1.0; frame 1 drawn by A alone has no shape score.
    Overall 1.0 (it was 0.5 while a lone frame scored 0)."""
    shapes = {0: {0: [_shape()], 1: [_shape()]}, 1: {0: [_shape()]}}
    figures = _compute(2, [], shapes)
    assert figures["overall_agreement"] == 1.0
    assert figures["per_frame_agreement"] == {"0": 1.0}
    # Every frame with annotations is still counted.
    assert figures["frame_count"] == 2


def test_overall_still_combines_shapes_and_events():
    """Frame 0: shapes agree (1.0) and tags disagree (A tagged, B did not, 0):
    the frame scores 0.5, and so does the whole."""
    figures = _compute(2, [(0, "x", 0, 0)], {0: {0: [_shape()], 1: [_shape()]}})
    assert figures["overall_agreement"] == 0.5


# ── The statistics export's breakdown ──


def test_pairs_leave_a_pair_with_one_side_empty_unscored():
    shapes = {0: {0: [_shape()], 1: [_shape()]}, 1: {0: [_shape()]}}
    pairs = _compute(2, [], shapes, pairs=True)["pairs"]
    assert pairs["shapes"] == [(0, 0, 0, 1, "x", 1, 1, 1.0), (1, 1, 0, 1, "x", 1, 0, None)]
    assert pairs["drawn_by"] == {"0": 2, "1": 1}


# ── Through the API ──


async def test_the_api_gives_both_figures_and_the_counts(
    project, make_user, add_member, make_label, set_dataset_row
):
    """Two annotators draw the square on frame 3; A also draws on frames 4
    and 5. They tag the same phase on frames 0 to 9, and A tags it on 10 to
    19 as well."""
    await set_dataset_row(project["ds"]["id"], frame_count=100)
    owner, slug, sid = project["owner"], project["org"]["slug"], project["sample"]["id"]
    a1, a2, rev = await make_user("A1"), await make_user("A2"), await make_user("R")
    for u in (a1, a2, rev):
        await add_member(owner, slug, u, "annotator")
    r = await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a1.id, a2.id], "reviewer_ids": [rev.id]},
    )
    assert r.status_code == 200, r.text
    label = (await make_label(owner, project["ws"]["id"]))["id"]
    phase = (
        await owner.post(
            "/api/labels",
            {
                "workspace_id": project["ws"]["id"],
                "name": "Phase",
                "color": "#00f",
                "label_type": "event",
            },
        )
    ).json()["id"]

    def tag(first: int, last: int) -> dict:
        return {
            "sample_id": sid,
            "label_id": phase,
            "frame_number": first,
            "annotation_type": "tag",
            "geometry": {"points": [], "frame_start": first, "frame_end": last},
        }

    await saved_annotations(
        a1,
        sid,
        [*(polygon_annotation(sid, label, SQUARE, f) for f in (3, 4, 5)), tag(0, 19)],
    )
    await saved_annotations(a2, sid, [polygon_annotation(sid, label, SQUARE, 3), tag(0, 9)])

    data = (await rev.get(f"/api/agreement/{sid}")).json()
    spatial, events = data["spatial_agreement"], data["tag_agreement"]
    assert spatial["mean_iou"] == 1.0
    assert (spatial["frames_compared"], spatial["frames_one_annotator"]) == (1, 2)
    assert spatial["one_annotator_ranges"] == [[4, 5]]
    assert events["same_events"] == 0.5
    assert (events["tagged_frames"], events["same_events_frames"]) == (20, 10)
    # Counting frames 4 and 5 (A alone) as 0: 1 / 3. On frames 0 to 9, which
    # both tagged, the same events.
    assert spatial["mean_iou_all"] == pytest.approx(1 / 3, abs=1e-4)
    assert (events["same_events_shared"], events["shared_tagged_frames"]) == (1.0, 10)
    # The combined figure is still given: frame 3 has shapes 1.0 and tags
    # 1.0; frames 0 to 9 agree, frames 10 to 19 do not: 10 / 20.
    assert data["overall_agreement"] == 0.5


async def test_one_annotator_gets_every_key_with_nothing_compared(
    project, make_user, add_member, make_label
):
    owner, slug, sid = project["owner"], project["org"]["slug"], project["sample"]["id"]
    a1 = await make_user("A1")
    await add_member(owner, slug, a1, "annotator")
    r = await owner.put(f"/api/samples/{sid}/assignments", {"annotator_ids": [a1.id]})
    assert r.status_code == 200, r.text
    label = (await make_label(owner, project["ws"]["id"]))["id"]
    await saved_annotations(a1, sid, [polygon_annotation(sid, label, SQUARE, 0)])
    data = (await owner.get(f"/api/agreement/{sid}")).json()
    assert data["annotator_count"] == 1
    assert data["spatial_agreement"]["frames_one_annotator"] == 0
    assert data["spatial_agreement"]["one_annotator_ranges"] == []
    assert data["tag_agreement"]["same_events"] is None
    assert data["tag_agreement"]["same_events_shared"] is None
    assert data["spatial_agreement"]["mean_iou_all"] is None
    assert data["overall_agreement"] is None
