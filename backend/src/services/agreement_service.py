"""Inter-rater agreement computation for multi-annotator workflows.

Supported metrics:
- The share of tagged frames on which the raters chose the same events
- Cohen's kappa (2 raters), Fleiss' kappa and Gwet's AC1, on event tags: each
  (frame, label) pair is an item that every rater marks present or absent
- IoU (intersection over union) for shapes (polygon, bounding_box, mask),
  with each rater's shapes paired one to one, between raters who both drew
  on a frame
- Per-frame agreement percentage
"""

import asyncio
import uuid
from bisect import bisect_right
from collections import defaultdict
from collections.abc import Awaitable, Callable

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from src.config import settings
from src.models.annotation import Annotation
from src.models.dataset import Dataset
from src.models.sample import Sample
from src.models.sample_assignment import SampleAssignment
from src.models.user import User
from src.services.agreement_math import (
    AgreementTooLarge,
    WorkBudget,
    binary_cohens_kappa,
    binary_fleiss_and_ac1,
    bounds,
    matched_iou,
    outline_iou_table,
    rect_iou,
)
from src.services.annotation_space import ANNOTATION_HEIGHT


async def get_reviewer_ids_for_sample(db: AsyncSession, sample_id: uuid.UUID) -> set[uuid.UUID]:
    """Return the set of user IDs acting as reviewers for this sample.

    Reviewers are excluded from inter-rater agreement, because agreement is an
    annotator-vs-annotator metric. A reviewer's job is to correct annotators,
    not to be scored against them.
    """
    reviewer_ids: set[uuid.UUID] = set()
    sample = await db.get(Sample, sample_id)
    if sample is not None and sample.reviewer_id is not None:
        reviewer_ids.add(sample.reviewer_id)
    rows = (
        (
            await db.execute(
                select(SampleAssignment.user_id).where(
                    SampleAssignment.sample_id == sample_id,
                    SampleAssignment.role == "reviewer",
                )
            )
        )
        .scalars()
        .all()
    )
    reviewer_ids.update(rows)
    return reviewer_ids


async def get_contributor_ids_for_sample(db: AsyncSession, sample_id: uuid.UUID) -> list[uuid.UUID]:
    """Return distinct user IDs who actually authored annotations on this sample,
    in their own layers: final-set rows are left out, since they belong to the
    final set, not to a layer of the person who built or edited it.

    Derived purely from ``created_by_id``, with no reference to who is assigned
    now. Authorship is a fact about past work, while reassigning a sample is a
    current administrative change: moving someone from annotator to reviewer,
    or off the sample entirely, must not erase their name from the work they did.
    This drives attribution in the editor, so a gap here shows up as annotations
    credited to "Other".

    Agreement scoring does NOT use this. That excludes reviewers deliberately
    (see :func:`get_annotations_by_user`) because a reviewer's corrections should
    not be scored against the annotators they are correcting.
    """
    stmt = (
        select(Annotation.created_by_id)
        .where(
            Annotation.sample_id == sample_id,
            Annotation.created_by_id.is_not(None),
            Annotation.is_final.is_(False),
        )
        .distinct()
    )
    result = await db.execute(stmt)
    # is-not-None mirrors the WHERE clause; it narrows the type, never filters.
    return [uid for uid in result.scalars().all() if uid is not None]


