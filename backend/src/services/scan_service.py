"""CT scans (and other cross-sectional scans): reading DICOM series and NIfTI
files into one volume, and drawing its slices.

A scan's axial slices play the role a video's frames play elsewhere: slice k
is frame k, so the editor, SAM2 and YOLO work slice by slice. The volume is
reoriented to the orientation radiology displays (LPI: x towards the patient's
left, y towards the back, z towards the feet), so an axial slice shown as
stored has the patient's right on the left of the screen and the front at the
top, and the slices run from the head down, as a PACS shows a CT: the first
slice is the highest, and moving forward goes towards the feet.

Read in the video worker only, like a video: the API never decodes an
uploaded file (see routes/media.py get_thumbnail).
"""

from __future__ import annotations

import gzip
import json
import logging
import lzma
import math
import os
import re
import tempfile
import zipfile
import zlib
from dataclasses import dataclass, field
from typing import Any

import numpy as np

logger = logging.getLogger(__name__)

#: The usual radiology windows (centre and width, in Hounsfield units).
WINDOW_PRESETS: list[dict[str, Any]] = [
    {"name": "Soft tissue", "center": 40, "width": 400},
    {"name": "Liver", "center": 60, "width": 160},
    {"name": "Mediastinum", "center": 50, "width": 350},
    {"name": "Lung", "center": -600, "width": 1500},
    {"name": "Bone", "center": 400, "width": 1800},
    {"name": "Brain", "center": 40, "width": 80},
]

# Limits on what is read, so that a hostile or broken file cannot exhaust the
# worker: a zip that expands without end, or a volume too large to keep in
# memory.
MAX_ZIP_MEMBERS = 20_000
#: The largest list of entries a zip may have. Reading the list costs memory
#: for each entry, so it is checked from the zip's end record first.
MAX_ZIP_DIRECTORY_BYTES = 8 * 1024 * 1024
MAX_ZIP_EXPANDED_BYTES = 12 * 1024**3
#: How many times its own size a zip may expand to. Scan files compress a few
#: times at most; a zip of zeros expands about a thousand times.
MAX_ZIP_RATIO = 100
#: A small zip may still expand to this much, whatever its ratio.
MIN_ZIP_EXPANDED_BYTES = 16 * 1024 * 1024
#: The series of a zip that can be listed to choose from.
MAX_SERIES = 200
#: The longest series description kept: DICOM allows 64 characters.
MAX_SERIES_TEXT = 64
#: The longest series identifier read: a DICOM identifier has at most 64
#: characters.
MAX_SERIES_UID = 256
MAX_SIDE = 2048
MAX_SLICES = 4000
MAX_VOXELS = 600_000_000
#: The bytes of one voxel that MAX_VOXELS allows for: a file of 8-byte values
#: may have half as many voxels, since the reader keeps them as stored.
BYTES_PER_VOXEL_ALLOWED = 4

#: How a volume is stored: x to the patient's left, y to the back, z to the
#: feet (slice 0 the highest), and the matching direction cosines for a scan
#: whose axes are aligned with the body. A tilted or oblique scan keeps its
#: tilt: reorienting it only swaps and flips its axes (see stored_direction).
ORIENTATION = "LPI"
DIRECTION = (1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, -1.0)

# Files the browser and the workers read (in the dataset's stream folder).
VOLUME_GZ = "volume.i16.gz"
VOLUME_NPY = "volume.npy"
META_JSON = "scan.json"


class ScanError(ValueError):
    """A file that is not a scan that can be read; the message gives the reason
    in plain words. Reading the same file again cannot help, unless
    ``retryable`` (its files could not be saved)."""

    def __init__(self, message: str, *, retryable: bool = False) -> None:
        super().__init__(message)
        self.retryable = retryable


def scan_kind_of(filename: str) -> str | None:
    """'zip', 'nifti' or 'dicom' from a file name, or None for anything else."""
    name = filename.lower()
    if name.endswith(".nii") or name.endswith(".nii.gz"):
        return "nifti"
    if name.endswith(".zip"):
        return "zip"
    if name.endswith(".dcm"):
        return "dicom"
    return None


def scan_head_ok(kind: str, filename: str, head: bytes) -> bool:
    """Whether a file's first bytes look like the format its name says.

    ``head`` has up to the first 132 bytes (a DICOM file has "DICM" at byte
    128).
    """
    if kind == "zip":
        return head[:4] == b"PK\x03\x04"
    if kind == "dicom":
        return head[128:132] == b"DICM"
    if kind == "nifti":
        if filename.lower().endswith(".gz"):
            return head[:2] == b"\x1f\x8b"
        if len(head) < 4:
            return False
        return int.from_bytes(head[:4], "little") in (348, 540) or int.from_bytes(
            head[:4], "big"
        ) in (348, 540)
    return False


