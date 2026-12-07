"""Comparing a tracking run's shapes: outline settings, and the overlap of
two shapes. No database or model access.

Nothing here changes what the model found: no shape is removed and no two
objects are merged, whatever their size or overlap, because removing model
output by rule would also remove real objects (small objects such as distant
cars, for example). The one change made to the output, joining shapes of the
same label where one lies inside the other on a frame, is in tracking_join.
"""

from collections.abc import Sequence

from src.services.tracking_masks import Ring, box_of, draw_rings, overlap_numbers

#: Outline settings: a part of a mask under MIN_CONTOUR_AREA pixels is noise,
#: unless it is the only part, and OUTLINE_EPSILON sets how much detail is
#: kept, in proportion to the length of the outline.
MIN_CONTOUR_AREA = 100
OUTLINE_EPSILON = 0.002
#: Minimum area, in pixels, of the parts kept of a mask made from points on a
#: keyframe.
MIN_KEYFRAME_AREA = 500
#: Masks are compared at this size; the thresholds are fractions, not pixel
#: counts.
COMPARE_SIDE = 480


def compare_scale(width: int, height: int) -> float:
    return min(1.0, COMPARE_SIDE / max(width, height, 1))


def _sizes(width: int, height: int, scale: float) -> tuple[int, int]:
    return max(1, round(width * scale)), max(1, round(height * scale))


def touching(one: Sequence[Ring], other: Sequence[Ring]) -> bool:
    """Whether two shapes' bounding boxes meet, so that shapes far apart are
    not drawn."""
    a, b = box_of(one), box_of(other)
    if a is None or b is None:
        return False
    return a[0] <= b[2] and b[0] <= a[2] and a[1] <= b[3] and b[1] <= a[3]


def overlap(
    one: Sequence[Ring], other: Sequence[Ring], width: int, height: int
) -> tuple[float, float]:
    """Two shapes' intersection over union, and how much of the smaller is
    inside the larger."""
    scale = compare_scale(width, height)
    size = _sizes(width, height, scale)
    shared, first, second = overlap_numbers(
        draw_rings(one, scale, size), draw_rings(other, scale, size)
    )
    union = first + second - shared
    smaller = min(first, second)
    return (shared / union if union else 0.0, shared / smaller if smaller else 0.0)
