"""A CT sample's shapes as a 3D mask (NIfTI), the file radiology tools read.

Built from the sample's COCO export (the same annotations, selected the same
way): each shape is filled into its slice of a label volume, one value per
label, and the volume is put back on the scan file's own grid (its size,
spacing, origin and orientation), so the mask lines up voxel for voxel with
the NIfTI or DICOM series that was uploaded. For a series whose slices were
moved to even positions when read, the mask uses that even grid, and
labels.json says so.
"""

from __future__ import annotations

import io
import json
import math
import os
import tempfile
import zipfile
from dataclasses import dataclass
from typing import Any

import numpy as np

from src.services import scan_service
from src.services.scan_service import stored_direction


@dataclass(frozen=True)
class FilePlacement:
    """How the editor's shapes on a CT scan map onto the scan file's grid (the
    grid its 3D mask is on, mask_grid).

    The editor's slice ``frame`` is the file's slice ``times * frame + plus``,
    and a point (x, y) in editor coordinates maps through ``xy`` to that slice,
    in the file's voxels (the voxel (i, j) spans i to i+1 and j to j+1)."""

    matrix: tuple[tuple[float, float, float], tuple[float, float, float]]
    times: int
    plus: int
    size: tuple[int, int, int]  # the file's grid: x, y, slices

    def xy(self, x: float, y: float) -> tuple[float, float]:
        (a, b, c), (d, e, f) = self.matrix
        return round(a * x + b * y + c, 4), round(d * x + e * y + f, 4)

    def slice_of(self, frame: int) -> int:
        return self.times * frame + self.plus

    def editor_from_file(self) -> list[list[float]]:
        """The reverse mapping: (x, y, 1) on the file's slice to the editor's (x, y)."""
        m = np.array([*self.matrix, (0.0, 0.0, 1.0)])
        return [[round(float(v), 9) for v in row] for row in np.linalg.inv(m)[:2]]


def file_placement(meta: dict[str, Any], width: float, height: float) -> FilePlacement | None:
    """How the shapes of a CT sample, drawn in ``width`` x ``height`` editor
    coordinates on its stored (head first) slices, map onto the scan file's
    grid. None when the file's grid is not known, or when the file's slices
    are not the axial slices the editor shows (a scan stored as sagittal or
    coronal slices, where one axial outline crosses many slices)."""
    source = meta.get("source") or {}
    if len(source.get("size") or []) != 3 or len(source.get("direction") or []) != 9:
        return None
    stored = np.array(stored_direction(meta), dtype=np.float64).reshape(3, 3)
    own = np.array(source["direction"], dtype=np.float64).reshape(3, 3)
    to_file = np.diag(1 / np.array(source["spacing"], dtype=np.float64)) @ np.linalg.inv(own)
    # A stored voxel index (x, y, z) is the file's a @ index + b (voxel centres).
    a = to_file @ stored @ np.diag(np.array(meta["spacing"], dtype=np.float64))
    b = to_file @ (np.array(meta["origin"], dtype=np.float64) - np.array(source["origin"]))
    off = 1e-3 * float(np.abs(a).max())
    if max(abs(a[0, 2]), abs(a[1, 2]), abs(a[2, 0]), abs(a[2, 1])) > off:
        return None
    if abs(abs(a[2, 2]) - 1) > 1e-3 or abs(b[2] - round(b[2])) > 1e-3:
        return None
    _slices, rows, columns = (int(n) for n in meta["shape"])
    # Editor coordinates to stored voxels (corners), then to the file's.
    scale = np.diag([columns / width, rows / height])
    plane = a[:2, :2] @ scale
    shift = b[:2] + 0.5 - a[:2, :2] @ np.array([0.5, 0.5])
    return FilePlacement(
        matrix=(
            (float(plane[0, 0]), float(plane[0, 1]), float(shift[0])),
            (float(plane[1, 0]), float(plane[1, 1]), float(shift[1])),
        ),
        times=round(float(a[2, 2])),
        plus=round(float(b[2])),
        size=tuple(int(n) for n in source["size"]),  # type: ignore[arg-type]
    )