@dataclass
class Scan:
    """One volume, reoriented to LPI (see the module's docstring)."""

    voxels: np.ndarray  # int16, shape (z, y, x)
    spacing: tuple[float, float, float]  # x, y, z, in mm
    origin: tuple[float, float, float]  # the first voxel's position, in mm (LPS coordinates)
    #: The direction cosines of the stored grid's axes (LPS), as SimpleITK
    #: gives them: DIRECTION for a scan whose axes are the body's.
    direction: tuple[float, ...]
    hounsfield: bool  # values are Hounsfield units (a CT)
    modality: str | None
    description: str | None
    #: The file's own grid, to put exported masks back on it voxel for voxel.
    source: dict[str, Any]
    notes: list[str] = field(default_factory=list)
    #: How a stored value reads as the file's own: stored * slope + intercept
    #: (slope, intercept), or None when the values are stored as they are.
    scale: tuple[float, float] | None = None

    @property
    def shape(self) -> tuple[int, int, int]:
        z, y, x = self.voxels.shape
        return int(z), int(y), int(x)


def read_scan(path: str, filename: str, series_uid: str | None = None) -> Scan:
    """Read the scan in ``path`` (uploaded as ``filename``). For a zip of
    several DICOM series, the one ``series_uid`` names, else the suggested
    one (suggested_series)."""
    kind = scan_kind_of(filename)
    if kind is None:
        raise ScanError("This is not a scan file. Upload a DICOM zip, a .dcm file or a NIfTI file.")
    import SimpleITK as sitk

    with tempfile.TemporaryDirectory(prefix="scan-") as tmp:
        moved = False
        if kind == "zip":
            image, tags, notes, moved = _read_zip(path, tmp, series_uid)
        elif kind == "nifti":
            image, notes = _read_nifti(path)
            tags = {}
        else:
            image, tags, notes = _read_dicom_file(path), {}, []
            reader = sitk.ImageFileReader()
            reader.SetFileName(path)
            reader.SetImageIO("GDCMImageIO")
            try:
                reader.ReadImageInformation()
                tags = {k: reader.GetMetaData(k).strip() for k in reader.GetMetaDataKeys()}
            except RuntimeError:
                tags = {}
        return _to_scan(image, tags, notes, moved)


def list_series(path: str, filename: str) -> list[dict[str, Any]]:
    """The DICOM series in a zip, with what is needed to choose between them:
    each one's identifier, number, description, modality, images, plane
    (axial, coronal or sagittal), slice thickness and size, in series order.
    Empty for anything but a zip, and for a zip with no DICOM series."""
    if scan_kind_of(filename) != "zip":
        return []
    with tempfile.TemporaryDirectory(prefix="scan-") as tmp:
        dicom_dir, _niftis = _extract_zip(path, tmp)
        return [{k: v for k, v in s.items() if k != "files"} for s in _series_in(dicom_dir)]


def suggested_series(series: list[dict[str, Any]]) -> str | None:
    """The series to offer first: the axial one with the most images (the
    stack radiology reads), else the one with the most images."""
    if not series:
        return None
    axial = [s for s in series if s["plane"] == "axial"] or series
    return str(max(axial, key=lambda s: s["images"])["uid"])


def plane_of(orientation: str) -> str:
    """'axial', 'coronal' or 'sagittal' from a DICOM Image Orientation
    (Patient) (row and column direction cosines): the plane whose normal is
    closest to the image's normal. 'unknown' when it cannot be read."""
    try:
        r = [float(v) for v in orientation.split("\\")[:3]]
        c = [float(v) for v in orientation.split("\\")[3:6]]
        n = (r[1] * c[2] - r[2] * c[1], r[2] * c[0] - r[0] * c[2], r[0] * c[1] - r[1] * c[0])
    except (ValueError, IndexError):
        return "unknown"
    axis = max(range(3), key=lambda i: abs(n[i]))
    return ("sagittal", "coronal", "axial")[axis]


def _series_in(dicom_dir: str) -> list[dict[str, Any]]:
    """The DICOM series of a folder, each with its files and the details its
    first file gives (see list_series)."""
    import SimpleITK as sitk

    reader = sitk.ImageSeriesReader()
    out: list[dict[str, Any]] = []
    ids = list(reader.GetGDCMSeriesIDs(dicom_dir) or ())
    if len(ids) > MAX_SERIES:
        raise ScanError(
            f"The zip has {len(ids):,} series, more than the {MAX_SERIES} that can be listed."
        )
    for sid in ids:
        if len(sid) > MAX_SERIES_UID:
            raise ScanError("A series in the zip has an identifier too long to be read.")
        files = list(reader.GetGDCMSeriesFileNames(dicom_dir, sid))
        tags: dict[str, str] = {}
        head = sitk.ImageFileReader()
        head.SetFileName(files[0])
        head.SetImageIO("GDCMImageIO")
        try:
            head.ReadImageInformation()
            tags = {k: head.GetMetaData(k).strip() for k in head.GetMetaDataKeys()}
        except RuntimeError:
            pass

        def number(tag: str, tags: dict[str, str] = tags) -> float | None:
            try:
                return float(tags[tag].split("\\")[0])
            except (KeyError, ValueError):
                return None

        series_number = number("0020|0011")
        out.append(
            {
                "uid": sid,
                "number": int(series_number) if series_number is not None else None,
                "description": tags.get("0008|103e", "")[:MAX_SERIES_TEXT].strip() or None,
                "modality": tags.get("0008|0060", "")[:16].strip() or None,
                "images": len(files),
                "plane": plane_of(tags.get("0020|0037", "")) if len(files) > 1 else "single",
                "thickness": number("0018|0050"),
                "rows": int(number("0028|0010") or 0) or None,
                "columns": int(number("0028|0011") or 0) or None,
                "files": files,
            }
        )
    out.sort(key=lambda s: (s["number"] is None, s["number"] or 0, -s["images"]))
    return out


