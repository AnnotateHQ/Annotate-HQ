"""Turning TotalSegmentator's masks into outlines: every piece is kept, a voxel
is inside an outline exactly when its centre is, and structures are outlined
slice by slice."""

import numpy as np
from matplotlib.path import Path  # TotalSegmentator brings matplotlib

from outlines import slice_outlines, volume_outlines


def _inside(outline, x: float, y: float) -> bool:
    return Path(np.array(outline)).contains_point((x, y))


def _filled(outlines, shape) -> np.ndarray:
    """The voxels whose centre is inside an outline."""
    rows, cols = shape
    out = np.zeros(shape, bool)
    for y in range(rows):
        for x in range(cols):
            out[y, x] = any(_inside(o, x + 0.5, y + 0.5) for o in outlines)
    return out


def test_a_piece_comes_back_as_the_voxels_it_covers():
    mask = np.zeros((12, 14), bool)
    mask[2:9, 3:11] = True
    mask[5:7, 1:3] = True
    outlines = slice_outlines(mask)
    assert len(outlines) == 1
    assert np.array_equal(_filled(outlines, mask.shape), mask)


def test_every_piece_is_kept_however_small():
    mask = np.zeros((10, 10), bool)
    mask[1:6, 1:6] = True
    mask[8, 8] = True  # one voxel
    mask[0, 8:10] = True  # two in a row
    outlines = slice_outlines(mask)
    assert len(outlines) == 3
    # Largest first.
    assert len(outlines[0]) >= 4
    assert np.array_equal(_filled(outlines, mask.shape), mask)


def test_a_hole_is_filled_as_a_shape_has_none():
    mask = np.zeros((9, 9), bool)
    mask[1:8, 1:8] = True
    mask[4, 4] = False
    filled = _filled(slice_outlines(mask), mask.shape)
    expected = mask.copy()
    expected[4, 4] = True
    assert np.array_equal(filled, expected)


def test_an_empty_slice_has_no_outline():
    assert slice_outlines(np.zeros((5, 5), bool)) == []


def test_each_structure_slice_by_slice():
    labels = np.zeros((4, 6, 6), np.uint8)
    labels[1, 1:3, 1:3] = 5  # liver on slice 1
    labels[2, 1:3, 1:3] = 5  # and 2
    labels[2, 4:6, 4:6] = 1  # spleen on slice 2
    out = volume_outlines(labels, {5: "liver", 1: "spleen", 2: "kidney_right"})
    assert sorted(out["liver"]) == [1, 2]
    assert list(out["spleen"]) == [2]
    assert out["kidney_right"] == {}
