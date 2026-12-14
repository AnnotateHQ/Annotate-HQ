"""Insights: what a workspace's annotations say about its videos.

Annotating is rarely the goal: a team annotates surgical phases to learn how
long each phase takes and in what order they come, draws instruments to learn
which ones are used when and where, and writes texts to note what it saw. This
service gathers, for each sample:

- the events on its timeline, and which objects were drawn during each event
  (the tags of one label that touch or overlap are one event, joined_events:
  a frame without the tag ends it. On a video sample of kept frames (a reduced
  frame rate, random or evenly spaced frames) each kept frame stands for the
  video up to the next kept frame, kept_events, so tags on kept frames one
  after the other are one event);
- when each object is drawn (its stretches), where on the image, how large,
  and which objects are drawn on the same frames;
- the texts written on it, with their frames;
- on CT scans, where each object is in two more views: from the front
  (coronal) and from the side (sagittal), the head at the top. Each scan is
  stretched to the same height (a slice is placed by its position in its
  scan), and each cell counts the slices at its level on which the label's
  boxes cover it.

Each sample is read from one layer, as reviewed as possible:

- its final set, when it has one;
- else the work of its one annotator, when one person annotated it (or one
  person drew on it, such as a manager annotating alone);
- else what its annotators agree on: their work combined by the sample's
  rule, as its final set would be built (consensus.plan), without storing
  anything. Counting each annotator's work would count the same event several
  times. Only a sample too large to combine, or one left when the time for
  combining has run out, is left out, with a note.

"Frames on which an object appears" are counted among the frames with shapes
inside the event, so a sample annotated one frame per second is measured on
those frames, not on the frames in between that nobody looked at. For the same
reason, an object's stretch joins the frames with shapes it is drawn on in a
row, and ends on the first frame with shapes that does not have it.
"""

import asyncio
import time
import uuid
from bisect import bisect_right
from collections import Counter, OrderedDict, defaultdict
from dataclasses import dataclass
from itertools import pairwise
from statistics import median

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from src.config import settings
from src.models.annotation import Annotation, AnnotationType
from src.models.dataset import Dataset, MediaKind
from src.models.label import Label, LabelType
from src.models.sample import Sample, SampleType
from src.models.workspace import Workspace
from src.services import consensus, sample_clips
from src.services.agreement_math import AgreementTooLarge, WorkBudget
from src.services.annotation_space import coordinate_space
from src.services.final_set_service import build_budget
from src.services.raters import rater_ids

SHAPES = (
    AnnotationType.polygon,
    AnnotationType.bounding_box,
    AnnotationType.point,
    AnnotationType.polyline,
    AnnotationType.mask,
)
#: Shapes with an area (a point or a line has none).
_AREAS = (AnnotationType.polygon, AnnotationType.bounding_box, AnnotationType.mask)
#: Objects under 32 x 32 pixels, the "small" objects of COCO: detectors find
#: them least well, so a training set with many of them is worth knowing.
SMALL_AREA = 32 * 32
#: Columns of the grid on which "where each object is" is counted; the rows
#: follow the shape of the image.
GRID_COLUMNS = 32
#: The most texts sent to the page, all samples together.
MAX_TEXTS = 10_000
TOO_LARGE = "Too many shapes to combine its annotators' work."
LATE = "Its annotators' work could not be combined in time."


@dataclass
class _Row:
    label_id: uuid.UUID
    kind: AnnotationType
    frame: int
    start: int | None
    end: int | None
    created_by: uuid.UUID | None
    is_final: bool
    corrects: uuid.UUID | None
    points: list | None = None
    text: str | None = None
    # What combining several annotators' work needs (agreed_rows).
    id: str = ""
    track: str | None = None
    group: int | None = None
    changed: str = ""