def place_on_file_grid(coco: dict[str, Any], placement: FilePlacement) -> None:
    """Move a CT sample's COCO, built in the editor's coordinates, onto the
    scan file's grid (in place). Each image's frame_number becomes the file's
    slice (editor_slice keeps the editor's slice number, from 1), its size
    becomes the file's, and every outline, box, point and slice range is
    converted with it."""
    width, height, _slices = placement.size
    for image in coco.get("images", []):
        frame = int(image["frame_number"])
        image.update(
            frame_number=placement.slice_of(frame),
            editor_slice=frame + 1,
            width=width,
            height=height,
        )
    (a, b, _c), (d, e, _f) = placement.matrix
    stretch = abs(a * e - b * d)
    for ann in coco.get("annotations", []):
        if isinstance(ann.get("segmentation"), list):
            ann["segmentation"] = [
                [v for i in range(0, len(ring) - 1, 2) for v in placement.xy(ring[i], ring[i + 1])]
                for ring in ann["segmentation"]
            ]
        if ann.get("keypoints"):
            x, y = placement.xy(ann["keypoints"][0], ann["keypoints"][1])
            ann["keypoints"] = [x, y, *ann["keypoints"][2:]]
            ann["bbox"] = [x - 1, y - 1, 2, 2]
        elif ann.get("bbox") and len(ann["bbox"]) == 4:
            x, y, w, h = ann["bbox"]
            (x0, y0), (x1, y1) = placement.xy(x, y), placement.xy(x + w, y + h)
            ann["bbox"] = [
                min(x0, x1),
                min(y0, y1),
                round(abs(x1 - x0), 4),
                round(abs(y1 - y0), 4),
            ]
            if ann.get("area"):
                ann["area"] = round(ann["area"] * stretch, 4)
        for key in ("frame_start", "frame_end"):
            if isinstance(ann.get(key), int):
                ann[key] = placement.slice_of(ann[key])
        if isinstance(ann.get("frame_start"), int) and isinstance(ann.get("frame_end"), int):
            low, high = sorted((ann["frame_start"], ann["frame_end"]))
            ann["frame_start"], ann["frame_end"] = low, high


def label_volume(coco: dict[str, Any], meta: dict[str, Any]) -> np.ndarray:
    """Fill the shapes of a COCO export into a volume (z, y, x) on the scan's
    LPS grid. Each voxel gets the category id of the last shape covering it,
    and 0 elsewhere. Polygons are filled; a box with no outline is filled as a
    box; points and texts have no area and are left out."""
    slices, rows, columns = (int(n) for n in meta["shape"])
    volume = np.zeros((slices, rows, columns), dtype=np.uint16)
    images = {
        img["id"]: (int(img["frame_number"]), float(img["width"]), float(img["height"]))
        for img in coco.get("images", [])
        if img.get("frame_number") is not None
    }
    for ann in coco.get("annotations", []):
        where = images.get(ann.get("image_id"))
        value = int(ann.get("category_id") or 0)
        if where is None or value <= 0:
            continue
        frame, width, height = where
        if not 0 <= frame < slices or width <= 0 or height <= 0:
            continue
        sx, sy = columns / width, rows / height
        rings: list[list[tuple[float, float]]] = []
        segmentation = ann.get("segmentation")
        if isinstance(segmentation, list):
            for ring in segmentation:
                if isinstance(ring, list) and len(ring) >= 6:
                    rings.append(
                        [(ring[i] * sx, ring[i + 1] * sy) for i in range(0, len(ring) - 1, 2)]
                    )
        if not rings and ann.get("bbox") and ann.get("area", 1):
            x, y, w, h = (float(v) for v in ann["bbox"][:4])
            if w > 0 and h > 0:
                x0, y0, x1, y1 = x * sx, y * sy, (x + w) * sx, (y + h) * sy
                rings.append([(x0, y0), (x1, y0), (x1, y1), (x0, y1)])
        for points in rings:
            fill_polygon(volume[frame], points, value)
    return volume


def fill_polygon(plane: np.ndarray, points: list[tuple[float, float]], value: int) -> None:
    """Fill the voxels of ``plane`` whose centres lie inside a polygon (given
    in voxel units, the voxel (c, r) spanning c..c+1 and r..r+1), by the
    even-odd rule. For each row, it finds where the outline crosses the row's
    centre line and fills the voxel centres between each pair of crossings."""
    rows, columns = plane.shape
    xs = np.array([p[0] for p in points], dtype=np.float64)
    ys = np.array([p[1] for p in points], dtype=np.float64)
    xn, yn = np.roll(xs, -1), np.roll(ys, -1)
    first = max(0, int(np.floor(ys.min() - 0.5)))
    last = min(rows - 1, int(np.ceil(ys.max())))
    for r in range(first, last + 1):
        yc = r + 0.5
        # Half-open, so a vertex on the line is counted once.
        crossing = ((ys <= yc) & (yn > yc)) | ((yn <= yc) & (ys > yc))
        if not crossing.any():
            continue
        x0, y0, x1, y1 = xs[crossing], ys[crossing], xn[crossing], yn[crossing]
        at = np.sort(x0 + (yc - y0) * (x1 - x0) / (y1 - y0))
        for left, right in zip(at[0::2], at[1::2], strict=False):
            c0 = max(0, int(np.ceil(left - 0.5)))
            c1 = min(columns, int(np.ceil(right - 0.5)))
            if c1 > c0:
                plane[r, c0:c1] = value


