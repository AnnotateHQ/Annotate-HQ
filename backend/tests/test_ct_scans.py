"""CT scans (services/scan_service.py, and the scan path of routes/media.py).

A scan is uploaded as a DICOM zip, a .dcm file or a NIfTI file, read in the
video worker, turned to the orientation radiology viewers display (LPI, head
first), and its axial slices become the dataset's frames. The tests check that
whatever the file's own orientation, the volume comes out the same way round;
the right series of a zip is taken; nothing in a zip escapes the folder it is
unpacked in; the viewer gets back exactly the values read; and a scan that
cannot be read is refused with the reason.
"""

import asyncio
import gzip
import json
import os
import struct
import time
import uuid
import zipfile

import numpy as np
import pytest
import SimpleITK as sitk
from sqlalchemy import select, update

from src.config import settings
from src.db.engine import async_session_factory
from src.models.dataset import Dataset, MediaKind, VideoStatus
from src.routes import media as media_route
from src.services import scan_service as scan_svc
from src.services import video_pipeline
from tests.helpers import upload_file

SPACING = (0.7, 0.7, 2.5)
ORIGIN = (-20.0, -30.0, 100.0)


def _phantom() -> np.ndarray:
    """Air, with a bright block towards the patient's left, front and head
    (z, y, x in LPS: high z, low y, high x)."""
    arr = np.full((40, 64, 80), -1000, np.int16)
    arr[30:38, 5:15, 60:75] = 500
    return arr


def _image(arr: np.ndarray, spacing=SPACING):
    img = sitk.GetImageFromArray(arr)
    img.SetSpacing(spacing)
    img.SetOrigin(ORIGIN)
    return img


def _nifti(path: str, arr: np.ndarray, orientation: str = "RAS", spacing=SPACING) -> str:
    sitk.WriteImage(sitk.DICOMOrient(_image(arr, spacing), orientation), path)
    return path


def _dicom_series(
    folder: str,
    arr: np.ndarray,
    uid: str,
    patient: str = "Test^Patient",
    number: int | None = None,
    description: str = "Abdomen 2.5mm",
) -> None:
    """One file per slice, as a scanner writes them."""
    os.makedirs(folder, exist_ok=True)
    img = _image(arr)
    writer = sitk.ImageFileWriter()
    writer.KeepOriginalImageUIDOn()
    for k in range(img.GetDepth()):
        piece = img[:, :, k]
        position = "\\".join(map(str, img.TransformIndexToPhysicalPoint((0, 0, k))))
        for tag, value in [
            ("0008|0060", "CT"),
            ("0020|0032", position),
            ("0020|000e", uid + ".1"),
            ("0020|000d", uid),
            ("0020|0013", str(k)),
            ("0028|0030", "0.7\\0.7"),
            ("0018|0050", "2.5"),
            ("0010|0010", patient),
            ("0008|103e", description),
            ("0028|1052", "0"),
            ("0028|1053", "1"),
            *([("0020|0011", str(number))] if number is not None else []),
        ]:
            piece.SetMetaData(tag, value)
        writer.SetFileName(os.path.join(folder, f"IM{k:04d}.dcm"))
        writer.Execute(piece)


def _uid() -> str:
    return f"1.2.826.0.1.3680043.2.1125.{int(time.time() * 1000)}{uuid.uuid4().int % 10**6}"


def _zip_folder(path: str, folder: str, prefix: str = "") -> str:
    with zipfile.ZipFile(path, "w") as z:
        for root, _dirs, files in os.walk(folder):
            for name in files:
                full = os.path.join(root, name)
                z.write(full, prefix + os.path.relpath(full, folder))
    return path


def _stored() -> np.ndarray:
    """The phantom as a scan is stored: head first (LPI), slice 0 the highest."""
    return _phantom()[::-1]


def _block_center(voxels: np.ndarray) -> tuple[int, int, int]:
    z, y, x = np.argwhere(voxels > 0).mean(0)
    return round(z), round(y), round(x)


# ── File names and first bytes ──


@pytest.mark.parametrize(
    ("name", "kind"),
    [
        ("chest.zip", "zip"),
        ("IM0001.dcm", "dicom"),
        ("ct.nii", "nifti"),
        ("CT.NII.GZ", "nifti"),
        ("video.mp4", None),
        ("archive.tar.gz", None),
    ],
)
def test_the_kind_of_scan_comes_from_its_name(name, kind):
    assert scan_svc.scan_kind_of(name) == kind


def test_first_bytes_must_match_the_name():
    nifti1 = (348).to_bytes(4, "little") + b"\x00" * 128
    dicom = b"\x00" * 128 + b"DICM" + b"\x00" * 8
    assert scan_svc.scan_head_ok("zip", "a.zip", b"PK\x03\x04" + b"\x00" * 128)
    assert scan_svc.scan_head_ok("nifti", "a.nii", nifti1)
    assert scan_svc.scan_head_ok("nifti", "a.nii.gz", b"\x1f\x8b" + b"\x00" * 130)
    assert scan_svc.scan_head_ok("dicom", "a.dcm", dicom)
    # A video renamed, or a scan under the wrong name, is refused.
    mp4 = b"\x00\x00\x00\x20ftypisom" + b"\x00" * 120
    assert not scan_svc.scan_head_ok("zip", "a.zip", mp4)
    assert not scan_svc.scan_head_ok("dicom", "a.dcm", mp4)
    assert not scan_svc.scan_head_ok("nifti", "a.nii", mp4)
    assert not scan_svc.scan_head_ok("nifti", "a.nii.gz", nifti1)


# ── Reading ──


@pytest.mark.parametrize("orientation", ["RAS", "LPS", "LAS", "RPI"])
def test_a_nifti_comes_out_the_same_way_round_whatever_its_orientation(tmp_path, orientation):
    path = _nifti(str(tmp_path / "ct.nii.gz"), _phantom(), orientation)
    scan = scan_svc.read_scan(path, "ct.nii.gz")
    assert scan.shape == (40, 64, 80)
    assert np.array_equal(scan.voxels, _stored())
    # Head first: the block (LPS slices 30-37) is near the top of the stack.
    assert _block_center(scan.voxels) == (6, 10, 67)
    assert scan.spacing == pytest.approx(SPACING)
    assert scan.hounsfield
    assert scan.source["orientation"] == orientation


def test_a_dicom_zip_gives_its_largest_series_and_notes_it(tmp_path):
    folder = tmp_path / "export"
    _dicom_series(str(folder / "series1"), _phantom(), _uid())
    # A one-image localizer in the same export.
    _dicom_series(str(folder / "scout"), _phantom()[:1], _uid())
    path = _zip_folder(str(tmp_path / "chest.zip"), str(folder), prefix="DICOM/")

    scan = scan_svc.read_scan(path, "chest.zip")

    assert np.array_equal(scan.voxels, _stored())
    assert scan.spacing == pytest.approx(SPACING)
    assert scan.modality == "CT"
    assert scan.hounsfield
    assert scan.description == "Abdomen 2.5mm"
    assert any("of the 2 in the zip" in n and "Abdomen 2.5mm" in n for n in scan.notes)


def _two_series_zip(tmp_path, scout: bool = False) -> tuple[str, str, str]:
    """An export of two series: the phantom's top half (series 2, 20 slices)
    and the whole phantom (series 5, 40 slices). Returns the zip's path and
    each series' identifier, the whole phantom's first, then the half's. With
    ``scout``, the zip also has a one-image series 1."""
    folder = tmp_path / "export"
    whole, half = _uid(), _uid()
    _dicom_series(str(folder / "a"), _phantom(), whole, number=5, description="Chest 2.5mm")
    _dicom_series(str(folder / "b"), _phantom()[20:], half, number=2, description="Chest top")
    if scout:
        _dicom_series(str(folder / "s"), _phantom()[:1], _uid(), number=1, description="Scout")
    path = _zip_folder(str(tmp_path / "two.zip"), str(folder), prefix="DICOM/")
    return path, whole + ".1", half + ".1"


def test_the_series_of_a_zip_are_listed_with_the_details_to_choose_one(tmp_path):
    path, whole, half = _two_series_zip(tmp_path)
    _dicom_series(str(tmp_path / "export" / "scout"), _phantom()[:1], _uid(), number=1)
    path = _zip_folder(str(tmp_path / "three.zip"), str(tmp_path / "export"))

    series = scan_svc.list_series(path, "three.zip")

    assert [(s["number"], s["images"], s["plane"]) for s in series] == [
        (1, 1, "single"),
        (2, 20, "axial"),
        (5, 40, "axial"),
    ]
    assert series[1]["uid"] == half
    assert series[2]["uid"] == whole
    assert series[2]["description"] == "Chest 2.5mm"
    assert series[2]["modality"] == "CT"
    assert (series[2]["thickness"], series[2]["rows"], series[2]["columns"]) == (2.5, 64, 80)
    assert all("files" not in s for s in series)
    assert scan_svc.suggested_series(series) == whole
    nii = _nifti(str(tmp_path / "ct.nii.gz"), _phantom())
    assert scan_svc.list_series(nii, "ct.nii.gz") == []


@pytest.mark.parametrize(
    ("orientation", "plane"),
    [
        (r"1\0\0\0\1\0", "axial"),
        (r"1\0\0\0\0\-1", "coronal"),
        (r"0\1\0\0\0\-1", "sagittal"),
        (r"0.98\0.17\0\-0.17\0.98\0.05", "axial"),
        ("", "unknown"),
    ],
)
def test_a_series_plane_comes_from_its_image_orientation(orientation, plane):
    assert scan_svc.plane_of(orientation) == plane


def test_the_series_chosen_is_the_one_read(tmp_path):
    path, _whole, half = _two_series_zip(tmp_path)

    scan = scan_svc.read_scan(path, "two.zip", half)

    assert scan.shape == (20, 64, 80)
    assert np.array_equal(scan.voxels, _phantom()[20:][::-1])
    assert any("series 2 (Chest top) of the 2" in n for n in scan.notes)
    with pytest.raises(scan_svc.ScanError, match="not in the zip"):
        scan_svc.read_scan(path, "two.zip", "1.2.3.4")


def test_a_single_dicom_file_is_one_slice(tmp_path):
    _dicom_series(str(tmp_path / "s"), _phantom()[30:31], _uid())
    path = str(tmp_path / "s" / "IM0000.dcm")
    scan = scan_svc.read_scan(path, "IM0000.dcm")
    assert scan.shape == (1, 64, 80)
    assert scan.modality == "CT"