def choose_layer(
    sample: Sample, rows: list[_Row]
) -> tuple[str | None, list[_Row], list[uuid.UUID]]:
    """The layer a sample is read from, its rows and whose work it is:

    - ("final", the final set, []);
    - ("one", one person's work, [that person]);
    - ("agreed", the work of several annotators, them), to be combined
      (agreed_rows);
    - (None, [], []) when nothing is drawn on it.

    The annotators are those its final set is built from (the assigned
    annotators, not its reviewers) who have drawn on it: someone assigned who
    has not started would leave nothing agreed by every annotator. When none
    of them has drawn, whoever drew is counted, reviewers last."""
    final = [r for r in rows if r.is_final]
    if final or sample.final_built_at is not None:
        return "final", final, []
    own = [r for r in rows if r.corrects is None and r.created_by is not None]
    people = {r.created_by for r in own if r.created_by is not None}
    if not people:
        return None, [], []
    annotators, reviewers = rater_ids(sample)
    raters = sorted((annotators & people) - reviewers or people - reviewers or people, key=str)
    theirs = [r for r in own if r.created_by in raters]
    return ("one" if len(raters) == 1 else "agreed"), theirs, raters


def _points(points: list | None) -> tuple[tuple[float, float], ...]:
    """A shape's points as the final set's combining takes them."""
    try:
        return tuple((float(p[0]), float(p[1])) for p in points or [] if len(p) >= 2)
    except (TypeError, ValueError):
        return ()


def agreed_rows(
    rows: list[_Row], raters: list[uuid.UUID], rule: str, first: int, last: int, budget: WorkBudget
) -> list[_Row]:
    """What ``raters`` agree on in ``rows``, as a final set built by ``rule``
    from their work would contain (final_set_service.build): shapes and events
    combined by the rule, and every distinct text, since a text cannot be
    decided by a vote. Raises AgreementTooLarge past the budget."""
    index = {uid: i for i, uid in enumerate(raters)}
    pieces: list[consensus.Piece] = []
    tags: list[consensus.Tag] = []
    texts: dict[tuple, _Row] = {}
    for r in sorted(rows, key=lambda r: (r.frame, r.id)):
        i = index.get(r.created_by) if r.created_by is not None else None
        if i is None:
            continue
        if r.kind == AnnotationType.tag:
            if (span := _span(r, first, last)) is not None:
                tags.append(consensus.Tag(r.id, i, str(r.label_id), *span))
        elif r.kind == AnnotationType.text:
            texts.setdefault((r.label_id, r.frame, r.start, r.end, r.text), r)
        elif points := _points(r.points):
            pieces.append(
                consensus.Piece(
                    r.id, i, r.frame, str(r.label_id), r.kind.value, points, r.track, r.group
                )
            )
    plan = consensus.plan(pieces, tags, len(raters), rule, budget)
    out = [
        _Row(
            uuid.UUID(f.label),
            AnnotationType(f.kind),
            f.frame,
            None,
            None,
            None,
            True,
            None,
            f.points,
        )
        for f in plan.shapes
    ]
    out += [
        _Row(uuid.UUID(t.label), AnnotationType.tag, t.first, t.first, t.last, None, True, None)
        for t in plan.tags
    ]
    return out + list(texts.values())


# What several annotators agree on, per sample, kept while nothing it was
# combined from has changed, so opening the page again does not combine
# everything again (a CT scan outlined by six annotators takes seconds).
# Keyed by every input, so a stale result is never used. Per process, bounded
# by the number of points kept.
_AGREED: OrderedDict[tuple, list[_Row]] = OrderedDict()
_AGREED_MAX_POINTS = 2_000_000
_agreed_points = 0


def _points_in(rows: list[_Row]) -> int:
    return sum(len(r.points or []) for r in rows)


def _remember(key: tuple, rows: list[_Row]) -> None:
    global _agreed_points
    if (old := _AGREED.pop(key, None)) is not None:
        _agreed_points -= _points_in(old)
    n = _points_in(rows)
    if n > _AGREED_MAX_POINTS:
        return
    _AGREED[key] = rows
    _agreed_points += n
    while _agreed_points > _AGREED_MAX_POINTS and _AGREED:
        _, old = _AGREED.popitem(last=False)
        _agreed_points -= _points_in(old)


