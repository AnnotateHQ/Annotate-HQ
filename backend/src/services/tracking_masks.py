"""Shapes as masks, for the tracking worker: what the AI service is seeded with,
and how much two shapes overlap. Masks are drawn here, not decoded from
anything uploaded: the only pictures read here are masks the AI service made."""

import base64
import io
from collections.abc import Iterable, Sequence

from PIL import Image, ImageChops, ImageDraw

Ring = Sequence[Sequence[float]]


def draw_rings(rings: Iterable[Ring], scale: float, size: tuple[int, int]) -> Image.Image:
    """Draw filled outlines, scaled by ``scale``, on a black picture of
    ``size``: the same mask the editor makes (finetuneCapture.rasterizeMask)."""
    mask = Image.new("L", size, 0)
    pen = ImageDraw.Draw(mask)
    for ring in rings:
        if len(ring) >= 3:
            pen.polygon([(p[0] * scale, p[1] * scale) for p in ring], fill=255)
    return mask


def to_png(mask: Image.Image) -> str:
    buffer = io.BytesIO()
    mask.save(buffer, "PNG")
    return base64.b64encode(buffer.getvalue()).decode("ascii")


def from_png(data: str) -> Image.Image:
    with Image.open(io.BytesIO(base64.b64decode(data)), formats=["PNG"]) as picture:
        return picture.convert("L")


def area(mask: Image.Image) -> int:
    return mask.histogram()[255]


def overlap_numbers(one: Image.Image, other: Image.Image) -> tuple[int, int, int]:
    """Pixels two masks share, and the pixels of each."""
    if one.size != other.size:
        other = other.resize(one.size, Image.Resampling.NEAREST)
    return area(ImageChops.multiply(one, other)), area(one), area(other)


def overlap_share(one: Image.Image, other: Image.Image) -> float:
    """The pixels two masks share, as a fraction of the smaller mask. 0 when
    one is empty."""
    shared, first, second = overlap_numbers(one, other)
    smaller = min(first, second)
    if smaller == 0:
        return 0.0
    return shared / smaller


#: Largest size, in pixels, at which two shapes are drawn for comparison.
_COMPARE_SIDE = 1024


def share_inside(one: Sequence[Ring], other: Sequence[Ring]) -> float:
    """The fraction of the smaller of two shapes that lies inside the other.

    Both are drawn over the smaller shape's bounding box only, which contains
    everything they share, so a small piece beside a large shape is measured
    as precisely as two large shapes. 0 when they do not meet."""
    small, large = (one, other) if rings_area(one) <= rings_area(other) else (other, one)
    box = box_of(small)
    if box is None:
        return 0.0
    x0, y0, x1, y1 = box
    scale = min(1.0, _COMPARE_SIDE / max(x1 - x0, y1 - y0, 1))
    size = (int((x1 - x0) * scale) + 2, int((y1 - y0) * scale) + 2)

    def drawn(rings: Sequence[Ring]) -> Image.Image:
        moved = [[(p[0] - x0, p[1] - y0) for p in ring] for ring in rings]
        return draw_rings(moved, scale, size)

    shared, own, _ = overlap_numbers(drawn(small), drawn(large))
    return shared / own if own else 0.0


def ring_area(ring: Ring) -> float:
    """The area an outline encloses, by the shoelace formula."""
    twice = 0.0
    for i, point in enumerate(ring):
        after = ring[(i + 1) % len(ring)]
        twice += point[0] * after[1] - after[0] * point[1]
    return abs(twice) / 2


def rings_area(rings: Iterable[Ring]) -> float:
    return sum(ring_area(ring) for ring in rings)


def box_of(rings: Iterable[Ring]) -> tuple[float, float, float, float] | None:
    """The bounding box of some outlines, or None if they have no points."""
    xs = [p[0] for ring in rings for p in ring]
    ys = [p[1] for ring in rings for p in ring]
    if not xs:
        return None
    return min(xs), min(ys), max(xs), max(ys)
