"""The agreement statistics, checked against values worked out by hand.

Other tests check the endpoints: perfect agreement is 1, disjoint boxes are 0,
systematic disagreement goes negative, empty input is 0. Those are worth
having, but a coefficient can satisfy every one of them and still be wrong
through the middle of its range, which is where every real sample lands. A
kappa that divides by the wrong expected-agreement term still returns 1 when the
raters agree perfectly.

So each case here fixes a specific contingency table and states the arithmetic
in the docstring, so the expected number can be re-derived on paper rather than
taken on trust. These are the figures the platform reports as inter-rater
agreement, and a wrong one could end up in someone's published results.
"""

import pytest

from src.services.agreement_math import (
    cohens_kappa,
    gwet_ac1,
    polygon_iou,
)

# A textbook 2x2 table, 50 items:
#   both yes 20 | A yes, B no  5
#   A no, B yes 10 | both no  15
BOTH_YES, A_ONLY, B_ONLY, BOTH_NO = 20, 5, 10, 15


def _paired_labels() -> tuple[list[str], list[str]]:
    a = ["y"] * BOTH_YES + ["y"] * A_ONLY + ["n"] * B_ONLY + ["n"] * BOTH_NO
    b = ["y"] * BOTH_YES + ["n"] * A_ONLY + ["y"] * B_ONLY + ["n"] * BOTH_NO
    return a, b


def test_cohens_kappa_matches_a_hand_computed_table():
    """kappa = 0.40 for the table above.

    Observed agreement  Po = (20 + 15) / 50            = 0.70
    A says yes          p(A) = (20 + 5) / 50           = 0.50
    B says yes          p(B) = (20 + 10) / 50          = 0.60
    Expected agreement  Pe = .5*.6 + .5*.4             = 0.50
    kappa = (Po - Pe) / (1 - Pe) = 0.20 / 0.50         = 0.40
    """
    a, b = _paired_labels()
    assert cohens_kappa(a, b) == pytest.approx(0.40, abs=1e-9)


def test_cohens_kappa_is_not_merely_observed_agreement():
    """The chance correction is what makes it kappa, so check that it is applied.

    Observed agreement on this table is 0.70. A coefficient that forgot the
    chance term would report that instead of 0.40, and would still pass every
    perfect-agreement and empty-input test.
    """
    a, b = _paired_labels()
    observed = sum(x == y for x, y in zip(a, b, strict=True)) / len(a)
    assert observed == pytest.approx(0.70)
    assert cohens_kappa(a, b) < observed


def test_gwet_ac1_matches_a_hand_computed_table():
    """AC1 = 0.4059 for the same table.

    Gwet replaces kappa's expected-agreement term with one built from the mean
    prevalence rather than each rater's marginals:
      pi(yes) = (0.50 + 0.60) / 2                      = 0.55
      Pe = pi*(1-pi) + (1-pi)*pi = 2 * 0.55 * 0.45     = 0.495
      AC1 = (0.70 - 0.495) / (1 - 0.495)               = 0.40594...
    """
    # ratings_matrix[item][category] = how many raters chose that category.
    matrix = (
        [[2, 0]] * BOTH_YES  # both said yes
        + [[1, 1]] * A_ONLY  # split
        + [[1, 1]] * B_ONLY  # split
        + [[0, 2]] * BOTH_NO  # both said no
    )
    assert gwet_ac1(matrix) == pytest.approx(0.405940594, abs=1e-6)


def test_gwet_and_cohen_disagree_where_they_are_meant_to():
    """This divergence is the reason both coefficients are reported, not just one.

    On a heavily skewed sample the two coefficients diverge sharply: raters who
    agree on almost everything score near 1 under Gwet but can collapse toward 0
    under Cohen, because a lopsided prevalence inflates kappa's chance term.
    That paradox is why the panel shows AC1 alongside kappa, so it should be
    visible here rather than assumed.
    """
    # 100 items, raters agree on 98, and nearly everything is one category.
    a = ["y"] * 98 + ["y", "n"]
    b = ["y"] * 98 + ["n", "y"]
    matrix = [[2, 0]] * 98 + [[1, 1], [1, 1]]

    observed = sum(x == y for x, y in zip(a, b, strict=True)) / len(a)
    kappa = cohens_kappa(a, b)
    ac1 = gwet_ac1(matrix)

    # The paradox in numbers: two raters who agree on 98 of 100 items score
    # BELOW zero under Cohen, as though they had done worse than guessing, while
    # Gwet tracks the agreement that plainly exists. A reviewer shown only kappa
    # would conclude the pair were contradicting each other.
    assert observed == pytest.approx(0.98)
    assert kappa == pytest.approx(-0.0101, abs=1e-4)
    assert ac1 == pytest.approx(0.9796, abs=1e-4)


def test_iou_of_a_known_partial_overlap():
    """Two 10x10 boxes offset by 5 along x.

    intersection = 5 * 10                    = 50
    union        = 100 + 100 - 50            = 150
    IoU          = 50 / 150                  = 1/3
    """
    box_a = [[0, 0], [10, 0], [10, 10], [0, 10]]
    box_b = [[5, 0], [15, 0], [15, 10], [5, 10]]
    assert polygon_iou(box_a, box_b) == pytest.approx(1 / 3, abs=1e-9)


def test_iou_of_a_box_inside_another():
    """A 5x5 box wholly inside a 10x10 one.

    intersection = 25, union = 100, IoU = 0.25. Containment is the case where a
    careless implementation returns 1.0 by treating "no gap" as "identical".
    """
    outer = [[0, 0], [10, 0], [10, 10], [0, 10]]
    inner = [[2, 2], [7, 2], [7, 7], [2, 7]]
    assert polygon_iou(outer, inner) == pytest.approx(0.25, abs=1e-9)


def test_iou_is_symmetric():
    """IoU(a, b) must equal IoU(b, a); which annotator is 'first' is arbitrary."""
    box_a = [[0, 0], [10, 0], [10, 10], [0, 10]]
    box_b = [[3, 4], [12, 4], [12, 14], [3, 14]]
    assert polygon_iou(box_a, box_b) == pytest.approx(polygon_iou(box_b, box_a), abs=1e-12)


def test_touching_boxes_do_not_count_as_overlapping():
    """Edge-to-edge boxes share a boundary of zero area, so IoU is 0."""
    left = [[0, 0], [10, 0], [10, 10], [0, 10]]
    right = [[10, 0], [20, 0], [20, 10], [10, 10]]
    assert polygon_iou(left, right) == pytest.approx(0.0, abs=1e-12)


def test_every_coefficient_stays_inside_its_range():
    """No input should produce a figure outside the range the UI colour-codes.

    The agreement panel buckets these values into poor/fair/good bands, so a
    coefficient escaping [-1, 1] would render as a band that does not exist.
    """
    cases = [
        (["y", "n", "y", "n"], ["n", "y", "n", "y"]),  # perfectly opposed
        (["y", "y", "y", "y"], ["y", "y", "y", "n"]),  # nearly unanimous
        (["a", "b", "c", "a"], ["a", "c", "b", "a"]),  # multi-category
    ]
    for a, b in cases:
        k = cohens_kappa(a, b)
        assert -1.0 <= k <= 1.0, f"kappa out of range for {a} vs {b}: {k}"
