"""A sample's final set, worked out from several annotators' work.

Pure computation on plain data, no database (final_set_service feeds it and
stores what it returns), so the rules below can be tested on their own.

How it decides. On each frame, each label's shapes are grouped across the
annotators: a group contains at most one shape per annotator, joined best
overlaps first, and only shapes overlapping at least MATCH_IOU belong
together (they are drawings of the same object). Each group is combined by
the sample's rule, keeping what at least ``needed`` annotators covered:

- majority: more than half of them;
- intersection: all of them;
- union: any of them.

An object drawn by too few annotators for the rule is left out. Event tags
work frame by frame the same way: a label is in the final set on the frames
enough annotators tagged it.

Points are compared by distance, lines by how far each runs from the other,
everything else by the area it covers.
"""

import math
import uuid
from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass

from src.services.agreement_math import (
    _MEASURE_COST,
    _POINT_COST,
    WorkBudget,
    _band_spans,
    outline_iou_table,
)

RULES = ("majority", "intersection", "union")

# Two drawings overlapping at least this much are taken for the same object.
MATCH_IOU = 0.1
# Points within this distance (annotation pixels) are the same point.
POINT_MATCH_PX = 20.0
# Lines whose points lie this far from each other on average are apart.
LINE_MATCH_PX = 20.0
# How many points along a line are measured against the other.
_LINE_SAMPLES = 16
# Shapes are combined in horizontal bands: at most this many over an object's
# height, never thinner than a pixel.
_BANDS = 512
# Final tracks are named from the tracks they were made of, so building the
# same set twice gives the same track ids.
_FINAL_TRACKS = uuid.UUID("2f1f6c7e-3c55-4c3e-9a7b-6a9e2f0d8b41")

Point = list[float]


def needed(rule: str, raters: int) -> int:
    """How many annotators must have covered something for it to be in the
    final set: all of them (intersection), more than half (majority), or any
    (union)."""
    if rule == "intersection":
        return raters
    if rule == "majority":
        return raters // 2 + 1
    return 1


@dataclass(frozen=True)
class Piece:
    """One annotation: one annotator's outline, box, point or line on one frame."""

    annotation_id: str
    rater: int
    frame: int
    label: str
    kind: str  # polygon | bounding_box | mask | point | polyline
    points: tuple[tuple[float, float], ...]
    track: str | None = None
    group: int | None = None


@dataclass(frozen=True)
class Shape:
    """One annotator's drawing of one object on one frame: a single piece, or
    several when the object was drawn in parts (the pieces of one track, or
    of one group, as propagation and AI Segment make them)."""

    annotation_ids: tuple[str, ...]
    rater: int
    frame: int
    label: str
    kinds: tuple[str, ...]  # one per ring
    rings: tuple[tuple[tuple[float, float], ...], ...]
    track: str | None = None

    @property
    def kind(self) -> str:
        """The shape's kind: its pieces' when they agree, else polygon."""
        return self.kinds[0] if len(set(self.kinds)) == 1 else "polygon"


_AREA_KINDS = ("polygon", "mask", "bounding_box")


def objects(pieces: Sequence[Piece]) -> list[Shape]:
    """Pieces as objects: an annotator's pieces of one label on one frame that
    share a track (or, untracked, a group) are one object. Points and lines
    are never joined."""
    joined: dict[tuple, list[Piece]] = defaultdict(list)
    for p in pieces:
        if p.kind in _AREA_KINDS and p.track is not None:
            key: tuple = (p.rater, p.frame, p.label, "track", p.track)
        elif p.kind in _AREA_KINDS and p.group is not None:
            key = (p.rater, p.frame, p.label, "group", p.group)
        else:
            key = (p.rater, p.frame, p.label, "one", p.annotation_id)
        joined[key].append(p)
    out = []
    for key in sorted(joined, key=lambda k: tuple(str(x) for x in k)):
        parts = sorted(joined[key], key=lambda p: p.annotation_id)
        out.append(
            Shape(
                tuple(p.annotation_id for p in parts),
                parts[0].rater,
                parts[0].frame,
                parts[0].label,
                tuple(p.kind for p in parts),
                tuple(p.points for p in parts),
                parts[0].track,
            )
        )
    return out