def _now() -> float:
    """The clock of the time limit (separate, so a test can move it)."""
    return time.monotonic()


def presence(
    spans: list[tuple[uuid.UUID, int, int]], shape_frames: dict[int, set[uuid.UUID]]
) -> dict[uuid.UUID, dict]:
    """For each event label: the frames with shapes inside its events, and on
    how many of those each shape label appears. A frame inside two events of
    one label counts once for it."""
    out: dict[uuid.UUID, dict] = {}
    by_label: dict[uuid.UUID, list[tuple[int, int]]] = defaultdict(list)
    for label, start, end in spans:
        by_label[label].append((start, end))
    for label, ranges in by_label.items():
        merged: list[list[int]] = []
        for start, end in sorted(ranges):
            if merged and start <= merged[-1][1] + 1:
                merged[-1][1] = max(merged[-1][1], end)
            else:
                merged.append([start, end])
        starts = [m[0] for m in merged]
        frames = 0
        counts: dict[uuid.UUID, int] = defaultdict(int)
        for frame, labels in shape_frames.items():
            k = bisect_right(starts, frame) - 1
            if k < 0 or merged[k][1] < frame:
                continue
            frames += 1
            for shape_label in labels:
                counts[shape_label] += 1
        out[label] = {"frames": frames, "by_label": dict(counts)}
    return out


def object_stretches(
    shape_frames: dict[int, set[uuid.UUID]], clips: list[tuple[int, int]] | None = None
) -> list[tuple[uuid.UUID, int, int]]:
    """When each object is drawn: (label, first frame, last frame) stretches.

    Only the frames with shapes are known to have been looked at, so a
    stretch joins the frames with shapes that have the label one after the
    other, and ends on a frame with shapes that does not have it. A gap of
    more than twice the usual spacing between frames with shapes also ends it:
    nothing is known about the frames in that gap.

    In a sample made of ``clips``, a stretch ends with its clip, as an event
    does (cut_at_clips): the frames between two clips are not in the sample."""
    frames = sorted(shape_frames)
    if not frames:
        return []
    gaps = [b - a for a, b in pairwise(frames)]
    reach = 2 * median(gaps) if gaps else 1
    starts = sorted(a for a, _ in clips or [])

    def clip_of(frame: int) -> int:
        return bisect_right(starts, frame)

    open_: dict[uuid.UUID, list[int]] = {}
    out: list[tuple[uuid.UUID, int, int]] = []
    for frame in frames:
        here = shape_frames[frame]
        for label in list(open_):
            first, last = open_[label]
            if label not in here or frame - last > reach or clip_of(frame) != clip_of(last):
                out.append((label, first, last))
                del open_[label]
        for label in here:
            if label in open_:
                open_[label][1] = frame
            else:
                open_[label] = [frame, frame]
    out += [(label, first, last) for label, (first, last) in open_.items()]
    out.sort(key=lambda s: (s[1], s[2], str(s[0])))
    return out


def shape_box(points: list | None) -> tuple[float, float, float, float] | None:
    """The box around a shape's points: x0, y0, x1, y1."""
    if not points:
        return None
    try:
        xs = [float(p[0]) for p in points]
        ys = [float(p[1]) for p in points]
    except (TypeError, ValueError, IndexError):
        return None
    return min(xs), min(ys), max(xs), max(ys)


def shape_area(kind: AnnotationType, points: list | None) -> float | None:
    """A shape's area in pixels: its outline's for a polygon or a mask, its
    box's for a box. A point or a line has none."""
    if kind not in _AREAS or not points or len(points) < 3:
        return None
    if kind == AnnotationType.bounding_box:
        box = shape_box(points)
        return None if box is None else (box[2] - box[0]) * (box[3] - box[1])
    try:
        total = sum(
            float(a[0]) * float(b[1]) - float(b[0]) * float(a[1])
            for a, b in zip(points, [*points[1:], points[0]], strict=True)
        )
    except (TypeError, ValueError, IndexError):
        return None
    return abs(total) / 2