def _image_sizes(files: list[str]) -> set[tuple[int, int]]:
    """The picture sizes (columns, rows) of DICOM files, from their headers; a
    file whose header cannot be read is left out."""
    import SimpleITK as sitk

    sizes: set[tuple[int, int]] = set()
    for name in files:
        head = sitk.ImageFileReader()
        head.SetFileName(name)
        head.SetImageIO("GDCMImageIO")
        try:
            head.ReadImageInformation()
        except RuntimeError:
            continue
        x, y = head.GetSize()[:2]
        sizes.add((int(x), int(y)))
    return sizes


def _too_many_entries() -> ScanError:
    return ScanError(f"The zip has more than {MAX_ZIP_MEMBERS:,} files and folders.")


#: What reading an entry raises when it is damaged, encrypted or compressed in
#: a way the zip module does not read.
_UNPACK_ERRORS = (
    RuntimeError,
    NotImplementedError,
    zipfile.BadZipFile,
    zlib.error,
    lzma.LZMAError,
    EOFError,
)


def _check_zip_directory(path: str) -> None:
    """Refuse a zip whose list of entries is too long, from the zip's end
    record alone, before the list is read."""
    with open(path, "rb") as f:
        end = zipfile._EndRecData(f)  # type: ignore[attr-defined]  # the zip module's own reader
    if end is None:
        return  # not a zip: opening it says so
    if (
        end[zipfile._ECD_ENTRIES_TOTAL] > MAX_ZIP_MEMBERS  # type: ignore[attr-defined]
        or end[zipfile._ECD_SIZE] > MAX_ZIP_DIRECTORY_BYTES  # type: ignore[attr-defined]
    ):
        raise _too_many_entries()


def _extract_zip(path: str, tmp: str) -> tuple[str, list[tuple[int, str]]]:
    """A zip unpacked into ``tmp``: the folder of its DICOM files, and its
    NIfTI files (size, path)."""
    _check_zip_directory(path)
    try:
        archive = zipfile.ZipFile(path)
    except zipfile.BadZipFile as exc:
        raise ScanError("The zip file could not be opened. It may be damaged.") from exc
    # A zip may expand to MAX_ZIP_RATIO times its size (at least
    # MIN_ZIP_EXPANDED_BYTES), and never past MAX_ZIP_EXPANDED_BYTES.
    allowed = min(
        MAX_ZIP_EXPANDED_BYTES,
        max(MIN_ZIP_EXPANDED_BYTES, MAX_ZIP_RATIO * os.path.getsize(path)),
    )

    def too_large() -> ScanError:
        if allowed == MAX_ZIP_EXPANDED_BYTES:
            return ScanError("The zip expands to more than 12 GB.")
        return ScanError(
            f"The zip expands to more than {MAX_ZIP_RATIO} times its size, "
            "more than scan files compress."
        )

    with archive:
        entries = archive.infolist()
        if len(entries) > MAX_ZIP_MEMBERS:
            raise _too_many_entries()
        members = [m for m in entries if not m.is_dir()]
        if sum(m.file_size for m in members) > allowed:
            raise too_large()
        # Extracted flat, under names chosen here: nothing in the archive can
        # choose where a file lands (no "../" escapes). DICOM files are
        # grouped into series by their own identifiers, not by folder.
        dicom_dir = os.path.join(tmp, "dicom")
        os.makedirs(dicom_dir)
        niftis: list[tuple[int, str]] = []
        written = 0
        for i, member in enumerate(members):
            lower = member.filename.lower()
            if lower.endswith((".nii", ".nii.gz")):
                target = os.path.join(
                    tmp, f"{i:06d}" + (".nii.gz" if lower.endswith(".gz") else ".nii")
                )
                niftis.append((member.file_size, target))
            else:
                target = os.path.join(dicom_dir, f"{i:06d}.dcm")
            try:
                with archive.open(member) as src, open(target, "wb") as dst:
                    while chunk := src.read(1 << 20):
                        written += len(chunk)
                        if written > allowed:
                            raise too_large()
                        dst.write(chunk)
            except _UNPACK_ERRORS as exc:
                raise ScanError(
                    "A file in the zip could not be unpacked. It may be damaged, encrypted "
                    "or compressed with a method that is not supported."
                ) from exc
    return dicom_dir, niftis