def test_a_zip_containing_a_nifti_is_read(tmp_path):
    nii = _nifti(str(tmp_path / "ct.nii.gz"), _phantom())
    path = str(tmp_path / "ct.zip")
    with zipfile.ZipFile(path, "w") as z:
        z.write(nii, "data/ct.nii.gz")
    scan = scan_svc.read_scan(path, "ct.zip")
    assert np.array_equal(scan.voxels, _stored())


def test_nothing_in_a_zip_lands_outside_the_folder_it_is_unpacked_in(tmp_path, monkeypatch):
    unpacked: list[str] = []
    real_tmp = scan_svc.tempfile.TemporaryDirectory

    class Watched(real_tmp):  # type: ignore[misc, valid-type]
        def __init__(self, *a, **k):
            k["dir"] = str(tmp_path / "work")
            os.makedirs(k["dir"], exist_ok=True)
            super().__init__(*a, **k)
            unpacked.append(self.name)

    monkeypatch.setattr(scan_svc.tempfile, "TemporaryDirectory", Watched)
    folder = tmp_path / "export"
    _dicom_series(str(folder), _phantom(), _uid())
    path = str(tmp_path / "evil.zip")
    with zipfile.ZipFile(path, "w") as z:
        for i, name in enumerate(sorted(os.listdir(folder))):
            z.write(folder / name, f"../../escaped{i}.dcm" if i % 2 else f"/abs/IM{i}.dcm")

    scan = scan_svc.read_scan(path, "evil.zip")

    assert scan.shape == (40, 64, 80)
    assert not list(tmp_path.glob("escaped*"))
    assert not (tmp_path.parent / "escaped1.dcm").exists()


def test_folders_count_towards_the_entry_limit(tmp_path, monkeypatch):
    monkeypatch.setattr(scan_svc, "MAX_ZIP_MEMBERS", 50)
    path = str(tmp_path / "folders.zip")
    with zipfile.ZipFile(path, "w") as z:
        for i in range(60):
            z.writestr(f"d{i}/", b"")
        z.writestr("a.dcm", b"x")
    with pytest.raises(scan_svc.ScanError, match="more than 50 files and folders"):
        scan_svc.read_scan(path, "folders.zip")


def test_a_zip_listing_too_many_entries_is_refused_before_its_list_is_read(tmp_path, monkeypatch):
    """Reading the list costs memory for each entry, before anything else."""
    monkeypatch.setattr(scan_svc, "MAX_ZIP_MEMBERS", 50)
    path = str(tmp_path / "many.zip")
    with zipfile.ZipFile(path, "w") as z:
        for i in range(51):
            z.writestr(f"e{i}.dcm", b"")
    opened: list[tuple] = []
    monkeypatch.setattr(scan_svc.zipfile, "ZipFile", lambda *a, **_k: opened.append(a))
    with pytest.raises(scan_svc.ScanError, match="files and folders"):
        scan_svc.read_scan(path, "many.zip")
    assert opened == []


@pytest.mark.parametrize(
    ("offset", "value"),
    [(8, 0x1), (10, 9)],  # in the entry's listing: encrypted; compressed with Deflate64
)
def test_an_entry_that_cannot_be_unpacked_is_refused_in_plain_words(tmp_path, offset, value):
    """Not an unexpected error offering Reprocess, which can only fail again."""
    path = tmp_path / "odd.zip"
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("a.dcm", b"x" * 100)
    data = bytearray(path.read_bytes())
    at = data.index(b"PK\x01\x02") + offset
    data[at : at + 2] = struct.pack("<H", value)
    path.write_bytes(bytes(data))
    with pytest.raises(scan_svc.ScanError, match="could not be unpacked") as caught:
        scan_svc.read_scan(str(path), "odd.zip")
    assert not caught.value.retryable


def test_a_zip_that_expands_too_far_is_refused(tmp_path, monkeypatch):
    monkeypatch.setattr(scan_svc, "MAX_ZIP_EXPANDED_BYTES", 10_000)
    path = str(tmp_path / "big.zip")
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("a.dcm", b"\x00" * 50_000)
    with pytest.raises(scan_svc.ScanError, match="12 GB"):
        scan_svc.read_scan(path, "big.zip")


@pytest.mark.parametrize(
    ("content", "name", "said"),
    [
        (b"PK\x03\x04 broken", "broken.zip", "could not be opened"),
        (b"\x1f\x8b not really", "broken.nii.gz", "NIfTI file could not be read"),
    ],
)
def test_a_file_that_cannot_be_read_gives_the_reason(tmp_path, content, name, said):
    path = tmp_path / name
    path.write_bytes(content)
    with pytest.raises(scan_svc.ScanError, match=said):
        scan_svc.read_scan(str(path), name)


@pytest.mark.parametrize("name", ["junk.nii.gz", "junk.dcm"])
def test_an_unreadable_scan_is_reported_in_plain_words(tmp_path, name):
    """The message is in plain words, not the image reader's own error (such as
    "ITK ERROR: NiftiImageIO(0x791a...): uploads/..._junk.nii.gz is not
    recognized as a NIFTI file"), and does not reveal the upload path."""
    path = tmp_path / name
    body = os.urandom(4000)
    path.write_bytes(gzip.compress(body) if name.endswith(".gz") else bytes(128) + b"DICM" + body)
    with pytest.raises(scan_svc.ScanError) as caught:
        scan_svc.read_scan(str(path), name)
    said = str(caught.value)
    assert "could not be read" in said
    assert "ITK" not in said
    assert "0x" not in said
    assert str(tmp_path) not in said


def test_a_series_whose_images_differ_in_size_says_so(tmp_path):
    """Images of two sizes under one series identifier make no volume. The
    reason is given; the files are not damaged."""
    uid = _uid()
    _dicom_series(str(tmp_path / "s"), _phantom()[:5], uid)
    small = _phantom()[5:10, :32, :40]
    _dicom_series(str(tmp_path / "small"), small, uid)
    for k, name in enumerate(sorted(os.listdir(tmp_path / "small"))):
        os.replace(tmp_path / "small" / name, tmp_path / "s" / f"IM9{k:03d}.dcm")
    path = _zip_folder(str(tmp_path / "mixed.zip"), str(tmp_path / "s"))
    with pytest.raises(scan_svc.ScanError) as caught:
        scan_svc.read_scan(path, "mixed.zip")
    assert str(caught.value) == (
        "The images of this series are not all the same size (80 x 64 and 40 x 32 "
        "pixels), so they do not make one volume."
    )


def test_a_zip_with_no_images_is_reported_as_such(tmp_path):
    path = str(tmp_path / "notes.zip")
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("readme.txt", "no images here")
    with pytest.raises(scan_svc.ScanError, match="No DICOM images"):
        scan_svc.read_scan(path, "notes.zip")


def test_pixels_that_are_not_square_are_resampled(tmp_path):
    path = _nifti(str(tmp_path / "ct.nii"), _phantom(), "LPS", spacing=(0.5, 1.0, 2.5))
    scan = scan_svc.read_scan(path, "ct.nii")
    assert scan.spacing[0] == pytest.approx(scan.spacing[1])
    assert scan.shape == (40, 128, 80)
    assert any("square" in n for n in scan.notes)


def test_a_scan_that_is_not_a_ct_is_shown_through_its_own_range(tmp_path):
    arr = (np.arange(40 * 64 * 80, dtype=np.int32).reshape(40, 64, 80) % 900).astype(np.int16)
    scan = scan_svc.read_scan(_nifti(str(tmp_path / "mr.nii"), arr, "LPS"), "mr.nii")
    assert not scan.hounsfield
    window = scan_svc.default_window(scan)
    assert 0 < window["center"] < 900
    assert window["width"] > 100


# ── What is written for the viewer and the workers ──


def test_the_viewer_gets_back_exactly_the_values_read(tmp_path):
    scan = scan_svc.read_scan(_nifti(str(tmp_path / "ct.nii.gz"), _phantom()), "ct.nii.gz")
    out = tmp_path / "streams"
    meta = scan_svc.write_volume(scan, str(out))

    with gzip.open(out / scan_svc.VOLUME_GZ, "rb") as f:
        sent = np.frombuffer(f.read(), dtype="<i2").reshape(meta["shape"])
    assert np.array_equal(sent, _stored())
    assert np.array_equal(np.load(out / scan_svc.VOLUME_NPY, mmap_mode="r"), _stored())
    assert meta["shape"] == [40, 64, 80]
    assert meta["orientation"] == "LPI"
    assert meta["direction"] == [1, 0, 0, 0, 1, 0, 0, 0, -1]
    assert meta["spacing"] == pytest.approx(list(SPACING))
    assert meta["window"] == {"center": 40.0, "width": 400.0}
    assert [p["name"] for p in meta["presets"]] == [
        "Soft tissue",
        "Liver",
        "Mediastinum",
        "Lung",
        "Bone",
        "Brain",
    ]
    assert meta["range"] == [-1000, 500]
    assert json.loads((out / scan_svc.META_JSON).read_text()) == meta
    assert (out / "thumbnail.jpg").read_bytes()[:2] == b"\xff\xd8"


def test_a_window_maps_values_as_a_viewer_shows_them():
    pixels = np.array([-1000, -160, 40, 240, 3000], dtype=np.int16)
    assert scan_svc.window_to_8bit(pixels, 40, 400).tolist() == [0, 0, 127, 255, 255]


@pytest.mark.parametrize(
    ("center", "width", "total"),
    [
        (40, 400, 754730),
        (-600, 1500, 917385),
        (400, 1800, 662235),
        (40, 80, 754890),
        (37, 333, 755526),
    ],
)
def test_slices_are_drawn_exactly_as_the_viewer_draws_them(center, width, total):
    """The viewer's tests (frontend lib/scanVolume.test.ts) check the same sums,
    so SAM2 and YOLO see the same greys whether the browser or the server drew
    the slice."""
    values = np.arange(-2000, 3001)
    assert int(scan_svc.window_to_8bit(values, center, width).astype(np.int64).sum()) == total


# ── Upload and processing through the routes ──


@pytest.fixture
def project(ct_project):
    """These tests work in a CT scans workspace, which takes scans."""
    return ct_project


