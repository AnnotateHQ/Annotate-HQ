"""Agreement figures that count raters, not tags, and compare outlines, not boxes.

Each rule is checked with numbers that can be worked out on paper:

- Tags. Every (frame, label) pair is an item that each rater marks present or
  absent, so frames only one rater tagged count as disagreement, and a frame
  with several tags still counts each rater once. Counting tags instead would
  score rater A tagging 100 frames and rater B 10 of them, identically, as a
  perfect 1.0.
- Shapes. Shapes pair one to one, the other rater's extra shapes count as
  unmatched, and the overlap is that of the outlines, not of their bounding
  boxes.
- Raters. A correction (a reviewer's or manager's fix of someone's
  annotation) does not count as another annotator.
"""

import pytest
import pytest_asyncio

from src.services.agreement_math import matched_iou, polygon_iou
from src.services.agreement_service import _compute
from tests.helpers import polygon_annotation, saved_annotations

# ── Shapes, on paper ──

SQUARE = [[0, 0], [10, 0], [10, 10], [0, 10]]


def test_a_triangle_is_not_its_bounding_box():
    """Half the square: IoU 0.5 (comparing bounding boxes would give 1.0)."""
    triangle = [[0, 0], [10, 0], [10, 10]]
    assert polygon_iou(SQUARE, triangle) == pytest.approx(0.5, abs=0.005)


def test_an_l_shape_overlap_is_measured_not_boxed():
    """An L covering three quarters of the square: IoU 0.75 (boxes: 1.0)."""
    ell = [[0, 0], [10, 0], [10, 5], [5, 5], [5, 10], [0, 10]]
    assert polygon_iou(SQUARE, ell) == pytest.approx(0.75, abs=0.005)


def test_off_grid_outlines_are_measured_accurately():
    """Two 10x10 squares offset by 2.5 and 3.5: shared 7.5 x 6.5 = 48.75,
    union 200 - 48.75 = 151.25, IoU 0.3223."""
    moved = [[x + 2.5, y + 3.5] for x, y in SQUARE]
    assert polygon_iou(SQUARE, moved) == pytest.approx(48.75 / 151.25, abs=0.003)


def test_identical_outlines_agree_exactly():
    blob = [[3, 1], [9, 2], [11, 7], [6, 12], [1, 8]]
    assert polygon_iou(blob, blob) == 1.0


def test_extra_shapes_count_whichever_rater_is_first():
    """One box against the same box plus three elsewhere: 1 match of 4, 0.25,
    whichever rater comes first."""
    far = [[[x, 0], [x + 1, 0], [x + 1, 1], [x, 1]] for x in (50, 60, 70)]
    a, b = [SQUARE], [SQUARE, *far]
    assert matched_iou(a, b, polygon_iou) == pytest.approx(0.25)
    assert matched_iou(b, a, polygon_iou) == pytest.approx(0.25)


def test_two_shapes_cannot_share_one_partner():
    """Rater A drew the object twice, rater B once: one pair and one shape left
    over, (1 + 0) / 2. B's single shape cannot match both of A's."""
    assert matched_iou([SQUARE, SQUARE], [SQUARE], polygon_iou) == pytest.approx(0.5)


# ── Tags and raters, through the API ──


@pytest_asyncio.fixture
async def raters(project, make_user, add_member, make_label, set_dataset_row):
    a1 = await make_user("Ann1")
    a2 = await make_user("Ann2")
    rev = await make_user("Rev")
    for u in (a1, a2, rev):
        await add_member(project["owner"], project["org"]["slug"], u, "annotator")
    sid = project["sample"]["id"]
    r = await project["owner"].put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a1.id, a2.id], "reviewer_ids": [rev.id]},
    )
    assert r.status_code == 200, r.text
    # A processed video, so the sample has a known last frame: spans are only
    # counted within it.
    await set_dataset_row(project["ds"]["id"], frame_count=1000)
    x = await make_label(project["owner"], project["ws"]["id"], name="X")
    y = await make_label(project["owner"], project["ws"]["id"], name="Y", color="#00ff00")
    return {**project, "a1": a1, "a2": a2, "rev": rev, "sid": sid, "x": x["id"], "y": y["id"]}


def _tag(sid, label, frame, **geometry):
    return {
        "sample_id": sid,
        "label_id": label,
        "frame_number": frame,
        "annotation_type": "tag",
        "geometry": {"points": [], **geometry},
    }