def _read_zip(
    path: str, tmp: str, series_uid: str | None = None
) -> tuple[Any, dict[str, str], list[str], bool]:
    """The chosen DICOM series of a zip (else the suggested one), or else its
    NIfTI file; and whether the series' slices were moved to even positions
    (_at_true_positions)."""
    import SimpleITK as sitk

    dicom_dir, niftis = _extract_zip(path, tmp)
    series = _series_in(dicom_dir)
    if series:
        wanted = series_uid or suggested_series(series)
        chosen = next((s for s in series if s["uid"] == wanted), None)
        if chosen is None:
            raise ScanError("The series chosen is not in the zip any more. Upload it again.")
        notes = []
        if len(series) > 1:
            name = chosen["description"] or f"{chosen['images']} images"
            label = f"series {chosen['number']}" if chosen["number"] is not None else "a series"
            notes.append(f"From {label} ({name}) of the {len(series)} in the zip.")
        head = sitk.ImageFileReader()
        head.SetFileName(chosen["files"][0])
        head.SetImageIO("GDCMImageIO")
        try:
            head.ReadImageInformation()
            frames = head.GetSize()[2] if head.GetDimension() > 2 else 1
        except RuntimeError as exc:
            raise _unreadable(
                "The DICOM series could not be read. Its files may be damaged.", exc
            ) from exc
        if frames > 1:
            # A multi-frame file holds the whole series: read like the same
            # file uploaded alone, its limits checked from its header.
            if len(chosen["files"]) > 1:
                raise ScanError(
                    "This series is made of several multi-frame files, which cannot be read "
                    "as one volume."
                )
            image = _read_dicom_file(chosen["files"][0])
            tags = {k: head.GetMetaData(k).strip() for k in head.GetMetaDataKeys()}
            return image, tags, notes, False
        reader = sitk.ImageSeriesReader()
        reader.SetFileNames(chosen["files"])
        reader.MetaDataDictionaryArrayUpdateOn()
        try:
            _refuse_before_reading(head, slices=len(chosen["files"]))
            image = reader.Execute()
        except RuntimeError as exc:
            sizes = _image_sizes(chosen["files"])
            if len(sizes) > 1:
                shown = " and ".join(f"{x} x {y}" for x, y in sorted(sizes, reverse=True)[:2])
                more = f" and {len(sizes) - 2} more" if len(sizes) > 2 else ""
                raise ScanError(
                    f"The images of this series are not all the same size ({shown} pixels"
                    f"{more}), so they do not make one volume."
                ) from exc
            raise _unreadable(
                "The DICOM series could not be read. Its files may be damaged.", exc
            ) from exc
        tags = {k: reader.GetMetaData(0, k).strip() for k in reader.GetMetaDataKeys(0)}
        placed = _at_true_positions(image, reader, notes)
        return placed, tags, notes, placed is not image
    if niftis:
        niftis.sort(key=lambda n: -n[0])
        image, notes = _read_nifti(niftis[0][1])
        return image, {}, notes, False
    raise ScanError("No DICOM images or NIfTI file were found in the zip.")


def _numbers(text: str, count: int) -> list[float] | None:
    """``count`` numbers from a DICOM tag's text (values separated by a
    backslash), or None."""
    try:
        values = [float(v) for v in text.split("\\")[:count]]
    except ValueError:
        return None
    return values if len(values) == count else None


