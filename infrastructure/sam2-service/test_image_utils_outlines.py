"""The image helpers: decoding images, cleaning a keyframe's mask, and a
mask's outlines."""

import base64
import hashlib
import io

import numpy as np
import pytest
from PIL import Image

from image_utils import (
    ImageUnreadable,
    clean_mask,
    decode_image,
    decode_mask,
    get_image_hash,
    image_size,
    mask_to_outlines,
    union_outlines,
)


def blank():
    return np.zeros((200, 300), dtype=bool)


def test_islands_under_the_area_go():
    mask = blank()
    mask[10:60, 10:60] = True  # 2,500
    mask[100:110, 100:110] = True  # 100
    cleaned = clean_mask(mask, 500)
    assert cleaned.sum() == 2500
    assert cleaned[105, 105] == 0


def test_with_only_islands_the_largest_stays():
    mask = blank()
    mask[10:20, 10:20] = True
    mask[100:120, 100:120] = True
    cleaned = clean_mask(mask, 500)
    assert cleaned.sum() == 400
    assert cleaned[110, 110] == 1


def test_an_empty_mask_stays_empty():
    assert clean_mask(blank(), 500).sum() == 0


def test_outlines_come_largest_first_and_keep_separate_parts():
    mask = blank()
    mask[10:30, 10:30] = True
    mask[100:190, 100:290] = True
    rings = mask_to_outlines(mask, 0.002, 100)
    assert len(rings) == 2
    assert min(p[0] for p in rings[0]) == 100


def test_a_small_part_is_dropped_unless_it_is_all_there_is():
    mask = blank()
    mask[10:60, 10:60] = True
    mask[100:105, 100:105] = True
    assert len(mask_to_outlines(mask, 0.002, 100)) == 1

    mask = blank()
    mask[100:105, 100:105] = True
    assert len(mask_to_outlines(mask, 0.002, 100)) == 1


def test_the_detail_kept_follows_the_length_of_the_outline():
    yy, xx = np.ogrid[:200, :300]
    mask = (xx - 150) ** 2 + (yy - 100) ** 2 <= 80**2
    fine = mask_to_outlines(mask, 0.002, 100)[0]
    rough = mask_to_outlines(mask, 0.02, 100)[0]
    assert len(fine) > len(rough) >= 3


def test_nothing_to_outline():
    assert mask_to_outlines(blank(), 0.002, 100) == []


def _square(x, y, side):
    return [[x, y], [x + side, y], [x + side, y + side], [x, y + side]]


def test_outlines_that_overlap_become_one():
    rings = union_outlines([_square(10, 10, 50), _square(40, 40, 50)], (200, 100), 0.002, 100)
    assert len(rings) == 1
    xs = [p[0] for p in rings[0]]
    ys = [p[1] for p in rings[0]]
    assert (min(xs), max(xs), min(ys), max(ys)) == (10, 90, 10, 90)


def test_outlines_apart_stay_apart():
    rings = union_outlines([_square(10, 10, 30), _square(100, 50, 30)], (200, 100), 0.002, 100)
    assert len(rings) == 2


def test_a_ring_with_no_area_is_left_out():
    assert union_outlines([[[1, 1], [2, 2]]], (200, 100), 0.002, 100) == []


def _picture(image: Image.Image, fmt: str) -> str:
    buf = io.BytesIO()
    image.save(buf, format=fmt)
    return base64.b64encode(buf.getvalue()).decode()


@pytest.mark.parametrize("fmt", ["JPEG", "PNG"])
def test_jpeg_and_png_pictures_are_decoded(fmt):
    data = _picture(Image.new("RGB", (5, 3), (200, 10, 10)), fmt)
    assert decode_image(data).shape == (3, 5, 3)
    assert decode_image("data:image/x;base64," + data).shape == (3, 5, 3)
    assert image_size(data) == (5, 3)


@pytest.mark.parametrize("fmt", ["GIF", "BMP", "TIFF"])
def test_other_formats_are_refused_as_unreadable(fmt):
    # The message is PIL's own; the type is what gives the picture its code.
    data = _picture(Image.new("RGB", (5, 3)), fmt)
    with pytest.raises(ImageUnreadable, match="cannot identify image file"):
        decode_image(data)
    with pytest.raises(ImageUnreadable):
        image_size(data)


def test_a_mask_picture_is_bright_inside():
    mask = Image.new("L", (4, 2), 0)
    mask.putpixel((1, 0), 255)
    mask.putpixel((3, 1), 128)
    got = decode_mask(_picture(mask, "PNG"))
    assert got.dtype == np.uint8
    assert got.tolist() == [[0, 1, 0, 0], [0, 0, 0, 1]]


def test_the_cache_key_is_a_blake2b_hash_of_the_whole_payload():
    assert get_image_hash("abc") == hashlib.blake2b(b"abc", digest_size=16).hexdigest()