@dataclass(frozen=True)
class Tag:
    """One annotator's event tag: a label on frames first..last."""

    annotation_id: str
    rater: int
    label: str
    first: int
    last: int


@dataclass
class FinalShape:
    """A shape of the final set."""

    frame: int
    label: str
    kind: str
    points: list[Point]
    rule: str  # majority | intersection | union
    sources: list[str]
    track: str | None
    object_key: str  # same key, same object (group and instance) across frames


@dataclass
class FinalTag:
    label: str
    first: int
    last: int
    sources: list[str]


@dataclass
class Plan:
    shapes: list[FinalShape]
    tags: list[FinalTag]


# ── geometry ──


def _box(points: Sequence[Sequence[float]]) -> tuple[float, float, float, float]:
    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    return min(xs), min(ys), max(xs), max(ys)


def _rect(box: Sequence[float]) -> list[Point]:
    x1, y1, x2, y2 = box[0], box[1], box[2], box[3]
    return [[x1, y1], [x2, y1], [x2, y2], [x1, y2]]


def _ring_outline(kind: str, ring: Sequence[Sequence[float]]) -> list[Point]:
    """What one piece covers, as an outline: a box as its rectangle, a line
    as the box around it."""
    if not ring:
        return []
    if kind in ("bounding_box", "polyline") or len(ring) < 3:
        return _rect(_box(ring))
    return [list(p) for p in ring]


def _outlines(s: Shape) -> list[list[Point]]:
    return [_ring_outline(k, r) for k, r in zip(s.kinds, s.rings, strict=True) if r]


def _point_score(a: Shape, b: Shape) -> float:
    if not a.rings or not b.rings or not a.rings[0] or not b.rings[0]:
        return 0.0
    d = math.dist(a.rings[0][0], b.rings[0][0])
    return max(0.0, 1.0 - d / POINT_MATCH_PX)


def _along(line: Sequence[Sequence[float]], n: int) -> list[tuple[float, float]]:
    """``n`` points spread evenly along a line, its ends included."""
    pts = [(float(p[0]), float(p[1])) for p in line]
    seg = [math.dist(pts[i], pts[i + 1]) for i in range(len(pts) - 1)]
    total = sum(seg)
    if total == 0:
        return [pts[0]] * n
    out = []
    i, done = 0, 0.0
    for step in range(n):
        target = total * step / (n - 1)
        while i < len(seg) - 1 and done + seg[i] < target:
            done += seg[i]
            i += 1
        t = min(1.0, max(0.0, (target - done) / seg[i])) if seg[i] else 0.0
        (ax, ay), (bx, by) = pts[i], pts[i + 1]
        out.append((ax + t * (bx - ax), ay + t * (by - ay)))
    return out


def _to_line(p: tuple[float, float], line: Sequence[Sequence[float]]) -> float:
    """How far a point is from the nearest part of a line."""
    if len(line) == 1:
        return math.dist(p, line[0])
    best = math.inf
    px, py = p
    for i in range(len(line) - 1):
        (ax, ay), (bx, by) = line[i], line[i + 1]
        dx, dy = bx - ax, by - ay
        length = dx * dx + dy * dy
        t = 0.0 if length == 0 else min(1.0, max(0.0, ((px - ax) * dx + (py - ay) * dy) / length))
        best = min(best, math.hypot(px - (ax + t * dx), py - (ay + t * dy)))
    return best