def _at_true_positions(image: Any, reader: Any, notes: list[str]) -> Any:
    """Place a DICOM series' slices where they really are.

    ITK places a series' slices evenly from the first to the last, whatever
    their own positions: a missing slice, a slice written twice, or a series
    whose slices are closer together at one end would be read stretched or
    squashed (positions shown wrong by up to centimetres), and a series with
    no positions would get 1 mm spacing. Such a series is resampled to even
    slices from the real positions (or, with no positions, placed by its
    slice numbers, as far apart as its slice spacing gives), and ``notes``
    records what was done. A series whose slices are evenly spaced is left
    exactly as read."""
    import SimpleITK as sitk

    count = image.GetDepth()
    if count < 2:
        return image

    def tag(i: int, key: str) -> str:
        return reader.GetMetaData(i, key).strip() if reader.HasMetaDataKey(i, key) else ""

    axes = np.array(image.GetDirection(), dtype=np.float64).reshape(3, 3)
    cosines = _numbers(tag(0, "0020|0037"), 6)
    row = np.array(cosines[:3]) if cosines else axes[:, 0]
    column = np.array(cosines[3:]) if cosines else axes[:, 1]
    normal = np.cross(row, column)
    if np.linalg.norm(normal) < 0.5:
        return image
    normal /= np.linalg.norm(normal)
    positions = [_numbers(tag(i, "0020|0032"), 3) for i in range(count)]
    voxels = sitk.GetArrayFromImage(image)
    sx, sy = image.GetSpacing()[:2]

    def rebuilt(planes: np.ndarray, step: float, origin: Any) -> Any:
        out = sitk.GetImageFromArray(np.ascontiguousarray(planes))
        out.SetSpacing((sx, sy, float(step)))
        out.SetOrigin(tuple(float(o) for o in origin))
        out.SetDirection(tuple(float(v) for v in np.column_stack([row, column, normal]).ravel()))
        return out

    along = (
        np.array([float(np.dot(p, normal)) for p in positions])  # type: ignore[arg-type]
        if all(p is not None for p in positions)
        else None
    )
    if along is None or np.ptp(along) < 1e-6:
        # No positions (or all the same, as some writers leave them at 0): use
        # the order of their numbers, as far apart as their slice spacing gives.
        numbers = [_numbers(tag(i, "0020|0013"), 1) for i in range(count)]
        numbered = all(n is not None for n in numbers)
        order = np.argsort([n[0] for n in numbers], kind="stable") if numbered else np.arange(count)  # type: ignore[index]
        between = _numbers(tag(0, "0018|0088"), 1)
        thickness = _numbers(tag(0, "0018|0050"), 1)
        if between and between[0] > 0:
            step, said = abs(between[0]), "the spacing between slices they give"
        elif thickness and thickness[0] > 0:
            step, said = thickness[0], "their slice thickness"
        else:
            step, said = 1.0, "as their spacing is not known"
        notes.append(
            "The slices have no position, so they were placed in the order of their "
            f"{'numbers' if numbered else 'files'}, {step:.3g} mm apart ({said})."
        )
        return rebuilt(voxels[order], step, image.GetOrigin())

    order = np.argsort(along, kind="stable")
    gaps = np.diff(along[order])
    typical = float(np.median(gaps[gaps > 1e-6])) if (gaps > 1e-6).any() else 0.0
    if typical <= 0:
        return image
    tolerance = 0.01 * typical + 0.01
    # A slice at the position of the one before it: written twice.
    keep = [int(order[0])] + [int(order[i + 1]) for i, g in enumerate(gaps) if g > tolerance]
    twice = count - len(keep)
    at = along[keep]
    gaps = np.diff(at)
    even = bool(np.abs(gaps - typical).max() <= tolerance) if len(gaps) else True
    if not twice and even:
        return image
    if twice:
        notes.append(
            f"{twice} slice{'s' if twice > 1 else ''} at the same position as another "
            f"{'were' if twice > 1 else 'was'} left out."
        )
    first = positions[keep[0]]
    if even:
        return rebuilt(voxels[keep], float(np.mean(gaps)) if len(gaps) else typical, first)
    step = float(gaps.min())
    if (at[-1] - at[0]) / step + 1 > min(MAX_SLICES, 4 * count):
        step = typical
    slices = round((at[-1] - at[0]) / step) + 1
    # Checked before the even slices are built: a few slices far apart would
    # otherwise make a volume far over the limits first.
    _refuse_over_limits(voxels.shape[2], voxels.shape[1], slices)
    targets = at[0] + step * np.arange(slices)
    planes = np.empty((len(targets), *voxels.shape[1:]), voxels.dtype)
    filled = 0
    for j, t in enumerate(targets):
        i = int(np.clip(np.searchsorted(at, t, side="right") - 1, 0, len(at) - 2))
        w = float(np.clip((t - at[i]) / (at[i + 1] - at[i]), 0.0, 1.0))
        if min(abs(t - at[i]), abs(at[i + 1] - t)) > tolerance:
            filled += 1
        plane = (1 - w) * voxels[keep[i]].astype(np.float64) + w * voxels[keep[i + 1]]
        planes[j] = np.rint(plane) if voxels.dtype.kind in "iu" else plane
    notes.append(
        f"The slices were not evenly spaced ({gaps.min():.3g} to {gaps.max():.3g} mm apart): "
        f"they were placed at their true positions and resampled to even {step:.3g} mm "
        "slices" + (f", {filled} of them filled in from their neighbours." if filled else ".")
    )
    return rebuilt(planes, step, first)


def _read_nifti(path: str) -> tuple[Any, list[str]]:
    """A NIfTI file's volume, and notes on how it was read."""
    import SimpleITK as sitk

    notes: list[str] = []
    reader = sitk.ImageFileReader()
    reader.SetFileName(path)
    reader.SetImageIO("NiftiImageIO")
    try:
        reader.ReadImageInformation()
        _refuse_before_reading(reader)
        image = reader.Execute()
    except RuntimeError as exc:
        if "orthonormal" in str(exc):
            # A sheared or skewed grid: the file is not damaged, but its
            # geometry cannot be shown as slices, and the message says so.
            raise _unreadable(
                "This scan's grid is skewed (its axes are not at right angles), which "
                "cannot be read. Resample it to a regular grid, then upload it again.",
                exc,
            ) from exc
        raise _unreadable(
            "The NIfTI file could not be read. It may be damaged, or not a NIfTI file.", exc
        ) from exc
    missing = _missing_in_nifti(path, image)
    if image.GetDimension() == 4:
        # A series of volumes over time: use the first one, and note it.
        size = list(image.GetSize())
        image = sitk.Extract(image, [size[0], size[1], size[2], 0], [0, 0, 0, 0])
        if size[3] > 1:
            notes.append(f"The file has {size[3]} volumes: the first was used.")
    if missing is not None and missing.shape == sitk.GetArrayViewFromImage(image).shape:
        values = sitk.GetArrayFromImage(image)
        values[missing] = np.nan
        restored = sitk.GetImageFromArray(values)
        restored.CopyInformation(image)
        image = restored
    return image, notes


def _missing_in_nifti(path: str, image: Any) -> np.ndarray | None:
    """Where a NIfTI of floating-point values has no value (NaN, or an
    infinity), in its first volume, shaped as its array (z, y, x); None when
    there is none. ITK's reader gives those voxels 0, a value like any other,
    so the file's data is read again, a slice at a time."""
    import SimpleITK as sitk

    if image.GetPixelID() not in (sitk.sitkFloat32, sitk.sitkFloat64):
        return None
    reader = sitk.ImageFileReader()
    reader.SetFileName(path)
    reader.SetImageIO("NiftiImageIO")
    try:
        reader.ReadImageInformation()
        kind = {"16": "f4", "64": "f8"}.get(reader.GetMetaData("datatype").strip())
        offset = int(float(reader.GetMetaData("vox_offset")))
    except (RuntimeError, ValueError):
        return None
    if kind is None:
        return None
    x, y, z = [*image.GetSize(), 1, 1][:3]
    opener = gzip.open if path.lower().endswith(".gz") else open
    missing = np.zeros((z, y, x), dtype=bool)
    with opener(path, "rb") as f:
        order = "<" if int.from_bytes(f.read(4), "little") in (348, 540) else ">"
        dtype = np.dtype(order + kind)
        f.seek(offset)
        for k in range(z):
            plane = f.read(x * y * dtype.itemsize)
            if len(plane) < x * y * dtype.itemsize:
                return None
            missing[k] = ~np.isfinite(np.frombuffer(plane, dtype).reshape(y, x))
    return missing if missing.any() else None


