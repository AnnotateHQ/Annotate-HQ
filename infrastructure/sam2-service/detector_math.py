"""Boxes for the object detector: built from the user's annotations, passed
through the augmentations and the resize to the network's input, and scored.
NumPy and OpenCV only, so all of it can be tested without a model.

An object is a class index and the points of its outline (all of its parts), or
the four corners of a box. Its box is the rectangle around all of those points
(like ``cv2.boundingRect`` over every contour of an instance). Points rather than
boxes go through the augmentations: a rotated outline gives the box of the
rotated object, whereas a rotated box only gives a looser one.
"""

from __future__ import annotations

import math
from collections.abc import Sequence

import cv2
import numpy as np

#: The side of the square image the network takes as input (Ultralytics' ``imgsz``).
INPUT_SIZE = 640
#: The grey value YOLOX pads with.
PAD_VALUE = 114
#: A box narrower or shorter than this, in input pixels, is left out of training.
#: Such slivers are what remains of an object after a rotation or at the image edge.
MIN_SIDE = 2.0

Object = tuple[int, np.ndarray]  # class index, points (N x 2, image pixels)


def box_of(points: np.ndarray) -> tuple[float, float, float, float] | None:
    """Return the rectangle around ``points``, or None when it has no area."""
    if len(points) == 0:
        return None
    x1, y1 = points.min(axis=0)
    x2, y2 = points.max(axis=0)
    if x2 - x1 <= 0 or y2 - y1 <= 0:
        return None
    return float(x1), float(y1), float(x2), float(y2)


def letterbox(image: np.ndarray, size: int = INPUT_SIZE) -> tuple[np.ndarray, float]:
    """Scale ``image`` to fit a ``size`` square, placed at the top left with
    grey padding, as YOLOX's own ``preproc`` does. Returns the padded image and
    the scale factor."""
    h, w = image.shape[:2]
    r = min(size / h, size / w)
    out = np.full((size, size, 3), PAD_VALUE, dtype=np.uint8)
    nh, nw = int(h * r), int(w * r)
    out[:nh, :nw] = cv2.resize(image, (nw, nh), interpolation=cv2.INTER_LINEAR)
    return out, r


def targets_of(objects: Sequence[Object], ratio: float, width: int, height: int) -> np.ndarray:
    """Return the training targets of a letterboxed image: one row per object
    with class, then centre x, centre y, width and height in input pixels. Boxes
    are first clipped to the image; boxes left too thin are dropped."""
    rows = []
    for cls, points in objects:
        box = box_of(points)
        if box is None:
            continue
        x1, y1, x2, y2 = box
        x1, x2 = max(0.0, x1), min(float(width), x2)
        y1, y2 = max(0.0, y1), min(float(height), y2)
        bw, bh = (x2 - x1) * ratio, (y2 - y1) * ratio
        if bw < MIN_SIDE or bh < MIN_SIDE:
            continue
        rows.append([cls, (x1 + x2) / 2 * ratio, (y1 + y2) / 2 * ratio, bw, bh])
    return np.array(rows, dtype=np.float32).reshape(-1, 5)


# ---------------------------------------------------------------------------
# Augmentation: an albumentations-style recipe, written with OpenCV and NumPy
# ---------------------------------------------------------------------------


