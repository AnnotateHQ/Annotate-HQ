"""TotalSegmentator's masks as the outlines Annotate HQ keeps.

A shape in Annotate HQ is one outline on one slice (no holes), so each piece
of a structure on a slice becomes one outline. Every piece is kept, however
small, because the service never filters the model's output. A hole inside a
piece (a vessel in the liver) is filled, as a shape has no holes.

The outlines are in voxel-edge units (voxel (x, y) spans x..x+1, y..y+1), the
units in which the mask export reads shapes back (backend scan_export). Each
outline runs a quarter of a voxel inside the edge of the piece, so a voxel is
inside the outline exactly when its centre is, and a piece of a single voxel
still gets an outline.
"""

from collections.abc import Callable

import cv2
import numpy as np

#: The maximum number of points in a shape (see backend schemas/annotation.py).
MAX_POINTS = 6000


def slice_outlines(mask: np.ndarray) -> list[list[list[float]]]:
    """Return the outlines of one slice's mask (rows, columns), largest first."""
    if not mask.any():
        return []
    # Upsample by two: a piece's outline then runs through the centres of the
    # half-voxels along its edge, a quarter of a voxel inside it.
    fine = np.repeat(np.repeat(mask.astype(np.uint8), 2, axis=0), 2, axis=1)
    contours, _ = cv2.findContours(fine, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    contours = sorted(contours, key=cv2.contourArea, reverse=True)
    outlines = []
    for contour in contours:
        if len(contour) > MAX_POINTS:
            # Simplify to fewer points, staying within a quarter of a voxel of
            # the outline.
            contour = cv2.approxPolyDP(contour, 0.5, True)
        # Every piece is at least a 2 x 2 block of half-voxels, so it has at
        # least 4 corners.
        points = contour.reshape(-1, 2).astype(np.float64)
        outlines.append(((points + 0.5) / 2).round(3).tolist())
    return outlines


def volume_outlines(
    labels: np.ndarray,
    wanted: dict[int, str],
    on_step: Callable[[int, int], None] | None = None,
) -> dict[str, dict[int, list[list[list[float]]]]]:
    """Return the outlines of each wanted structure ({class id: name}), slice
    by slice: {name: {slice: [outline, ...]}}. ``labels`` is the multilabel
    volume (slices, rows, columns). ``on_step(done, total)`` is called after
    each structure, to report the job's progress."""
    out: dict[str, dict[int, list[list[list[float]]]]] = {}
    for done, (class_id, name) in enumerate(wanted.items(), 1):
        found = labels == class_id
        per_slice: dict[int, list[list[list[float]]]] = {}
        for z in np.flatnonzero(found.any(axis=(1, 2))):
            outlines = slice_outlines(found[z])
            if outlines:
                per_slice[int(z)] = outlines
        out[name] = per_slice
        if on_step is not None:
            on_step(done, len(wanted))
    return out