def _read_dicom_file(path: str) -> Any:
    import SimpleITK as sitk

    reader = sitk.ImageFileReader()
    reader.SetFileName(path)
    reader.SetImageIO("GDCMImageIO")
    try:
        reader.ReadImageInformation()
        _refuse_before_reading(reader)
        return reader.Execute()
    except RuntimeError as exc:
        raise _unreadable(
            "The DICOM file could not be read. It may be damaged, or not a DICOM file.", exc
        ) from exc


def _unreadable(said: str, exc: Exception) -> ScanError:
    """The error shown to the person, in plain words. The reader's own message
    (an ITK error with a server path and a memory address) goes to the log
    only."""
    text = str(exc).strip().splitlines()
    logger.warning("%s (%s)", said, (text[-1] if text else "unknown error")[:300])
    return ScanError(said)


def _refuse_over_limits(x: int, y: int, z: int) -> None:
    """Refuse a volume of x by y pixels and z slices that is over a limit."""
    if z > MAX_SLICES:
        raise ScanError(
            f"The scan has {z:,} slices, more than the {MAX_SLICES:,} that can be read."
        )
    if max(x, y) > MAX_SIDE:
        raise ScanError(
            f"The scan's slices are {x:,} x {y:,} pixels, more than the {MAX_SIDE:,} "
            "across that can be read."
        )
    if x * y * z > MAX_VOXELS:
        raise ScanError(
            f"The scan has {x * y * z:,} voxels ({x} x {y} x {z}), more than the "
            f"{MAX_VOXELS:,} that can be read."
        )


def _refuse_before_reading(reader: Any, slices: int | None = None) -> None:
    """Refuse a file over the limits from its header (``reader`` has read
    only its information), because reading it decompresses every voxel at
    once, every volume of a 4D file included. ``slices``: the images of a
    DICOM series, whose first file's header is given."""
    import SimpleITK as sitk

    size = [*reader.GetSize(), 1, 1][: max(3, reader.GetDimension())]
    if slices is not None:
        size[2] = slices
    _refuse_over_limits(size[0], size[1], size[2])
    bits = re.search(r"(\d+)-bit", sitk.GetPixelIDValueAsString(reader.GetPixelID()))
    per_value = int(bits.group(1)) // 8 if bits else 8
    stored = math.prod(size) * per_value * reader.GetNumberOfComponents()
    allowed = MAX_VOXELS * BYTES_PER_VOXEL_ALLOWED
    if stored > allowed:
        raise ScanError(
            f"The scan's values take {stored / 1e9:.1f} GB as read, more than the "
            f"{allowed / 1e9:.1f} GB that can be read."
        )


