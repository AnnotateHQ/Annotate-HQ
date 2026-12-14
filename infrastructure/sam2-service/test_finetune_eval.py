"""Unit tests for the pure fine-tune evaluation logic (numpy only, no torch)."""

import numpy as np

import finetune_eval as fe


def _mask(rows, cols, box=None):
    m = np.zeros((rows, cols), dtype=np.uint8)
    if box:
        y0, x0, y1, x1 = box
        m[y0:y1, x0:x1] = 1
    return m


class TestMaskIoU:
    def test_identical_masks_are_one(self):
        m = _mask(10, 10, (2, 2, 8, 8))
        assert fe.mask_iou(m, m) == 1.0

    def test_two_empty_masks_agree(self):
        z = _mask(10, 10)
        assert fe.mask_iou(z, z) == 1.0

    def test_disjoint_masks_are_zero(self):
        a = _mask(10, 10, (0, 0, 3, 3))
        b = _mask(10, 10, (6, 6, 9, 9))
        assert fe.mask_iou(a, b) == 0.0

    def test_half_overlap(self):
        a = _mask(10, 10, (0, 0, 10, 4))  # 40 px
        b = _mask(10, 10, (0, 2, 10, 6))  # 40 px, overlap cols 2-3 => 20 px
        # inter 20, union 60 => 1/3
        assert abs(fe.mask_iou(a, b) - (20 / 60)) < 1e-9

    def test_one_empty_one_not_is_zero(self):
        a = _mask(10, 10, (0, 0, 5, 5))
        z = _mask(10, 10)
        assert fe.mask_iou(a, z) == 0.0


class TestDeterministicPoint:
    def test_centroid_inside_is_returned(self):
        m = _mask(10, 10, (2, 2, 8, 8))
        p = fe.deterministic_point(m)
        assert p is not None
        x, y = p
        assert m[y, x] == 1

    def test_is_deterministic(self):
        m = _mask(20, 20, (3, 4, 15, 12))
        assert fe.deterministic_point(m) == fe.deterministic_point(m)

    def test_empty_mask_returns_none(self):
        assert fe.deterministic_point(_mask(8, 8)) is None

    def test_concave_mask_point_lands_inside(self):
        # A C-shape whose centroid falls in the hole: the fallback must still
        # return a pixel that is actually on the mask.
        m = _mask(20, 20, (0, 0, 20, 20))
        m[5:15, 5:20] = 0  # carve a notch so the centroid is off-mask
        p = fe.deterministic_point(m)
        assert p is not None
        x, y = p
        assert m[y, x] == 1


class TestSummarize:
    def test_none_when_empty(self):
        assert fe.summarize([], []) is None

    def test_finetuned_clearly_better(self):
        s = fe.summarize([0.5, 0.5, 0.5], [0.8, 0.8, 0.8])
        assert s["base_iou"] == 0.5
        assert s["finetuned_iou"] == 0.8
        assert s["delta"] == 0.3
        assert s["win_rate"] == 1.0
        assert s["wins"] == 3
        assert s["losses"] == 0

    def test_ties_do_not_count_as_wins(self):
        s = fe.summarize([0.6, 0.6], [0.6, 0.6])
        assert s["win_rate"] == 0.0
        assert s["ties"] == 2

    def test_mixed(self):
        s = fe.summarize([0.4, 0.9, 0.5], [0.6, 0.7, 0.5])
        assert s["wins"] == 1  # only frame 0
        assert s["ties"] == 1  # frame 2
        assert s["losses"] == 1  # frame 1

    def test_ragged_lengths_are_truncated(self):
        s = fe.summarize([0.5, 0.5, 0.5], [0.9])
        assert s["frames"] == 1


class TestVerdict:
    def test_no_data(self):
        v = fe.verdict(None, None)
        assert v["beats_base"] is False
        assert v["primary_test"] is None

    def test_propagation_takes_priority_over_prompted(self):
        prompted = fe.summarize([0.5] * 5, [0.9] * 5)  # the prompted test favours the fine-tune
        propagation = fe.summarize([0.8] * 5, [0.5] * 5)  # the propagation test favours base
        v = fe.verdict(prompted, propagation)
        assert v["primary_test"] == "propagation"
        assert v["beats_base"] is False  # decided by propagation
        assert "Base SAM2 is better" in v["headline"]

    def test_falls_back_to_prompted_without_clip(self):
        prompted = fe.summarize([0.5] * 5, [0.8, 0.9, 0.8, 0.9, 0.8])
        v = fe.verdict(prompted, None)
        assert v["primary_test"] == "prompted"
        assert v["beats_base"] is True

    def test_small_gain_is_too_close_to_call(self):
        # +0.005 mean delta, below the 0.01 margin => not an improvement.
        propagation = fe.summarize([0.700] * 5, [0.705] * 5)
        v = fe.verdict(None, propagation)
        assert v["beats_base"] is False
        assert "Too close to call" in v["headline"]

    def test_clear_win_requires_both_margin_and_win_rate(self):
        # Big average gain but base wins most frames (one outlier lifts the mean).
        propagation = fe.summarize([0.6] * 5, [0.55, 0.55, 0.55, 0.95, 0.95])
        # mean base 0.6, mean ft 0.71 (+0.11) but win_rate 2/5 < 0.5
        v = fe.verdict(None, propagation)
        assert v["beats_base"] is False
        # Reported as a mixed result, not "too close to call" next to +11 points.
        assert "Mixed result" in v["headline"]
        assert "better on only 2 of 5 frames" in v["headline"]

    def test_too_few_frames_give_no_verdict(self):
        # A clear gain on 4 frames is not called a win: too few to tell, as the
        # model list's badge says.
        prompted = fe.summarize([0.5] * 4, [0.9] * 4)
        v = fe.verdict(prompted, None)
        assert v["beats_base"] is False
        assert v["recommended"] is False
        assert v["primary_test"] == "prompted"
        assert (
            v["headline"] == "Checked on 4 frames only: too few to tell whether it beats base SAM2."
        )
        one = fe.verdict(None, fe.summarize([0.5], [0.9]))
        assert one["headline"].startswith("Checked on 1 frame only:")