def _line_score(a: Shape, b: Shape, budget: WorkBudget) -> float:
    """How alike two lines are: 1 where each runs along the other, falling to
    0 as the points along either lie LINE_MATCH_PX from the other on
    average. Two lines crossing in an X are apart, however much the boxes
    around them overlap; a short line along part of a long one is not the
    same line."""
    if not a.rings or not b.rings or not a.rings[0] or not b.rings[0]:
        return 0.0
    la, lb = a.rings[0], b.rings[0]
    budget.spend(_MEASURE_COST * _LINE_SAMPLES * (len(la) + len(lb)))
    d = max(
        sum(_to_line(p, lb) for p in _along(la, _LINE_SAMPLES)) / _LINE_SAMPLES,
        sum(_to_line(p, la) for p in _along(lb, _LINE_SAMPLES)) / _LINE_SAMPLES,
    )
    return max(0.0, 1.0 - d / LINE_MATCH_PX)


def _coverage(
    outlines: Sequence[Sequence[Sequence[float]]],
    y0: float,
    step: float,
    bands: int,
    budget: WorkBudget | None,
) -> list[list[tuple[float, float]]]:
    """The area inside any of the outlines, band by band, as merged
    x-intervals."""
    per_band: list[list[tuple[float, float]]] = [[] for _ in range(bands)]
    for o in outlines:
        if len(o) < 3:
            continue
        if budget is not None:
            budget.spend(
                _POINT_COST * len(o)
                + _MEASURE_COST
                * sum(int(abs(o[i][1] - o[i - 1][1]) / step) + 1 for i in range(len(o)))
            )
        offset, spans = _band_spans(o, y0, step, bands)
        for r, row in enumerate(spans, start=offset):
            per_band[r].extend(iv for iv in row if iv[1] > iv[0])
    merged: list[list[tuple[float, float]]] = []
    for row in per_band:
        row.sort()
        out: list[tuple[float, float]] = []
        for lo, hi in row:
            if out and lo <= out[-1][1]:
                out[-1] = (out[-1][0], max(out[-1][1], hi))
            else:
                out.append((lo, hi))
        merged.append(out)
    return merged


def _span_overlap(a: list[tuple[float, float]], b: list[tuple[float, float]]) -> float:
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


def _multi_iou(a: list[list[Point]], b: list[list[Point]], budget: WorkBudget) -> float:
    """Overlap of two drawings in several pieces: the area both cover over the
    area either covers, measured in bands like everything else here."""
    every = [o for o in (*a, *b) if len(o) >= 3]
    if not every:
        return 0.0
    _, y0, _, y1 = _box([p for o in every for p in o])
    if y1 <= y0:
        return 0.0
    bands = min(_BANDS, max(1, math.ceil(y1 - y0)))
    step = (y1 - y0) / bands
    cov_a = _coverage(a, y0, step, bands, budget)
    cov_b = _coverage(b, y0, step, bands, budget)
    area_a = sum(hi - lo for row in cov_a for lo, hi in row)
    area_b = sum(hi - lo for row in cov_b for lo, hi in row)
    shared = sum(_span_overlap(x, y) for x, y in zip(cov_a, cov_b, strict=True))
    union = area_a + area_b - shared
    return shared / union if union > 0 else 0.0


def _class(s: Shape) -> str:
    """What a shape is compared with: points with points, lines with lines,
    areas (outlines, boxes, masks) with areas."""
    return "point" if s.kind == "point" else "line" if s.kind == "polyline" else "area"


def _scores(a: list[Shape], b: list[Shape], budget: WorkBudget) -> list[list[float]]:
    """How much each of ``a`` overlaps each of ``b`` (1 identical, 0 apart):
    points by distance, lines by how far apart they run, everything else by
    the area it covers. ``a`` and ``b`` are of one class (see _class)."""
    if a and b and a[0].kind == "point":
        budget.spend_pairs(len(a), len(b))
        return [[_point_score(x, y) for y in b] for x in a]
    if a and b and a[0].kind == "polyline":
        budget.spend_pairs(len(a), len(b))
        return [[_line_score(x, y, budget) for y in b] for x in a]
    if all(len(s.rings) == 1 for s in (*a, *b)):
        return outline_iou_table([_outlines(x)[0] for x in a], [_outlines(y)[0] for y in b], budget)
    budget.spend_pairs(len(a), len(b))
    return [[_multi_iou(_outlines(x), _outlines(y), budget) for y in b] for x in a]