@pytest.fixture
def worker(tmp_path, monkeypatch):
    """Uploads and streams go to a folder of the test's own. Processing is
    recorded instead of queued, and the test runs it against the test database."""
    monkeypatch.setattr(settings, "upload_dir", str(tmp_path / "uploads"))
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path / "hls"))
    sent: dict = {}

    async def _dispatch(*a, **k) -> None:
        sent["path"], sent["run_id"] = a[2], k["run_id"]
        sent.setdefault("all", []).append((a[1], a[2], k["run_id"]))

    monkeypatch.setattr(media_route, "_dispatch_processing", _dispatch)
    return sent


async def _row(db_session, dataset_id: str) -> Dataset:
    row = (
        await db_session.execute(select(Dataset).where(Dataset.id == uuid.UUID(dataset_id)))
    ).scalar_one()
    await db_session.refresh(row)
    return row


async def test_a_nifti_upload_becomes_a_scan_whose_slices_are_frames(
    project, db_session, worker, tmp_path
):
    ds = project["ds"]["id"]
    content = open(_nifti(str(tmp_path / "ct.nii.gz"), _phantom(), "RAS"), "rb").read()

    r = await upload_file(project["owner"], ds, content, "Chest CT.nii.gz")
    assert r.status_code == 200, r.text
    row = await _row(db_session, ds)
    assert row.media_kind == MediaKind.ct
    assert row.video_status == VideoStatus.uploading
    assert worker["path"].endswith(".nii.gz")

    await video_pipeline.process_video(ds, worker["path"], run_id=worker["run_id"])

    row = await _row(db_session, ds)
    assert row.video_status == VideoStatus.ready, row.video_error
    assert (row.frame_count, row.width, row.height, row.fps) == (40, 80, 64, 1.0)
    assert row.scan_meta["shape"] == [40, 64, 80]
    assert row.scan_meta["hounsfield"]

    owner = project["owner"]
    volume = await owner._client.get(f"/api/media/{ds}/scan/volume", headers=owner._h)
    assert volume.status_code == 200
    assert volume.headers["content-type"] == "application/gzip"
    values = np.frombuffer(gzip.decompress(volume.content), dtype="<i2").reshape(40, 64, 80)
    assert np.array_equal(values, _stored())
    thumb = await owner._client.get(f"/api/media/{ds}/thumbnail", headers=owner._h)
    assert thumb.status_code == 200
    assert thumb.content[:2] == b"\xff\xd8"

    listed = await owner._client.get(f"/api/datasets/{ds}", headers=owner._h)
    assert listed.json()["media_kind"] == "ct"
    assert listed.json()["scan_meta"]["window"] == {"center": 40.0, "width": 400.0}


async def test_a_dicom_zip_upload_is_read(project, db_session, worker, tmp_path):
    ds = project["ds"]["id"]
    _dicom_series(str(tmp_path / "export"), _phantom(), _uid())
    content = open(_zip_folder(str(tmp_path / "ct.zip"), str(tmp_path / "export")), "rb").read()

    assert (await upload_file(project["owner"], ds, content, "ct.zip")).status_code == 200
    await video_pipeline.process_video(ds, worker["path"], run_id=worker["run_id"])

    row = await _row(db_session, ds)
    assert row.video_status == VideoStatus.ready, row.video_error
    assert row.frame_count == 40
    assert row.scan_meta["modality"] == "CT"
    assert row.scan_meta["spacing"] == pytest.approx(list(SPACING))


async def _waiting_for_a_series(project, db_session, worker, tmp_path, scout=False):
    """Upload a zip of two series to the project's dataset and process it once,
    which leaves the dataset waiting for a series to be chosen. Returns the two
    series' identifiers."""
    ds = project["ds"]["id"]
    path, whole, half = _two_series_zip(tmp_path, scout)
    content = open(path, "rb").read()
    assert (await upload_file(project["owner"], ds, content, "two.zip")).status_code == 200
    await video_pipeline.process_video(ds, worker["path"], run_id=worker["run_id"])
    return whole, half


async def _choose(actor, dataset_id: str, body: dict):
    return await actor._client.post(
        f"/api/media/{dataset_id}/scan/series", json=body, headers=actor._h
    )


async def test_a_zip_of_several_series_waits_for_one_to_be_chosen(
    project, db_session, worker, tmp_path
):
    ds, owner = project["ds"]["id"], project["owner"]
    whole, half = await _waiting_for_a_series(project, db_session, worker, tmp_path)

    row = await _row(db_session, ds)
    assert row.video_status == VideoStatus.pending
    assert row.processing_run is None
    assert [s["uid"] for s in row.scan_meta["choose_series"]] == [half, whole]
    assert row.scan_meta["suggested"] == whole
    assert row.hls_path is None
    assert row.frame_count is None
    listed = (await owner._client.get(f"/api/datasets/{ds}", headers=owner._h)).json()
    assert listed["scan_meta"]["choose_series"][0]["description"] == "Chest top"

    r = await _choose(owner, ds, {"series_uid": half})
    assert r.status_code == 200, r.text
    assert r.json() == {"datasets": [ds]}
    row = await _row(db_session, ds)
    assert row.video_status == VideoStatus.uploading
    assert row.scan_meta == {"series_uid": half}
    assert (await _choose(owner, ds, {"series_uid": whole})).status_code == 409

    await video_pipeline.process_video(ds, worker["path"], run_id=worker["run_id"])

    row = await _row(db_session, ds)
    assert row.video_status == VideoStatus.ready, row.video_error
    assert row.frame_count == 20
    assert row.scan_meta["series_uid"] == half
    assert "series 2 (Chest top)" in row.video_warning


async def test_each_series_can_become_a_dataset_of_its_own(project, db_session, worker, tmp_path):
    ds, owner = project["ds"]["id"], project["owner"]
    _whole, half = await _waiting_for_a_series(project, db_session, worker, tmp_path, scout=True)
    assert len((await _row(db_session, ds)).scan_meta["choose_series"]) == 3
    worker["all"].clear()

    r = await _choose(owner, ds, {"each": True})

    # The scout (one image) is left out.
    assert r.status_code == 200, r.text
    made = r.json()["datasets"]
    assert len(made) == 2
    assert made[0] == ds
    other = await _row(db_session, made[1])
    assert other.name == "DS · Chest top (series 2, axial, 2.5 mm)"
    assert other.workspace_id == uuid.UUID(project["ws"]["id"])
    assert other.media_kind == MediaKind.ct
    assert other.video_filename == "two.zip"
    assert other.scan_meta == {"series_uid": half}
    assert [d for d, _p, _r in worker["all"]] == made
    first, second = worker["all"][0][1], worker["all"][1][1]
    assert os.path.basename(second).startswith(made[1] + "_")
    assert open(first, "rb").read() == open(second, "rb").read()

    for target, path, run_id in worker["all"]:
        await video_pipeline.process_video(target, path, run_id=run_id)

    assert (await _row(db_session, ds)).frame_count == 40
    other = await _row(db_session, made[1])
    assert other.video_status == VideoStatus.ready, other.video_error
    assert other.frame_count == 20


async def test_one_zip_makes_a_limited_number_of_datasets(
    project, db_session, worker, tmp_path, monkeypatch
):
    ds, owner = project["ds"]["id"], project["owner"]
    await _waiting_for_a_series(project, db_session, worker, tmp_path)
    monkeypatch.setattr(media_route, "MAX_DATASETS_FROM_ONE_ZIP", 1)

    r = await _choose(owner, ds, {"each": True})
    assert r.status_code == 400, r.text
    assert "more than the 1 datasets one zip can make" in r.json()["detail"]
    row = await _row(db_session, ds)
    assert row.video_status == VideoStatus.pending
    listed = await owner._client.get(
        f"/api/datasets?workspace_id={project['ws']['id']}", headers=owner._h
    )
    assert len(listed.json()) == 1


async def test_a_series_choice_is_refused_when_it_does_not_fit(
    project, db_session, worker, tmp_path
):
    ds, owner = project["ds"]["id"], project["owner"]
    assert (await _choose(owner, ds, {"each": True})).status_code == 409
    await _waiting_for_a_series(project, db_session, worker, tmp_path)

    r = await _choose(owner, ds, {"series_uid": "1.2.3.4"})
    assert r.status_code == 400
    assert "series listed" in r.json()["detail"]
    for name in os.listdir(settings.upload_dir):
        os.remove(os.path.join(settings.upload_dir, name))
    r = await _choose(owner, ds, {"each": True})
    assert r.status_code == 404
    assert "Upload it again" in r.json()["detail"]
    row = await _row(db_session, ds)
    assert row.video_status == VideoStatus.pending
    assert "choose_series" in row.scan_meta


@pytest.mark.parametrize(
    ("content", "name"),
    [
        (b"\x00\x00\x00\x20ftypisom" + b"\x00" * 200, "renamed.zip"),
        (b"\x00" * 300, "scan.dcm"),
        (b"PK\x03\x04" + b"\x00" * 200, "scan.nii"),
    ],
)
async def test_a_scan_whose_bytes_do_not_match_its_name_is_refused_as_it_arrives(
    project, db_session, worker, content, name
):
    ds = project["ds"]["id"]
    r = await upload_file(project["owner"], ds, content, name)
    assert r.status_code == 400
    assert "does not look like" in r.json()["detail"]
    assert (await _row(db_session, ds)).video_status == VideoStatus.pending
    assert not os.listdir(settings.upload_dir)


async def test_a_scan_that_cannot_be_read_gives_the_reason_on_the_dataset(
    project, db_session, worker
):
    ds = project["ds"]["id"]
    content = b"PK\x03\x04" + b"\x00" * 300  # a zip's first bytes, nothing after
    assert (await upload_file(project["owner"], ds, content, "broken.zip")).status_code == 200

    await video_pipeline.process_video(ds, worker["path"], run_id=worker["run_id"])

    row = await _row(db_session, ds)
    assert row.video_status == VideoStatus.error
    assert "could not be opened" in row.video_error
    assert row.hls_path is None
    # Reading it again cannot help, so the dataset marks the error as not
    # retryable and the page offers no Reprocess.
    listed = await project["owner"].get(f"/api/datasets/{ds}")
    assert listed.json()["video_error_retryable"] is False


