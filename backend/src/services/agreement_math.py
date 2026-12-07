"""Pure inter-rater agreement statistics, with no database and no I/O.

Cohen's / Fleiss' kappa and Gwet's AC1 for categorical (tag) agreement, and
the overlap (IoU, intersection over union) of shapes for spatial agreement.
Dependency-free so it can be unit-tested in isolation and reused by any
metric-computing code (e.g. model evaluation).
"""

import math
from collections.abc import Callable, Sequence
from typing import TypeVar

T = TypeVar("T")

# Horizontal bands used to measure outlines' overlap (see polygon_iou): one
# per _BAND_PX pixels of their combined height, but at least _MIN_BANDS, so
# small shapes are measured finely, and at most _MAX_BANDS. Coordinates are in
# the 720-pixel-tall annotation space, so a full-height shape gets 360 bands.
# The bands are shared by every shape of the label on the frame: next to a
# large shape, a small one spans only a few of them and is measured coarsely,
# and a shape too thin to cross any band's middle line is compared by its box.
_BAND_PX = 2
_MIN_BANDS = 200
_MAX_BANDS = 1000
# An outline with more corners than this is thinned to about this many before
# it is measured (every k-th corner). Drawn and AI outlines have far fewer; the
# cap only stops a pathological one from costing millions of steps.
_MAX_OUTLINE_POINTS = 512
# The cost, in budget steps, of comparing one pair of shapes before any outline
# is measured: building, checking and sorting the pair. A step is roughly the
# cost of one band crossing; in Python a pair costs about thirty times that.
PAIR_COST = 30
# The same for one band crossing or one interval compared: computing,
# storing, sorting or walking each costs a few steps. Each corner of an
# outline costs more (its edge is set up, and its box and extent found).
_MEASURE_COST = 4
_POINT_COST = 16


class AgreementTooLarge(Exception):
    """Raised by a WorkBudget that has run out (see outline_iou_table)."""


class WorkBudget:
    """A cap on the steps one agreement computation may spend measuring
    outlines, and, with ``max_pairs``, on how many pairs of shapes it compares
    at once. Shapes come from the annotators, so a server may limit what
    deliberately jagged outlines can cost (settings: agreement_work_limit,
    final_set_work_limit, shape_pairs_limit)."""

    def __init__(self, steps: int, max_pairs: int | None = None) -> None:
        self.size = steps
        self.left = steps
        self.max_pairs = max_pairs

    def spend(self, steps: int) -> None:
        self.left -= steps
        if self.left < 0:
            raise AgreementTooLarge

    def spend_pairs(self, n_a: int, n_b: int) -> None:
        """Charge for comparing every one of ``n_a`` shapes with every one of
        ``n_b``, refusing outright beyond ``max_pairs``."""
        if self.max_pairs is not None and n_a * n_b > self.max_pairs:
            raise AgreementTooLarge
        self.spend(n_a * n_b * PAIR_COST)


def _bbox(pts: Sequence[Sequence[float]]) -> tuple[float, float, float, float]:
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    return min(xs), min(ys), max(xs), max(ys)


def box_iou(poly_a: Sequence[Sequence[float]], poly_b: Sequence[Sequence[float]]) -> float:
    """IoU of the two rectangles the point lists span (exact for boxes)."""
    if not poly_a or not poly_b:
        return 0.0
    return _rect_iou(_bbox(poly_a), _bbox(poly_b))


def bounds(pts: Sequence[Sequence[float]]) -> tuple[float, float, float, float] | None:
    """The rectangle (x1, y1, x2, y2) a point list spans, or None for none."""
    return _bbox(pts) if pts else None


def rect_iou(
    a: tuple[float, float, float, float] | None, b: tuple[float, float, float, float] | None
) -> float:
    """IoU of two rectangles from ``bounds``; 0 when either is missing."""
    return _rect_iou(a, b) if a is not None and b is not None else 0.0