def group_shapes(shapes: list[Shape], budget: WorkBudget) -> list[list[Shape]]:
    """One frame's shapes of one label, grouped across annotators: each group
    one object, at most one drawing of it per annotator, in annotator order.

    Points are only grouped with points, lines with lines. Deterministic: the
    same shapes in any order give the same groups.
    """
    shapes = sorted(shapes, key=lambda s: (s.rater, s.annotation_ids))
    by_rater_kind: dict[tuple[int, str], list[int]] = defaultdict(list)
    for i, s in enumerate(shapes):
        by_rater_kind[(s.rater, _class(s))].append(i)
    score: dict[tuple[int, int], float] = {}
    keys = sorted(by_rater_kind)
    for ai, ka in enumerate(keys):
        for kb in keys[ai + 1 :]:
            if ka[0] == kb[0] or ka[1] != kb[1]:
                continue
            ia, ib = by_rater_kind[ka], by_rater_kind[kb]
            table = _scores([shapes[i] for i in ia], [shapes[j] for j in ib], budget)
            for x, i in enumerate(ia):
                for y, j in enumerate(ib):
                    if table[x][y] > 0:
                        score[(min(i, j), max(i, j))] = table[x][y]
    group_of = list(range(len(shapes)))
    members: dict[int, list[int]] = {i: [i] for i in range(len(shapes))}
    for (i, j), v in sorted(score.items(), key=lambda kv: (-kv[1], kv[0])):
        if v < MATCH_IOU:
            break
        gi, gj = group_of[i], group_of[j]
        if gi == gj:
            continue
        raters_i = {shapes[m].rater for m in members[gi]}
        if any(shapes[m].rater in raters_i for m in members[gj]):
            continue
        for m in members[gj]:
            group_of[m] = gi
        members[gi].extend(members.pop(gj))
    return [
        [shapes[m] for m in sorted(members[idx], key=lambda m: shapes[m].rater)]
        for idx in sorted(members, key=lambda g: min(members[g]))
    ]


def _rdp(points: list[Point], eps: float) -> list[Point]:
    """Ramer-Douglas-Peucker on an open path."""
    if len(points) < 3:
        return points
    keep = [False] * len(points)
    keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:
        lo, hi = stack.pop()
        (x1, y1), (x2, y2) = points[lo], points[hi]
        dx, dy = x2 - x1, y2 - y1
        norm = math.hypot(dx, dy)
        far, far_d = -1, eps
        for i in range(lo + 1, hi):
            px, py = points[i]
            d = (
                abs(dy * px - dx * py + x2 * y1 - y2 * x1) / norm
                if norm
                else math.hypot(px - x1, py - y1)
            )
            if d > far_d:
                far, far_d = i, d
        if far >= 0:
            keep[far] = True
            stack.append((lo, far))
            stack.append((far, hi))
    return [p for p, k in zip(points, keep, strict=True) if k]


def _simplify_ring(ring: list[Point], eps: float) -> list[Point]:
    """A closed outline with points closer than ``eps`` to the line through
    their neighbours removed; split at its two farthest-apart points so both
    halves keep their corners."""
    if len(ring) <= 4:
        return ring
    start = ring[0]
    far = max(range(len(ring)), key=lambda i: math.dist(start, ring[i]))
    a = _rdp(ring[: far + 1], eps)
    b = _rdp([*ring[far:], start], eps)
    out = a[:-1] + b[:-1]
    return out if len(out) >= 3 else ring