def mask_nifti(volume: np.ndarray, meta: dict[str, Any]) -> bytes:
    """The label volume as a .nii.gz, on the scan file's own grid."""
    import SimpleITK as sitk

    image = sitk.GetImageFromArray(volume)
    image.SetSpacing([float(s) for s in meta["spacing"]])
    image.SetOrigin([float(o) for o in meta["origin"]])
    # The grid the volume is stored on (head first, with an oblique scan's tilt).
    image.SetDirection(stored_direction(meta))
    source = meta.get("source") or {}
    size = source.get("size") or []
    if len(size) == 3 and len(source.get("direction") or []) == 9:
        reference = sitk.Image([int(n) for n in size], sitk.sitkUInt16)
        reference.SetSpacing([float(s) for s in source["spacing"]])
        reference.SetOrigin([float(o) for o in source["origin"]])
        reference.SetDirection([float(d) for d in source["direction"]])
        image = sitk.Resample(
            image, reference, sitk.Transform(), sitk.sitkNearestNeighbor, 0, sitk.sitkUInt16
        )
    with tempfile.TemporaryDirectory(prefix="mask-") as tmp:
        path = os.path.join(tmp, "mask.nii.gz")
        sitk.WriteImage(image, path, useCompression=True)
        with open(path, "rb") as f:
            return f.read()


def mask_grid(meta: dict[str, Any]) -> dict[str, Any]:
    """The grid the mask is written on (mask_nifti): the scan file's own grid,
    or the stored grid when the file's is not known."""
    source = meta.get("source") or {}
    if len(source.get("size") or []) == 3 and len(source.get("direction") or []) == 9:
        size, spacing = [int(n) for n in source["size"]], source["spacing"]
        origin, direction = source["origin"], source["direction"]
    else:
        size, spacing = [int(n) for n in meta["shape"]][::-1], meta["spacing"]
        origin, direction = meta["origin"], stored_direction(meta)
    return {
        "size": size,
        "spacing_mm": [float(s) for s in spacing],
        "origin_mm": [float(o) for o in origin],
        "direction": [float(d) for d in direction],
        "moved_to_even_slices": bool(source.get("moved_to_even_slices")),
    }


def _grid_note(meta: dict[str, Any]) -> str:
    grid = mask_grid(meta)
    if not grid["moved_to_even_slices"]:
        return "The mask is on the grid of the uploaded scan (grid)."
    slices, step = grid["size"][2], grid["spacing_mm"][2]
    return (
        "When the scan was read, its slices were moved to even positions (see the "
        f"dataset's note). The mask is on that even grid ({slices} slices, {step:g} mm "
        "apart, given in grid), not on the grid of the uploaded files."
    )


class MaskTooLarge(ValueError):
    """The scan's grids are larger than any scan that can be read."""


def check_grids(meta: dict[str, Any]) -> None:
    """Refuse (MaskTooLarge) a scan whose stored grid or file grid is over the
    limits on what is read (scan_service.MAX_*): the mask is built as whole
    volumes on both, in memory. The stored grid may be wider than the file's
    (its pixels made square), so only its slices and voxels are checked."""
    limits = scan_service
    try:
        slices, rows, columns = (int(n) for n in meta["shape"])
        size = [int(n) for n in (meta.get("source") or {}).get("size") or [columns, rows, slices]]
    except (KeyError, TypeError, ValueError) as exc:
        raise MaskTooLarge("This scan's description is incomplete.") from exc
    stored_ok = slices <= limits.MAX_SLICES and slices * rows * columns <= limits.MAX_VOXELS
    file_ok = (
        len(size) == 3
        and size[2] <= limits.MAX_SLICES
        and max(size[0], size[1]) <= limits.MAX_SIDE
        and size[0] * size[1] * size[2] <= limits.MAX_VOXELS
    )
    if not (stored_ok and file_ok):
        raise MaskTooLarge("This scan is too large for a 3D mask to be made.")