def grid_rows(width: int, height: int) -> int:
    """Rows of the "where" grid for an image of this shape (GRID_COLUMNS
    columns), between 8 and 32."""
    if width <= 0 or height <= 0:
        return 18
    return max(8, min(32, round(GRID_COLUMNS * height / width)))


def add_to_grid(
    grid: list[list[int]], box: tuple[float, float, float, float], width: int, height: int
) -> None:
    """Count one object in every cell its box covers (the box in pixels of an
    image of width x height)."""
    rows, cols = len(grid), len(grid[0])
    x0, y0, x1, y1 = box
    # A box that ends on a cell's edge does not reach into that cell.
    c0 = max(0, min(cols - 1, int(x0 / width * cols)))
    c1 = max(c0, min(cols - 1, int(x1 / width * cols - 1e-9)))
    r0 = max(0, min(rows - 1, int(y0 / height * rows)))
    r1 = max(r0, min(rows - 1, int(y1 / height * rows - 1e-9)))
    for r in range(r0, r1 + 1):
        row = grid[r]
        for c in range(c0, c1 + 1):
            row[c] += 1


def cells(lo: float, hi: float, size: float, n: int) -> range:
    """The cells, of n across ``size`` pixels, that ``lo`` to ``hi`` covers;
    as add_to_grid, an edge on a cell's border does not reach into it."""
    a = max(0, min(n - 1, int(lo / size * n)))
    b = max(a, min(n - 1, int(hi / size * n - 1e-9)))
    return range(a, b + 1)


def scan_shape(ds: Dataset) -> tuple[float, float, float] | None:
    """A scan's size in mm: across (x), front to back (y) and head to feet
    (its slices); None for a video or a scan not read yet."""
    meta = ds.scan_meta if isinstance(ds.scan_meta, dict) else None
    try:
        z, y, x = (int(v) for v in meta["shape"])  # type: ignore[index]
        sx, sy, sz = (float(v) for v in meta["spacing"])  # type: ignore[index]
    except (TypeError, KeyError, ValueError):
        return None
    if min(x, y, z) <= 0 or min(sx, sy, sz) <= 0:
        return None
    return round(x * sx, 1), round(y * sy, 1), round(z * sz, 1)


def side_rows(width_mm: float, height_mm: float) -> int:
    """Rows of the coronal and sagittal grids (GRID_COLUMNS columns) for a
    scan this wide and this long, between 8 and 64."""
    return max(8, min(64, round(GRID_COLUMNS * height_mm / width_mm)))


def size_summary(shares: list[float]) -> dict | None:
    """The sizes of a label's objects, as shares of the image: the 10th,
    25th, 50th, 75th and 90th percentiles."""
    if not shares:
        return None
    ordered = sorted(shares)

    def at(q: float) -> float:
        k = q * (len(ordered) - 1)
        lo = int(k)
        hi = min(lo + 1, len(ordered) - 1)
        return round(ordered[lo] + (ordered[hi] - ordered[lo]) * (k - lo), 6)

    return {"p10": at(0.1), "p25": at(0.25), "median": at(0.5), "p75": at(0.75), "p90": at(0.9)}


