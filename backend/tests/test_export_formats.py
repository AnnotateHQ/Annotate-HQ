"""Pure-logic unit tests for the COCO converter (no database).

This is the reusable core of dataset + sample export, so its output format is
pinned here.
"""

import uuid
from types import SimpleNamespace

from src.services.export_formats import build_coco_annotation

LID = uuid.uuid4()


def ann(
    ann_type,
    points,
    *,
    label_id=LID,
    track_id=None,
    confidence=None,
    group_id=None,
    instance_id=None,
    source=None,
):
    """A minimal stand-in for an ORM Annotation (duck-typed)."""
    return SimpleNamespace(
        annotation_type=SimpleNamespace(value=ann_type),
        geometry={"points": points},
        label_id=label_id,
        track_id=track_id,
        confidence=confidence,
        group_id=group_id,
        instance_id=instance_id,
        source=source,
    )


def test_coco_bounding_box():
    c = build_coco_annotation(ann("bounding_box", [[0, 0], [10, 20]]), {LID: 5}, 7, 9)
    assert c["id"] == 7
    assert c["image_id"] == 9
    assert c["category_id"] == 5
    assert c["iscrowd"] == 0
    assert c["bbox"] == [0, 0, 10, 20]
    assert c["area"] == 200


def test_coco_bounding_box_degenerate_is_zero():
    c = build_coco_annotation(ann("bounding_box", [[3, 3]]), {LID: 1}, 1, 1)
    assert c["bbox"] == [0, 0, 0, 0]
    assert c["area"] == 0


def test_coco_polygon_has_segmentation_and_bbox():
    c = build_coco_annotation(ann("polygon", [[0, 0], [4, 0], [4, 2]]), {LID: 1}, 1, 1)
    assert c["segmentation"] == [[0, 0, 4, 0, 4, 2]]
    assert c["bbox"] == [0, 0, 4, 2]
    # The triangle's own area, not 8, the area of its bounding box.
    assert c["area"] == 4


def test_coco_polygon_area_is_independent_of_vertex_order():
    square = [[0, 0], [0, 3], [3, 3], [3, 0]]  # clockwise
    assert build_coco_annotation(ann("polygon", square), {LID: 1}, 1, 1)["area"] == 9
    assert build_coco_annotation(ann("polygon", square[::-1]), {LID: 1}, 1, 1)["area"] == 9


def test_coco_mask_outline_is_exported_like_a_polygon():
    c = build_coco_annotation(ann("mask", [[0, 0], [2, 0], [2, 2], [0, 2]]), {LID: 1}, 1, 1)
    assert c["segmentation"] == [[0, 0, 2, 0, 2, 2, 0, 2]]
    assert c["area"] == 4


def test_coco_polyline_encloses_no_area():
    c = build_coco_annotation(ann("polyline", [[0, 0], [4, 0], [4, 2]]), {LID: 1}, 1, 1)
    assert c["bbox"] == [0, 0, 4, 2]
    assert c["area"] == 0


def test_coco_point_keypoints():
    c = build_coco_annotation(ann("point", [[5, 6]]), {LID: 2}, 1, 1)
    assert c["keypoints"] == [5, 6, 2]
    assert c["num_keypoints"] == 1
    assert c["bbox"] == [4, 5, 2, 2]
    assert c["area"] == 4


def test_coco_unknown_label_falls_back_to_zero():
    c = build_coco_annotation(ann("bounding_box", [[0, 0], [1, 1]]), {}, 1, 1)
    assert c["category_id"] == 0


def test_coco_track_id_and_confidence_are_optional():
    plain = build_coco_annotation(ann("point", [[0, 0]]), {LID: 1}, 1, 1)
    assert "track_id" not in plain
    assert "score" not in plain
    tid = uuid.uuid4()
    rich = build_coco_annotation(
        ann("point", [[0, 0]], track_id=tid, confidence=0.5), {LID: 1}, 1, 1
    )
    assert rich["track_id"] == str(tid)
    assert rich["score"] == 0.5


def test_coco_identity_and_provenance_fields():
    # group/instance/source + a SAEnum-like source (has .value) + creator name.
    src = SimpleNamespace(value="propagated")
    c = build_coco_annotation(
        ann("polygon", [[0, 0], [1, 0], [1, 1]], group_id=5, instance_id=2, source=src),
        {LID: 1},
        1,
        1,
        creator_name="Ada Lovelace",
    )
    assert c["group_id"] == 5
    assert c["instance_id"] == 2
    assert c["source"] == "propagated"
    assert c["created_by"] == "Ada Lovelace"


def test_coco_identity_fields_omitted_when_absent():
    c = build_coco_annotation(ann("point", [[0, 0]]), {LID: 1}, 1, 1)
    for k in ("group_id", "instance_id", "source", "created_by"):
        assert k not in c


def test_every_annotation_states_its_kind():
    """COCO infers the kind from which geometry key is present, which makes a
    tag (which has no geometry) look like a malformed shape that an importer
    drops. So every annotation states its kind outright.
    """
    for kind in ("polygon", "bounding_box", "point", "tag"):
        out = build_coco_annotation(ann(kind, [[1, 1], [2, 2], [3, 1]]), {LID: 1}, 1, 1)
        assert out["annotation_type"] == kind


def test_a_tag_survives_carrying_no_geometry():
    # Nothing to draw and nothing to infer from: the type field is the only
    # thing that identifies it.
    out = build_coco_annotation(ann("tag", []), {LID: 1}, 7, 3)
    assert out["annotation_type"] == "tag"
    assert "segmentation" not in out
    assert "keypoints" not in out
    assert (out["id"], out["image_id"], out["category_id"]) == (7, 3, 1)


def test_a_tag_over_a_span_of_frames_is_exported_with_its_span():
    """A tag stored as one row over many frames is exported with its whole
    span, not as one frame."""
    tag = ann("tag", [])
    tag.geometry = {"points": [], "frame_start": 900, "frame_end": 100}
    out = build_coco_annotation(tag, {LID: 1}, 1, 1)
    assert (out["frame_start"], out["frame_end"]) == (100, 900)
    plain = build_coco_annotation(ann("tag", []), {LID: 1}, 2, 1)
    assert "frame_start" not in plain
    assert "frame_end" not in plain


def test_a_tag_with_one_end_of_its_span_left_blank_ends_on_its_own_frame():
    """A missing end of the span is filled with the tag's own frame, as
    agreement counts it, so the export keeps the span rather than leaving it out."""
    tag = ann("tag", [])
    tag.frame_number = 40
    tag.geometry = {"points": [], "frame_start": 10, "frame_end": None}
    out = build_coco_annotation(tag, {LID: 1}, 1, 1)
    assert (out["frame_start"], out["frame_end"]) == (10, 40)
    tag.geometry = {"points": [], "frame_end": 90}
    out = build_coco_annotation(tag, {LID: 1}, 1, 1)
    assert (out["frame_start"], out["frame_end"]) == (40, 90)


# ── Outlines with huge coordinates ──


def test_an_export_survives_an_outline_stored_before_coordinates_were_bounded():
    """JSONB returns 1e200 as an exact integer, which the area computation must
    handle; otherwise the whole dataset export would come back empty, as a
    success."""
    from src.services.export_formats import polygon_area

    big = 10**200
    assert polygon_area([[0, 0], [big, 0], [0, big]]) == 0.0
    assert polygon_area([[0, 0], [10, 0], [0, 10]]) == 50.0