def label_volumes(coco: dict[str, Any], meta: dict[str, Any]) -> dict[int, dict[str, Any]]:
    """Each label's volume in mL and its number of slices, counted as the
    editor's Volumes list counts them: the voxels whose centre is inside the
    label's outlines, slice by slice, on the stored grid. Each label is counted
    on its own, so a voxel inside outlines of two labels counts for each. Keyed
    by category id; labels with no outline are left out."""
    slices, rows, columns = (int(n) for n in meta["shape"])
    sx, sy, sz = (float(v) for v in meta["spacing"])
    voxel_ml = sx * sy * sz / 1000
    images = {
        img["id"]: (int(img["frame_number"]), float(img["width"]), float(img["height"]))
        for img in coco.get("images", [])
        if img.get("frame_number") is not None
    }
    rings: dict[int, dict[int, list[list[tuple[float, float]]]]] = {}
    for ann in coco.get("annotations", []):
        where = images.get(ann.get("image_id"))
        value = int(ann.get("category_id") or 0)
        segmentation = ann.get("segmentation")
        if where is None or value <= 0 or not isinstance(segmentation, list):
            continue
        frame, width, height = where
        if not 0 <= frame < slices or width <= 0 or height <= 0:
            continue
        kx, ky = columns / width, rows / height
        for ring in segmentation:
            if isinstance(ring, list) and len(ring) >= 6:
                points = [(ring[i] * kx, ring[i + 1] * ky) for i in range(0, len(ring) - 1, 2)]
                rings.setdefault(value, {}).setdefault(frame, []).append(points)
    volumes = {}
    for value, frames in rings.items():
        count = 0
        for outlines in frames.values():
            plane = np.zeros((rows, columns), dtype=np.uint8)
            for points in outlines:
                fill_polygon(plane, points, 1)
            count += int(np.count_nonzero(plane))
        volumes[value] = {"volume_ml": round(count * voxel_ml, 3), "slices": len(frames)}
    return volumes


def view_spacing(plane: str | None, spacing: list[float]) -> tuple[float, float]:
    """The spacing across a view's columns, then its rows (the editor's
    viewSpacing): x and y on an axial slice, x and the slice on a coronal
    plane, y and the slice on a sagittal plane."""
    sx, sy, sz = spacing
    if plane == "coronal":
        return sx, sz
    if plane == "sagittal":
        return sy, sz
    return sx, sy


def ellipse_values(
    volume: np.ndarray, plane: str | None, z: int, a: list[float], b: list[float]
) -> np.ndarray | None:
    """The stored values of the voxels whose centre is inside the ellipse in
    the box from ``a`` to ``b`` on a view (the editor's ellipseStats), or None
    when the plane is outside the scan or no voxel's centre is inside."""
    nz, ny, nx = volume.shape
    cols, rows, planes = {"coronal": (nx, nz, ny), "sagittal": (ny, nz, nx)}.get(
        plane or "", (nx, ny, nz)
    )
    if not 0 <= z < planes:
        return None
    cx, cy = (a[0] + b[0]) / 2, (a[1] + b[1]) / 2
    rx, ry = abs(b[0] - a[0]) / 2, abs(b[1] - a[1]) / 2
    if rx == 0 or ry == 0:
        return None
    x0, x1 = max(0, math.floor(cx - rx)), min(cols - 1, math.ceil(cx + rx))
    y0, y1 = max(0, math.floor(cy - ry)), min(rows - 1, math.ceil(cy + ry))
    if x1 < x0 or y1 < y0:
        return None
    # Only the box around the ellipse is read from the file.
    if plane == "coronal":
        box = volume[y0 : y1 + 1, z, x0 : x1 + 1]
    elif plane == "sagittal":
        box = volume[y0 : y1 + 1, x0 : x1 + 1, z]
    else:
        box = volume[z, y0 : y1 + 1, x0 : x1 + 1]
    ys, xs = np.mgrid[y0 : y1 + 1, x0 : x1 + 1]
    inside = ((xs + 0.5 - cx) / rx) ** 2 + ((ys + 0.5 - cy) / ry) ** 2 <= 1
    values = np.asarray(box, dtype=np.float64)[inside]
    return values if values.size else None