def _to_scan(image: Any, tags: dict[str, str], notes: list[str], moved: bool = False) -> Scan:
    """The scan of an image as read. ``moved``: its slices were moved to even
    positions (_at_true_positions), so the grid it keeps as the file's
    (``source``) is that even grid, not the one of the uploaded files."""
    import SimpleITK as sitk

    if image.GetNumberOfComponentsPerPixel() != 1:
        raise ScanError("Colour images are not scans. Upload a CT as DICOM or NIfTI.")
    if image.GetDimension() == 2:
        image = sitk.JoinSeries(image)
    if image.GetDimension() != 3:
        raise ScanError("The file is not a 3D volume.")
    _refuse_over_limits(*image.GetSize())

    source = {
        "size": list(image.GetSize()),
        "spacing": list(image.GetSpacing()),
        "origin": list(image.GetOrigin()),
        "direction": list(image.GetDirection()),
        "orientation": sitk.DICOMOrientImageFilter.GetOrientationFromDirectionCosines(
            image.GetDirection()
        ),
        "moved_to_even_slices": moved,
    }
    try:
        # Head first: slice 0 is the highest (see the module's docstring).
        image = sitk.DICOMOrient(image, ORIENTATION)
    except RuntimeError as exc:
        raise _unreadable(
            "The scan's orientation could not be read. The file may be damaged.", exc
        ) from exc

    modality = tags.get("0008|0060") or None
    description = tags.get("0008|103e") or tags.get("0008|1030") or None
    raw = sitk.GetArrayFromImage(image)
    missing = ~np.isfinite(raw) if raw.dtype.kind == "f" else None
    if missing is not None and missing.any():
        if missing.all():
            raise ScanError("The scan has no values (every voxel is NaN).")
        # Voxels with no value (NaN), as some pipelines leave outside the body,
        # get the lowest value (air for a CT). A 0 would be in the middle of
        # the values, and would stop such a CT from being recognised as one.
        hounsfield = modality == "CT" if modality else _looks_like_ct(raw, missing)
        finite = float(raw[~missing].min())
        fill = min(finite, -1024.0) if hounsfield else finite
        raw = np.where(missing, fill, raw)
        filled = sitk.GetImageFromArray(raw)
        filled.CopyInformation(image)
        image = filled
        notes.append(
            "Some voxels had no value (NaN) and were set to "
            + (f"{fill:g} HU (air)." if hounsfield else f"the lowest value ({fill:g}).")
        )
    else:
        hounsfield = modality == "CT" if modality else _looks_like_ct(raw)
    del missing

    # Pixels must be square in the axial plane, because the editor's frames
    # are pictures with square pixels. Rare in a CT; resampled when they are
    # not.
    sx, sy, sz = image.GetSpacing()
    if abs(sx - sy) > 0.01 * min(sx, sy):
        step = min(sx, sy)
        size = [
            round(image.GetSize()[0] * sx / step),
            round(image.GetSize()[1] * sy / step),
            image.GetSize()[2],
        ]
        image = sitk.Resample(
            image, size, sitk.Transform(), sitk.sitkLinear, image.GetOrigin(),
            (step, step, sz), image.GetDirection(), float(raw.min()), image.GetPixelID(),
        )  # fmt: skip
        raw = sitk.GetArrayFromImage(image)
        normal = np.abs(np.array(source["direction"], dtype=np.float64).reshape(3, 3)[:, 2])
        taken = ("sagittal", "coronal", "axial")[int(np.argmax(normal))]
        if taken == "axial":
            notes.append("The pixels were not square and were resampled to be.")
        else:
            # The file's own slices had square pixels, but once turned to
            # axial slices, the pixels span one pixel and one slice of the
            # file, so they are generally not square.
            notes.append(
                f"The scan was taken in {taken} slices: it was turned to axial slices "
                "and resampled to square pixels."
            )

    scale: tuple[float, float] | None = None
    if raw.dtype != np.int16:
        raw, scale, note = _as_int16(raw, hounsfield)
        if note:
            notes.append(note)
    voxels = np.ascontiguousarray(raw)
    spacing = tuple(float(s) for s in image.GetSpacing())
    origin = tuple(float(o) for o in image.GetOrigin())
    return Scan(
        voxels=voxels,
        spacing=spacing,  # type: ignore[arg-type]
        origin=origin,  # type: ignore[arg-type]
        # The grid as reoriented: an oblique scan's axes are still oblique,
        # and a mask put on the exact LPI axes would land beside what was
        # drawn.
        direction=tuple(float(d) for d in image.GetDirection()),
        hounsfield=hounsfield,
        modality=modality,
        description=description,
        source=source,
        notes=notes,
        scale=scale,
    )


def _as_int16(
    raw: np.ndarray, hounsfield: bool
) -> tuple[np.ndarray, tuple[float, float] | None, str | None]:
    """The values as stored (int16), how to read them back (``scale``: slope
    and intercept, the value being stored * slope + intercept, or None when
    stored as they are), and a note about it.

    A CT keeps its Hounsfield units as whole numbers. Any other scan whose
    values are not whole numbers from -32768 to 32767 (a normalised 0 to 1,
    unsigned values above 32767) is shifted, or scaled, to fit, since rounding
    or clipping would merge its structures into one grey."""
    lo, hi = float(raw.min()), float(raw.max())
    whole = raw.dtype.kind in "iub" or all(np.array_equal(s, np.rint(s)) for s in raw)
    fits = lo >= -32768 and hi <= 32767
    if hounsfield or (whole and fits):
        note = None
        if not fits:
            note = "Some values were outside the range kept (-32768 to 32767) and were clipped."
        return np.clip(np.rint(raw), -32768, 32767).astype(np.int16), None, note
    span = f"{lo:g} to {hi:g}"
    # Keep every value exactly, all shifted by one number, when they are whole
    # and span no more than the int16 range; otherwise scale them to its
    # 65,536 steps.
    shift = whole and hi - lo <= 65535
    if shift or hi == lo:
        slope, intercept = 1.0, lo + 32768
    else:
        # A round step, with the values on whole steps of it. With exactly
        # 65,535 steps from the lowest to the highest value, 0.3 in a range of
        # 0 to 1 would fall half a step off and read 0.30001; with a round
        # step, 0.3 is 15,000 steps of 0.00002, and so is the lowest value
        # when it is a multiple of the step.
        slope = _round_step((hi - lo) / 65534)
        intercept = (math.floor(lo / slope) + 32768) * slope
    stored = np.empty(raw.shape, np.int16)
    for k, piece in enumerate(raw):  # a slice at a time: a float64 copy of all would be large
        stored[k] = np.clip(np.rint((piece.astype(np.float64) - intercept) / slope), -32768, 32767)
    if shift:
        return stored, (1.0, intercept), f"The values ({span}) were stored shifted to fit, exactly."
    step = np.format_float_positional(slope, trim="-")
    return (
        stored,
        (slope, intercept),
        f"The values ({span}) were stored scaled to keep their detail, in steps of {step}.",
    )