def _rename_refused(monkeypatch, times: int | None) -> list:
    """os.rename refuses the scan's side folder with "permission denied"
    ``times`` times (None: always), as Windows does while a file in it is
    still open."""
    real_rename = os.rename
    refused: list = []

    def rename(src, dst):
        if ".scan-" in str(src) and (times is None or len(refused) < times):
            refused.append(src)
            raise PermissionError(13, "Permission denied", str(src))
        real_rename(src, dst)

    monkeypatch.setattr(video_pipeline.os, "rename", rename)
    monkeypatch.setattr(video_pipeline, "_RENAME_RETRY_SECONDS", 1.0)
    return refused


async def test_a_scan_folder_refused_for_a_moment_is_saved_all_the_same(
    project, db_session, worker, tmp_path, monkeypatch
):
    ds = project["ds"]["id"]
    content = open(_nifti(str(tmp_path / "ct.nii.gz"), _phantom()), "rb").read()
    await upload_file(project["owner"], ds, content, "ct.nii.gz")
    refused = _rename_refused(monkeypatch, 2)

    await video_pipeline.process_video(ds, worker["path"], run_id=worker["run_id"])

    row = await _row(db_session, ds)
    assert len(refused) == 2
    assert row.video_status == VideoStatus.ready, row.video_error


async def test_a_scan_run_replaced_while_writing_leaves_the_files_alone(
    project, db_session, worker, tmp_path, monkeypatch
):
    """A newer upload or reset took the dataset while this run wrote the
    volume: the run puts nothing in place and leaves the row to the newer one."""
    ds = project["ds"]["id"]
    content = open(_nifti(str(tmp_path / "ct.nii.gz"), _phantom()), "rb").read()
    await upload_file(project["owner"], ds, content, "ct.nii.gz")
    newer = uuid.uuid4()
    real_write = scan_svc.write_volume

    def write_then_replaced(scan, folder):
        meta = real_write(scan, folder)
        asyncio.run(_take_over(ds, newer))
        return meta

    monkeypatch.setattr(scan_svc, "write_volume", write_then_replaced)
    await video_pipeline.process_video(ds, worker["path"], run_id=worker["run_id"])

    row = await _row(db_session, ds)
    assert row.processing_run == newer
    assert row.video_status == VideoStatus.uploading
    hls = tmp_path / "hls"
    assert not hls.exists() or list(hls.iterdir()) == []


async def _take_over(ds: str, run: uuid.UUID) -> None:
    from sqlalchemy.ext.asyncio import create_async_engine

    eng = create_async_engine(settings.database_url)
    try:
        async with eng.begin() as conn:
            await conn.execute(
                update(Dataset)
                .where(Dataset.id == uuid.UUID(ds))
                .values(processing_run=run, video_status=VideoStatus.uploading)
            )
    finally:
        await eng.dispose()


async def test_reset_during_a_scans_reprocess_keeps_the_scan(project, db_session, worker, tmp_path):
    """A ready scan read again and stuck: Reset finds its files on disk and
    makes it ready again, as for a video's streams, and a reprocess that
    cannot be queued keeps it too."""
    ds = project["ds"]["id"]
    content = open(_nifti(str(tmp_path / "ct.nii.gz"), _phantom()), "rb").read()
    await upload_file(project["owner"], ds, content, "ct.nii.gz")
    await video_pipeline.process_video(ds, worker["path"], run_id=worker["run_id"])

    async def stuck() -> str:
        run = uuid.uuid4()
        async with async_session_factory() as s:
            await s.execute(
                update(Dataset)
                .where(Dataset.id == uuid.UUID(ds))
                .values(processing_run=run, video_status=VideoStatus.processing)
            )
            await s.commit()
        return str(run)

    await stuck()
    r = await project["owner"].post(f"/api/media/{ds}/reset-status")
    assert r.status_code == 200, r.text
    assert r.json()["detail"] == "Scan restored: its files on disk are intact"
    row = await _row(db_session, ds)
    assert row.video_status == VideoStatus.ready
    assert row.hls_path

    run = await stuck()
    async with async_session_factory() as s:
        assert await media_route._queue_unreachable(s, ds, run, reprocess=True)
    assert (await _row(db_session, ds)).video_status == VideoStatus.ready


async def test_a_scan_folder_that_stays_refused_is_reported_plainly(
    project, db_session, worker, tmp_path, monkeypatch
):
    ds = project["ds"]["id"]
    content = open(_nifti(str(tmp_path / "ct.nii.gz"), _phantom()), "rb").read()
    await upload_file(project["owner"], ds, content, "ct.nii.gz")
    _rename_refused(monkeypatch, None)

    await video_pipeline.process_video(ds, worker["path"], run_id=worker["run_id"])

    row = await _row(db_session, ds)
    assert row.video_status == VideoStatus.error
    assert row.video_error == "Saving the scan's files failed. Press Reprocess to try again."
    assert row.video_error_retryable
    listed = await project["owner"].get(f"/api/datasets/{ds}")
    assert listed.json()["video_error_retryable"] is True


async def test_reading_a_ready_scan_again_and_failing_keeps_it(
    project, db_session, worker, tmp_path, monkeypatch
):
    ds = project["ds"]["id"]
    content = open(_nifti(str(tmp_path / "ct.nii.gz"), _phantom()), "rb").read()
    await upload_file(project["owner"], ds, content, "ct.nii.gz")
    await video_pipeline.process_video(ds, worker["path"], run_id=worker["run_id"])

    def broken(*_a, **_k):
        raise scan_svc.ScanError("the disk went away")

    monkeypatch.setattr(scan_svc, "read_scan", broken)
    run = uuid.uuid4()
    async with async_session_factory() as s:
        await s.execute(
            update(Dataset)
            .where(Dataset.id == uuid.UUID(ds))
            .values(processing_run=run, video_status=VideoStatus.uploading)
        )
        await s.commit()
    await video_pipeline.process_video(ds, worker["path"], run_id=str(run), reprocess=True)

    row = await _row(db_session, ds)
    assert row.video_status == VideoStatus.ready
    assert row.hls_path
    assert "stays as it was" in row.video_warning
    owner = project["owner"]
    volume = await owner._client.get(f"/api/media/{ds}/scan/volume", headers=owner._h)
    assert volume.status_code == 200


async def test_a_video_dataset_has_no_scan_volume(project):
    owner, ds = project["owner"], project["ds"]["id"]
    r = await owner._client.get(f"/api/media/{ds}/scan/volume", headers=owner._h)
    assert r.status_code == 404


# ── Track and Detect read a scan's slices as a video's frames ──


async def test_the_workers_read_a_scan_slice_by_slice(tmp_path):
    from PIL import Image

    from src.services import stream_frames

    scan = scan_svc.read_scan(_nifti(str(tmp_path / "ct.nii.gz"), _phantom()), "ct.nii.gz")
    scan_svc.write_volume(scan, str(tmp_path / "hls" / "ds1"))

    info = stream_frames.open_stream(str(tmp_path / "hls"), "ds1", 1.0, (720, 576))

    assert info.scan_window == (40.0, 400.0)
    assert info.frame_count == 40
    assert info.capture_size == (720, 576)
    pictures = await stream_frames.read_frames(info, 3, 3, 2)
    assert len(pictures) == 3
    first = Image.open(__import__("io").BytesIO(pictures[0]))
    assert first.size == (720, 576)
    # Slice 3 (head first) contains the bright block (front, patient's left):
    # bright there, dark in the air elsewhere.
    grey = np.asarray(first.convert("L"))
    assert grey[90, 600] > 200
    assert grey[400, 100] < 20


def test_a_scan_with_its_voxels_gone_cannot_be_read(tmp_path):
    from src.services import stream_frames

    scan = scan_svc.read_scan(_nifti(str(tmp_path / "ct.nii.gz"), _phantom()), "ct.nii.gz")
    folder = tmp_path / "hls" / "ds1"
    scan_svc.write_volume(scan, str(folder))
    os.remove(folder / scan_svc.VOLUME_NPY)
    with pytest.raises(stream_frames.StreamUnreadable, match="scan cannot be read"):
        stream_frames.open_stream(str(tmp_path / "hls"), "ds1", 1.0, (720, 576))


# ── The 3D mask export ──


def test_shapes_become_a_mask_on_the_uploaded_scans_own_grid(tmp_path):
    from src.services import scan_export

    # Written in RAS: the mask must come back in RAS, voxel for voxel.
    source = _nifti(str(tmp_path / "ct.nii.gz"), _phantom(), "RAS")
    scan = scan_svc.read_scan(source, "ct.nii.gz")
    meta = scan_svc.write_volume(scan, str(tmp_path / "out"))
    # The annotation space of an 80 x 64 scan: 900 x 720 (11.25 per voxel).
    k = 11.25
    block = [60 * k, 5 * k, 15 * k, 10 * k]  # x, y, w, h of the bright block
    x0, y0, w, h = block
    coco = {
        "images": [
            {"id": 1, "frame_number": 4, "width": 900, "height": 720},
            {"id": 2, "frame_number": 5, "width": 900, "height": 720},
            {"id": 3, "frame_number": 6, "width": 900, "height": 720},
        ],
        "annotations": [
            {"id": 1, "image_id": 1, "category_id": 2, "bbox": block, "area": w * h},
            {
                "id": 2,
                "image_id": 2,
                "category_id": 2,
                "segmentation": [[x0, y0, x0 + w, y0, x0 + w, y0 + h, x0, y0 + h]],
                "bbox": block,
                "area": w * h,
            },
            # A text on a frame has no area: left out.
            {"id": 3, "image_id": 3, "category_id": 5, "bbox": [0, 0, 0, 0], "area": 0},
        ],
        "categories": [{"id": 2, "name": "Kidney"}, {"id": 5, "name": "Note"}],
    }

    data = scan_export.mask_zip(coco, meta, "case1")

    with zipfile.ZipFile(__import__("io").BytesIO(data)) as z:
        assert sorted(z.namelist()) == [
            "case1_labels.nii.gz",
            "labels.json",
            "measurements.json",
        ]
        labels = json.loads(z.read("labels.json"))
        assert json.loads(z.read("measurements.json"))["measurements"] == []
        (tmp_path / "mask.nii.gz").write_bytes(z.read("case1_labels.nii.gz"))
    # The volume counts outlines only, as the editor's Volumes list does: the
    # box alone on slice 4 is in the mask but not in the volume.
    sx, sy, sz = meta["spacing"]
    assert {
        "value": 2,
        "label": "Kidney",
        "volume_ml": round(15 * 10 * sx * sy * sz / 1000, 3),
        "slices": 1,
    } in labels["values"]
    mask = sitk.ReadImage(str(tmp_path / "mask.nii.gz"))
    original = sitk.ReadImage(source)
    assert mask.GetSize() == original.GetSize()
    assert np.allclose(mask.GetDirection(), original.GetDirection())
    assert np.allclose(mask.GetOrigin(), original.GetOrigin())
    voxels = sitk.GetArrayFromImage(sitk.DICOMOrient(mask, "LPS"))
    expected = np.zeros_like(voxels)
    expected[34:36, 5:15, 60:75] = 2
    assert np.array_equal(voxels, expected)


