"""Measurements on CT scans (routes/scan_measures.py), and the volumes and
measurements in a sample's 3D mask download (services/scan_export.py).

Each person's lengths, angles and ellipses on a sample are saved with their
work. Who sees whose follows the annotations: an annotator sees only their
own, the reviewers and the managers not annotating see everyone's. The 3D mask
download gives each label's volume, counted as the editor's Volumes list
counts it, and every measurement with its figures.
"""

import io
import json
import os
import uuid
import zipfile

import numpy as np
import pytest
import pytest_asyncio
import SimpleITK as sitk
from sqlalchemy import update

from src.config import settings
from src.models.dataset import Dataset, MediaKind, VideoStatus
from src.models.sample import Sample, SampleStatus
from src.services import scan_export
from src.services import scan_service as scan_svc

# A scan of 40 slices of 64 x 80 voxels, 0.7 x 0.7 mm, 2.5 mm apart, drawn on
# in 900 x 720 (11.25 per voxel). Stored head first, its bright block (500 HU,
# the rest is air) is on slices 2 to 9 (from 0), rows 5 to 14, columns 60 to 74.
K = 11.25
VOXEL_ML = 0.7 * 0.7 * 2.5 / 1000


def _scan(tmp_path) -> dict:
    arr = np.full((40, 64, 80), -1000, np.int16)
    arr[30:38, 5:15, 60:75] = 500
    image = sitk.GetImageFromArray(arr)
    image.SetSpacing((0.7, 0.7, 2.5))
    image.SetOrigin((-20.0, -30.0, 100.0))
    path = str(tmp_path / "ct.nii.gz")
    sitk.WriteImage(sitk.DICOMOrient(image, "LPS"), path)
    return scan_svc.read_scan(path, "ct.nii.gz")


@pytest_asyncio.fixture
async def scene(ct_project, make_user, add_member, make_label, db_session, tmp_path):
    owner, ds, sid = ct_project["owner"], ct_project["ds"]["id"], ct_project["sample"]["id"]
    a1, a2, rev = await make_user("Ann One"), await make_user("Ann Two"), await make_user("Rev")
    for u in (a1, a2, rev):
        await add_member(owner, ct_project["org"]["slug"], u, "annotator")
    r = await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a1.id, a2.id], "reviewer_ids": [rev.id]},
    )
    assert r.status_code == 200, r.text
    out = os.path.join(settings.hls_dir, ds)
    meta = scan_svc.write_volume(_scan(tmp_path), out)
    slices, rows, columns = meta["shape"]
    await db_session.execute(
        update(Dataset)
        .where(Dataset.id == uuid.UUID(ds))
        .values(
            media_kind=MediaKind.ct,
            scan_meta=meta,
            video_status=VideoStatus.ready,
            hls_path=out,
            frame_count=slices,
            width=columns,
            height=rows,
            fps=1.0,
        )
    )
    await db_session.commit()
    liver = await make_label(owner, ct_project["ws"]["id"], "Liver", "#ff0000")
    tumour = await make_label(owner, ct_project["ws"]["id"], "Tumour", "#00ff00")
    await make_label(owner, ct_project["ws"]["id"], "Spleen", "#0000ff")
    return {
        **ct_project,
        "a1": a1,
        "a2": a2,
        "rev": rev,
        "sid": sid,
        "liver": liver,
        "tumour": tumour,
    }


def _length(points, plane=None, z=5):
    return {"kind": "length", "plane": plane, "z": z, "points": points}


async def _save(actor, sid, measures):
    return await actor.put(f"/api/scan-measures/{sid}", {"measures": measures})


async def _listed(actor, sid):
    r = await actor.get(f"/api/scan-measures?sample_id={sid}")
    assert r.status_code == 200, r.text
    return r.json()


async def test_measurements_are_saved_and_seen_as_annotations_are(scene):
    a1, a2, rev, owner, sid = scene["a1"], scene["a2"], scene["rev"], scene["owner"], scene["sid"]
    r = await _save(
        a1,
        sid,
        [
            _length([[0, 0], [3, 4]]),
            {"kind": "angle", "plane": "coronal", "z": 10, "points": [[1, 0], [0, 0], [0, 1]]},
        ],
    )
    assert r.status_code == 200, r.text
    assert [m["kind"] for m in r.json()] == ["length", "angle"]
    assert {m["created_by_id"] for m in r.json()} == {a1.id}

    # Back in the order they were made, for their author.
    mine = await _listed(a1, sid)
    assert [(m["kind"], m["plane"], m["z"]) for m in mine] == [
        ("length", None, 5),
        ("angle", "coronal", 10),
    ]
    assert mine[1]["points"] == [[1, 0], [0, 0], [0, 1]]
    # Blind: another annotator sees none of them; the reviewer and the owner see them.
    assert await _listed(a2, sid) == []
    assert len(await _listed(rev, sid)) == 2
    assert len(await _listed(owner, sid)) == 2