def _area(ring: Sequence[Sequence[float]]) -> float:
    """Signed area, positive for a ring drawn clockwise on screen (y down)."""
    return 0.5 * sum(
        ring[i][0] * ring[(i + 1) % len(ring)][1] - ring[(i + 1) % len(ring)][0] * ring[i][1]
        for i in range(len(ring))
    )


def _minus(a: list[tuple[float, float]], b: list[tuple[float, float]]) -> list[tuple[float, float]]:
    """The parts of sorted disjoint intervals ``a`` that ``b`` does not cover."""
    out = []
    j = 0
    for lo, hi in a:
        cur = lo
        while j < len(b) and b[j][1] <= cur:
            j += 1
        k = j
        while k < len(b) and b[k][0] < hi:
            if b[k][0] > cur:
                out.append((cur, b[k][0]))
            cur = max(cur, b[k][1])
            k += 1
        if cur < hi:
            out.append((cur, hi))
    return out


def _trace(rows: list[list[tuple[float, float]]]) -> list[list[tuple[float, int]]]:
    """The outer outlines of a shape given as filled x-intervals per row
    (row r spans r..r+1), as (x, row) corners. Holes are left out (filled
    in): a final shape is one outline. Pieces touching only at a corner stay
    separate.

    Every boundary edge is directed with the filled side on its right
    (clockwise round a piece on screen): along the top of a row where the row
    above is empty, down the right end of a run, back along the bottom, up
    the left end. Chained edge to edge, they close into rings; a ring drawn
    the other way round is a hole.
    """
    nxt: dict[tuple[float, int], list[tuple[float, int]]] = defaultdict(list)
    for r, runs in enumerate(rows):
        above = rows[r - 1] if r > 0 else []
        below = rows[r + 1] if r + 1 < len(rows) else []
        for lo, hi in _minus(runs, above):
            nxt[(lo, r)].append((hi, r))
        for lo, hi in _minus(runs, below):
            nxt[(hi, r + 1)].append((lo, r + 1))
        for lo, hi in runs:
            nxt[(hi, r)].append((hi, r + 1))
            nxt[(lo, r + 1)].append((lo, r))
    rings = []
    while nxt:
        start = next(iter(nxt))
        ring = [start]
        here: tuple[float, int] = start
        came: tuple[float, int] | None = None
        while True:
            options = nxt[here]
            to = options[0]
            if len(options) > 1 and came is not None:
                # Where two pieces touch at a corner, turn right, which keeps
                # them apart.
                dx, dy = _sign(here[0] - came[0]), _sign(here[1] - came[1])
                for option in options:
                    if (_sign(option[0] - here[0]), _sign(option[1] - here[1])) == (-dy, dx):
                        to = option
                        break
            options.remove(to)
            if not options:
                del nxt[here]
            came, here = here, to
            if here == start:
                break
            ring.append(here)
        rings.append(ring)
    return [ring for ring in rings if _area(ring) > 0]


def _sign(v: float) -> int:
    return (v > 0) - (v < 0)


def _without_collinear(ring: list[tuple[float, float]]) -> list[tuple[float, float]]:
    out = []
    n = len(ring)
    for i in range(n):
        (ax, ay), (bx, by), (cx, cy) = ring[i - 1], ring[i], ring[(i + 1) % n]
        if abs((bx - ax) * (cy - by) - (by - ay) * (cx - bx)) > 1e-9:
            out.append(ring[i])
    return out