async def _ct_sample_with_a_square(project, db_session, tmp_path, orientation):
    """A scan written in ``orientation``, ready on the project's dataset, and
    one square drawn on its 5th slice over stored voxels x 60-75, y 5-15."""
    owner, ds = project["owner"], project["ds"]["id"]
    source = _nifti(str(tmp_path / "ct.nii.gz"), _phantom(), orientation)
    scan = scan_svc.read_scan(source, "ct.nii.gz")
    meta = scan_svc.write_volume(scan, str(tmp_path / "out"))
    slices, rows, columns = meta["shape"]
    await db_session.execute(
        update(Dataset)
        .where(Dataset.id == uuid.UUID(ds))
        .values(
            media_kind=MediaKind.ct,
            scan_meta=meta,
            video_status=VideoStatus.ready,
            hls_path=str(tmp_path / "out"),
            frame_count=slices,
            width=columns,
            height=rows,
            fps=1.0,
        )
    )
    await db_session.commit()
    label = await owner.post(
        "/api/labels", {"workspace_id": project["ws"]["id"], "name": "Kidney", "color": "#ff0000"}
    )
    assert label.status_code == 201, label.text
    k = 11.25  # an 80 x 64 scan is drawn on in 900 x 720
    corners = [[60 * k, 5 * k], [75 * k, 5 * k], [75 * k, 15 * k], [60 * k, 15 * k]]
    r = await owner.post(
        "/api/annotations",
        {
            "sample_id": project["sample"]["id"],
            "label_id": label.json()["id"],
            "frame_number": 4,
            "annotation_type": "polygon",
            "geometry": {"points": corners},
        },
    )
    assert r.status_code == 201, r.text
    return corners


@pytest.mark.parametrize("orientation", ["RAS", "LPS", "RPI", "LAS"])
async def test_a_ct_coco_is_on_the_scan_files_grid_as_its_mask_is(
    project, db_session, tmp_path, orientation
):
    """The COCO's slices and x, y are on the uploaded file's grid, as the
    mask's are, so they match the file people open beside it. In the editor's
    coordinates (head first) they would be mirrored against that file (for
    example_ct, stored RAS, frame 29 at x 20-49 where the mask has slice 82 at
    x 72-101). editor_slice, and the way back to the editor's coordinates, are
    given too."""
    import io

    from src.services import scan_export

    owner, sid = project["owner"], project["sample"]["id"]
    corners = await _ct_sample_with_a_square(project, db_session, tmp_path, orientation)
    coco = (await owner.get(f"/api/exports/sample/{sid}/coco")).json()
    r = await owner.get(f"/api/exports/sample/{sid}/nifti")
    assert r.status_code == 200, r.text
    with zipfile.ZipFile(io.BytesIO(r.content)) as z:
        name = next(n for n in z.namelist() if n.endswith(".nii.gz"))
        (tmp_path / "mask.nii.gz").write_bytes(z.read(name))
    mask = sitk.GetArrayFromImage(sitk.ReadImage(str(tmp_path / "mask.nii.gz")))  # k, j, i

    info = coco["info"]
    (image,) = coco["images"]
    (ann,) = coco["annotations"]
    assert set(np.argwhere(mask > 0)[:, 0].tolist()) == {image["frame_number"]}
    assert (image["width"], image["height"]) == (mask.shape[2], mask.shape[1])
    ring = ann["segmentation"][0]
    points = [(ring[i], ring[i + 1]) for i in range(0, len(ring), 2)]
    drawn = np.zeros(mask.shape[1:], np.uint16)
    scan_export.fill_polygon(drawn, points, 1)
    assert drawn.sum() == 150
    assert np.array_equal(drawn > 0, mask[image["frame_number"]] > 0)
    assert image["editor_slice"] == 5
    assert info["schema"] == "annotatehq-coco-2"
    assert info["scan"]["coordinates"] == "file"

    # Back to the editor, for an import.
    m = info["scan"]["editor"]["xy_from_file"]
    back = sorted(
        [
            round(m[0][0] * x + m[0][1] * y + m[0][2], 3),
            round(m[1][0] * x + m[1][1] * y + m[1][2], 3),
        ]
        for x, y in points
    )
    assert back == sorted([round(x, 3), round(y, 3)] for x, y in corners)
    frame = info["scan"]["editor"]["frame_from_file"]
    assert frame["times"] * image["frame_number"] + frame["plus"] == 4


async def test_a_ct_coco_of_a_scan_taken_in_sagittal_slices_stays_on_the_axial_slices(
    project, db_session, tmp_path
):
    """A file of sagittal slices: an axial outline crosses many of them, so the
    shapes stay on the slices as the editor shows them, and the file states it."""
    owner, sid = project["owner"], project["sample"]["id"]
    corners = await _ct_sample_with_a_square(project, db_session, tmp_path, "PIL")
    coco = (await owner.get(f"/api/exports/sample/{sid}/coco")).json()

    assert coco["info"]["schema"] == "annotatehq-coco-1"
    assert coco["info"]["scan"]["coordinates"] == "editor"
    assert "not axial" in coco["info"]["scan"]["frame_numbers"]
    assert coco["images"][0]["frame_number"] == 4
    assert coco["annotations"][0]["segmentation"][0] == [v for p in corners for v in p]


async def test_a_mask_is_not_made_for_a_scan_described_over_the_limits(
    project, db_session, tmp_path, monkeypatch
):
    owner, sid = project["owner"], project["sample"]["id"]
    await _ct_sample_with_a_square(project, db_session, tmp_path, "LPS")
    monkeypatch.setattr(scan_svc, "MAX_SLICES", 30)
    r = await owner.get(f"/api/exports/sample/{sid}/nifti")
    assert r.status_code == 422, r.text
    assert r.json()["detail"] == "This scan is too large for a 3D mask to be made."


def test_a_masks_grids_are_checked_before_anything_is_built():
    from src.services import scan_export

    meta = {"shape": [10**6, 512, 512], "source": {"size": [512, 512, 100]}}
    with pytest.raises(scan_export.MaskTooLarge):
        scan_export.check_grids(meta)
    with pytest.raises(scan_export.MaskTooLarge):
        scan_export.check_grids({"shape": [100, 512, 512], "source": {"size": [10**5, 512, 100]}})
    scan_export.check_grids({"shape": [100, 512, 512], "source": {"size": [512, 512, 100]}})


async def test_masks_are_made_one_at_a_time(project, db_session, tmp_path, monkeypatch):
    import threading
    import time as clock

    from src.services import scan_export

    owner, sid = project["owner"], project["sample"]["id"]
    await _ct_sample_with_a_square(project, db_session, tmp_path, "LPS")
    lock = threading.Lock()
    seen = {"now": 0, "most": 0}

    def slow_mask(*_a, **_k):
        with lock:
            seen["now"] += 1
            seen["most"] = max(seen["most"], seen["now"])
        clock.sleep(0.3)
        with lock:
            seen["now"] -= 1
        return b"PK"

    monkeypatch.setattr(scan_export, "mask_zip", slow_mask)
    answers = await asyncio.gather(
        *(owner.get(f"/api/exports/sample/{sid}/nifti") for _ in range(3))
    )
    assert [r.status_code for r in answers] == [200, 200, 200]
    assert seen["most"] == 1


async def test_the_mask_export_is_for_ct_samples_only(project):
    owner, sample_id = project["owner"], project["sample"]["id"]
    r = await owner.get(f"/api/exports/sample/{sample_id}/nifti")
    assert r.status_code == 404
    assert "not on a CT scan" in r.json()["detail"]


def test_a_run_reads_the_slices_through_the_window_it_was_started_with(tmp_path):
    from pydantic import ValidationError

    from src.schemas.tracking import TrackingRunRequest
    from src.services import stream_frames

    scan = scan_svc.read_scan(_nifti(str(tmp_path / "ct.nii.gz"), _phantom()), "ct.nii.gz")
    scan_svc.write_volume(scan, str(tmp_path / "hls" / "ds1"))
    lung = {"center": -600.0, "width": 1500.0}
    info = stream_frames.open_stream(str(tmp_path / "hls"), "ds1", 1.0, (720, 576), lung)
    assert info.scan_window == (-600.0, 1500.0)
    # The window is part of the run request and is validated there.
    body = TrackingRunRequest(sample_id=uuid.uuid4(), scan_window=lung)
    assert body.scan_window is not None
    assert body.scan_window.width == 1500
    with pytest.raises(ValidationError):
        TrackingRunRequest(sample_id=uuid.uuid4(), scan_window={"center": 40, "width": 0})


# ── Scans whose grid is tilted ──


def _rotation(about: str, degrees: float) -> np.ndarray:
    a = np.radians(degrees)
    c, s = np.cos(a), np.sin(a)
    if about == "x":
        return np.array([[1, 0, 0], [0, c, -s], [0, s, c]])
    return np.array([[c, -s, 0], [s, c, 0], [0, 0, 1]])


def _sampled(size, spacing, direction: np.ndarray):
    """A body with a bright block (LPS mm: x 30..70, y -50..-30, z 20..50)
    sampled on a grid of the given size, spacing and direction (its columns
    the grid's axes in LPS), centred on the origin of the body."""
    size, spacing = np.array(size), np.array(spacing, float)
    origin = -direction @ (spacing * (size - 1) / 2)
    k, j, i = np.meshgrid(*(np.arange(n) for n in size[::-1]), indexing="ij")
    p = origin[:, None] + direction @ np.stack([i.ravel(), j.ravel(), k.ravel()]) * spacing[:, None]
    x, y, z = (p[n].reshape(k.shape) for n in range(3))
    arr = np.full(k.shape, -1000, np.int16)
    arr[((x / 100) ** 2 + (y / 70) ** 2 <= 1) & (np.abs(z) <= 70)] = 40
    arr[(x >= 30) & (x <= 70) & (y >= -50) & (y <= -30) & (z >= 20) & (z <= 50)] = 1000
    img = sitk.GetImageFromArray(arr)
    img.SetSpacing(tuple(float(s) for s in spacing))
    img.SetOrigin(tuple(float(o) for o in origin))
    img.SetDirection(tuple(float(d) for d in direction.ravel()))
    return img


