"""
Pure, model-free scoring + verdict logic for the post-fine-tune A/B test.

After a model is fine-tuned we want to answer one question the training curve
cannot: *is the fine-tuned model actually better than the base SAM2 the workspace
would otherwise use*, for prompted segmentation and, above all, for propagation?
The heavy inference (running both models) lives in ``finetune.py``; this module is
deliberately import-light (numpy only) so the scoring and verdict rules can be
unit-tested without torch, SAM2, or a GPU.

Everything here is a pure function of per-frame IoU lists. Both models are always
scored on the *same* frames with the *same* prompts, so the comparison is fair;
the only thing that differs is the weights.
"""

from __future__ import annotations

import numpy as np

# A fine-tuned model has to clear the base by at least this mean-IoU margin to be
# called an improvement. Below it the two are "too close to call" and we do NOT
# claim the fine-tune helped: training noise alone can move IoU by a few points.
DEFAULT_MIN_DELTA = 0.01

# With fewer test frames than this, the comparison means nothing: no verdict is
# given, only that it is too few to tell. The model list's badge uses the same
# number (frontend/src/lib/finetuneVerdict.ts).
MIN_FRAMES_TO_JUDGE = 5


def mask_iou(a: np.ndarray, b: np.ndarray) -> float:
    """Intersection-over-union of two binary masks. Two empty masks agree
    perfectly (1.0); one empty and one not is total disagreement (0.0)."""
    a = np.asarray(a).astype(bool)
    b = np.asarray(b).astype(bool)
    inter = np.logical_and(a, b).sum()
    union = np.logical_or(a, b).sum()
    if union == 0:
        return 1.0
    return float(inter) / float(union)


def deterministic_point(mask: np.ndarray) -> tuple[int, int] | None:
    """A stable interior prompt point for a mask, as (x, y).

    Fine-tuning's own training samples a *random* interior point each call, which
    is fine for learning but useless for a fair A/B: the base and fine-tuned model
    must see the identical prompt or the comparison measures prompt luck, not the
    weights. We use the mask centroid when it falls inside the mask, else the mask
    pixel nearest the centroid. This is deterministic, and uses numpy only, so it
    needs no cv2. Returns None for an empty mask.
    """
    mask = np.asarray(mask).astype(bool)
    ys, xs = np.nonzero(mask)
    if len(xs) == 0:
        return None
    cx = float(xs.mean())
    cy = float(ys.mean())
    ry, rx = round(cy), round(cx)
    if 0 <= ry < mask.shape[0] and 0 <= rx < mask.shape[1] and mask[ry, rx]:
        return rx, ry
    d = (xs - cx) ** 2 + (ys - cy) ** 2
    i = int(np.argmin(d))
    return int(xs[i]), int(ys[i])


def summarize(base_ious: list[float], finetuned_ious: list[float]) -> dict | None:
    """Roll two aligned per-frame IoU lists into a comparison summary.

    ``base_ious[i]`` and ``finetuned_ious[i]`` must be the same frame scored by the
    two models. Returns None when there is nothing to compare.
    """
    n = min(len(base_ious), len(finetuned_ious))
    if n == 0:
        return None
    base = [float(x) for x in base_ious[:n]]
    ft = [float(x) for x in finetuned_ious[:n]]
    base_mean = float(np.mean(base))
    ft_mean = float(np.mean(ft))
    # A frame is a fine-tune "win" only when it beats base by a real margin, so
    # floating-point ties don't inflate the win rate in either direction.
    wins = sum(1 for b, f in zip(base, ft, strict=True) if f > b + 1e-6)
    ties = sum(1 for b, f in zip(base, ft, strict=True) if abs(f - b) <= 1e-6)
    return {
        "frames": n,
        "base_iou": round(base_mean, 4),
        "finetuned_iou": round(ft_mean, 4),
        "delta": round(ft_mean - base_mean, 4),
        "win_rate": round(wins / n, 4),
        "wins": wins,
        "ties": ties,
        "losses": n - wins - ties,
    }


def verdict(
    prompted: dict | None,
    propagation: dict | None,
    min_delta: float = DEFAULT_MIN_DELTA,
) -> dict:
    """Combine the prompted and propagation summaries into a single verdict.

    Propagation is the deciding test when available: it is what the user relies on,
    and a better single-frame IoU does not guarantee it. Prompted is the fallback
    when there is no ordered evaluation clip. ``beats_base`` is intentionally
    conservative: the primary test must clear ``min_delta`` in mean IoU AND win at
    least half the frames. We never auto-activate; ``recommended`` only advises.
    """
    primary = propagation or prompted
    primary_kind = "propagation" if propagation else ("prompted" if prompted else None)

    if primary is None:
        return {
            "beats_base": False,
            "recommended": False,
            "primary_test": None,
            "headline": "No evaluation could be run (not enough frames kept aside).",
        }

    where = "propagation" if primary_kind == "propagation" else "prompted segmentation"
    if primary["frames"] < MIN_FRAMES_TO_JUDGE:
        return {
            "beats_base": False,
            "recommended": False,
            "primary_test": primary_kind,
            "min_delta": min_delta,
            "headline": (
                f"Checked on {primary['frames']} frame{'' if primary['frames'] == 1 else 's'} "
                "only: too few to tell whether it beats base SAM2."
            ),
        }

    beats = primary["delta"] >= min_delta and primary["win_rate"] >= 0.5
    delta_pct = primary["delta"] * 100.0

    if beats:
        headline = (
            f"Fine-tuned model beats base SAM2 on {where}: "
            f"{primary['finetuned_iou']:.3f} vs {primary['base_iou']:.3f} IoU "
            f"({delta_pct:+.1f} pts, wins {primary['wins']}/{primary['frames']} frames)."
        )
    elif primary["delta"] >= min_delta:
        # A gain on average that comes from a few frames: on most frames base
        # did as well or better. The headline calls it a mixed result, because
        # "too close to call" next to a clear average gain (say +7 pts) would
        # read as a contradiction.
        headline = (
            f"Mixed result on {where}: "
            f"{primary['finetuned_iou']:.3f} vs {primary['base_iou']:.3f} IoU on average "
            f"({delta_pct:+.1f} pts), but better on only {primary['wins']} of "
            f"{primary['frames']} frames. No clear gain from fine-tuning."
        )
    elif primary["delta"] <= -min_delta:
        headline = (
            f"Base SAM2 is better on {where}: "
            f"{primary['base_iou']:.3f} vs {primary['finetuned_iou']:.3f} IoU "
            f"({delta_pct:+.1f} pts). Keeping base is recommended."
        )
    else:
        headline = (
            f"Too close to call on {where}: "
            f"{primary['finetuned_iou']:.3f} vs {primary['base_iou']:.3f} IoU "
            f"({delta_pct:+.1f} pts). No clear gain from fine-tuning."
        )

    return {
        "beats_base": bool(beats),
        "recommended": bool(beats),
        "primary_test": primary_kind,
        "min_delta": min_delta,
        "headline": headline,
    }