async def get_annotations_by_user(
    db: AsyncSession, sample_id: uuid.UUID
) -> dict[uuid.UUID, list[Annotation]]:
    """Return each rater's annotations on a sample.

    Left out: anything by the sample's reviewers, every correction (a row
    marking itself as the correction of another through ``adjudicates_id``),
    whoever drew it, and the final set. A correction is a judgement on someone's
    work, not a second opinion of the video; counted as a rater, a manager who
    corrected one annotator would become a third "annotator" scored against the
    work they were correcting.

    The raters are the same as the final set's (final_set_service._rater_ids):
    the sample's assigned annotators, or whoever drew on it when nobody is
    assigned, never its reviewers. So a manager trying a tool, or an annotator
    who was later unassigned, is not scored as one more annotator, and
    agreement and the final set always count the same raters.

    Every assigned annotator is a rater, including one who has drawn nothing
    yet (with an empty list, after those with work, in order of id), as the
    final set counts them: an annotator who saw nothing there. Their empty
    list disagrees with every tag and every shape of the others.
    """
    from src.services.raters import rater_ids

    sample = (
        await db.execute(
            select(Sample).where(Sample.id == sample_id).options(selectinload(Sample.assignments))
        )
    ).scalar_one_or_none()
    if sample is None:
        return {}
    annotator_ids, reviewer_ids = rater_ids(sample)
    stmt = (
        select(Annotation)
        .where(
            Annotation.sample_id == sample_id,
            Annotation.created_by_id.is_not(None),
            Annotation.adjudicates_id.is_(None),
            # The final set is built from the raters' work; it is not a rater.
            Annotation.is_final.is_(False),
        )
        .order_by(Annotation.frame_number, Annotation.created_at)
    )
    result = await db.execute(stmt)
    annotations = result.scalars().all()

    by_user: dict[uuid.UUID, list[Annotation]] = defaultdict(list)
    for ann in annotations:
        if ann.created_by_id is None or ann.created_by_id in reviewer_ids:
            continue
        if annotator_ids and ann.created_by_id not in annotator_ids:
            continue
        by_user[ann.created_by_id].append(ann)
    for uid in sorted(annotator_ids - reviewer_ids, key=str):
        by_user.setdefault(uid, [])
    return dict(by_user)


def spatial_budget() -> WorkBudget:
    """The shape comparison work one sample's agreement may cost
    (settings.agreement_work_limit, read when called). Beyond it the shapes
    are compared by their boxes, then reported as not computed."""
    return WorkBudget(settings.agreement_work_limit, settings.shape_pairs_limit)


