"""Who agrees with whom, on what: the pair breakdown behind agreement_pairs.csv.

Pure computation, no database: _compute is fed plain spans and shapes.
"""

from src.services.agreement_service import _compute, _tag_pair_runs, _tag_runs


def test_a_pairs_stretch_is_not_cut_by_a_third_raters_tags():
    # Raters 0 and 1 both tag "moving" on frames 0-9; rater 2 tags it on 3-4
    # only. The runs split at 3 and 5, but for the pair (0, 1) nothing
    # changes: one stretch, 0-9, "both".
    spans = [(0, "moving", 0, 9), (1, "moving", 0, 9), (2, "moving", 3, 4)]
    rows = _tag_pair_runs(_tag_runs(3, spans))
    assert (0, 9, 0, 1, "moving", "both") in rows
    # Rater 2 against rater 0: only_a on 0-2, both on 3-4, only_a on 5-9.
    pair_02 = [r for r in rows if r[2:4] == (0, 2)]
    assert pair_02 == [
        (0, 2, 0, 2, "moving", "only_a"),
        (3, 4, 0, 2, "moving", "both"),
        (5, 9, 0, 2, "moving", "only_a"),
    ]


def test_a_gap_starts_a_new_stretch():
    spans = [(0, "moving", 0, 1), (0, "moving", 5, 6), (1, "moving", 0, 6)]
    rows = [r for r in _tag_pair_runs(_tag_runs(2, spans)) if r[2:4] == (0, 1)]
    assert rows == [
        (0, 1, 0, 1, "moving", "both"),
        (2, 4, 0, 1, "moving", "only_b"),
        (5, 6, 0, 1, "moving", "both"),
    ]


def test_shape_pairs_name_the_label_and_each_sides_count():
    box = [[0, 0], [10, 0], [10, 10], [0, 10]]
    shapes = {
        0: {0: [("car", True, box)], 1: [("car", True, box), ("person", True, box)]},
    }
    figures = _compute(2, [], shapes, pairs=True)
    rows = sorted(figures["pairs"]["shapes"])
    assert rows == [(0, 0, 0, 1, "car", 1, 1, 1.0), (0, 0, 0, 1, "person", 0, 1, 0.0)]
    assert figures["pairs"]["truncated"] is False


def test_shape_pairs_in_a_row_that_score_alike_are_one_stretch():
    # Rater 0 propagated a car over frames 0-4; rater 1 drew it on frame 2
    # only, and on frame 9 both drew it. Where rater 1 drew nothing, the
    # pair is not compared: no score.
    box = [[0, 0], [10, 0], [10, 10], [0, 10]]
    shapes: dict = {f: {0: [("car", True, box)]} for f in range(5)}
    shapes[2][1] = [("car", True, box)]
    shapes[9] = {0: [("car", True, box)], 1: [("car", True, box)]}
    figures = _compute(2, [], shapes, pairs=True)
    assert figures["pairs"]["shapes"] == [
        (0, 1, 0, 1, "car", 1, 0, None),
        (2, 2, 0, 1, "car", 1, 1, 1.0),
        (3, 4, 0, 1, "car", 1, 0, None),
        (9, 9, 0, 1, "car", 1, 1, 1.0),
    ]


def test_pairs_are_only_computed_when_asked():
    assert "pairs" not in _compute(2, [(0, "a", 0, 0), (1, "a", 0, 0)], {})