def _round_step(least: float) -> float:
    """The smallest of 1, 2 and 5 times a power of ten that is at least ``least``."""
    power = 10.0 ** math.floor(math.log10(least))
    for times in (1, 2, 5, 10):
        step = float(f"{times * power:.12g}")
        if step >= least:
            return step
    return 10 * power


def _looks_like_ct(voxels: np.ndarray, missing: np.ndarray | None = None) -> bool:
    """Guess whether a NIfTI volume is a CT, since a NIfTI file does not record
    its modality: values from about -1000 (air) to a few thousand (bone,
    metal) are taken as Hounsfield units. Voxels with no value (``missing``)
    are taken as air, when the others could be a body's Hounsfield units (not
    below air, and spread over more than 100)."""
    step = max(1, voxels.shape[0] // 16)
    sample = voxels[::step]
    if missing is not None:
        gaps = missing[::step]
        known = sample[~gaps]
        if known.size == 0:
            return False
        low, high = np.percentile(known, [0.1, 99.9])
        if low < -1100 or high >= 4000 or high - low < 100:
            return False
        sample = np.where(gaps, -1000, sample)
    low, high = np.percentile(sample, [1, 99])
    return bool(low < -500 and high < 4000)


def stored_direction(meta: dict[str, Any]) -> list[float]:
    """The direction cosines of a stored volume's grid (``meta`` as
    write_volume wrote it). A description whose ``version`` is below 2 gives
    DIRECTION for every scan, an oblique one included, so its grid is computed
    again from the file's own (``source``), reoriented as the volume was."""
    direction = [float(d) for d in meta.get("direction") or DIRECTION]
    source = (meta.get("source") or {}).get("direction") or []
    if int(meta.get("version") or 1) >= 2 or len(source) != 9:
        return direction
    import SimpleITK as sitk

    probe = sitk.Image([1, 1, 1], sitk.sitkUInt8)
    probe.SetDirection([float(d) for d in source])
    return [float(d) for d in sitk.DICOMOrient(probe, ORIENTATION).GetDirection()]


def default_window(scan: Scan) -> dict[str, float]:
    """The soft tissue window for a CT; for anything else, its values from the
    lowest 1% to the highest 0.1%. Cutting at the highest 1% instead would make
    small bright structures (under 1% of the voxels) as white as the body
    around them."""
    if scan.hounsfield:
        return {"center": 40.0, "width": 400.0}
    sample = scan.voxels[:: max(1, scan.voxels.shape[0] // 16)]
    low, high = (float(v) for v in np.percentile(sample, [1, 99.9]))
    return {"center": (low + high) / 2, "width": max(1.0, high - low)}


def window_to_8bit(pixels: np.ndarray, center: float, width: float) -> np.ndarray:
    """Values mapped to 0-255 through a window (centre, width), as a radiology
    viewer shows them: below the window black, above it white. Rounded down,
    and multiplied before dividing (exact where the grey is a whole number),
    exactly as the viewer draws them (frontend lib/scanVolume windowLut), so
    SAM2 and YOLO see the same picture whichever side drew the slice."""
    low = center - width / 2
    scaled = (pixels.astype(np.float64) - low) * 255.0 / max(width, 1e-6)
    return np.floor(np.clip(scaled, 0, 255)).astype(np.uint8)


def write_volume(scan: Scan, out_dir: str) -> dict[str, Any]:
    """Write the volume for the browser (gzip of int16 values, z then y then x)
    and for the workers (a .npy they can map without reading it all), its
    description, and a thumbnail. Returns the description (stored on the
    dataset as ``scan_meta``)."""
    from PIL import Image

    os.makedirs(out_dir, exist_ok=True)
    voxels = scan.voxels.astype("<i2", copy=False)
    np.save(os.path.join(out_dir, VOLUME_NPY), voxels, allow_pickle=False)
    with gzip.open(os.path.join(out_dir, VOLUME_GZ), "wb", compresslevel=3) as gz:
        for z in range(voxels.shape[0]):
            gz.write(voxels[z].tobytes())

    window = default_window(scan)
    z, y, x = scan.shape
    meta: dict[str, Any] = {
        # 2: "direction" is the stored grid's own (see stored_direction).
        "version": 2,
        "shape": [z, y, x],
        "spacing": list(scan.spacing),
        "origin": list(scan.origin),
        "orientation": ORIENTATION,
        "direction": list(scan.direction),
        "hounsfield": scan.hounsfield,
        "modality": scan.modality,
        "description": scan.description,
        "window": window,
        "presets": WINDOW_PRESETS if scan.hounsfield else [],
        "range": [int(voxels.min()), int(voxels.max())],
        "source": scan.source,
        "notes": scan.notes,
    }
    if scan.scale is not None:
        # The voxels, the window and the range are in stored values; a value
        # shown or measured is stored * slope + intercept (_as_int16).
        meta["scale"] = {"slope": scan.scale[0], "intercept": scan.scale[1]}
    with open(os.path.join(out_dir, META_JSON), "w", encoding="utf-8") as f:
        json.dump(meta, f)

    middle = window_to_8bit(voxels[z // 2], window["center"], window["width"])
    thumb = Image.fromarray(middle, mode="L")
    thumb.thumbnail((640, 640))
    thumb.convert("RGB").save(os.path.join(out_dir, "thumbnail.jpg"), "JPEG", quality=88)
    return meta