async def _agreement(raters):
    r = await raters["rev"].get(f"/api/agreement/{raters['sid']}")
    assert r.status_code == 200, r.text
    return r.json()


async def test_frames_only_one_rater_tagged_are_disagreement(raters):
    """A tags label X on frames 0-9, B on frames 0-4. Over those ten items:
    both present 5, A only 5. Po = 0.5; A says present 100%, B 50%;
    Pe = 1.0*0.5 + 0.0*0.5 = 0.5; kappa = (0.5 - 0.5) / 0.5 = 0."""
    sid, x = raters["sid"], raters["x"]
    await saved_annotations(raters["a1"], sid, [_tag(sid, x, f) for f in range(10)])
    await saved_annotations(raters["a2"], sid, [_tag(sid, x, f) for f in range(5)])
    tag = (await _agreement(raters))["tag_agreement"]
    assert tag["cohens_kappa"] == pytest.approx(0.0)
    assert tag["gwet_ac1"] < 0.5


async def test_two_tags_on_a_frame_are_still_two_raters(raters):
    """Both raters tag X and Y on frame 0: perfect agreement on both items,
    with two raters per item (not four, one per tag)."""
    sid, x, y = raters["sid"], raters["x"], raters["y"]
    for who in ("a1", "a2"):
        await saved_annotations(raters[who], sid, [_tag(sid, x, 0), _tag(sid, y, 0)])
    tag = (await _agreement(raters))["tag_agreement"]
    assert tag["cohens_kappa"] == 1.0
    assert tag["fleiss_kappa"] == 1.0
    assert tag["gwet_ac1"] == 1.0


async def test_a_stored_span_counts_on_every_frame_it_covers(raters):
    """A's tag is a single stored row spanning frames 0-9; B tagged each frame.
    They agree on all ten frames, and ten frames are compared."""
    sid, x = raters["sid"], raters["x"]
    await saved_annotations(raters["a1"], sid, [_tag(sid, x, 0, frame_start=0, frame_end=9)])
    await saved_annotations(raters["a2"], sid, [_tag(sid, x, f) for f in range(10)])
    data = await _agreement(raters)
    assert data["tag_agreement"]["gwet_ac1"] == 1.0
    assert data["frame_count"] == 10
    # If the span were read as a single frame, frames 1-9 would look tagged by
    # B alone and the overall agreement would come out at 0.1.
    assert data["overall_agreement"] == 1.0


async def test_a_correction_is_not_a_third_rater(raters):
    """The owner (a manager, not the reviewer) corrects A's tag. That row is a
    judgement on A's work, so the sample still has two raters."""
    sid, x = raters["sid"], raters["x"]
    [mine] = await saved_annotations(raters["a1"], sid, [_tag(sid, x, 0)])
    await saved_annotations(raters["a2"], sid, [_tag(sid, x, 0)])
    r = await raters["owner"].post(
        "/api/annotations", {**_tag(sid, raters["y"], 0), "adjudicates_id": mine["id"]}
    )
    assert r.status_code == 201, r.text
    data = await _agreement(raters)
    assert data["annotator_count"] == 2
    assert raters["owner"].id not in {a["id"] for a in data["annotators"]}


# ── Bounded work: what annotators draw cannot make agreement arbitrarily costly ──


def test_the_count_based_coefficients_equal_the_item_by_item_ones():
    """The run-by-run computation must give the same numbers as one row per
    item, or it is a different metric."""
    import random

    from src.services.agreement_math import (
        binary_cohens_kappa,
        binary_fleiss_and_ac1,
        cohens_kappa,
        fleiss_kappa,
        gwet_ac1,
    )

    rng = random.Random(7)
    for n in (2, 3, 5):
        present = [rng.randint(0, n) for _ in range(200)]
        rows = [[n - c, c] for c in present]
        counts: dict[int, float] = {}
        for c in present:
            counts[c] = counts.get(c, 0) + 1
        fleiss, ac1 = binary_fleiss_and_ac1(counts, n)
        assert fleiss == pytest.approx(fleiss_kappa(rows))
        assert ac1 == pytest.approx(gwet_ac1(rows))
    a = [rng.choice("yn") for _ in range(300)]
    b = [rng.choice("yn") for _ in range(300)]
    four = [
        sum(x == "y" and y == "y" for x, y in zip(a, b, strict=True)),
        sum(x == "y" and y == "n" for x, y in zip(a, b, strict=True)),
        sum(x == "n" and y == "y" for x, y in zip(a, b, strict=True)),
        sum(x == "n" and y == "n" for x, y in zip(a, b, strict=True)),
    ]
    assert binary_cohens_kappa(*four) == pytest.approx(cohens_kappa(a, b))