def _box_around_the_block(meta: dict, voxels: np.ndarray) -> dict:
    """A COCO file with a box around the bright block on each stored slice it
    shows on, in voxels (annotation space = the slice's own pixels)."""
    slices, rows, columns = meta["shape"]
    images, annotations = [], []
    for k in range(slices):
        ys, xs = np.nonzero(voxels[k] >= 500)
        if len(xs) < 4:
            continue
        x0, y0, x1, y1 = xs.min(), ys.min(), xs.max() + 1, ys.max() + 1
        images.append({"id": k + 1, "frame_number": k, "width": columns, "height": rows})
        annotations.append(
            {
                "id": k + 1,
                "image_id": k + 1,
                "category_id": 1,
                "bbox": [float(x0), float(y0), float(x1 - x0), float(y1 - y0)],
                "area": float((x1 - x0) * (y1 - y0)),
            }
        )
    return {"images": images, "annotations": annotations, "categories": [{"id": 1, "name": "B"}]}


def _mask_lands_on_the_drawing(tmp_path, meta: dict, voxels: np.ndarray, source: str) -> None:
    """Check that the exported mask is on the uploaded file's grid and that,
    turned the way the scan was turned, it is exactly what was drawn on the
    stored slices: it covers as much of the block as the boxes drawn around it."""
    from src.services import scan_export

    coco = _box_around_the_block(meta, voxels)
    drawn = scan_export.label_volume(coco, meta)
    data = scan_export.mask_zip(coco, meta, "case")
    with zipfile.ZipFile(__import__("io").BytesIO(data)) as z:
        (tmp_path / "mask.nii.gz").write_bytes(z.read("case_labels.nii.gz"))
    mask = sitk.ReadImage(str(tmp_path / "mask.nii.gz"))
    original = sitk.ReadImage(source)
    assert mask.GetSize() == original.GetSize()
    assert np.allclose(mask.GetDirection(), original.GetDirection())
    assert np.array_equal(sitk.GetArrayFromImage(sitk.DICOMOrient(mask, "LPI")), drawn)
    on_block = sitk.GetArrayFromImage(original)[sitk.GetArrayFromImage(mask) > 0] >= 500
    assert on_block.mean() == pytest.approx((voxels[drawn > 0] >= 500).mean())


@pytest.mark.parametrize("tilt", [(20, 15), (0, 3)])
def test_the_mask_of_a_tilted_scan_lands_on_what_was_drawn(tmp_path, tilt):
    about_z, about_x = tilt
    direction = _rotation("z", about_z) @ _rotation("x", about_x)
    source = str(tmp_path / "tilted.nii.gz")
    sitk.WriteImage(_sampled((90, 70, 30), (3.0, 3.0, 5.0), direction), source)
    scan = scan_svc.read_scan(source, "tilted.nii.gz")
    meta = scan_svc.write_volume(scan, str(tmp_path / "out"))

    # The stored grid keeps the scan's tilt (only its axes swapped or flipped).
    assert not np.allclose(meta["direction"], scan_svc.DIRECTION)
    _mask_lands_on_the_drawing(tmp_path, meta, scan.voxels, source)


def test_a_tilted_scan_read_before_its_grid_was_kept_gets_its_mask_right(tmp_path):
    """A scan stored in the version 1 format, with the exact LPI directions
    instead of the scan's own grid: its grid is worked out again from the
    file, without a Reprocess."""
    direction = _rotation("z", 20) @ _rotation("x", 15)
    source = str(tmp_path / "tilted.nii.gz")
    sitk.WriteImage(_sampled((90, 70, 30), (3.0, 3.0, 5.0), direction), source)
    scan = scan_svc.read_scan(source, "tilted.nii.gz")
    meta = scan_svc.write_volume(scan, str(tmp_path / "out"))
    old = {**meta, "version": 1, "direction": list(scan_svc.DIRECTION)}

    assert np.allclose(scan_svc.stored_direction(old), meta["direction"])
    _mask_lands_on_the_drawing(tmp_path, old, scan.voxels, source)


# ── Values that are not whole numbers in int16 ──


def _valued(values: dict[int, float], dtype) -> np.ndarray:
    """The phantom with air, body, and two blocks set to ``values`` (keys
    -1000 air, 40 body, 500 and 300 the blocks), stored as ``dtype``."""
    arr = np.full((40, 64, 80), -1000, np.int16)
    arr[:, 20:50, 10:70] = 40
    arr[30:38, 25:35, 40:55] = 500
    arr[5:12, 30:45, 15:30] = 300
    out = np.zeros(arr.shape, dtype)
    for k, v in values.items():
        out[arr == k] = v
    return out


def _read_values(tmp_path, arr: np.ndarray):
    scan = scan_svc.read_scan(_nifti(str(tmp_path / "v.nii.gz"), arr, "LPS"), "v.nii.gz")
    meta = scan_svc.write_volume(scan, str(tmp_path / "out"))
    scale = meta.get("scale") or {"slope": 1.0, "intercept": 0.0}
    shown = scan.voxels.astype(np.float64) * scale["slope"] + scale["intercept"]
    return scan, meta, shown


def test_decimal_values_keep_their_contrast(tmp_path):
    values = {-1000: 0.0, 40: 0.3, 300: 0.6, 500: 1.0}
    arr = _valued(values, np.float32)
    scan, meta, shown = _read_values(tmp_path, arr)

    assert np.array_equal(scan.voxels.dtype, np.int16)
    # Four values stored as four, each read back as it was (to the scale's step).
    assert len(np.unique(scan.voxels)) == 4
    assert np.allclose(shown, arr[::-1], atol=meta["scale"]["slope"])
    assert any("stored scaled" in n and "0 to 1" in n for n in scan.notes)
    # The default window (in stored values, as the voxels are) shows the body
    # apart from the air.
    assert meta["window"]["width"] > 10_000
    assert not meta["hounsfield"]
    assert meta["presets"] == []


@pytest.mark.parametrize(
    "values",
    [[0.0, 0.3, 0.6, 1.0], [-0.5, 0.25, 0.3, 2.0], [0.0, 4.0, 70000.0, 100000.0]],
)
def test_scaled_values_read_back_as_they_were(values):
    """The scale's step is a round number, so round values are whole steps of
    it and read back exactly. With 65,535 steps from the lowest value to the
    highest, 0.3 in a range of 0 to 1 would fall half a step off and read back
    as 0.30001."""
    raw = np.array([[values]], np.float64)
    stored, scale, note = scan_svc._as_int16(raw, hounsfield=False)
    slope, intercept = scale
    back = stored.astype(np.float64) * slope + intercept
    assert np.allclose(back, raw, rtol=0, atol=slope * 1e-6)
    assert slope >= (max(values) - min(values)) / 65535
    assert f"in steps of {np.format_float_positional(slope, trim='-')}" in note


@pytest.mark.parametrize(
    ("values", "dtype"),
    [
        ({-1000: 0.0, 40: 0.3, 300: 0.6, 500: 1.0}, np.float32),
        ({-1000: 0, 40: 30000, 300: 45000, 500: 60000}, np.uint16),
    ],
)
def test_small_bright_structures_stand_apart_in_the_default_window(tmp_path, values, dtype):
    """In the default window the body and the two blocks get three different
    greys, even when the blocks cover under 1% of the voxels. A window reaching
    only up to the highest 1% of the values would show them all the same white."""
    scan, meta, _shown = _read_values(tmp_path, _valued(values, dtype))
    window = meta["window"]
    grey = scan_svc.window_to_8bit(scan.voxels, window["center"], window["width"])
    stored = _valued(values, dtype)[::-1]
    body, middle, bright = (int(np.median(grey[stored == values[k]])) for k in (40, 300, 500))
    assert body < middle < bright


def test_unsigned_values_past_32767_are_kept_exactly(tmp_path):
    arr = _valued({-1000: 0, 40: 30000, 300: 45000, 500: 60000}, np.uint16)
    scan, meta, shown = _read_values(tmp_path, arr)

    assert meta["scale"]["slope"] == 1.0
    assert np.array_equal(shown, arr[::-1].astype(np.float64))
    assert not any("clipped" in n for n in scan.notes)
    assert any("shifted" in n for n in scan.notes)


def test_a_ct_keeps_its_hounsfield_units_as_whole_numbers(tmp_path):
    arr = _valued({-1000: -1000.0, 40: 40.4, 300: 299.6, 500: 500.0}, np.float64)
    scan, meta, _shown = _read_values(tmp_path, arr)

    assert meta["hounsfield"]
    assert "scale" not in meta
    assert sorted(np.unique(scan.voxels).tolist()) == [-1000, 40, 300, 500]
    assert scan.notes == []


def test_a_ct_with_no_value_outside_the_body_is_a_ct_with_air_there(tmp_path):
    arr = _valued({-1000: np.nan, 40: 40.0, 300: 400.0, 500: 1000.0}, np.float32)
    scan, meta, _shown = _read_values(tmp_path, arr)

    assert meta["hounsfield"]
    assert meta["window"] == {"center": 40.0, "width": 400.0}
    assert scan.voxels[0, 0, 0] == -1024
    assert sorted(np.unique(scan.voxels).tolist()) == [-1024, 40, 400, 1000]
    assert any("no value (NaN)" in n and "-1024 HU" in n for n in scan.notes)


def test_no_value_in_other_scans_is_their_lowest_value(tmp_path):
    arr = _valued({-1000: np.nan, 40: 0.3, 300: 0.6, 500: 1.0}, np.float32)
    scan, meta, shown = _read_values(tmp_path, arr)

    assert not meta["hounsfield"]
    assert shown[0, 0, 0] == pytest.approx(0.3, abs=meta["scale"]["slope"])
    assert len(np.unique(scan.voxels)) == 3
    assert any("no value (NaN)" in n and "lowest value (0.3)" in n for n in scan.notes)


# ── DICOM slices at their true positions ──


def _plane_at(z: float) -> np.ndarray:
    """An axial plane of a body whose bright block runs from z 20 to 50 mm."""
    plane = np.full((32, 40), -1000, np.int16)
    plane[8:24, 8:32] = 40
    if 20 <= z <= 50:
        plane[10:16, 20:30] = 1000
    return plane


