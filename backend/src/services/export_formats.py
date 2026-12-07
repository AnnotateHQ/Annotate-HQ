"""Pure annotation -> COCO converter. No DB / I-O.

Operates on duck-typed annotation objects exposing ``annotation_type.value``,
``geometry``, ``label_id``, ``track_id``, ``confidence`` and (optionally)
``group_id`` / ``instance_id`` / ``source``, so it can be unit-tested with plain
stand-ins and reused by the training-data export.
"""

import math
import uuid


def polygon_area(points) -> float:
    """The area enclosed by a closed outline (shoelace formula)."""
    n = len(points)
    if n < 3:
        return 0.0
    # Convert to floats: JSONB returns a whole number as an exact integer, and
    # a huge one (such as 1e200) would make the division fail and empty the
    # whole export. Such an outline gets an area of 0.
    pts = [(float(p[0]), float(p[1])) for p in points]
    twice = sum(pts[i][0] * pts[(i + 1) % n][1] - pts[(i + 1) % n][0] * pts[i][1] for i in range(n))
    area = abs(twice) / 2
    return area if math.isfinite(area) else 0.0


def build_coco_annotation(
    ann,
    cat_id_map: dict[uuid.UUID, int],
    ann_id: int,
    img_id: int,
    *,
    creator_name: str | None = None,
    adjudication: dict | None = None,
) -> dict:
    """Convert a single DB annotation to a COCO annotation.

    Beyond the geometry, this includes the fields a downstream analysis needs to
    attribute and group the work: ``group_id``/``instance_id`` (the object), the
    ``source`` (manual/sam2/propagated), the ``track_id``, the model ``score``,
    ``created_by`` (the annotator's name), and ``adjudication`` (how a reviewer
    judged it), so multiple annotators' overlapping annotations stay
    distinguishable and a consumer can tell an original from a correction.

    Geometry is stored as { points: [[x,y], ...] }.
    - bounding_box: 2+ corner points; polygon/polyline: N points; point: 1 point.
    """
    geo = ann.geometry or {}
    points = geo.get("points", [])
    coco_ann: dict = {
        "id": ann_id,
        "image_id": img_id,
        "category_id": cat_id_map.get(ann.label_id, 0),
        "iscrowd": 0,
        # The annotation type is always written. COCO infers the kind from
        # which geometry key is present, which would make an event tag (which
        # has no geometry) indistinguishable from a malformed shape, and a
        # re-import would drop it.
        "annotation_type": ann.annotation_type.value,
    }

    if ann.annotation_type.value == "bounding_box":
        if len(points) >= 2:
            xs = [pt[0] for pt in points]
            ys = [pt[1] for pt in points]
            x_min, y_min = min(xs), min(ys)
            w, h = max(xs) - x_min, max(ys) - y_min
            coco_ann["bbox"] = [x_min, y_min, w, h]
            coco_ann["area"] = w * h
        else:
            coco_ann["bbox"] = [0, 0, 0, 0]
            coco_ann["area"] = 0
    elif ann.annotation_type.value in ("polygon", "polyline", "mask"):
        # A mask is stored as its outline, so it is exported like a polygon.
        flat = [coord for pt in points for coord in (pt[0], pt[1])]
        coco_ann["segmentation"] = [flat]
        if points:
            xs = [pt[0] for pt in points]
            ys = [pt[1] for pt in points]
            x_min, x_max = min(xs), max(xs)
            y_min, y_max = min(ys), max(ys)
            coco_ann["bbox"] = [x_min, y_min, x_max - x_min, y_max - y_min]
            # COCO's area is the area of the object, not of its bounding box.
            # An open polyline encloses nothing, so its area is 0.
            coco_ann["area"] = (
                0 if ann.annotation_type.value == "polyline" else polygon_area(points)
            )
    elif ann.annotation_type.value == "point":
        x = points[0][0] if points else 0
        y = points[0][1] if points else 0
        coco_ann["keypoints"] = [x, y, 2]
        coco_ann["num_keypoints"] = 1
        coco_ann["bbox"] = [x - 1, y - 1, 2, 2]
        coco_ann["area"] = 4
    elif ann.annotation_type.value in ("tag", "text"):
        # An event tag may cover a span of frames, stored as one row. It is
        # listed on its own frame's image, so the span is written too;
        # otherwise a tag over thousands of frames would read as a single
        # frame, while agreement and the editor count every frame of it.
        start, end = geo.get("frame_start"), geo.get("frame_end")
        if isinstance(start, int) or isinstance(end, int):
            # A blank end is the tag's own frame, as agreement counts it.
            frame = getattr(ann, "frame_number", None)
            start = start if isinstance(start, int) else frame
            end = end if isinstance(end, int) else frame
            if isinstance(start, int) and isinstance(end, int):
                coco_ann["frame_start"] = min(start, end)
                coco_ann["frame_end"] = max(start, end)

    # Text on it: a text annotation's, or a shape's ("left hand").
    if geo.get("text"):
        coco_ann["text"] = geo["text"]

    # Identity + provenance (read defensively so plain stand-ins still work).
    group_id = getattr(ann, "group_id", None)
    if group_id is not None:
        coco_ann["group_id"] = group_id
    instance_id = getattr(ann, "instance_id", None)
    if instance_id is not None:
        coco_ann["instance_id"] = instance_id
    src = getattr(ann, "source", None)
    if src is not None:
        coco_ann["source"] = src.value if hasattr(src, "value") else src
    if creator_name:
        coco_ann["created_by"] = creator_name
    # How a reviewer judged this annotation, and how it relates to a correction.
    # Assembled by the caller because it needs the database and the COCO ids of
    # other annotations; this converter stays pure.
    if adjudication:
        coco_ann["adjudication"] = adjudication
    if ann.track_id:
        coco_ann["track_id"] = str(ann.track_id)
    if ann.confidence is not None:
        coco_ann["score"] = ann.confidence

    return coco_ann
