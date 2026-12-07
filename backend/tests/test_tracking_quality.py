"""Comparing a run's shapes: outline settings and overlap. Pure logic, with
shapes as outlines."""

from src.services import tracking_quality as q
from src.services.tracking_masks import box_of, ring_area, rings_area


def square(x, y, side):
    return [[x, y], [x + side, y], [x + side, y + side], [x, y + side]]


def test_the_numbers_are_those_of_the_scripts():
    assert q.MIN_CONTOUR_AREA == 100
    assert q.OUTLINE_EPSILON == 0.002
    assert q.MIN_KEYFRAME_AREA == 500
    # Nothing is removed or merged: model output is kept as it is. A run makes
    # no report.
    for gone in ("MIN_MASK_AREA", "IOU_MERGE_THRESHOLD", "CONTAINMENT_THRESHOLD", "Report"):
        assert not hasattr(q, gone)


def test_the_area_of_an_outline():
    assert ring_area(square(10, 10, 20)) == 400
    assert rings_area([square(0, 0, 10), square(50, 50, 10)]) == 200
    assert box_of([square(10, 20, 5)]) == (10, 20, 15, 25)
    assert box_of([]) is None


def test_overlap_is_intersection_over_union_and_share_of_the_smaller():
    iou, inside = q.overlap([square(0, 0, 100)], [square(50, 0, 100)], 480, 480)
    assert abs(iou - 1 / 3) < 0.03
    assert abs(inside - 0.5) < 0.03


def test_shapes_far_apart_are_not_touching():
    assert not q.touching([square(0, 0, 10)], [square(100, 100, 10)])
    assert q.touching([square(0, 0, 10)], [square(5, 5, 10)])
    assert not q.touching([], [square(5, 5, 10)])
