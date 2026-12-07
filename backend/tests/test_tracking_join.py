"""Shapes of one label on a frame, one fully or partly inside the other, are
joined into one. Pure logic: no database, no model."""

from src.services.tracking_join import Merge, made, merges_on_frame
from src.services.tracking_masks import share_inside


def square(x, y, side):
    return [[x, y], [x + side, y], [x + side, y + side], [x, y + side]]


BIG = square(100, 100, 100)
INSIDE = square(120, 120, 40)
#: Half of it over BIG's edge, and a little more.
HALF_IN = square(170, 120, 40)
#: Only a sliver over BIG's edge.
TOUCHING = square(195, 120, 40)
AWAY = square(600, 600, 50)

LABELS = {"a": "blood", "b": "blood", "c": "blood", "t": "tool"}
RANK = {"a": (1,), "b": (2,), "c": (3,), "t": (4,)}.__getitem__


def test_a_shape_inside_another_of_its_label_goes_into_it():
    merges = merges_on_frame(5, {"a": [BIG], "b": [INSIDE]}, LABELS, RANK)
    assert merges == [Merge(5, "a", {"a": [0], "b": [0]})]


def test_partly_inside_counts_from_half_of_the_smaller():
    assert merges_on_frame(5, {"a": [BIG], "b": [HALF_IN]}, LABELS, RANK)
    assert merges_on_frame(5, {"a": [BIG], "b": [TOUCHING]}, LABELS, RANK) == []


def test_kept_by_the_first_object_whichever_is_larger():
    # The same object from frame to frame, where two follow one thing.
    merges = merges_on_frame(5, {"a": [INSIDE], "b": [BIG]}, LABELS, RANK)
    assert [m.into for m in merges] == ["a"]


def test_not_across_labels():
    assert merges_on_frame(5, {"a": [BIG], "t": [INSIDE]}, LABELS, RANK) == []


def test_only_the_piece_inside_goes():
    # An object in two pieces, one of them inside another object's shape.
    merges = merges_on_frame(5, {"a": [BIG], "b": [AWAY, INSIDE]}, LABELS, RANK)
    assert merges == [Merge(5, "a", {"a": [0], "b": [1]})]


def test_one_object_alone_is_never_merged_with_itself():
    assert merges_on_frame(5, {"a": [BIG, AWAY]}, LABELS, RANK) == []


def test_shapes_inside_one_shape_all_go_together():
    merges = merges_on_frame(
        5, {"a": [INSIDE], "b": [BIG], "c": [square(150, 150, 30)]}, LABELS, RANK
    )
    assert merges == [Merge(5, "a", {"a": [0], "b": [0], "c": [0]})]


def test_a_small_piece_is_measured_as_exactly_as_a_large_one():
    huge = square(0, 0, 4000)
    corner = square(3990, 3990, 20)  # a quarter of it inside
    assert abs(share_inside([huge], [corner]) - 0.25) < 0.06
    assert share_inside([AWAY], [BIG]) == 0.0


def test_made_gives_the_outline_to_the_object_that_keeps_it():
    found = {"a": {5: [BIG], 6: [BIG]}, "b": {5: [AWAY, INSIDE], 6: [INSIDE]}}
    merges = [Merge(5, "a", {"a": [0], "b": [1]}), Merge(6, "a", {"a": [0], "b": [0]})]
    joined = [[square(99, 99, 102)], [square(98, 98, 104)]]
    out, into = made(found, merges, joined, lambda oid, frame: True)
    assert out["a"] == {5: [square(99, 99, 102)], 6: [square(98, 98, 104)]}
    # Its other piece stays; with none left, it has no shape on that frame.
    assert out["b"] == {5: [AWAY]}
    assert into == {("a", 5): ["b"], ("a", 6): ["b"]}
    # What was found is left as it was.
    assert found["b"][6] == [INSIDE]


def test_made_leaves_a_merge_with_no_outline_or_of_an_object_ended_there():
    found = {"a": {5: [BIG], 6: [BIG]}, "b": {5: [INSIDE], 6: [INSIDE]}}
    merges = [Merge(5, "a", {"a": [0], "b": [0]}), Merge(6, "a", {"a": [0], "b": [0]})]
    out, into = made(found, merges, [[], [BIG]], lambda oid, frame: (oid, frame) != ("b", 6))
    assert out == found
    assert into == {}