def combine_areas(
    contributors: Sequence[Sequence[Sequence[Sequence[float]]]],
    k: int,
    budget: WorkBudget | None = None,
) -> list[list[Point]]:
    """The area covered by at least ``k`` contributors, as outlines. A
    contributor is one annotator's drawing, in one piece or several.

    Measured in thin horizontal bands over the shapes (as agreement measures
    overlap, at most _BANDS of them, never thinner than a pixel): exact along
    each band, so the result is off by at most one band's height up and down.
    Traced back to outlines, simplified to within a band, largest first.
    Pieces smaller than four band-heights squared are dropped. The work is
    charged to ``budget``.
    """
    contributors = [[o for o in c if len(o) >= 3] for c in contributors]
    contributors = [c for c in contributors if c]
    if not contributors or k < 1 or k > len(contributors):
        return []
    _, y0, _, y1 = _box([p for c in contributors for o in c for p in o])
    if y1 <= y0:
        return []
    step = max(1.0, (y1 - y0) / _BANDS)
    bands = max(1, math.ceil((y1 - y0) / step))
    edges: list[list[tuple[float, int]]] = [[] for _ in range(bands)]
    for c in contributors:
        for r, row in enumerate(_coverage(c, y0, step, bands, budget)):
            for lo, hi in row:
                edges[r].append((lo, 1))
                edges[r].append((hi, -1))
    rows: list[list[tuple[float, float]]] = []
    for row_edges in edges:
        row_edges.sort(key=lambda e: (e[0], -e[1]))
        runs: list[tuple[float, float]] = []
        depth = 0
        start = 0.0
        for x, delta in row_edges:
            before = depth
            depth += delta
            if before < k <= depth:
                start = x
            elif depth < k <= before and x > start:
                if runs and runs[-1][1] >= start:
                    runs[-1] = (runs[-1][0], x)
                else:
                    runs.append((start, x))
        rows.append(runs)
    if budget is not None:
        budget.spend(_MEASURE_COST * sum(len(r) + 1 for r in rows))
    out = []
    for ring in _trace(rows):
        # The last band can extend past the lowest outline (by up to a band's
        # height), so its bottom edge is placed where the outlines end.
        # Otherwise a final polygon could reach below every annotator's.
        points = [(x, min(y0 + r * step, y1)) for x, r in ring]
        if _area(points) < 4 * step * step:
            continue
        simplified = _simplify_ring([list(p) for p in _without_collinear(points)], step)
        if len(simplified) >= 3:
            out.append(simplified)
    out.sort(key=lambda r: -_area(r))
    return out


def combine_boxes(boxes: list[tuple[float, float, float, float]], k: int) -> Point | None:
    """The box covered by at least ``k`` boxes along each side: the k-th
    smallest left and top edges, the k-th largest right and bottom ones. All
    of them (k = n) is their intersection, any (k = 1) the box around them."""
    if not boxes or k < 1 or k > len(boxes):
        return None
    left = sorted(b[0] for b in boxes)[k - 1]
    top = sorted(b[1] for b in boxes)[k - 1]
    right = sorted((b[2] for b in boxes), reverse=True)[k - 1]
    bottom = sorted((b[3] for b in boxes), reverse=True)[k - 1]
    if right <= left or bottom <= top:
        return None
    return [left, top, right, bottom]


def combined_kind(group: list[Shape]) -> str:
    """The kind of what combine gives for a group."""
    if group[0].kind == "point":
        return "point"
    if any("polyline" in s.kinds for s in group):
        return group[0].kinds[0]
    if all(s.kinds == ("bounding_box",) for s in group):
        return "bounding_box"
    return "polygon"


def combine(
    group: list[Shape], k: int, budget: WorkBudget | None = None
) -> tuple[str, list[list[Point]]]:
    """A group's drawings combined, keeping what at least ``k`` of them cover:
    (kind, outlines). Boxes stay a box, points become their mean, lines the
    first one's (a line has no area to combine)."""
    kind = combined_kind(group)
    if kind == "point":
        pts = [s.rings[0][0] for s in group if s.rings and s.rings[0]]
        if not pts:
            return "point", []
        return "point", [[[sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts)]]]
    if any("polyline" in s.kinds for s in group):
        return kind, [[list(p) for p in group[0].rings[0]]]
    if kind == "bounding_box":
        box = combine_boxes([_box(s.rings[0]) for s in group if s.rings[0]], k)
        return "bounding_box", [_rect(box)] if box else []
    return "polygon", combine_areas([_outlines(s) for s in group], k, budget)