def _rotate(image: np.ndarray, objects: list[Object], angle: float):
    h, w = image.shape[:2]
    matrix = cv2.getRotationMatrix2D((w / 2, h / 2), angle, 1.0)
    out = cv2.warpAffine(
        image, matrix, (w, h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0
    )
    turned = []
    for cls, points in objects:
        ones = np.ones((len(points), 1), dtype=np.float64)
        turned.append((cls, np.hstack([points, ones]) @ matrix.T))
    return out, turned


def augment(image: np.ndarray, objects: list[Object], rng: np.random.Generator):
    """Return one augmented copy of an image and its objects (training makes
    four per frame): a rotation of up to 15 degrees (probability 0.7), a
    horizontal flip (0.5), brightness and contrast within 20% (0.5), Gaussian
    noise (0.3), a blur of 3 or 5 pixels (0.2) and a gamma between 0.8 and 1.2
    (0.3). Returns new arrays."""
    w = image.shape[1]
    objects = [(cls, points.astype(np.float64)) for cls, points in objects]
    if rng.random() < 0.7:
        image, objects = _rotate(image, objects, float(rng.uniform(-15, 15)))
    if rng.random() < 0.5:
        image = image[:, ::-1]
        objects = [(cls, np.column_stack([w - p[:, 0], p[:, 1]])) for cls, p in objects]
    pixels = image.astype(np.float32)
    if rng.random() < 0.5:
        alpha = 1.0 + rng.uniform(-0.2, 0.2)
        beta = rng.uniform(-0.2, 0.2) * 255.0
        pixels = pixels * alpha + beta
    if rng.random() < 0.3:
        sigma = math.sqrt(rng.uniform(10.0, 50.0))
        pixels = pixels + rng.normal(0.0, sigma, pixels.shape).astype(np.float32)
    pixels = np.clip(pixels, 0, 255)
    if rng.random() < 0.2:
        k = int(rng.choice([3, 5]))
        pixels = cv2.GaussianBlur(pixels, (k, k), 0)
    if rng.random() < 0.3:
        gamma = rng.uniform(0.8, 1.2)
        pixels = 255.0 * np.power(pixels / 255.0, gamma)
    return np.ascontiguousarray(np.clip(pixels, 0, 255).astype(np.uint8)), objects


# ---------------------------------------------------------------------------
# Scoring
# ---------------------------------------------------------------------------


def iou(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    """Intersection over union of every box of ``a`` with every box of ``b``
    (x1, y1, x2, y2 rows)."""
    a = np.asarray(a, dtype=np.float64).reshape(-1, 4)
    b = np.asarray(b, dtype=np.float64).reshape(-1, 4)
    lt = np.maximum(a[:, None, :2], b[None, :, :2])
    rb = np.minimum(a[:, None, 2:], b[None, :, 2:])
    inter = np.clip(rb - lt, 0, None).prod(axis=2)
    area_a = (a[:, 2] - a[:, 0]) * (a[:, 3] - a[:, 1])
    area_b = (b[:, 2] - b[:, 0]) * (b[:, 3] - b[:, 1])
    union = area_a[:, None] + area_b[None, :] - inter
    return np.where(union > 0, inter / np.maximum(union, 1e-12), 0.0)


#: The overlaps mAP50-95 averages over, as COCO and Ultralytics do.
THRESHOLDS = tuple(round(0.5 + 0.05 * i, 2) for i in range(10))


def score(
    detections: Sequence[np.ndarray],
    truths: Sequence[np.ndarray],
    num_classes: int,
    *,
    threshold: float = 0.5,
) -> dict:
    """Score detections against the ground truth, frame by frame.

    ``detections[i]`` has frame i's boxes as rows x1, y1, x2, y2, score, class;
    ``truths[i]`` as rows x1, y1, x2, y2, class. Detections are matched best
    score first: a detection is correct when it overlaps a not yet matched box
    of its class with an IoU of at least the threshold. Returns, over the
    classes that have at least one box:

    - ``map50``: the mean average precision at an overlap of 0.5;
    - ``map50_95``: the same averaged over overlaps of 0.5 to 0.95, which keeps
      rewarding boxes that fit better once nearly all are found;
    - ``fitness``: 0.1 x map50 + 0.9 x map50_95, the measure Ultralytics uses
      to pick the best epoch;
    - ``per_class``: each class's AP at 0.5 (None for a class without boxes);
    - ``precision`` and ``recall`` at an overlap of 0.5, counting only the
      detections that score ``threshold`` or more."""
    per_class: dict[int, float | None] = {}
    per_class_95: dict[int, float] = {}
    kept_right = kept = 0
    total_truths = 0
    for c in range(num_classes):
        found = []  # score, frame, box
        boxes: dict[int, np.ndarray] = {}
        n_truth = 0
        for i, (dets, gts) in enumerate(zip(detections, truths, strict=True)):
            gts = np.asarray(gts, dtype=np.float64).reshape(-1, 5)
            mine = gts[gts[:, 4] == c, :4]
            boxes[i] = mine
            n_truth += len(mine)
            dets = np.asarray(dets, dtype=np.float64).reshape(-1, 6)
            for d in dets[dets[:, 5] == c]:
                found.append((d[4], i, d[:4]))
        total_truths += n_truth
        found.sort(key=lambda f: -f[0])
        overlaps = [
            iou(box[None], boxes[i])[0] if len(boxes[i]) else np.zeros(0) for _, i, box in found
        ]
        aps = []
        for t in THRESHOLDS:
            right = _matched(found, overlaps, boxes, t)
            if t == 0.5:
                for (s, _, _), r in zip(found, right, strict=True):
                    if s >= threshold:
                        kept += 1
                        kept_right += int(r)
            if n_truth:
                tp = np.cumsum(right)
                precision = tp / np.arange(1, len(found) + 1) if found else np.zeros(0)
                aps.append(_average_precision(tp / n_truth, precision))
        if n_truth == 0:
            per_class[c] = None
            continue
        per_class[c] = aps[0]
        per_class_95[c] = float(np.mean(aps))
    scored = [v for v in per_class.values() if v is not None]
    map50 = float(np.mean(scored)) if scored else None
    map50_95 = float(np.mean(list(per_class_95.values()))) if per_class_95 else None
    return {
        "map50": map50,
        "map50_95": map50_95,
        "fitness": 0.1 * map50 + 0.9 * map50_95 if map50 is not None else None,
        "per_class": per_class,
        "precision": kept_right / kept if kept else None,
        "recall": kept_right / total_truths if total_truths else None,
    }


def _matched(found, overlaps, boxes, threshold: float) -> np.ndarray:
    """Return 1 for each detection (best first) that matches a free box at
    this IoU threshold, else 0."""
    taken = {i: np.zeros(len(b), dtype=bool) for i, b in boxes.items()}
    right = np.zeros(len(found))
    for k, ((_, i, _), row) in enumerate(zip(found, overlaps, strict=True)):
        if not len(row):
            continue
        free = np.where(taken[i], -1.0, row)
        j = int(np.argmax(free))
        if free[j] >= threshold:
            taken[i][j] = True
            right[k] = 1
    return right


def _average_precision(recall: np.ndarray, precision: np.ndarray) -> float:
    """Return the area under the precision-recall curve, with precision made
    non-increasing from the right (all-point interpolation)."""
    r = np.concatenate([[0.0], recall, [1.0]])
    p = np.concatenate([[0.0], precision, [0.0]])
    for i in range(len(p) - 2, -1, -1):
        p[i] = max(p[i], p[i + 1])
    steps = np.where(r[1:] != r[:-1])[0]
    return float(np.sum((r[steps + 1] - r[steps]) * p[steps + 1]))