def test_measuring_stops_at_the_budget():
    from src.services.agreement_math import AgreementTooLarge, WorkBudget, outline_iou_table

    # 6000 corners jumping all over the full height (thinning keeps them jagged).
    jagged = [[x, (x * 7919) % 701] for x in range(6000)]
    with pytest.raises(AgreementTooLarge):
        outline_iou_table([jagged] * 20, [SQUARE], WorkBudget(1_000_000))


def test_a_rater_with_no_shapes_costs_nothing():
    from src.services.agreement_math import WorkBudget, outline_iou_table

    jagged = [[x, (x % 2) * 700] for x in range(6000)]
    assert outline_iou_table([jagged] * 50, [], WorkBudget(0)) == [[]] * 50


async def test_a_span_over_millions_of_frames_is_counted_not_walked(raters, set_dataset_row):
    """One stored span per rater over two million frames. Walking it frame by
    frame would take minutes and gigabytes; counted as runs it is a handful of
    items. The per-frame list is left out at that size."""
    import time

    sid, x = raters["sid"], raters["x"]
    await set_dataset_row(raters["ds"]["id"], frame_count=2_000_000)
    await saved_annotations(
        raters["a1"], sid, [_tag(sid, x, 0, frame_start=0, frame_end=1_999_999)]
    )
    await saved_annotations(raters["a2"], sid, [_tag(sid, x, 0, frame_start=0, frame_end=999_999)])
    started = time.perf_counter()
    data = await _agreement(raters)
    assert time.perf_counter() - started < 5
    assert data["frame_count"] == 2_000_000
    assert data["per_frame_agreement"] == {}
    # Half the frames tagged by both, half by A alone: kappa 0, as on paper.
    assert data["tag_agreement"]["cohens_kappa"] == pytest.approx(0.0)


async def test_shapes_past_the_budget_are_reported_not_computed(raters, monkeypatch):
    from src.config import settings

    monkeypatch.setattr(settings, "agreement_work_limit", 10)
    sid, x = raters["sid"], raters["x"]
    poly = {
        "sample_id": sid,
        "label_id": x,
        "frame_number": 0,
        "annotation_type": "polygon",
        "geometry": {"points": SQUARE},
    }
    await saved_annotations(raters["a1"], sid, [poly])
    await saved_annotations(raters["a2"], sid, [poly])
    spatial = (await _agreement(raters))["spatial_agreement"]
    assert spatial["mean_iou"] is None
    assert "not_computed" in spatial


def test_shapes_past_the_outline_budget_are_compared_by_their_boxes():
    """A long propagated track by a few raters is enough to go past the outline
    budget. Past it, the boxes around the shapes are compared instead of the
    outlines, and the response states this, so the shape score is not left blank."""
    from src.services import agreement_service
    from src.services.agreement_math import WorkBudget

    triangle = [[0, 0], [10, 0], [0, 10]]
    shapes = {0: {0: [("x", False, SQUARE)], 1: [("x", False, triangle)]}}
    full = agreement_service._compute(2, [], shapes, WorkBudget(10**9))["spatial_agreement"]
    assert full["method"] == "outline"
    assert full["mean_iou"] == pytest.approx(0.5, abs=0.01)
    # Enough for two boxes, far too little for two outlines.
    small = agreement_service._compute(2, [], shapes, WorkBudget(100))["spatial_agreement"]
    assert small["method"] == "box"
    assert small["mean_iou"] == 1.0  # the triangle's box is the square
    assert "not_computed" not in small