def kept_events(
    spans: list[tuple[uuid.UUID, int, int]], kept: list[int], last: int
) -> list[tuple[uuid.UUID, int, int]]:
    """Events on a sample of kept frames, as stretches of the video.

    Such a sample keeps some frames of the video: one in so many (a reduced
    frame rate, or evenly spaced frames) or frames picked at random. Events
    mode tags each kept frame on its own, so a stretch of 200 seconds at 1 fps
    is 200 tags of one frame each. Each kept frame stands for the video up to the next kept frame
    (the last one, up to ``last``), so a tag lasts until the next kept frame,
    and the tags of one label that follow one another are one event."""
    if not kept:
        return spans
    by_label: dict[uuid.UUID, list[tuple[int, int]]] = defaultdict(list)
    for label, first, end in spans:
        i = bisect_right(kept, end)
        until = kept[i] - 1 if i < len(kept) else last
        by_label[label].append((first, max(end, until)))
    out: list[tuple[uuid.UUID, int, int]] = []
    for label, rows in by_label.items():
        rows.sort()
        first, end = rows[0]
        for a, b in rows[1:]:
            if a <= end + 1:
                end = max(end, b)
                continue
            out.append((label, first, end))
            first, end = a, b
        out.append((label, first, end))
    out.sort(key=lambda s: (s[1], s[2], str(s[0])))
    return out


def cut_at_clips(
    spans: list[tuple[uuid.UUID, int, int]], clips: list[tuple[int, int]] | None
) -> list[tuple[uuid.UUID, int, int]]:
    """Events of a sample made of clips, each cut at the ends of its clips:
    the frames between two clips are not part of the sample, so an event
    does not go on across them. Unchanged for a sample of no clips."""
    if not clips:
        return spans
    return [
        (label, a, b)
        for label, first, last in spans
        for a, b in sample_clips.within_clips(first, last, clips)
    ]


def joined_parts(ds: Dataset) -> list[tuple[int, int]] | None:
    """The clips a video joined from clips of other videos is made of, as its
    own frames; None for any other video. Two clips that follow one another
    in it come from different places, so an event ends with its clip."""
    parts = (ds.made_from or {}).get("parts") if isinstance(ds.made_from, dict) else None
    if not parts:
        return None
    return [(int(p["at"]), int(p["at"]) + int(p["frames"]) - 1) for p in parts]


def joined_events(spans: list[tuple[uuid.UUID, int, int]]) -> list[tuple[uuid.UUID, int, int]]:
    """The tags of one label that touch or overlap, as one event: an event
    goes on from one frame to the next. A frame without the tag between two
    tags of a label ends the event, whatever else is tagged there, on a video
    as on a CT scan."""
    by_label: dict[uuid.UUID, list[tuple[int, int]]] = defaultdict(list)
    for label, first, end in sorted(spans, key=lambda s: (s[1], s[2])):
        by_label[label].append((first, end))
    out: list[tuple[uuid.UUID, int, int]] = []
    for label, rows in by_label.items():
        first, end = rows[0]
        for a, b in rows[1:]:
            if a <= end + 1:
                end = max(end, b)
                continue
            out.append((label, first, end))
            first, end = a, b
        out.append((label, first, end))
    out.sort(key=lambda s: (s[1], s[2], str(s[0])))
    return out


def kind_of(sample: Sample) -> dict:
    """What kind of sample it is, for the page to say: its type, its clips (a
    sample of clips, also one at a reduced rate), and how many frames it keeps
    and at what rate (a sampled sample)."""
    meta = sample.keyframes if isinstance(sample.keyframes, dict) else {}
    clips = meta.get("clips")
    frames = meta.get("frames")
    fps = meta.get("fps")
    return {
        "kind": sample.sample_type.value,
        "clips": [[int(a), int(b)] for a, b in clips] if isinstance(clips, list) else None,
        "kept_frames": len(frames) if isinstance(frames, list) else None,
        "kept_fps": float(fps) if isinstance(fps, int | float) else None,
    }


def _span(r: _Row, first: int, last: int) -> tuple[int, int] | None:
    """An event's or a text's frames, inside the sample's."""
    a = r.start if r.start is not None else r.frame
    b = r.end if r.end is not None else r.frame
    a, b = max(min(a, b), first), min(max(a, b), last)
    return (a, b) if a <= b else None


@dataclass
class _ShapeTotals:
    objects: int = 0
    frames: int = 0
    samples: int = 0
    most_on_a_frame: int = 0
    small: int = 0