async def test_a_save_replaces_only_its_authors_measurements(scene):
    a1, a2, rev, sid = scene["a1"], scene["a2"], scene["rev"], scene["sid"]
    assert (await _save(a1, sid, [_length([[0, 0], [1, 1]]), _length([[0, 0], [2, 2]])])).is_success
    assert (await _save(a2, sid, [_length([[5, 5], [6, 6]])])).is_success
    assert (await _save(a1, sid, [_length([[0, 0], [9, 9]])])).is_success
    everyone = await _listed(rev, sid)
    assert sorted((m["created_by_id"], m["points"][1][0]) for m in everyone) == sorted(
        [(a1.id, 9), (a2.id, 6)]
    )
    # An empty list removes them all.
    assert (await _save(a1, sid, [])).is_success
    assert await _listed(a1, sid) == []
    assert len(await _listed(rev, sid)) == 1


@pytest.mark.parametrize(
    ("measure", "status"),
    [
        ({"kind": "angle", "z": 1, "points": [[0, 0], [1, 1]]}, 422),
        ({"kind": "length", "z": 1, "points": [[0, 0], [1, 1], [2, 2]]}, 422),
        ({"kind": "ruler", "z": 1, "points": [[0, 0], [1, 1]]}, 422),
        ({"kind": "length", "z": 1, "points": [[0, 2e6], [1, 1]]}, 422),
        ({"kind": "length", "z": -1, "points": [[0, 0], [1, 1]]}, 422),
        # 40 slices, 64 rows, 80 columns: numbered from 0.
        ({"kind": "length", "z": 40, "points": [[0, 0], [1, 1]]}, 400),
        ({"kind": "length", "plane": "coronal", "z": 64, "points": [[0, 0], [1, 1]]}, 400),
        ({"kind": "length", "plane": "sagittal", "z": 80, "points": [[0, 0], [1, 1]]}, 400),
        ({"kind": "length", "plane": "sagittal", "z": 79, "points": [[0, 0], [1, 1]]}, 200),
    ],
)
async def test_a_measurement_that_does_not_fit_is_refused(scene, measure, status):
    r = await _save(scene["a1"], scene["sid"], [measure])
    assert r.status_code == status, r.text


async def test_measurements_follow_the_review_lock_and_the_assignments(scene, db_session):
    a1, rev, sid = scene["a1"], scene["rev"], scene["sid"]
    await db_session.execute(
        update(Sample).where(Sample.id == uuid.UUID(sid)).values(status=SampleStatus.review)
    )
    await db_session.commit()
    # Under review the annotator's work is read-only; the reviewer still works.
    assert (await _save(a1, sid, [_length([[0, 0], [1, 1]])])).status_code == 409
    assert (await _save(rev, sid, [_length([[0, 0], [1, 1]])])).status_code == 200


async def test_someone_not_on_the_sample_neither_sees_nor_saves(scene, make_user, add_member):
    other = await make_user("Not Assigned")
    await add_member(scene["owner"], scene["org"]["slug"], other, "annotator")
    assert (await scene["a1"].get(f"/api/scan-measures?sample_id={scene['sid']}")).is_success
    assert not (await other.get(f"/api/scan-measures?sample_id={scene['sid']}")).is_success
    assert not (await _save(other, scene["sid"], [])).is_success


async def test_a_sample_on_a_video_takes_no_measurements(project):
    r = await _save(project["owner"], project["sample"]["id"], [_length([[0, 0], [1, 1]])])
    assert r.status_code == 404
    assert r.json()["detail"] == "This sample is not on a CT scan"


# ── The 3D mask download ──


async def _outline(actor, scene, label, x0, y0, x1, y1, frame=4):
    corners = [[x0 * K, y0 * K], [x1 * K, y0 * K], [x1 * K, y1 * K], [x0 * K, y1 * K]]
    r = await actor.post(
        "/api/annotations",
        {
            "sample_id": scene["sid"],
            "label_id": label["id"],
            "frame_number": frame,
            "annotation_type": "polygon",
            "geometry": {"points": corners},
        },
    )
    assert r.status_code == 201, r.text


async def _download(scene) -> tuple[dict, dict]:
    r = await scene["owner"].get(f"/api/exports/sample/{scene['sid']}/nifti?content=all")
    assert r.status_code == 200, r.text
    with zipfile.ZipFile(io.BytesIO(r.content)) as z:
        return json.loads(z.read("labels.json")), json.loads(z.read("measurements.json"))