def _rect_iou(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> float:
    """IoU of two rectangles given as (x1, y1, x2, y2)."""
    ax1, ay1, ax2, ay2 = a
    bx1, by1, bx2, by2 = b

    ix1 = max(ax1, bx1)
    iy1 = max(ay1, by1)
    ix2 = min(ax2, bx2)
    iy2 = min(ay2, by2)

    if ix2 <= ix1 or iy2 <= iy1:
        return 0.0

    intersection = (ix2 - ix1) * (iy2 - iy1)
    area_a = (ax2 - ax1) * (ay2 - ay1)
    area_b = (bx2 - bx1) * (by2 - by1)
    union = area_a + area_b - intersection

    return intersection / union if union > 0 else 0.0


def _band_spans(
    points: Sequence[Sequence[float]], y0: float, step: float, bands: int
) -> tuple[int, list[list[tuple[float, float]]]]:
    """The inside of an outline, band by band: for each horizontal band, the
    x-intervals the outline covers along the band's middle line (even-odd
    rule, so a self-crossing outline still yields disjoint intervals).

    Only the bands the outline's own height reaches are measured: returns the
    index of the first one and the intervals of each from there on.
    """
    ys = [p[1] for p in points]
    lo_band = max(0, math.ceil((min(ys) - y0) / step - 0.5))
    hi_band = min(bands - 1, math.ceil((max(ys) - y0) / step - 0.5) - 1)
    if hi_band < lo_band:
        return lo_band, []
    xs_per_band: list[list[float]] = [[] for _ in range(hi_band - lo_band + 1)]
    n = len(points)
    for i in range(n):
        x1, y1 = points[i][0], points[i][1]
        x2, y2 = points[(i + 1) % n][0], points[(i + 1) % n][1]
        if y1 == y2:
            continue
        if y1 > y2:
            x1, y1, x2, y2 = x2, y2, x1, y1
        # Bands whose middle line ym satisfies y1 <= ym < y2.
        first = max(lo_band, math.ceil((y1 - y0) / step - 0.5))
        last = min(hi_band, math.ceil((y2 - y0) / step - 0.5) - 1)
        slope = (x2 - x1) / (y2 - y1)
        for k in range(first, last + 1):
            xs_per_band[k - lo_band].append(x1 + (y0 + (k + 0.5) * step - y1) * slope)
    spans = []
    for xs in xs_per_band:
        xs.sort()
        spans.append([(xs[j], xs[j + 1]) for j in range(0, len(xs) - 1, 2)])
    return lo_band, spans


def _overlap(a: list[tuple[float, float]], b: list[tuple[float, float]]) -> float:
    """Total length shared by two sorted lists of disjoint intervals."""
    i = j = 0
    total = 0.0
    while i < len(a) and j < len(b):
        lo, hi = max(a[i][0], b[j][0]), min(a[i][1], b[j][1])
        if hi > lo:
            total += hi - lo
        if a[i][1] < b[j][1]:
            i += 1
        else:
            j += 1
    return total


def _thinned(outline: Sequence[Sequence[float]]) -> Sequence[Sequence[float]]:
    if len(outline) <= _MAX_OUTLINE_POINTS:
        return outline
    stride = math.ceil(len(outline) / _MAX_OUTLINE_POINTS)
    return outline[::stride]


def outline_iou_table(
    outlines_a: Sequence[Sequence[Sequence[float]]],
    outlines_b: Sequence[Sequence[Sequence[float]]],
    budget: WorkBudget | None = None,
) -> list[list[float]]:
    """IoU of each of A's outlines with each of B's (rows A, columns B).

    All of them are measured on one shared set of horizontal bands over their
    combined height, so each outline is measured once, not once per pair.
    Outlines need at least three points; anything less covers no area. An
    outline too thin to cross any band's middle line is compared by its box.
    Measuring draws on ``budget`` and raises AgreementTooLarge when it runs out.
    """
    if not outlines_a or not outlines_b:
        # Nothing to pair with: no outline needs measuring.
        return [[0.0] * len(outlines_b) for _ in outlines_a]
    if budget is not None:
        budget.spend_pairs(len(outlines_a), len(outlines_b))  # before any pair is built
    table = [[0.0] * len(outlines_b) for _ in outlines_a]
    outlines_a = [_thinned(o) for o in outlines_a]
    outlines_b = [_thinned(o) for o in outlines_b]
    # Each outline's box, computed once: the fallback comparison for an
    # outline too thin to measure.
    boxes_a = [_bbox(o) if o else None for o in outlines_a]
    boxes_b = [_bbox(o) if o else None for o in outlines_b]
    every = [o for o in (*outlines_a, *outlines_b) if len(o) >= 3]
    if not every:
        return table
    y0 = min(min(p[1] for p in o) for o in every)
    height = max(max(p[1] for p in o) for o in every) - y0
    if height <= 0:
        return table
    bands = min(_MAX_BANDS, max(_MIN_BANDS, math.ceil(height / _BAND_PX)))
    step = height / bands

    def measure(outline):
        if len(outline) < 3:
            return None
        if budget is not None:
            # Charge for what _band_spans will do: one crossing per band that
            # each edge crosses, each computed, stored and sorted.
            budget.spend(
                _POINT_COST * len(outline)
                + _MEASURE_COST
                * sum(
                    int(abs(outline[i][1] - outline[i - 1][1]) / step) + 1
                    for i in range(len(outline))
                )
            )
        offset, spans = _band_spans(outline, y0, step, bands)
        rows = [k for k, row in enumerate(spans) if row]
        if not rows:
            return None
        area = sum(hi - lo for row in spans for lo, hi in row) * step
        # Running count of intervals up to each band, so the cost of comparing
        # a range of bands can be charged without walking them first.
        upto = [0]
        for row in spans:
            upto.append(upto[-1] + len(row))
        return offset, spans, offset + rows[0], offset + rows[-1], _bbox(outline), area, upto

    measured_a = [measure(o) for o in outlines_a]
    measured_b = [measure(o) for o in outlines_b]
    for i, ma in enumerate(measured_a):
        for j, mb in enumerate(measured_b):
            if ma is None or mb is None:
                # Too thin for the bands (or fewer than three points): use its box.
                box_a, box_b = boxes_a[i], boxes_b[j]
                if box_a is not None and box_b is not None:
                    table[i][j] = _rect_iou(box_a, box_b)
                continue
            off_a, spans_a, first_a, last_a, (ax1, _, ax2, _), area_a, upto_a = ma
            off_b, spans_b, first_b, last_b, (bx1, _, bx2, _), area_b, upto_b = mb
            first, last = max(first_a, first_b), min(last_a, last_b)
            if first > last or min(ax2, bx2) <= max(ax1, bx1):
                continue
            if budget is not None:
                # One step per band, plus one per interval walked in it,
                # because a jagged outline can have hundreds of intervals per
                # band.
                budget.spend(
                    _MEASURE_COST
                    * (
                        (last - first + 1)
                        + upto_a[last - off_a + 1]
                        - upto_a[first - off_a]
                        + upto_b[last - off_b + 1]
                        - upto_b[first - off_b]
                    )
                )
            shared = step * sum(
                _overlap(spans_a[k - off_a], spans_b[k - off_b]) for k in range(first, last + 1)
            )
            union = area_a + area_b - shared
            table[i][j] = shared / union if union > 0 else 0.0
    return table


def polygon_iou(poly_a: Sequence[Sequence[float]], poly_b: Sequence[Sequence[float]]) -> float:
    """IoU of two outlines: the area they share over the area they cover.

    The overlap is measured band by band (see _band_spans), not from the
    bounding boxes, so two different outlines with the same extent do not
    score 1.0. The result is accurate to well under 1% of the shapes' area,
    and exactly 1.0 for identical outlines. A point list of fewer than three
    points is taken as the rectangle it spans.
    """
    if not poly_a or not poly_b:
        return 0.0
    if len(poly_a) < 3 or len(poly_b) < 3:
        return box_iou(poly_a, poly_b)
    return outline_iou_table([poly_a], [poly_b])[0][0]


def matched_iou(
    shapes_a: Sequence[T], shapes_b: Sequence[T], iou: Callable[[T, T], float]
) -> float:
    """Agreement between two raters' shapes of one label on one frame.

    Each shape is paired with at most one of the other rater's, best overlaps
    first; a shape left unpaired on either side counts as 0, and the total is
    divided by the larger of the two counts. This makes the score symmetric:
    it does not depend on which rater counts as "first", two shapes cannot
    claim the same partner, and extra shapes from either rater lower the
    score (one shape against the same shape plus three more scores 0.25
    either way).
    """
    if not shapes_a and not shapes_b:
        return 0.0
    pairs = []
    for i, a in enumerate(shapes_a):
        for j, b in enumerate(shapes_b):
            v = iou(a, b)
            if v > 0:
                pairs.append((v, i, j))
    pairs.sort(key=lambda t: -t[0])
    used_a: set[int] = set()
    used_b: set[int] = set()
    total = 0.0
    for v, i, j in pairs:
        if i in used_a or j in used_b:
            continue
        used_a.add(i)
        used_b.add(j)
        total += v
    return total / max(len(shapes_a), len(shapes_b))


def binary_cohens_kappa(both: float, a_only: float, b_only: float, neither: float) -> float:
    """Cohen's kappa for two raters marking items present or absent, from the
    counts of the four outcomes (counts may be frame totals, not item lists,
    which is what keeps a long span cheap). Same value as ``cohens_kappa``."""
    n = both + a_only + b_only + neither
    if n <= 0:
        return 0.0
    po = (both + neither) / n
    pa, pb = (both + a_only) / n, (both + b_only) / n
    pe = pa * pb + (1 - pa) * (1 - pb)
    if pe == 1.0:
        return 1.0
    return (po - pe) / (1 - pe)


def binary_fleiss_and_ac1(items_by_present: dict[int, float], n_raters: int) -> tuple[float, float]:
    """Fleiss' kappa and Gwet's AC1 for items each of ``n_raters`` raters marks
    present or absent, from how many items had exactly c raters say present.
    Same values as ``fleiss_kappa`` and ``gwet_ac1`` on the rows [n - c, c],
    without building one row per item."""
    n_items = sum(items_by_present.values())
    if n_raters <= 1 or n_items <= 0:
        return 0.0, 0.0
    pair_count = n_raters * (n_raters - 1)
    p_bar = (
        sum(
            count * (c * c + (n_raters - c) * (n_raters - c) - n_raters) / pair_count
            for c, count in items_by_present.items()
        )
        / n_items
    )
    p_yes = sum(count * c for c, count in items_by_present.items()) / (n_items * n_raters)
    pe_fleiss = p_yes * p_yes + (1 - p_yes) * (1 - p_yes)
    pe_ac1 = 2 * p_yes * (1 - p_yes)
    fleiss = 1.0 if pe_fleiss == 1.0 else (p_bar - pe_fleiss) / (1 - pe_fleiss)
    ac1 = 1.0 if pe_ac1 >= 1.0 else (p_bar - pe_ac1) / (1 - pe_ac1)
    return fleiss, ac1


def cohens_kappa(labels_a: list[str], labels_b: list[str]) -> float:
    """Cohen's kappa for two raters on the same set of items.
    labels_a[i] and labels_b[i] are the labels assigned to item i."""
    if len(labels_a) != len(labels_b) or len(labels_a) == 0:
        return 0.0

    n = len(labels_a)
    categories = sorted(set(labels_a) | set(labels_b))
    cat_idx = {c: i for i, c in enumerate(categories)}
    k = len(categories)

    # Build confusion matrix
    matrix = [[0] * k for _ in range(k)]
    # Paired ratings: a length mismatch is a caller bug, not data to truncate.
    for a, b in zip(labels_a, labels_b, strict=True):
        matrix[cat_idx[a]][cat_idx[b]] += 1

    # Observed agreement
    po = sum(matrix[i][i] for i in range(k)) / n

    # Expected agreement
    pe = 0.0
    for i in range(k):
        row_sum = sum(matrix[i])
        col_sum = sum(matrix[j][i] for j in range(k))
        pe += (row_sum * col_sum) / (n * n)

    if pe == 1.0:
        return 1.0
    return (po - pe) / (1 - pe)


def gwet_ac1(ratings_matrix: list[list[int]]) -> float:
    """Gwet's AC1 agreement coefficient (chance-corrected, like Fleiss' kappa).

    Its chance-agreement term is robust to skewed category prevalence, so it
    avoids the "high observed agreement but near-zero kappa" paradox that Cohen's
    / Fleiss' kappa hit when one category (or one nearly-constant rater)
    dominates. ratings_matrix[i][j] = number of raters who assigned category j to
    item i (rows must share the same rater count).
    """
    if not ratings_matrix:
        return 0.0
    n_items = len(ratings_matrix)
    n_categories = len(ratings_matrix[0])
    n_raters = sum(ratings_matrix[0])
    if n_raters <= 1 or n_items == 0:
        return 0.0
    if n_categories < 2:
        return 1.0  # a single category: everyone agrees by definition

    # Observed agreement: mean per-item agreement (same as Fleiss' p-bar).
    p_a = (
        sum(
            (sum(r * r for r in row) - n_raters) / (n_raters * (n_raters - 1))
            for row in ratings_matrix
        )
        / n_items
    )
    # Category prevalence: mean proportion of each category across all ratings.
    pj = [sum(row[j] for row in ratings_matrix) / (n_items * n_raters) for j in range(n_categories)]
    pe_bar = sum(p * (1 - p) for p in pj) / (n_categories - 1)

    if pe_bar >= 1.0:
        return 1.0
    return (p_a - pe_bar) / (1 - pe_bar)


def fleiss_kappa(ratings_matrix: list[list[int]]) -> float:
    """Fleiss' kappa for N raters on M items with K categories.
    ratings_matrix[i][j] = number of raters who assigned category j to item i."""
    if not ratings_matrix:
        return 0.0

    n_items = len(ratings_matrix)
    n_categories = len(ratings_matrix[0])
    n_raters = sum(ratings_matrix[0])  # all rows should sum to same value

    if n_raters <= 1 or n_items == 0:
        return 0.0

    # Per-item agreement
    p_items = []
    for row in ratings_matrix:
        pi = (sum(r * r for r in row) - n_raters) / (n_raters * (n_raters - 1))
        p_items.append(pi)

    p_bar = sum(p_items) / n_items

    # Category proportions
    p_categories = []
    for j in range(n_categories):
        pj = sum(row[j] for row in ratings_matrix) / (n_items * n_raters)
        p_categories.append(pj)

    pe_bar = sum(pj * pj for pj in p_categories)

    if pe_bar == 1.0:
        return 1.0
    return (p_bar - pe_bar) / (1 - pe_bar)