async def workspace_insights(
    db: AsyncSession, workspace_id: uuid.UUID, dataset_ids: list[uuid.UUID] | None = None
) -> dict:
    """The data of the Insights page (see the module's docstring)."""
    labels = list(
        (
            await db.execute(
                select(Label)
                .where(Label.workspace_id == workspace_id)
                .order_by(Label.sort_order, Label.created_at)
            )
        ).scalars()
    )
    q = (
        select(Sample, Dataset)
        .join(Dataset, Dataset.id == Sample.dataset_id)
        .where(Dataset.workspace_id == workspace_id)
        .order_by(Dataset.name, Sample.name, Sample.id)
        .options(selectinload(Sample.assignments))
    )
    if dataset_ids:
        q = q.where(Dataset.id.in_(dataset_ids))
    pairs = list((await db.execute(q)).all())
    ids = [s.id for s, _ in pairs]
    rows_by_sample: dict[uuid.UUID, list[_Row]] = defaultdict(list)
    if ids:
        result = await db.execute(
            select(
                Annotation.sample_id,
                Annotation.label_id,
                Annotation.annotation_type,
                Annotation.frame_number,
                Annotation.geometry,
                Annotation.created_by_id,
                Annotation.is_final,
                Annotation.adjudicates_id,
                Annotation.id,
                Annotation.track_id,
                Annotation.group_id,
                Annotation.updated_at,
            ).where(
                Annotation.sample_id.in_(ids),
                Annotation.annotation_type.in_([*SHAPES, AnnotationType.tag, AnnotationType.text]),
            )
        )
        for (
            sid,
            label,
            kind,
            frame,
            geo,
            by,
            final,
            corrects,
            aid,
            track,
            group,
            changed,
        ) in result.all():
            geo = geo if isinstance(geo, dict) else {}
            start = end = None
            points = text = None
            if kind in (AnnotationType.tag, AnnotationType.text):
                # An event's (or a text's) frames are stored in its geometry
                # (frame_start to frame_end), as agreement reads them.
                a, b = geo.get("frame_start"), geo.get("frame_end")
                start = a if isinstance(a, int) else None
                end = b if isinstance(b, int) else None
                if kind == AnnotationType.text:
                    t = geo.get("text")
                    text = t if isinstance(t, str) else None
            else:
                points = geo.get("points")
            rows_by_sample[sid].append(
                _Row(
                    label,
                    kind,
                    frame,
                    start,
                    end,
                    by,
                    final,
                    corrects,
                    points,
                    text,
                    str(aid),
                    str(track) if track else None,
                    group,
                    str(changed),
                )
            )
    workspace_rule = (
        await db.execute(select(Workspace.overlap_rule).where(Workspace.id == workspace_id))
    ).scalar_one_or_none() or "majority"
    # Combining several annotators' work has to finish within a request:
    # after this many seconds, the samples not combined yet are left out with
    # a note.
    deadline = _now() + settings.insights_combine_seconds

    samples: list[dict] = []
    notes: list[dict] = []
    totals: dict[uuid.UUID, dict] = {}
    shape_totals: dict[uuid.UUID, _ShapeTotals] = defaultdict(_ShapeTotals)
    shares: dict[uuid.UUID, list[float]] = defaultdict(list)
    together: dict[uuid.UUID, Counter] = defaultdict(Counter)
    # "Where": counted on one grid, in the shape of the workspace's most
    # common image size.
    spaces = Counter(coordinate_space(ds) for _, ds in pairs if (ds.width or 0) > 0)
    width, height = spaces.most_common(1)[0][0] if spaces else (1280, 720)
    rows_n = grid_rows(width, height)
    grids: dict[uuid.UUID, list[list[int]]] = {}
    # The coronal and sagittal grids of CT scans, in the shape of the most
    # common scan, and how many slices of the samples read fall in each row.
    scans = Counter(shape for _, ds in pairs if (shape := scan_shape(ds)) is not None)
    scan_mm = scans.most_common(1)[0][0] if scans else None
    side_n = side_rows(scan_mm[0], scan_mm[2]) if scan_mm else 0
    sides: dict[uuid.UUID, dict[str, list[list[int]]]] = {}
    side_slices = [0] * side_n
    texts_left = MAX_TEXTS
    texts_cut = False
    for sample, ds in pairs:
        rows = rows_by_sample.get(sample.id, [])
        if not rows:
            continue
        layer, chosen, raters = choose_layer(sample, rows)
        if layer is None:
            continue
        first = sample.start_frame or 0
        last = sample.end_frame if sample.end_frame is not None else (ds.frame_count or 1) - 1
        last = max(last, first)
        if layer == "agreed":
            rule = sample.overlap_rule or workspace_rule
            key = (
                sample.id,
                tuple(raters),
                rule,
                first,
                last,
                tuple(sorted((r.id, r.changed) for r in chosen)),
            )
            agreed = _AGREED.get(key)
            if agreed is None:
                why = LATE if _now() > deadline else None
                if why is None:
                    try:
                        agreed = await asyncio.to_thread(
                            agreed_rows,
                            chosen,
                            raters,
                            rule,
                            first,
                            last,
                            build_budget(),
                        )
                    except AgreementTooLarge:
                        why = TOO_LARGE
                if agreed is None:
                    notes.append({"sample": sample.name, "video": ds.name, "note": why})
                    continue
                _remember(key, agreed)
            else:
                _AGREED.move_to_end(key)
            chosen = agreed
        sw, sh = coordinate_space(ds)
        spans = []
        texts = []
        shape_frames: dict[int, set[uuid.UUID]] = defaultdict(set)
        per_frame: Counter = Counter()
        seen_labels: set[uuid.UUID] = set()
        # On a CT scan: per label and slice, the columns its boxes cover from
        # the front and from the side.
        slices_n = ds.frame_count or 0
        side_cover: dict[tuple[uuid.UUID, int], tuple[set[int], set[int]]] = {}
        on_side = side_n > 0 and slices_n > 0 and scan_shape(ds) is not None
        for r in chosen:
            if r.kind == AnnotationType.tag:
                if (span := _span(r, first, last)) is not None:
                    spans.append((r.label_id, *span))
            elif r.kind == AnnotationType.text:
                if (span := _span(r, first, last)) is not None:
                    if texts_left > 0:
                        texts.append((r.label_id, *span, r.text or ""))
                        texts_left -= 1
                    else:
                        texts_cut = True
            else:
                shape_frames[r.frame].add(r.label_id)
                per_frame[(r.frame, r.label_id)] += 1
                seen_labels.add(r.label_id)
                st = shape_totals[r.label_id]
                st.objects += 1
                area = shape_area(r.kind, r.points)
                if area is not None and sw > 0 and sh > 0:
                    shares[r.label_id].append(area / (sw * sh))
                    if area < SMALL_AREA:
                        st.small += 1
                box = shape_box(r.points)
                if box is not None and sw > 0 and sh > 0:
                    grid = grids.setdefault(r.label_id, [[0] * GRID_COLUMNS for _ in range(rows_n)])
                    add_to_grid(grid, box, sw, sh)
                    if on_side and 0 <= r.frame < slices_n:
                        front, side = side_cover.setdefault((r.label_id, r.frame), (set(), set()))
                        front.update(cells(box[0], box[2], sw, GRID_COLUMNS))
                        side.update(cells(box[1], box[3], sh, GRID_COLUMNS))
        spans.sort(key=lambda s: (s[1], s[2]))
        # A sample of kept frames: a reduced frame rate, or random or evenly
        # spaced frames of a video (on a scan, slice marks are kept as drawn).
        if sample.sample_type == SampleType.reduced_fps or (
            sample.sample_type == SampleType.keyframes and ds.media_kind != MediaKind.ct
        ):
            meta = sample.keyframes if isinstance(sample.keyframes, dict) else {}
            kept = meta.get("frames")
            if isinstance(kept, list):
                spans = kept_events(spans, sorted(int(f) for f in kept), last)
        spans = joined_events(spans)
        clips = sample_clips.clips_of(sample) or joined_parts(ds)
        spans = cut_at_clips(spans, clips)
        texts.sort(key=lambda t: (t[1], t[2]))
        for (_, label), n in per_frame.items():
            st = shape_totals[label]
            st.most_on_a_frame = max(st.most_on_a_frame, n)
        for label in seen_labels:
            shape_totals[label].samples += 1
        if on_side:
            for f in range(max(first, 0), min(last, slices_n - 1) + 1):
                side_slices[f * side_n // slices_n] += 1
            for (label, f), (front, side) in side_cover.items():
                row = f * side_n // slices_n
                views = sides.setdefault(
                    label,
                    {
                        "coronal": [[0] * GRID_COLUMNS for _ in range(side_n)],
                        "sagittal": [[0] * GRID_COLUMNS for _ in range(side_n)],
                    },
                )
                for c in front:
                    views["coronal"][row][c] += 1
                for c in side:
                    views["sagittal"][row][c] += 1
        for here_labels in shape_frames.values():
            for a in here_labels:
                shape_totals[a].frames += 1
                for b in here_labels:
                    if a != b:
                        together[a][b] += 1
        for label, p in presence(spans, shape_frames).items():
            t = totals.setdefault(label, {"frames": 0, "by_label": defaultdict(int)})
            t["frames"] += p["frames"]
            for shape_label, n in p["by_label"].items():
                t["by_label"][shape_label] += n
        samples.append(
            {
                "sample_id": str(sample.id),
                "sample_name": sample.name,
                "dataset_id": str(ds.id),
                "dataset_name": ds.name,
                "fps": float(ds.fps or 25),
                "start": first,
                "end": last,
                **kind_of(sample),
                "layer": layer,
                "events": [
                    {"label_id": str(label), "start": start, "end": end}
                    for label, start, end in spans
                ],
                "shape_frames": len(shape_frames),
                "objects": sum(per_frame.values()),
                "object_stretches": [
                    {"label_id": str(label), "start": start, "end": end}
                    for label, start, end in object_stretches(shape_frames, clips)
                ],
                "texts": [
                    {"label_id": str(label), "start": start, "end": end, "text": text}
                    for label, start, end, text in texts
                ],
            }
        )

    def described(lab: Label) -> dict:
        return {"id": str(lab.id), "name": lab.name, "color": lab.color}

    return {
        "event_labels": [described(lab) for lab in labels if lab.label_type == LabelType.event],
        "shape_labels": [described(lab) for lab in labels if lab.label_type == LabelType.shape],
        "text_labels": [
            {**described(lab), "free_text": bool(lab.free_text)}
            for lab in labels
            if lab.label_type == LabelType.text
        ],
        "samples": samples,
        "presence": {
            str(label): {
                "frames": t["frames"],
                "by_label": {str(k): v for k, v in t["by_label"].items()},
            }
            for label, t in totals.items()
        },
        "shapes": {
            str(label): {
                "objects": st.objects,
                "frames": st.frames,
                "samples": st.samples,
                "most_on_a_frame": st.most_on_a_frame,
                "small": st.small,
                "with_area": len(shares.get(label, [])),
                "sizes": size_summary(shares.get(label, [])),
                "grid": grids.get(label),
                "side": sides.get(label),
                "together": {str(b): n for b, n in together[label].items()},
            }
            for label, st in shape_totals.items()
        },
        "image": {"width": width, "height": height},
        # CT scans: the most common scan's size in mm, and the slices read in
        # each row of the coronal and sagittal grids.
        "scan": (
            {
                "width_mm": scan_mm[0],
                "depth_mm": scan_mm[1],
                "height_mm": scan_mm[2],
                "slices": side_slices,
            }
            if scan_mm and any(side_slices)
            else None
        ),
        "texts_cut": texts_cut,
        "notes": notes,
    }