def test_boxes_past_the_budget_are_not_compared_twice(monkeypatch):
    """With only boxes, the first pass is already the box comparison, so it is
    not run a second time as a fallback before the same refusal."""
    from src.services import agreement_service
    from src.services.agreement_math import WorkBudget

    calls = []
    real = agreement_service._shape_scores

    def counting(*args, **kwargs):
        calls.append(kwargs.get("boxes_only", False))
        return real(*args, **kwargs)

    monkeypatch.setattr(agreement_service, "_shape_scores", counting)
    box = ("x", True, [[0, 0], [10, 10]])
    shapes = {0: {0: [box], 1: [box]}}
    spatial = agreement_service._compute(2, [], shapes, WorkBudget(1))["spatial_agreement"]
    assert spatial["mean_iou"] is None
    assert "not_computed" in spatial
    assert calls == [False]


def test_pairs_beyond_the_cap_are_refused_before_any_work():
    from src.services.agreement_math import AgreementTooLarge, WorkBudget

    budget = WorkBudget(10**12, max_pairs=250_000)
    with pytest.raises(AgreementTooLarge):
        budget.spend_pairs(501, 500)
    assert budget.left == 10**12  # refused, not charged
    budget.spend_pairs(500, 500)


def test_the_pair_cap_follows_the_setting(monkeypatch):
    from src.config import settings
    from src.services import agreement_service
    from src.services.agreement_math import AgreementTooLarge

    monkeypatch.setattr(settings, "shape_pairs_limit", 6)
    with pytest.raises(AgreementTooLarge):
        agreement_service.spatial_budget().spend_pairs(7, 1)
    with pytest.raises(AgreementTooLarge):
        agreement_service.bulk_sample_budget().spend_pairs(7, 1)
    agreement_service.spatial_budget().spend_pairs(3, 2)


def test_every_pair_is_charged_before_any_outline_is_measured():
    """Each pair is charged PAIR_COST for building, checking and sorting it,
    before any outline is measured. At one step per pair, two raters with
    thousands of shapes could take minutes while staying within budget."""
    from src.services.agreement_math import (
        PAIR_COST,
        AgreementTooLarge,
        WorkBudget,
        outline_iou_table,
    )

    with pytest.raises(AgreementTooLarge):
        outline_iou_table([SQUARE] * 100, [SQUARE] * 100, WorkBudget(100 * 100 * PAIR_COST - 1))


def test_every_corner_is_charged():
    """A flat outline crosses few bands but has many corners, each costing real
    work. Charged by band crossings alone, such an outline would be nearly free."""
    from src.services.agreement_math import _POINT_COST, WorkBudget, outline_iou_table

    flat = [[i * 0.5, 300.0] for i in range(250)] + [[125 - i * 0.5, 300.2] for i in range(250)]
    budget = WorkBudget(10**12)
    outline_iou_table([flat], [SQUARE], budget)
    assert 10**12 - budget.left >= _POINT_COST * len(flat)


def test_a_budget_spent_on_one_sample_does_not_blank_the_next():
    """Each sample of a bulk request gets a budget of its own, smaller than the
    single-sample one. With one budget shared by the whole request, every
    sample after it ran out would get no score at all."""
    from src.config import settings
    from src.services import agreement_service

    first, second = (
        agreement_service.bulk_sample_budget(),
        agreement_service.bulk_sample_budget(),
    )
    assert first is not second
    assert first.left == settings.agreement_work_limit // 2
    assert first.left < agreement_service.spatial_budget().left


def test_a_sample_without_tags_is_not_reported_as_having_too_many():
    """The tag charge is skipped when there are no tags, so an exhausted budget
    never labels a shapes-only sample "too many tags to compare"."""
    from src.services import agreement_service
    from src.services.agreement_math import WorkBudget

    shapes = {0: {0: [("x", False, SQUARE)], 1: [("x", False, SQUARE)]}}
    out = agreement_service._compute(2, [], shapes, WorkBudget(0))
    assert "not_computed" not in out["tag_agreement"]