async def test_the_mask_download_gives_each_labels_volume_as_the_editor_counts_it(scene):
    """A tumour drawn inside the liver: each label counts its own voxels, so
    the liver keeps the voxels the tumour also covers, as in the editor."""
    a1 = scene["a1"]
    # 10 x 10 voxels on slice 5, and 4 x 4 inside them; then 10 x 10 on slice 6.
    await _outline(a1, scene, scene["liver"], 10, 10, 20, 20)
    await _outline(a1, scene, scene["tumour"], 12, 12, 16, 16)
    await _outline(a1, scene, scene["liver"], 10, 10, 20, 20, frame=5)
    labels, _ = await _download(scene)
    volumes = {v["label"]: (v["volume_ml"], v["slices"]) for v in labels["values"]}
    assert volumes == {
        "Liver": (round(200 * VOXEL_ML, 3), 2),
        "Tumour": (round(16 * VOXEL_ML, 3), 1),
        "Spleen": (0.0, 0),
    }
    assert "counts for each" in labels["note"]


async def test_the_mask_download_lists_everyones_measurements_with_their_figures(scene):
    a1, rev = scene["a1"], scene["rev"]
    await _save(
        a1,
        scene["sid"],
        [
            _length([[0, 0], [3, 4]]),
            # Two slices down a coronal plane: 2 x 2.5 mm.
            _length([[0, 0], [0, 2]], plane="coronal", z=10),
            {"kind": "angle", "z": 5, "points": [[1, 0], [0, 0], [0, 1]]},
        ],
    )
    await _save(
        rev,
        scene["sid"],
        [
            # Inside the bright block: every voxel is 500 HU.
            {"kind": "ellipse", "z": 5, "points": [[62, 7], [72, 13]]},
            {"kind": "ellipse", "plane": "coronal", "z": 10, "points": [[61, 3], [73, 8]]},
            # Across the block's edge: air and block.
            {"kind": "ellipse", "z": 5, "points": [[54, 7], [66, 13]]},
        ],
    )
    _, file = await _download(scene)
    rows = file["measurements"]
    by_author = {r["by"] for r in rows}
    assert by_author == {"Ann One", "Rev"}
    length, coronal, angle, inside, inside_coronal, edge = sorted(
        rows, key=lambda r: (r["by"], rows.index(r))
    )
    assert length == {
        "kind": "length",
        "view": "axial",
        "slice": 6,
        "points": [[0, 0], [3, 4]],
        "by": "Ann One",
        "length_mm": 3.5,
    }
    assert (coronal["view"], coronal["row"], coronal["length_mm"]) == ("coronal", 11, 5.0)
    assert angle["angle_deg"] == 90.0
    assert inside["unit"] == "HU"
    assert (inside["mean"], inside["sd"], inside["min"], inside["max"]) == (500, 0, 500, 500)
    assert inside["area_mm2"] == round(np.pi * 5 * 0.7 * 3 * 0.7, 2)
    assert (inside_coronal["mean"], inside_coronal["sd"]) == (500, 0)
    assert inside_coronal["area_mm2"] == round(np.pi * 6 * 0.7 * 2.5 * 2.5, 2)
    assert (edge["min"], edge["max"]) == (-1000, 500)
    assert -1000 < edge["mean"] < 500
    assert file["grid"]["size"] == [80, 64, 40]


def test_an_ellipse_reads_the_voxels_whose_centre_is_inside_on_every_view():
    """Voxels numbered by position, so each view's ellipse is checked against
    the voxels it should read: the box from (1, 1) to (3, 3) holds the centres
    of the four voxels (1..2, 1..2), all inside the ellipse."""
    volume = np.arange(4 * 5 * 6, dtype=np.int16).reshape(4, 5, 6)  # z, y, x
    axial = scan_export.ellipse_values(volume, None, 2, [1, 1], [3, 3])
    assert sorted(axial.tolist()) == sorted(volume[2, 1:3, 1:3].ravel().tolist())
    coronal = scan_export.ellipse_values(volume, "coronal", 4, [1, 1], [3, 3])
    assert sorted(coronal.tolist()) == sorted(volume[1:3, 4, 1:3].ravel().tolist())
    sagittal = scan_export.ellipse_values(volume, "sagittal", 5, [1, 1], [3, 3])
    assert sorted(sagittal.tolist()) == sorted(volume[1:3, 1:3, 5].ravel().tolist())
    # Outside the scan, or a flat box: no values.
    assert scan_export.ellipse_values(volume, "coronal", 5, [1, 1], [3, 3]) is None
    assert scan_export.ellipse_values(volume, None, 0, [1, 1], [1, 3]) is None
