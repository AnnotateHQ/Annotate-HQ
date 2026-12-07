"""Pure-logic unit tests (no database, no app). Fast and deterministic."""

import pytest

from src.services import access
from src.services.agreement_math import (
    cohens_kappa,
    fleiss_kappa,
    gwet_ac1,
    polygon_iou,
)

# ── access.allowed_status_transitions ──


def test_superuser_has_no_transition_restriction():
    assert access.allowed_status_transitions(set(), is_superuser=True) is None


def test_manager_has_no_transition_restriction():
    assert access.allowed_status_transitions({"manager"}, is_superuser=False) is None


def test_annotator_transitions():
    allowed = access.allowed_status_transitions({"annotator"}, is_superuser=False)
    assert ("pending", "in_progress") in allowed
    assert ("in_progress", "completed") in allowed
    # An annotator may not approve or send to review
    assert ("review", "approved") not in allowed
    assert ("completed", "review") not in allowed


def test_reviewer_transitions():
    allowed = access.allowed_status_transitions({"reviewer"}, is_superuser=False)
    assert ("completed", "review") in allowed
    assert ("review", "approved") in allowed
    assert ("review", "in_progress") in allowed  # send back
    # A reviewer does not start annotation work
    assert ("pending", "in_progress") not in allowed


def test_user_with_both_roles_gets_union():
    allowed = access.allowed_status_transitions({"annotator", "reviewer"}, is_superuser=False)
    assert ("pending", "in_progress") in allowed
    assert ("review", "approved") in allowed


def test_no_role_has_empty_transitions():
    assert access.allowed_status_transitions(set(), is_superuser=False) == set()


# ── Cohen's kappa ──


def test_cohens_kappa_perfect_agreement():
    a = ["x", "y", "x", "y"]
    assert cohens_kappa(a, a) == pytest.approx(1.0)


def test_cohens_kappa_systematic_disagreement_is_negative():
    # Raters use the same two categories but always disagree -> kappa < 0.
    assert cohens_kappa(["x", "y", "x", "y"], ["y", "x", "y", "x"]) < 0


def test_cohens_kappa_empty_or_mismatched_is_zero():
    assert cohens_kappa([], []) == 0.0
    assert cohens_kappa(["x"], ["x", "y"]) == 0.0


def test_gwet_ac1_perfect_agreement():
    # Every item, both raters agree on the same category -> 1.0.
    assert gwet_ac1([[2, 0]] * 5) == pytest.approx(1.0)


def test_gwet_ac1_robust_to_skewed_prevalence():
    # The kappa paradox: 2 raters, 100 items, one category dominates. They agree
    # on 95/100, but kappa collapses while AC1 stays high (reflecting the real
    # agreement). Rows: 95 both-"A" ([2,0]), 5 split ([1,1]).
    matrix = [[2, 0]] * 95 + [[1, 1]] * 5
    assert fleiss_kappa(matrix) < 0.2  # kappa is misleadingly low
    assert gwet_ac1(matrix) > 0.9  # AC1 reflects the 95% agreement


def test_gwet_ac1_single_category_is_one():
    assert gwet_ac1([[2]] * 4) == pytest.approx(1.0)


# ── Fleiss' kappa ──


def test_fleiss_kappa_perfect_agreement():
    # 3 items, all raters agree on one category each row -> kappa 1.0
    matrix = [[3, 0], [0, 3], [3, 0]]
    assert fleiss_kappa(matrix) == pytest.approx(1.0)


def test_fleiss_kappa_empty_is_zero():
    assert fleiss_kappa([]) == 0.0


# ── IoU ──


def test_iou_identical_boxes_is_one():
    box = [[0, 0], [10, 0], [10, 10], [0, 10]]
    assert polygon_iou(box, box) == pytest.approx(1.0)


def test_iou_disjoint_boxes_is_zero():
    a = [[0, 0], [1, 1]]
    b = [[5, 5], [6, 6]]
    assert polygon_iou(a, b) == 0.0


def test_iou_half_overlap():
    a = [[0, 0], [2, 2]]  # area 4
    b = [[1, 0], [3, 2]]  # area 4, overlap x in [1,2] -> 1*2 = 2
    # union = 4 + 4 - 2 = 6 ; iou = 2/6
    assert polygon_iou(a, b) == pytest.approx(2 / 6)


def test_iou_empty_is_zero():
    assert polygon_iou([], [[0, 0], [1, 1]]) == 0.0