def measure_rows(
    measures: list[dict[str, Any]], meta: dict[str, Any], volume_path: str | None
) -> list[dict[str, Any]]:
    """The measurements for measurements.json, each with its figures: a length
    in mm, an angle in degrees, an ellipse's mean, spread, lowest and highest
    value (real values: in HU for a CT) and its area in mm². An ellipse's
    values are read from the stored volume at ``volume_path``; without it they
    are left out."""
    spacing = [float(v) for v in meta["spacing"]]
    scale = meta.get("scale") or {}
    slope, intercept = float(scale.get("slope", 1)), float(scale.get("intercept", 0))
    volume = None
    if volume_path and os.path.exists(volume_path):
        volume = np.load(volume_path, mmap_mode="r")
    place = {None: "slice", "coronal": "row", "sagittal": "column"}
    rows = []
    for m in measures:
        plane, kind, points = m["plane"], m["kind"], m["points"]
        row: dict[str, Any] = {
            "kind": kind,
            "view": plane or "axial",
            place[plane]: int(m["z"]) + 1,
            "points": points,
            "by": m.get("by"),
        }
        kx, ky = view_spacing(plane, spacing)

        def mm(p: list[float], q: list[float], kx: float = kx, ky: float = ky) -> tuple:
            return (q[0] - p[0]) * kx, (q[1] - p[1]) * ky

        if kind == "length":
            row["length_mm"] = round(math.hypot(*mm(points[0], points[1])), 2)
        elif kind == "angle":
            (ux, uy), (vx, vy) = mm(points[1], points[0]), mm(points[1], points[2])
            nu, nv = math.hypot(ux, uy), math.hypot(vx, vy)
            cos = (ux * vx + uy * vy) / (nu * nv) if nu and nv else 1.0
            row["angle_deg"] = round(math.degrees(math.acos(min(1.0, max(-1.0, cos)))), 2)
        else:
            a, b = points
            row["area_mm2"] = round(
                math.pi * abs(b[0] - a[0]) / 2 * kx * abs(b[1] - a[1]) / 2 * ky, 2
            )
            values = None if volume is None else ellipse_values(volume, plane, int(m["z"]), a, b)
            if values is not None:
                row.update(
                    mean=round(float(values.mean()) * slope + intercept, 2),
                    sd=round(float(values.std()) * abs(slope), 2),
                    min=round(float(values.min()) * slope + intercept, 2),
                    max=round(float(values.max()) * slope + intercept, 2),
                    voxels=int(values.size),
                    unit="HU" if meta.get("hounsfield") else None,
                )
        rows.append(row)
    return rows


def stored_grid(meta: dict[str, Any]) -> dict[str, Any]:
    """The grid the scan is stored on and the editor shows (head first), the
    one measurements are made on."""
    return {
        "size": [int(n) for n in meta["shape"]][::-1],
        "spacing_mm": [float(s) for s in meta["spacing"]],
        "origin_mm": [float(o) for o in meta["origin"]],
        "direction": [float(d) for d in stored_direction(meta)],
    }


def mask_zip(
    coco: dict[str, Any],
    meta: dict[str, Any],
    stem: str,
    measures: list[dict[str, Any]] | None = None,
    volume_path: str | None = None,
) -> bytes:
    """A zip of the mask (``<stem>_labels.nii.gz``), ``labels.json``, which
    maps each mask value to its label with the label's volume, and
    ``measurements.json``, the lengths, angles and ellipses measured on the
    sample (``measures``: kind, plane, z, points and "by", the author's name)."""
    check_grids(meta)
    nifti = mask_nifti(label_volume(coco, meta), meta)
    volumes = label_volumes(coco, meta)
    labels = {
        # Shape labels only: an event's slice marks and texts have no area, so
        # they are never in a mask.
        "values": [
            {
                "value": int(c["id"]),
                "label": c.get("name"),
                **volumes.get(int(c["id"]), {"volume_ml": 0.0, "slices": 0}),
            }
            for c in coco.get("categories", [])
            if c.get("supercategory", "shape") == "shape" and not c.get("free_text")
        ],
        "note": (
            "0 is no label. Where shapes overlap, the voxel goes to the one drawn last "
            "(a final-set shape counts as drawn when the last shape it was built from "
            "was). " + _grid_note(meta) + " volume_ml counts the voxels whose centre is "
            "inside the label's outlines, on the scan as stored, each label on its own: "
            "a voxel inside outlines of two labels counts for each, so the volumes can "
            "add up to more than the mask has."
        ),
        "grid": mask_grid(meta),
    }
    unit = " (HU)" if meta.get("hounsfield") else ""
    measurements = {
        "measurements": measure_rows(measures or [], meta, volume_path),
        "note": (
            "Lengths, angles and ellipses measured on the scan's views by the people "
            "working on this sample. Slices, rows and columns are numbered from 1. Points "
            "are in voxels of the view, from its top left corner, column then row: x and "
            "y on an axial slice, x and the slice on a coronal plane, y and the slice on "
            "a sagittal plane, on the stored grid (grid). An ellipse's mean, sd, min and "
            f"max{unit} are of the voxels whose centre is inside it."
        ),
        "grid": stored_grid(meta),
    }
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr(f"{stem}_labels.nii.gz", nifti)
        z.writestr("labels.json", json.dumps(labels, indent=2))
        z.writestr("measurements.json", json.dumps(measurements, indent=2))
    return out.getvalue()