# ── the plan ──


def final_track(tracks: Sequence[str | None]) -> str | None:
    """The track id of a final object made from these annotators' tracks, the
    same every time it is built from them; None when none was tracked."""
    known = sorted({t for t in tracks if t})
    if not known:
        return None
    return str(uuid.uuid5(_FINAL_TRACKS, "|".join(known)))


def _node(label: str, track: str | None) -> str | None:
    """A track as _Tracks knows it: of one label (a track id reused under
    another label is another object)."""
    return f"{label}\x1f{track}" if track else None


class _Tracks:
    """Which annotators' tracks make one final object: tracks whose drawings
    were grouped together on some frame, joined (so a track one annotator
    drew for 100 frames and another for 10 is one object, not three).

    Never two tracks one annotator drew on the same frame: those are two
    objects to that annotator, so a join that would put them together (two
    people crossing, an annotator's track ids swapped halfway) is left out.
    """

    def __init__(self, frames: dict[str, dict[int, set[int]]]) -> None:
        # Each track's frames, per annotator who drew it. Once tracks are
        # joined, the frames are kept per component, on the component's root.
        self.frames = {node: {r: set(fs) for r, fs in by.items()} for node, by in frames.items()}
        self.parent: dict[str, str] = {node: node for node in frames}
        self._members: dict[str, list[str]] | None = None

    def find(self, t: str) -> str:
        self.parent.setdefault(t, t)
        while self.parent[t] != t:
            self.parent[t] = self.parent[self.parent[t]]
            t = self.parent[t]
        return t

    def join(self, nodes: Sequence[str | None]) -> None:
        known = [t for t in nodes if t]
        for t in known[1:]:
            a, b = self.find(known[0]), self.find(t)
            if a == b:
                continue
            fa, fb = self.frames.setdefault(a, {}), self.frames.setdefault(b, {})
            if any(r in fa and not fa[r].isdisjoint(fs) for r, fs in fb.items()):
                continue
            root, child = min(a, b), max(a, b)
            self.parent[child] = root
            into, out = self.frames[root], self.frames.pop(child)
            for r, fs in out.items():
                into.setdefault(r, set()).update(fs)
            self._members = None

    def final(self, nodes: Sequence[str | None]) -> str | None:
        """The final track of a group: that of its first tracked drawing's
        component (a group whose tracks were kept apart follows its first
        annotator's)."""
        known = [t for t in nodes if t]
        if not known:
            return None
        root = self.find(known[0])
        if self._members is None or root not in self._members:
            members: dict[str, list[str]] = defaultdict(list)
            for t in list(self.parent):
                members[self.find(t)].append(t)
            self._members = members
        return final_track(self._members[root])


@dataclass
class PlannedObject:
    """An object of the final set before its drawings are combined: the
    annotators' drawings of it on one frame, and the track and key it gets."""

    frame: int
    label: str
    group: list[Shape]
    sources: list[str]
    track: str | None
    key: str