def bulk_sample_budget() -> WorkBudget:
    """The budget for one sample of a request that computes many (the
    statistics page's bulk call, the statistics export): half of one
    sample's. Each sample gets its own: a single budget shared by all of them
    would leave every sample after it ran out with no score, in an export
    that looks complete."""
    return WorkBudget(settings.agreement_work_limit // 2, settings.shape_pairs_limit)


# The per-frame breakdown is left out of a response that would list more
# frames than this.
_MAX_PER_FRAME = 100_000
_SPATIAL_TYPES = {"polygon", "bounding_box", "mask"}

# (label, is_box, points)
_Shape = tuple[str, bool, list]


def _points(ann: Annotation) -> list:
    return ann.geometry.get("points", []) if isinstance(ann.geometry, dict) else []


def _tag_span(ann: Annotation, lo: int, hi: int | None) -> tuple[int, int] | None:
    """The frames an event tag covers, inclusive: its own frame, or the span
    stored with it (frame_start..frame_end), kept within the sample's frames.
    While the sample's last frame is unknown (its video is not processed yet)
    a stored span is not trusted, and the tag counts on its own frame."""
    if hi is None:
        return ann.frame_number, ann.frame_number
    geo = ann.geometry if isinstance(ann.geometry, dict) else {}
    start, end = geo.get("frame_start"), geo.get("frame_end")
    first = start if isinstance(start, int) else ann.frame_number
    last = end if isinstance(end, int) else ann.frame_number
    if last < first:
        first, last = last, first
    first, last = max(first, lo), min(last, hi)
    return (first, last) if first <= last else None


def _clamped(points: list) -> list:
    return [[p[0], min(max(p[1], 0), ANNOTATION_HEIGHT)] for p in points if len(p) >= 2]


def _outline(shape: _Shape) -> list:
    """A shape's outline; a box (stored as its corners) becomes its rectangle."""
    _, is_box, pts = shape
    if not is_box or not pts:
        return pts
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    x1, y1, x2, y2 = min(xs), min(ys), max(xs), max(ys)
    return [[x1, y1], [x2, y1], [x2, y2], [x1, y2]]


def _label_agreement(
    shapes_a: list[_Shape], shapes_b: list[_Shape], budget: WorkBudget, boxes_only: bool = False
) -> float:
    """Agreement between two raters' shapes of one label on one frame, paired
    one to one.

    Two sets of boxes are compared exactly. Otherwise every shape is taken as
    its outline (a box as its rectangle) and the overlaps are measured
    together, each outline once. With ``boxes_only`` every shape is taken as
    the box around it (the cheap comparison, see _compute). A side with no
    shapes scores 0 at no cost.
    """
    if not shapes_a or not shapes_b:
        return 0.0
    if boxes_only:
        shapes_a = [(lab, True, pts) for lab, _, pts in shapes_a]
        shapes_b = [(lab, True, pts) for lab, _, pts in shapes_b]
    if all(s[1] for s in (*shapes_a, *shapes_b)):
        # Charged per pair as outlines are: a pair of boxes is cheap to
        # measure, but building and sorting the pairs is not, and two raters
        # with thousands of boxes each on one frame could otherwise cost
        # minutes and gigabytes.
        budget.spend_pairs(len(shapes_a), len(shapes_b))
        # Reduce each box's corners to its rectangle once, not for every pair,
        # because a box may be stored with thousands of points.
        budget.spend(sum(len(s[2]) for s in (*shapes_a, *shapes_b)))
        rects_a = [bounds(s[2]) for s in shapes_a]
        rects_b = [bounds(s[2]) for s in shapes_b]
        return matched_iou(
            range(len(shapes_a)),
            range(len(shapes_b)),
            lambda i, j: rect_iou(rects_a[i], rects_b[j]),
        )
    table = outline_iou_table(
        [_outline(s) for s in shapes_a], [_outline(s) for s in shapes_b], budget
    )
    return matched_iou(range(len(shapes_a)), range(len(shapes_b)), lambda i, j: table[i][j])


def _shape_scores(
    n: int,
    shapes: dict[int, dict[int, list[_Shape]]],
    budget: WorkBudget,
    boxes_only: bool = False,
    details: list[tuple[int, int, int, str, int, int, float | None]] | None = None,
) -> dict[int, float]:
    """Each frame's shape agreement: for each pair of raters who both drew on
    the frame, the mean over the labels either of them used of their
    one-to-one shape agreement; then the mean over those pairs. A frame on
    which fewer than two raters drew has no score: one rater's shapes alone
    say nothing about agreement. Raises AgreementTooLarge when ``budget`` runs
    out.

    With ``details``, each (frame, rater, rater, label) score is appended to
    it as (frame, i, j, label, shapes by i, shapes by j, score): who agrees
    with whom, on what, for the statistics export. The score is None when
    one of the two drew nothing on the frame, as such a pair is not
    compared."""
    per_frame_iou: dict[int, float] = {}
    for frame in sorted(shapes):
        by_rater = shapes[frame]
        frame_scores = []
        for i in range(n):
            for j in range(i + 1, n):
                sa, sb = by_rater.get(i, []), by_rater.get(j, [])
                if not sa and not sb:
                    continue
                compared = bool(sa) and bool(sb)
                lids = sorted({s[0] for s in sa} | {s[0] for s in sb})
                label_scores = []
                for lid in lids:
                    la = [s for s in sa if s[0] == lid]
                    lb = [s for s in sb if s[0] == lid]
                    score = _label_agreement(la, lb, budget, boxes_only) if compared else None
                    if score is not None:
                        label_scores.append(score)
                    if details is not None:
                        details.append(
                            (
                                frame,
                                i,
                                j,
                                lid,
                                len(la),
                                len(lb),
                                round(score, 4) if score is not None else None,
                            )
                        )
                if label_scores:
                    frame_scores.append(sum(label_scores) / len(label_scores))
        if frame_scores:
            per_frame_iou[frame] = round(sum(frame_scores) / len(frame_scores), 4)
    return per_frame_iou


def _frame_ranges(frames: list[int]) -> list[list[int]]:
    """Sorted frame numbers as [first, last] ranges of consecutive frames."""
    ranges: list[list[int]] = []
    for frame in frames:
        if ranges and ranges[-1][1] == frame - 1:
            ranges[-1][1] = frame
        else:
            ranges.append([frame, frame])
    return ranges


def _tag_runs(n: int, spans: list[tuple[int, str, int, int]]) -> list[tuple[int, int, list[set]]]:
    """The tagged frames split into runs over which nobody's tags change.

    Returns (first, last, sets) per run, sets[r] being the labels rater r has
    on every frame of the run, for the runs on which anyone has a tag. Built
    from where tags start and end, so the cost follows the number of tags, not
    the number of frames they cover: a span over a whole video is one run.
    """
    events: dict[int, list[tuple[int, str, int]]] = defaultdict(list)
    for r, lab, first, last in spans:
        events[first].append((r, lab, 1))
        events[last + 1].append((r, lab, -1))
    active: dict[tuple[int, str], int] = defaultdict(int)
    points = sorted(events)
    runs = []
    for i, frame in enumerate(points):
        for r, lab, delta in events[frame]:
            active[(r, lab)] += delta
            if active[(r, lab)] == 0:
                del active[(r, lab)]
        if i + 1 < len(points) and active:
            sets: list[set] = [set() for _ in range(n)]
            for r, lab in active:
                sets[r].add(lab)
            runs.append((frame, points[i + 1] - 1, sets))
    return runs


def _tag_pair_runs(
    runs: list[tuple[int, int, list[set]]],
) -> list[tuple[int, int, int, int, str, str]]:
    """Which raters agreed on which tags: for each pair of raters and each
    label either of them used, the frame ranges on which both tagged it
    ("both"), or only one did ("only_a", "only_b"), as (first, last, i, j,
    label, verdict). A range continues across runs for as long as the pair's
    verdict on the label stays the same, so a third rater's tags starting and
    stopping do not split it."""
    # (rater, rater, label) -> [first, last, verdict] of the current range.
    open_rows: dict[tuple[int, int, str], tuple[int, int, str]] = {}
    out: list[tuple[int, int, int, int, str, str]] = []

    def close(key: tuple[int, int, str]) -> None:
        first, last, verdict = open_rows.pop(key)
        i, j, lab = key
        out.append((first, last, i, j, lab, verdict))

    for first, last, sets in runs:
        seen: set[tuple[int, int, str]] = set()
        for i in range(len(sets)):
            for j in range(i + 1, len(sets)):
                for lab in sets[i] | sets[j]:
                    if lab in sets[i] and lab in sets[j]:
                        verdict = "both"
                    elif lab in sets[i]:
                        verdict = "only_a"
                    else:
                        verdict = "only_b"
                    key = (i, j, lab)
                    seen.add(key)
                    row = open_rows.get(key)
                    if row is not None and row[1] == first - 1 and row[2] == verdict:
                        open_rows[key] = (row[0], last, verdict)
                        continue
                    if row is not None:
                        close(key)
                    open_rows[key] = (first, last, verdict)
        # A pair and label with nothing on this run is closed: the next
        # range, if any, starts after a gap.
        for key in [k for k in open_rows if k not in seen]:
            close(key)
    for key in list(open_rows):
        close(key)
    out.sort(key=lambda r: (r[0], r[2], r[3], r[4]))
    return out


def _shape_pair_runs(
    rows: list[tuple[int, int, int, str, int, int, float | None]],
) -> list[tuple[int, int, int, int, str, int, int, float | None]]:
    """The per-frame shape pair rows of _shape_scores, merged into frame
    ranges: consecutive frames on which a pair of raters had the same score
    on a label, with the same numbers of shapes, become one row (first, last,
    i, j, label, a_count, b_count, score). A track one rater propagated over
    thousands of frames that the other left empty is then one row, not one
    per frame."""
    out: list[tuple[int, int, int, int, str, int, int, float | None]] = []
    for frame, i, j, lid, na, nb, score in sorted(rows, key=lambda r: (r[1], r[2], r[3], r[0])):
        if out:
            first, last, pi, pj, plid, pna, pnb, pscore = out[-1]
            if (pi, pj, plid, pna, pnb, pscore) == (i, j, lid, na, nb, score) and last == frame - 1:
                out[-1] = (first, frame, i, j, lid, na, nb, score)
                continue
        out.append((frame, frame, i, j, lid, na, nb, score))
    out.sort(key=lambda r: (r[0], r[2], r[3], r[4]))
    return out


# The most pair rows one sample adds to the statistics export; beyond it the
# rest are left out and the export reports that it was truncated.
_MAX_PAIR_ROWS = 200_000


def _run_overlap(sets: list[set]) -> float | None:
    """Mean over pairs of raters of how well their tags on a frame agree
    (shared labels over labels either used); pairs where neither tagged are
    skipped."""
    scores = []
    for i in range(len(sets)):
        for j in range(i + 1, len(sets)):
            a, b = sets[i], sets[j]
            if a or b:
                scores.append(len(a & b) / len(a | b))
    return sum(scores) / len(scores) if scores else None


def _compute(
    n: int,
    spans: list[tuple[int, str, int, int]],
    shapes: dict[int, dict[int, list[_Shape]]],
    budget: WorkBudget | None = None,
    pairs: bool = False,
) -> dict:
    """The agreement figures from plain data. Pure computation, run off the
    event loop (see compute_agreement). With ``pairs``, also which raters
    agree on what (see compute_agreement)."""
    if budget is None:
        budget = spatial_budget()
    # --- Tags: every (frame, label) item, counted run by run ---
    runs = _tag_runs(n, spans)
    labels = sorted({lab for _, lab, _, _ in spans})
    cohens_kappa = fleiss_kappa = gwet_ac1 = None
    tags_too_many = False
    try:
        # Charged like the shapes: the work is every run times every label,
        # which deliberately crafted tags could otherwise make take seconds.
        if spans:
            budget.spend(len(spans) + len(runs) * max(1, len(labels)) * max(1, n))
    except AgreementTooLarge:
        tags_too_many = True
        runs = []  # so nothing below walks them
    # The events figure: on how many of the tagged frames every rater chose
    # the same events (the same set of labels, none counting as a choice).
    tagged_frames: int | None = None
    same_frames: int | None = None
    if not tags_too_many:
        tagged_frames = sum(last - first + 1 for first, last, _ in runs)
        same_frames = sum(
            last - first + 1 for first, last, sets in runs if all(s == sets[0] for s in sets)
        )
    same_events = (
        round(same_frames / tagged_frames, 4) if tagged_frames and same_frames is not None else None
    )
    # The same figure on the frames two raters or more tagged, comparing those
    # who tagged: a frame one rater tagged alone is left out, as the shape
    # score leaves out a frame one rater drew alone.
    shared_frames: int | None = None
    same_shared_frames: int | None = None
    if not tags_too_many:
        shared_frames = same_shared_frames = 0
        for first, last, sets in runs:
            tagged = [s for s in sets if s]
            if len(tagged) < 2:
                continue
            shared_frames += last - first + 1
            if all(s == tagged[0] for s in tagged):
                same_shared_frames += last - first + 1
    same_events_shared = (
        round(same_shared_frames / shared_frames, 4)
        if shared_frames and same_shared_frames is not None
        else None
    )
    if runs and labels:
        items_by_present: dict[int, float] = defaultdict(float)
        two = {lab: [0, 0, 0, 0] for lab in labels}  # both, first only, second only, neither
        for first, last, sets in runs:
            length = last - first + 1
            for lab in labels:
                present = [lab in s for s in sets]
                items_by_present[sum(present)] += length
                if n == 2:
                    a, b = present
                    two[lab][0 if a and b else 1 if a else 2 if b else 3] += length
        if n == 2:
            cohens_kappa = round(
                sum(binary_cohens_kappa(*two[lab]) for lab in labels) / len(labels), 4
            )
        fleiss, ac1 = binary_fleiss_and_ac1(items_by_present, n)
        fleiss_kappa, gwet_ac1 = round(fleiss, 4), round(ac1, 4)

    # --- Shapes: paired one to one per frame, pair of raters and label ---
    method = "outline"
    not_computed = False
    shape_pairs: list[tuple[int, int, int, str, int, int, float | None]] | None = (
        [] if pairs else None
    )
    try:
        per_frame_iou = _shape_scores(n, shapes, budget, details=shape_pairs)
    except AgreementTooLarge:
        # Too much to compare outline by outline (as a long propagated track
        # by several raters can be): compare the bounding boxes of the shapes
        # instead. That is far cheaper, still gives a score, and is labelled
        # as such. Skipped when every shape is a box, since the first pass
        # was already the box comparison and repeating it would only double
        # the time for the same answer.
        has_outlines = any(
            not s[1] for by_rater in shapes.values() for mine in by_rater.values() for s in mine
        )
        per_frame_iou, not_computed = {}, True
        shape_pairs = [] if pairs else None
        if has_outlines:
            try:
                per_frame_iou = _shape_scores(
                    n,
                    shapes,
                    WorkBudget(budget.size, budget.max_pairs),
                    boxes_only=True,
                    details=shape_pairs,
                )
                method, not_computed = "box", False
            except AgreementTooLarge:
                per_frame_iou = {}
                shape_pairs = [] if pairs else None
    mean_iou = round(sum(per_frame_iou.values()) / len(per_frame_iou), 4) if per_frame_iou else None
    # How many raters drew on each frame with shapes. A frame one rater drew
    # alone has no score and is counted apart, as is (with three raters or
    # more) a compared frame on which some of them drew nothing.
    drawn_by = {frame: len(by_rater) for frame, by_rater in shapes.items()}
    alone = sorted(f for f, k in drawn_by.items() if k == 1)
    some_empty = sorted(f for f, k in drawn_by.items() if 2 <= k < n)
    # The mean IoU with the frames one rater drew alone counted as 0: the other
    # raters drew nothing there, so nothing overlaps. Null when the shapes were
    # not compared (too many to compare), or when nobody drew.
    scored = len(per_frame_iou) + len(alone)
    mean_iou_all = (
        round(sum(per_frame_iou.values()) / scored, 4) if scored and not not_computed else None
    )

    # --- Per frame, and overall: shape overlap and tag overlap combined ---
    run_starts = [r[0] for r in runs]
    run_scores = [_run_overlap(sets) for _, _, sets in runs]

    def run_at(frame: int) -> int | None:
        k = bisect_right(run_starts, frame) - 1
        return k if k >= 0 and runs[k][1] >= frame else None

    def tag_score_at(frame: int) -> float | None:
        k = run_at(frame)
        return run_scores[k] if k is not None else None

    shape_frames_untagged = sum(1 for f in shapes if run_at(f) is None)
    frame_count = sum(last - first + 1 for first, last, _ in runs) + shape_frames_untagged

    total = 0.0
    counted = 0
    for (first, last, _), score in zip(runs, run_scores, strict=True):
        if score is not None:
            total += score * (last - first + 1)
            counted += last - first + 1
    for frame, iou in per_frame_iou.items():
        tag_score = tag_score_at(frame)
        if tag_score is not None:
            total += (iou + tag_score) / 2 - tag_score  # replaces this frame's tag score
        else:
            total += iou
            counted += 1
    overall = round(total / counted, 4) if counted else None

    per_frame_agreement: dict[str, float] = {}
    if frame_count <= _MAX_PER_FRAME:
        for (first, last, _), score in zip(runs, run_scores, strict=True):
            if score is not None:
                for f in range(first, last + 1):
                    per_frame_agreement[str(f)] = round(score, 4)
        for frame, iou in per_frame_iou.items():
            tag_score = tag_score_at(frame)
            per_frame_agreement[str(frame)] = (
                round((iou + tag_score) / 2, 4) if tag_score is not None else iou
            )

    spatial: dict = {
        "mean_iou": mean_iou,
        "mean_iou_all": mean_iou_all,
        "per_frame": {str(k): v for k, v in per_frame_iou.items()},
        # How the shapes were compared: "outline" (their areas), or "box"
        # (their bounding boxes, when outlines were too costly to compare).
        "method": method,
        # Frames two raters or more drew on, which the score is made of;
        # frames one rater drew alone, which it leaves out; and compared
        # frames some raters left empty (only with three raters or more).
        "frames_compared": sum(1 for k in drawn_by.values() if k >= 2),
        "frames_one_annotator": len(alone),
        "frames_some_empty": len(some_empty),
        "one_annotator_ranges": _frame_ranges(alone),
        "some_empty_ranges": _frame_ranges(some_empty),
    }
    if not_computed:
        spatial["not_computed"] = "too many or too complex shapes to compare"
    tag_agreement: dict = {
        "same_events": same_events,
        "tagged_frames": tagged_frames,
        "same_events_frames": same_frames,
        "same_events_shared": same_events_shared,
        "shared_tagged_frames": shared_frames,
        "same_events_shared_frames": same_shared_frames,
        "cohens_kappa": cohens_kappa,
        "fleiss_kappa": fleiss_kappa,
        "gwet_ac1": gwet_ac1,
    }
    if tags_too_many:
        tag_agreement["not_computed"] = "too many tags to compare"
    figures = {
        "frame_count": frame_count,
        "tag_agreement": tag_agreement,
        "spatial_agreement": spatial,
        "per_frame_agreement": per_frame_agreement,
        "overall_agreement": overall,
    }
    if pairs:
        shape_rows = _shape_pair_runs(shape_pairs or [])
        event_rows = _tag_pair_runs(runs)
        truncated = len(shape_rows) + len(event_rows) > _MAX_PAIR_ROWS
        figures["pairs"] = {
            "shapes": shape_rows[:_MAX_PAIR_ROWS],
            "events": event_rows[: max(0, _MAX_PAIR_ROWS - len(shape_rows))],
            "truncated": truncated,
            "drawn_by": {str(f): k for f, k in sorted(drawn_by.items())},
        }
    return figures


async def compute_agreement(
    db: AsyncSession,
    sample_id: uuid.UUID,
    frame_number: int | None = None,
    budget: WorkBudget | None = None,
    pairs: bool = False,
    release: Callable[[], Awaitable[object]] | None = None,
) -> dict:
    """Compute inter-rater agreement metrics for a sample.

    Tags. ``same_events`` is the share of the tagged frames (those on which
    any rater tagged anything) on which every rater chose the same events,
    no event being a choice too: the events figure the editor shows.
    ``same_events_shared`` is the share on the frames two raters or more
    tagged (``shared_tagged_frames``), comparing those who tagged. For the
    coefficients, every (frame, label) pair is one item, over those frames
    and the labels any rater used, and each rater marks it "present" or
    "absent". Cohen's kappa (exactly two raters), Fleiss' kappa and Gwet's
    AC1 are computed on those items, counted run by run (see _tag_runs) so a
    long span costs no more than a short one. Each row counts raters, not
    tags, and frames only one rater tagged are included, so rater A tagging
    100 frames and rater B tagging 10 of them does not score 1.0.

    Shapes. On each frame, per pair of raters who both drew on it and per
    label, the shapes are paired one to one by overlap
    (agreement_math.matched_iou), with an unmatched shape counting 0, and the
    overlap is that of the outlines, not of their bounding boxes. A frame one
    rater drew alone has no score in ``mean_iou``: it is counted in
    ``frames_one_annotator`` and listed in ``one_annotator_ranges``.
    ``mean_iou_all`` is the same mean with those frames counted as 0. With three raters
    or more, a compared frame some of them left empty is scored between those
    who drew and counted in ``frames_some_empty``. The measuring is capped
    (spatial_budget, or the ``budget`` a caller computing many samples gives
    each one, bulk_sample_budget); past the cap ``spatial_agreement.mean_iou``
    is null and ``not_computed`` gives the reason.

    Overall. ``overall_agreement`` combines both kinds into one number: on
    each frame, the shape score and the tag overlap (shared labels over
    labels either rater used) averaged when the frame has both, then the mean
    over the frames. It is kept for the API and the statistics export; the
    editor and the Statistics page show the two kinds apart.

    The figures are computed on a worker thread from plain data, so a large
    sample does not keep the server's other requests waiting. ``release`` is
    awaited once the data is read and before the computation: a caller that
    only reads passes ``db.commit``, so the request does not keep a pooled
    database connection through it.

    ``annotators`` lists every rater (get_annotations_by_user), including an
    assigned annotator who has drawn nothing, with an ``annotation_count`` of
    0.

    Returns:
        {
            "annotator_count": int,
            "annotators": [{"id": str, "full_name": str, "annotation_count": int}],
            "frame_count": int,
            "tag_agreement": {"same_events": float|null, "tagged_frames": int|null,
                              "same_events_frames": int|null,
                              "same_events_shared": float|null,
                              "shared_tagged_frames": int|null,
                              "same_events_shared_frames": int|null,
                              "cohens_kappa": float|null, "fleiss_kappa": float|null,
                              "gwet_ac1": float|null},
            "spatial_agreement": {"mean_iou": float|null, "mean_iou_all": float|null,
                                  "per_frame": {frame: float},
                                  "method": "outline"|"box",
                                  "frames_compared": int, "frames_one_annotator": int,
                                  "frames_some_empty": int,
                                  "one_annotator_ranges": [[first, last]],
                                  "some_empty_ranges": [[first, last]]},
            "per_frame_agreement": {frame: float},
            "overall_agreement": float|null,
        }

    With ``pairs`` (the statistics export), also which raters agree on what,
    with raters numbered as in ``annotators``, and how many raters drew on
    each frame with shapes:
        "pairs": {
            "shapes": [(first, last, i, j, label_id, shapes by i, shapes by j,
                        score, or None where one of the two drew nothing)],
            "events": [(first, last, i, j, label_id, "both"|"only_a"|"only_b")],
            "truncated": bool,
            "drawn_by": {frame: int},
        }
    """
    by_user = await get_annotations_by_user(db, sample_id)
    annotator_ids = list(by_user.keys())

    # Batch-fetch all annotators in one query instead of N round-trips.
    user_map: dict[uuid.UUID, User] = {}
    if annotator_ids:
        rows = (await db.execute(select(User).where(User.id.in_(annotator_ids)))).scalars().all()
        user_map = {u.id: u for u in rows}

    annotators_info = []
    for uid in annotator_ids:
        u = user_map.get(uid)
        annotators_info.append(
            {
                "id": str(uid),
                "full_name": u.full_name if u else "Unknown",
                "annotation_count": len(by_user[uid]),
            }
        )

    if len(annotator_ids) < 2:
        # Nothing to compare: the figures of no data, so every key is there.
        empty = _compute(len(annotator_ids), [], {}, pairs=pairs)
        return {"annotator_count": len(annotator_ids), "annotators": annotators_info, **empty}

    # The sample's frames, which bound a stored event span.
    sample = await db.get(Sample, sample_id)
    lo = sample.start_frame if sample is not None and sample.start_frame is not None else 0
    hi: int | None = sample.end_frame if sample is not None else None
    if hi is None and sample is not None:
        dataset = await db.get(Dataset, sample.dataset_id)
        if dataset is not None and dataset.frame_count:
            hi = dataset.frame_count - 1

    # Plain data, so the computation can leave the event loop.
    spans: list[tuple[int, str, int, int]] = []
    shapes: dict[int, dict[int, list[_Shape]]] = {}
    for idx, uid in enumerate(annotator_ids):
        for a in by_user[uid]:
            kind = a.annotation_type.value
            if kind == "tag":
                span = _tag_span(a, lo, hi)
                if span is not None and frame_number is not None:
                    span = (
                        (frame_number, frame_number) if span[0] <= frame_number <= span[1] else None
                    )
                if span is not None:
                    spans.append((idx, str(a.label_id), span[0], span[1]))
            elif kind in _SPATIAL_TYPES and (
                frame_number is None or a.frame_number == frame_number
            ):
                shapes.setdefault(a.frame_number, {}).setdefault(idx, []).append(
                    (str(a.label_id), kind == "bounding_box", _clamped(_points(a)))
                )

    if release is not None:
        await release()
    figures = await asyncio.to_thread(_compute, len(annotator_ids), spans, shapes, budget, pairs)
    return {"annotator_count": len(annotator_ids), "annotators": annotators_info, **figures}