def _series_at(tmp_path, zs: list[float | None], numbers: list[int] | None = None) -> str:
    """A zip of one axial series, a file per entry of ``zs``: its slice at
    that height (mm), or with no position for None; numbered in file order
    unless ``numbers`` says otherwise; 2.5 mm thick."""
    folder = tmp_path / "series"
    folder.mkdir()
    uid = _uid()
    writer = sitk.ImageFileWriter()
    writer.KeepOriginalImageUIDOn()
    for i, z in enumerate(zs):
        piece = sitk.GetImageFromArray(_plane_at(z if z is not None else 30.0 + (i - 6) * 2.5))
        piece.SetSpacing((1.0, 1.0))
        if z is None:
            # As one slice 2.5 mm deep, so the writer puts 2.5 in Spacing
            # Between Slices, or nothing (for a flat picture it would write an
            # arbitrary 1 there).
            piece = sitk.JoinSeries(piece)
            piece.SetSpacing((1.0, 1.0, 2.5))
        tags = [
            ("0008|0060", "CT"),
            ("0020|000e", uid + ".1"),
            ("0020|000d", uid),
            ("0020|0013", str(numbers[i] if numbers else i + 1)),
            ("0028|0030", "1\\1"),
            ("0018|0050", "2.5"),
            ("0008|103e", "Body"),
            ("0008|0018", f"{uid}.9.{i}"),
        ]
        if z is not None:
            tags += [("0020|0032", f"-20\\-16\\{z}"), ("0020|0037", "1\\0\\0\\0\\1\\0")]
        for tag, value in tags:
            piece.SetMetaData(tag, value)
        writer.SetFileName(str(folder / f"IM{i:04d}.dcm"))
        writer.Execute(piece)
    return _zip_folder(str(tmp_path / "series.zip"), str(folder))


def _block_heights(scan) -> tuple[float, float]:
    """The lowest and highest height (mm) of the slices showing the block."""
    k = np.nonzero((scan.voxels >= 999).any(axis=(1, 2)))[0]
    top = scan.origin[2]  # slice 0, the highest (z towards the feet)
    return top - k.max() * scan.spacing[2], top - k.min() * scan.spacing[2]


def test_unevenly_spaced_slices_are_read_at_their_true_positions(tmp_path):
    zs = [0.0, 5.0, 10.0, 15.0, 20.0, 25.0, 30.0, 35.0, 40.0] + [42.5 + 2.5 * i for i in range(16)]
    scan = scan_svc.read_scan(_series_at(tmp_path, zs), "series.zip")

    assert scan.spacing[2] == pytest.approx(2.5)
    assert scan.shape[0] == 33  # 0 to 80 mm, every 2.5 mm
    assert scan.origin[2] == pytest.approx(80.0)
    assert _block_heights(scan) == pytest.approx((20.0, 50.0))
    assert any("not evenly spaced (2.5 to 5 mm apart)" in n for n in scan.notes)


def test_a_missing_slice_is_filled_in_and_noted(tmp_path):
    zs = [2.5 * i for i in range(30) if i != 14]
    scan = scan_svc.read_scan(_series_at(tmp_path, zs), "series.zip")

    assert scan.shape[0] == 30
    assert scan.spacing[2] == pytest.approx(2.5)
    assert _block_heights(scan) == pytest.approx((20.0, 50.0))
    assert any("1 of them filled in from their neighbours" in n for n in scan.notes)


def test_the_mask_of_a_series_moved_to_even_slices_names_its_grid(tmp_path):
    """A series read with a slice missing is moved to evenly spaced slices,
    and its mask is on that grid, which has one slice less than the uploaded
    scan. labels.json names that grid, with its slices and spacing, instead of
    describing the mask as on the grid of the uploaded scan."""
    import io

    from src.services import scan_export

    def labels_of(folder, zs) -> dict:
        folder.mkdir()
        scan = scan_svc.read_scan(_series_at(folder, zs), "series.zip")
        meta = scan_svc.write_volume(scan, str(folder / "out"))
        data = scan_export.mask_zip({"images": [], "annotations": [], "categories": []}, meta, "s")
        return json.loads(zipfile.ZipFile(io.BytesIO(data)).read("labels.json"))

    moved = labels_of(tmp_path / "missing", [2.5 * i for i in range(30) if i != 14])
    assert "moved to even positions" in moved["note"]
    assert "(30 slices, 2.5 mm apart" in moved["note"]
    assert moved["grid"]["size"] == [40, 32, 30]
    assert moved["grid"]["moved_to_even_slices"]
    assert moved["grid"]["spacing_mm"][2] == pytest.approx(2.5)

    even = labels_of(tmp_path / "even", [2.5 * i for i in range(30)])
    assert "on the grid of the uploaded scan" in even["note"]
    assert not even["grid"]["moved_to_even_slices"]


def test_a_slice_written_twice_is_kept_once_and_noted(tmp_path):
    zs = [2.5 * i for i in range(30)]
    zs.insert(10, zs[10])
    scan = scan_svc.read_scan(_series_at(tmp_path, zs), "series.zip")

    assert scan.shape[0] == 30
    assert scan.spacing[2] == pytest.approx(2.5)
    assert any("1 slice at the same position as another was left out" in n for n in scan.notes)


def test_slices_with_no_position_are_placed_by_their_numbers(tmp_path):
    # Files in the reverse of their numbers' order: the numbers decide.
    count = 13
    zs: list[float | None] = [None] * count
    numbers = list(range(count, 0, -1))
    scan = scan_svc.read_scan(_series_at(tmp_path, zs, numbers), "series.zip")

    assert scan.shape[0] == count
    assert scan.spacing[2] == pytest.approx(2.5)
    assert any("no position" in n and "numbers, 2.5 mm apart" in n for n in scan.notes)
    # Number 1 (the last file) is the first along the slices' normal: the
    # lowest, so the last slice once turned head first.
    assert np.array_equal(scan.voxels[-1], _plane_at(30.0 + 6 * 2.5))


class _Tags:
    """A series reader's tags, slice by slice (the part _at_true_positions reads)."""

    def __init__(self, slices: list[dict[str, str]]):
        self.slices = slices

    def HasMetaDataKey(self, i: int, key: str) -> bool:
        return key in self.slices[i]

    def GetMetaData(self, i: int, key: str) -> str:
        return self.slices[i][key]


@pytest.mark.parametrize(
    ("tags", "step", "said"),
    [
        ({"0018|0088": "3", "0018|0050": "2.5"}, 3.0, "the spacing between slices they give"),
        ({"0018|0050": "2.5"}, 2.5, "their slice thickness"),
        ({}, 1.0, "as their spacing is not known"),
    ],
)
def test_slices_with_no_position_are_spaced_as_their_files_state(tags, step, said):
    image = sitk.GetImageFromArray(np.zeros((4, 3, 3), np.int16))
    notes: list[str] = []
    placed = scan_svc._at_true_positions(image, _Tags([dict(tags) for _ in range(4)]), notes)

    assert placed.GetSpacing()[2] == pytest.approx(step)
    assert notes == [
        "The slices have no position, so they were placed in the order of their files, "
        f"{step:g} mm apart ({said})."
    ]


def test_evenly_spaced_slices_are_read_as_they_are(tmp_path):
    scan = scan_svc.read_scan(_series_at(tmp_path, [2.5 * i for i in range(30)]), "series.zip")

    assert scan.shape[0] == 30
    assert scan.spacing[2] == pytest.approx(2.5)
    assert _block_heights(scan) == pytest.approx((20.0, 50.0))
    assert scan.notes == []


def test_the_masks_labels_list_only_labels_a_mask_can_contain(tmp_path):
    """labels.json lists only shape labels: Free text and slice-mark labels
    would be values no voxel can have."""
    from src.services import scan_export

    scan = scan_svc.read_scan(_nifti(str(tmp_path / "ct.nii.gz"), _phantom()), "ct.nii.gz")
    meta = scan_svc.write_volume(scan, str(tmp_path / "out"))
    coco = {
        "images": [],
        "annotations": [],
        "categories": [
            {"id": 1, "name": "Liver", "supercategory": "shape"},
            {"id": 2, "name": "Tumor", "supercategory": "shape"},
            {"id": 3, "name": "Lesion seen", "supercategory": "event"},
            {"id": 4, "name": "Free text", "supercategory": "text", "free_text": True},
        ],
    }
    with zipfile.ZipFile(__import__("io").BytesIO(scan_export.mask_zip(coco, meta, "c"))) as z:
        labels = json.loads(z.read("labels.json"))
    assert labels["values"] == [
        {"value": 1, "label": "Liver", "volume_ml": 0.0, "slices": 0},
        {"value": 2, "label": "Tumor", "volume_ml": 0.0, "slices": 0},
    ]


@pytest.mark.parametrize(
    ("series", "name"),
    [
        (
            {"description": "CT ABDOMEN", "number": 3, "plane": "axial", "thickness": 2.5},
            "Study · CT ABDOMEN (series 3, axial, 2.5 mm)",
        ),
        (
            {"description": "CT ABDOMEN", "number": 5, "plane": "coronal", "thickness": 3.0},
            "Study · CT ABDOMEN (series 5, coronal, 3 mm)",
        ),
        ({"number": 4, "plane": "axial", "thickness": None}, "Study · Series 4 (axial)"),
        ({"images": 12, "plane": "unknown"}, "Study · 12 images"),
    ],
)
def test_datasets_made_one_per_series_are_named_apart(series, name):
    """Series of one study often share a description: their number, plane and
    thickness tell the datasets apart."""
    assert media_route._series_name("Study", series) == name


# ── Plain notes and refusals ──


def test_a_file_of_several_volumes_keeps_the_first_and_notes_it(tmp_path):
    volumes = [_image(_phantom() + i) for i in range(3)]
    four = sitk.JoinSeries(volumes)
    path = str(tmp_path / "phases.nii.gz")
    sitk.WriteImage(four, path)
    scan = scan_svc.read_scan(path, "phases.nii.gz")

    assert scan.shape == (40, 64, 80)
    assert np.array_equal(scan.voxels, _stored())
    assert "The file has 3 volumes: the first was used." in scan.notes