def plan_objects(
    pieces: list[Piece], raters: int, rule: str, budget: WorkBudget
) -> list[PlannedObject]:
    """The final set's objects, matched across annotators but not yet
    combined (the matching is a small part of the work): those drawn by
    enough annotators for the rule. plan_shapes combines each."""
    k = needed(rule, raters)
    by_frame_label: dict[tuple[int, str], list[Shape]] = defaultdict(list)
    track_frames: dict[str, dict[int, set[int]]] = defaultdict(lambda: defaultdict(set))
    for shape in objects(pieces):
        by_frame_label[(shape.frame, shape.label)].append(shape)
        node = _node(shape.label, shape.track)
        if node:
            track_frames[node][shape.rater].add(shape.frame)
    grouped = []
    tracks = _Tracks(track_frames)
    for (frame, label), frame_shapes in sorted(by_frame_label.items()):
        for group in group_shapes(frame_shapes, budget):
            tracks.join([_node(label, s.track) for s in group])
            grouped.append((frame, label, group))
    # On each frame, the groups with most annotators first: they keep their
    # object's track when two groups would share one.
    grouped.sort(key=lambda g: (g[0], g[1], -len(g[2]), [s.rater for s in g[2]]))
    planned: list[PlannedObject] = []
    used: dict[tuple[int, str], set[str]] = defaultdict(set)
    for frame, label, group in grouped:
        track = tracks.final([_node(label, s.track) for s in group])
        if track is not None and track in used[(frame, label)]:
            # A track is one object, and one object is in one place on a
            # frame: a second group on this frame mapping to it (one
            # annotator's box drifting away from the other's) is its own,
            # named after its own tracks so it stays one across frames.
            own = sorted({n for s in group if (n := _node(label, s.track))})
            track = str(uuid.uuid5(_FINAL_TRACKS, "apart|" + "|".join(own)))
        if track is not None:
            used[(frame, label)].add(track)
        # Drawn by too few annotators for the rule: nothing of it is covered
        # by enough of them.
        if len(group) < k:
            continue
        sources = [a for s in group for a in s.annotation_ids]
        key = track or f"{label}:{frame}:{sources[0]}"
        planned.append(PlannedObject(frame, label, group, sources, track, key))
    return planned


def plan_shapes(
    pieces: list[Piece], raters: int, rule: str, budget: WorkBudget
) -> list[FinalShape]:
    """The final set's shapes: each object combined by the rule."""
    k = needed(rule, raters)
    finals: list[FinalShape] = []
    for o in plan_objects(pieces, raters, rule, budget):
        kind, outlines = combine(o.group, k, budget)
        for outline in outlines:
            finals.append(
                FinalShape(o.frame, o.label, kind, outline, rule, o.sources, o.track, o.key)
            )
    return finals


def plan_tags(tags: list[Tag], raters: int, rule: str) -> list[FinalTag]:
    """Event tags: the frame ranges on which enough annotators tagged each
    label."""
    k = needed(rule, raters)
    finals: list[FinalTag] = []
    by_label: dict[str, list[Tag]] = defaultdict(list)
    for t in tags:
        by_label[t.label].append(t)
    for label in sorted(by_label):
        events: dict[int, list[tuple[Tag, int]]] = defaultdict(list)
        for t in by_label[label]:
            events[t.first].append((t, 1))
            events[t.last + 1].append((t, -1))
        active: dict[int, list[Tag]] = defaultdict(list)
        points = sorted(events)
        last_final: FinalTag | None = None
        for i, frame in enumerate(points):
            for t, delta in events[frame]:
                if delta > 0:
                    active[t.rater].append(t)
                else:
                    active[t.rater].remove(t)
                    if not active[t.rater]:
                        del active[t.rater]
            if i + 1 >= len(points) or len(active) < k:
                last_final = None
                continue
            first, last = frame, points[i + 1] - 1
            ids = {t.annotation_id for ts in active.values() for t in ts}
            if last_final is not None and last_final.last == first - 1:
                last_final.last = last
                last_final.sources = sorted(set(last_final.sources) | ids)
            else:
                last_final = FinalTag(label, first, last, sorted(ids))
                finals.append(last_final)
    return finals


def plan(
    shapes: list[Piece],
    tags: list[Tag],
    raters: int,
    rule: str,
    budget: WorkBudget,
) -> Plan:
    """The final set for a sample, by its rule."""
    if rule not in RULES:
        raise ValueError(f"Unknown rule {rule!r}")
    return Plan(plan_shapes(shapes, raters, rule, budget), plan_tags(tags, raters, rule))
