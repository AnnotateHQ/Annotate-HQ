"""The annotation space: the picture size every shape's coordinates are stored in.

Shapes are stored in the pixels of a picture 720 pixels high, with the width
that keeps the video's or scan's aspect ratio, whatever size it is viewed at.
The 720p stream is built at exactly that size, so the editor draws on its
pixels; exports and the AI workers scale to and from it.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    # Only for the annotations: the dataset model takes its default quality
    # from this module.
    from src.models.dataset import Dataset

#: Height in pixels of the annotation space.
ANNOTATION_HEIGHT = 720
#: The HLS ladder rung (one folder of a dataset's streams) built at the
#: annotation space's size.
ANNOTATION_RUNG = f"{ANNOTATION_HEIGHT}p"


def even_scaled_width(
    height: int, source_width: int | None, source_height: int | None
) -> int | None:
    """The output width ffmpeg's ``scale=-2:height`` produces: aspect-preserving,
    rounded to an even number. None when the source dims are unknown.

    Mirrors ffmpeg's exact arithmetic (``av_rescale(H, in_w, in_h*2) * 2``):
    the half width is rounded to nearest, then doubled, which can round the
    full width up to the next even value (1080x1920 portrait gives 406, where
    rounding and then truncating gives 404).
    """
    if not source_width or not source_height or source_width <= 0 or source_height <= 0:
        return None
    return 2 * ((height * source_width + source_height) // (2 * source_height))


def coordinate_space(dataset: Dataset) -> tuple[int, int]:
    """Pixel dimensions of the stored annotation coordinates: the annotation
    space's height, with the width the transcoder produces (even_scaled_width).
    While the native size is not known, it is returned as it is."""
    nw, nh = dataset.width or 0, dataset.height or 0
    if nw <= 0 or nh <= 0:
        return nw, nh
    return even_scaled_width(ANNOTATION_HEIGHT, nw, nh) or 0, ANNOTATION_HEIGHT