def _sheared_nifti(path: str) -> str:
    """A small NIfTI-1 whose grid is sheared (sform only), as dcm2niix writes a
    gantry-tilted CT without tilt correction. Written by hand: SimpleITK
    refuses to write one."""
    import struct

    nx, ny, nz = 8, 8, 4
    h = bytearray(348)
    struct.pack_into("<i", h, 0, 348)
    struct.pack_into("<8h", h, 40, 3, nx, ny, nz, 1, 1, 1, 1)
    struct.pack_into("<hh", h, 70, 4, 16)  # int16
    struct.pack_into("<8f", h, 76, 1.0, 1.5, 1.5, 3.0, 1, 1, 1, 1)
    struct.pack_into("<f", h, 108, 352.0)
    struct.pack_into("<ff", h, 112, 1.0, 0.0)
    h[123] = 2  # mm
    struct.pack_into("<hh", h, 252, 0, 1)  # no qform, an sform
    struct.pack_into("<4f", h, 280, -1.5, 0.0, 0.0, 0.0)
    struct.pack_into("<4f", h, 296, 0.0, -1.5, 3.0 * np.tan(np.radians(12)), 0.0)
    struct.pack_into("<4f", h, 312, 0.0, 0.0, 3.0, 0.0)
    h[344:348] = b"n+1\x00"
    with open(path, "wb") as f:
        f.write(bytes(h) + b"\x00" * 4 + np.zeros((nz, ny, nx), "<i2").tobytes())
    return path


def test_a_skewed_grid_is_refused_for_what_it_is(tmp_path):
    path = _sheared_nifti(str(tmp_path / "tilted.nii"))
    with pytest.raises(scan_svc.ScanError) as said:
        scan_svc.read_scan(path, "tilted.nii")
    assert "skewed" in str(said.value)
    assert "damaged" not in str(said.value)


@pytest.mark.parametrize(
    ("limit", "value", "said"),
    [
        ("MAX_SLICES", 30, "The scan has 40 slices, more than the 30 that can be read."),
        ("MAX_SIDE", 64, "The scan's slices are 80 x 64 pixels, more than the 64 across"),
        (
            "MAX_VOXELS",
            100_000,
            "The scan has 204,800 voxels (80 x 64 x 40), more than the 100,000",
        ),
    ],
)
def test_a_scan_over_a_limit_names_the_limit(tmp_path, monkeypatch, limit, value, said):
    monkeypatch.setattr(scan_svc, limit, value)
    path = _nifti(str(tmp_path / "ct.nii.gz"), _phantom(), "LPS")
    with pytest.raises(scan_svc.ScanError, match=said.replace("(", r"\(").replace(")", r"\)")):
        scan_svc.read_scan(path, "ct.nii.gz")


def _no_voxels_read(monkeypatch):
    """Make reading any voxels fail the test: a scan over a limit is refused
    from its header."""

    def read(*_a, **_k):
        raise AssertionError("the voxels were read")

    monkeypatch.setattr(sitk, "ReadImage", read)
    monkeypatch.setattr(sitk.ImageFileReader, "Execute", read)
    monkeypatch.setattr(sitk.ImageSeriesReader, "Execute", read)


def test_a_nifti_over_a_limit_is_refused_before_its_voxels_are_read(tmp_path, monkeypatch):
    path = _nifti(str(tmp_path / "ct.nii.gz"), _phantom(), "LPS")
    monkeypatch.setattr(scan_svc, "MAX_SLICES", 30)
    _no_voxels_read(monkeypatch)
    with pytest.raises(scan_svc.ScanError, match="The scan has 40 slices"):
        scan_svc.read_scan(path, "ct.nii.gz")


def test_a_dicom_series_over_a_limit_is_refused_before_its_voxels_are_read(tmp_path, monkeypatch):
    folder = tmp_path / "export"
    _dicom_series(str(folder / "series1"), _phantom(), _uid())
    path = _zip_folder(str(tmp_path / "chest.zip"), str(folder))
    monkeypatch.setattr(scan_svc, "MAX_SLICES", 30)
    _no_voxels_read(monkeypatch)
    with pytest.raises(scan_svc.ScanError, match="The scan has 40 slices"):
        scan_svc.read_scan(path, "chest.zip")


def test_a_scan_of_8_byte_values_may_have_half_the_voxels(tmp_path, monkeypatch):
    """The voxel limit counts the memory the values take as read: 204,800
    voxels of 8 bytes are over a limit of 300,000 voxels of 4 bytes."""
    path = _nifti(str(tmp_path / "ct.nii.gz"), _phantom().astype(np.float64), "LPS")
    monkeypatch.setattr(scan_svc, "MAX_VOXELS", 300_000)
    with pytest.raises(scan_svc.ScanError, match=r"values take 0.0 GB as read"):
        scan_svc.read_scan(path, "ct.nii.gz")
    monkeypatch.setattr(scan_svc, "MAX_VOXELS", 410_000)
    assert scan_svc.read_scan(path, "ct.nii.gz").shape == (40, 64, 80)


def test_a_scan_taken_in_sagittal_slices_notes_it_was_turned(tmp_path):
    # Sagittal slices of square 0.7 mm pixels, 2.5 mm apart: turned to axial
    # slices, their pixels are 2.5 by 0.7 mm, and resampled.
    path = _nifti(str(tmp_path / "sag.nii.gz"), _phantom(), "PIL", spacing=(2.5, 0.7, 0.7))
    scan = scan_svc.read_scan(path, "sag.nii.gz")

    assert scan.spacing[0] == pytest.approx(scan.spacing[1])
    assert scan.notes == [
        "The scan was taken in sagittal slices: it was turned to axial slices and resampled "
        "to square pixels."
    ]


def test_slices_far_apart_are_refused_before_the_even_slices_are_built(tmp_path, monkeypatch):
    """Five slices at 0, 2.5, 5, 7.5 and 30,000 mm are uneven: resampled every
    2.5 mm they would make 12,001 slices. The count is checked before that
    volume is made, not after."""
    built: list[tuple[int, ...]] = []
    real_empty = np.empty

    def watched_empty(shape, *args, **kwargs):
        built.append(tuple(np.atleast_1d(shape).tolist()))
        return real_empty(shape, *args, **kwargs)

    path = _series_at(tmp_path, [0.0, 2.5, 5.0, 7.5, 30_000.0])
    monkeypatch.setattr(scan_svc.np, "empty", watched_empty)
    with pytest.raises(scan_svc.ScanError, match="12,001 slices"):
        scan_svc.read_scan(path, "series.zip")
    assert all(len(s) != 3 or s[0] <= scan_svc.MAX_SLICES for s in built)


def test_a_zip_that_expands_far_more_than_scans_compress_is_refused(tmp_path):
    path = str(tmp_path / "zeros.zip")
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        with z.open("a.nii", "w") as w:
            for _ in range(32):
                w.write(bytes(1 << 20))
    assert os.path.getsize(path) * scan_svc.MAX_ZIP_RATIO < 32 << 20
    with pytest.raises(scan_svc.ScanError, match="more than 100 times its size"):
        scan_svc.list_series(path, "zeros.zip")


def test_a_small_zip_may_expand_far_while_it_stays_small(tmp_path):
    """A zip of a few slices of air expands far more than 100 times, but to
    little: under MIN_ZIP_EXPANDED_BYTES it is read."""
    path = _series_at(tmp_path, [2.5 * i for i in range(30)])
    expanded = sum(m.file_size for m in zipfile.ZipFile(path).infolist())
    assert expanded < scan_svc.MIN_ZIP_EXPANDED_BYTES
    assert scan_svc.read_scan(path, "series.zip").shape[0] == 30


def _multiframe(tmp_path, frames: int) -> str:
    arr = np.zeros((frames, 16, 16), np.int16)
    arr[frames // 2] = 500
    img = sitk.GetImageFromArray(arr)
    img.SetMetaData("0008|0060", "CT")
    dcm = str(tmp_path / "mf.dcm")
    writer = sitk.ImageFileWriter()
    writer.SetImageIO("GDCMImageIO")
    writer.SetFileName(dcm)
    writer.Execute(img)
    return dcm


def test_a_multiframe_dicom_in_a_zip_is_read_as_the_same_file_alone(tmp_path):
    dcm = _multiframe(tmp_path, 10)
    path = str(tmp_path / "ct.zip")
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.write(dcm, "mf.dcm")
    alone = scan_svc.read_scan(dcm, "mf.dcm")
    zipped = scan_svc.read_scan(path, "ct.zip")
    assert zipped.shape == alone.shape == (10, 16, 16)
    assert np.array_equal(zipped.voxels, alone.voxels)


def test_a_multiframe_dicom_in_a_zip_is_refused_from_its_header(tmp_path, monkeypatch):
    monkeypatch.setattr(scan_svc, "MAX_SLICES", 50)
    dcm = _multiframe(tmp_path, 60)
    path = str(tmp_path / "ct.zip")
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        z.write(dcm, "mf.dcm")
    read: list[str] = []
    real = scan_svc._read_dicom_file

    def watched(p):
        read.append(p)
        return real(p)

    monkeypatch.setattr(scan_svc, "_read_dicom_file", watched)
    with pytest.raises(scan_svc.ScanError, match="60 slices, more than the 50"):
        scan_svc.read_scan(path, "ct.zip")
    assert len(read) == 1  # read through the same header check as the file alone


def test_series_descriptions_are_cut_to_the_dicom_length(tmp_path):
    folder = tmp_path / "export"
    _dicom_series(str(folder / "a"), _phantom()[:4], _uid(), number=1, description="D" * 5000)
    _dicom_series(str(folder / "b"), _phantom()[:3], _uid(), number=2, description="Short")
    path = _zip_folder(str(tmp_path / "long.zip"), str(folder))
    series = scan_svc.list_series(path, "long.zip")
    assert [s["description"] for s in series] == ["D" * scan_svc.MAX_SERIES_TEXT, "Short"]


def test_a_zip_of_more_series_than_can_be_listed_is_refused(tmp_path, monkeypatch):
    monkeypatch.setattr(scan_svc, "MAX_SERIES", 2)
    folder = tmp_path / "export"
    for n in range(3):
        _dicom_series(str(folder / str(n)), _phantom()[:2], _uid(), number=n)
    path = _zip_folder(str(tmp_path / "many.zip"), str(folder))
    with pytest.raises(scan_svc.ScanError, match="3 series, more than the 2"):
        scan_svc.list_series(path, "many.zip")