async def test_each_sample_of_a_bulk_request_gets_its_own_budget(raters, monkeypatch):
    from src.config import settings
    from src.services import agreement_service

    seen = []
    real = agreement_service.compute_agreement

    async def spy(db, sample_id, frame_number=None, budget=None, **kwargs):
        seen.append(budget)
        return await real(db, sample_id, frame_number, budget=budget, **kwargs)

    monkeypatch.setattr(agreement_service, "compute_agreement", spy)
    sid, x = raters["sid"], raters["x"]
    await saved_annotations(raters["a1"], sid, [_tag(sid, x, 0)])
    await saved_annotations(raters["a2"], sid, [_tag(sid, x, 0)])
    r = await raters["owner"].post("/api/agreement/bulk", [sid, sid])
    assert r.status_code == 200, r.text
    assert seen
    assert all(b is not None for b in seen)
    assert all(b.left <= settings.agreement_work_limit // 2 for b in seen)


# ── Raters who drew nothing, and the blind rule on the bulk route ──


async def _team(project, make_user, add_member, n: int = 2):
    """``n`` annotators and a reviewer on the project's sample, started."""
    owner, slug, sid = project["owner"], project["org"]["slug"], project["sample"]["id"]
    annotators = [await make_user(f"A{i + 1}") for i in range(n)]
    rev = await make_user("R")
    for p in (*annotators, rev):
        await add_member(owner, slug, p, "annotator")
    r = await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a.id for a in annotators], "reviewer_ids": [rev.id]},
    )
    assert r.status_code == 200, r.text
    r = await annotators[0].put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    assert r.status_code == 200, r.text
    return owner, annotators, rev, sid


async def _status(actor, sid: str, status: str):
    return await actor.put(f"/api/samples/{sid}/status", {"status": status})


async def test_agreement_counts_an_assigned_annotator_who_drew_nothing(
    project, make_user, add_member, make_label, set_dataset_row
):
    """An assigned annotator who drew nothing still counts, as in the final set
    (otherwise a sample would read "2 annotators" while its final set was built
    from three). A frame they left empty is compared between those who drew,
    and counted as one some annotators left empty."""
    await set_dataset_row(project["ds"]["id"], frame_count=100)
    owner, (a1, a2, a3), rev, sid = await _team(project, make_user, add_member, n=3)
    label = (await make_label(owner, project["ws"]["id"]))["id"]
    for who in (a1, a2):
        r = await who.put(
            f"/api/annotations/save/{sid}",
            {"annotations": [polygon_annotation(sid, label, SQUARE, 3)]},
        )
        assert r.status_code == 200, r.text
    ag = (await rev.get(f"/api/agreement/{sid}")).json()
    assert ag["annotator_count"] == 3
    assert ag["annotators"][-1] == {"id": a3.id, "full_name": "A3", "annotation_count": 0}
    # a1 and a2 agree exactly; a3 drew nothing on the frame, so is not compared.
    spatial = ag["spatial_agreement"]
    assert spatial["mean_iou"] == 1.0
    assert (spatial["frames_compared"], spatial["frames_some_empty"]) == (1, 1)
    assert spatial["some_empty_ranges"] == [[3, 3]]

    # The statistics page's bulk figures count them too: a sample two are
    # assigned to, only one of whom drew, is computed.
    r = await owner.post(f"/api/samples?dataset_id={project['ds']['id']}", {"name": "One drew"})
    s2 = r.json()["id"]
    r = await owner.put(
        f"/api/samples/{s2}/assignments",
        {"annotator_ids": [a1.id, a2.id], "reviewer_ids": [rev.id]},
    )
    assert r.status_code == 200, r.text
    assert (await _status(a1, s2, "in_progress")).status_code == 200
    r = await a1.put(
        f"/api/annotations/save/{s2}", {"annotations": [polygon_annotation(s2, label, SQUARE, 4)]}
    )
    assert r.status_code == 200, r.text
    bulk = (await owner.post("/api/agreement/bulk", [s2])).json()
    assert bulk[s2]["annotator_count"] == 2
    # One annotator's shapes alone: nothing compared, the frame counted apart.
    # The bulk figures keep the counts, not the ranges.
    spatial = bulk[s2]["spatial_agreement"]
    assert spatial["mean_iou"] is None
    assert (spatial["frames_compared"], spatial["frames_one_annotator"]) == (0, 1)
    assert spatial["one_annotator_ranges"] == []


def test_a_rater_with_no_tags_is_absent_from_every_tagged_frame():
    """Rater 0 tags frames 0 to 9, rater 1 tags nothing: ten items, each
    marked present by one and absent by the other. Kappa 0 (no agreement
    beyond chance), every frame's overlap 0, ten frames compared."""
    figures = _compute(2, [(0, "L", 0, 9)], {})
    assert figures["frame_count"] == 10
    assert figures["tag_agreement"]["cohens_kappa"] == 0.0
    assert figures["overall_agreement"] == 0.0
