"""Pure image/mask conversion helpers for the SAM2 service.

No global state, no model and no Flask: only base64, ndarray, mask and polygon
conversions, kept apart from the routes, models and pools so they can be
reasoned about and tested in isolation.
"""

import base64
import hashlib
import io

import cv2
import numpy as np
from PIL import Image

from error_codes import BAD_IMAGE, IMAGE_TOO_LARGE


def get_image_hash(image_data: str) -> str:
    """Return a hash of a whole base64 image, the key of the predictor's
    embedding cache.

    The whole payload is hashed because frames of a still shot can share a
    long identical prefix, and a hash of only a prefix would return the old
    frame's embedding for the new frame. Hashing costs about 2 ms per
    megabyte, against seconds for an embedding.
    """
    return hashlib.blake2b(image_data.encode(), digest_size=16).hexdigest()


# A 4K frame is about 8.3 MP, and no legitimate request sends more than a video
# frame. PIL's own decompression-bomb guard only triggers near 180 MP, far too
# late for a service that immediately builds the full RGB array (3 bytes/px).
MAX_IMAGE_PIXELS = 32_000_000


class ImageUnreadable(ValueError):
    """A picture that is not valid base64, not a JPEG or PNG, or damaged. The
    message is the decoder's own."""


class ImageTooLarge(ValueError):
    """A picture over MAX_IMAGE_PIXELS (or over the decoder's own guard against
    decompression bombs)."""


def image_error_code(exc: BaseException) -> str | None:
    """The error code (error_codes) for a picture that could not be used, or
    None when ``exc`` is not about the picture."""
    if isinstance(exc, ImageTooLarge):
        return IMAGE_TOO_LARGE
    if isinstance(exc, ImageUnreadable):
        return BAD_IMAGE
    return None


def _open(image_data: str) -> Image.Image:
    """Open a base64 image (optionally a data URL), reading only its header.

    JPEG and PNG are the formats the editor and the backend send, and the only
    ones read. Raises ImageTooLarge for images over MAX_IMAGE_PIXELS, before
    any pixel data is expanded, and ImageUnreadable when the data cannot be
    decoded.
    """
    if "," in image_data:
        image_data = image_data.split(",", 1)[1]
    try:
        image = Image.open(io.BytesIO(base64.b64decode(image_data)), formats=["JPEG", "PNG"])
    except Image.DecompressionBombError as exc:
        raise ImageTooLarge(str(exc)) from exc
    # binascii.Error (bad base64) is a ValueError, and PIL's
    # UnidentifiedImageError an OSError.
    except (ValueError, OSError) as exc:
        raise ImageUnreadable(str(exc)) from exc
    if image.width * image.height > MAX_IMAGE_PIXELS:
        raise ImageTooLarge(f"image too large: {image.width}x{image.height}")
    return image


def _pixels(image: Image.Image, mode: str) -> np.ndarray:
    """The picture's pixels in ``mode``. Raises ImageUnreadable when the data
    is damaged, which shows only once the pixels are read (a truncated file,
    for example)."""
    try:
        return np.array(image.convert(mode))
    except (ValueError, OSError) as exc:
        raise ImageUnreadable(str(exc)) from exc


def image_size(image_data: str) -> tuple[int, int]:
    """Return (width, height) of a base64 image, read from its header. This is
    cheap enough to run over every frame of a clip before deciding whether the
    clip fits in memory."""
    image = _open(image_data)
    return image.width, image.height


def decode_image(image_data: str) -> np.ndarray:
    """Decode a base64 image to an RGB array (height, width, 3)."""
    return _pixels(_open(image_data), "RGB")


def decode_mask(image_data: str) -> np.ndarray:
    """Decode a base64 mask image to a 0/1 array (height, width). Pixels
    brighter than 127 are inside the mask."""
    return (_pixels(_open(image_data), "L") > 127).astype(np.uint8)


def _to_255(mask: np.ndarray) -> np.ndarray:
    """The mask as uint8, 255 inside. A 0/1 or boolean mask is converted
    without the 8-byte-per-pixel copy that multiplying it by 255 would make."""
    if mask.dtype == np.bool_ or np.issubdtype(mask.dtype, np.integer):
        return mask.astype(np.uint8) * np.uint8(255)
    return (mask * 255).astype(np.uint8)


def encode_mask(mask: np.ndarray) -> str:
    """Encode a boolean/0-1 mask as a base64 PNG (grayscale)."""
    mask_uint8 = _to_255(mask)
    image = Image.fromarray(mask_uint8, mode="L")
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return base64.b64encode(buffer.getvalue()).decode("utf-8")


def clean_mask(mask: np.ndarray, min_area: float) -> np.ndarray:
    """Return the mask without its connected regions smaller than min_area. If
    every region is smaller, only the largest one is kept."""
    binary = mask.astype(np.uint8)
    count, labels, stats, _ = cv2.connectedComponentsWithStats(binary, connectivity=8)
    if count <= 1:
        return binary
    areas = stats[1:, cv2.CC_STAT_AREA]
    kept = [i + 1 for i, area in enumerate(areas) if area >= min_area]
    if not kept:
        kept = [int(np.argmax(areas)) + 1]
    return np.isin(labels, kept).astype(np.uint8)


def mask_to_outlines(mask: np.ndarray, epsilon_factor: float, min_area: float) -> list:
    """Return the outlines of a mask the way propagation draws them, largest
    first.

    Each outline is simplified in proportion to its length (epsilon_factor
    times its perimeter). Parts smaller than min_area are dropped as noise,
    unless the mask has nothing else."""
    mask_uint8 = _to_255(mask)
    contours, _ = cv2.findContours(mask_uint8, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    large = [c for c in contours if cv2.contourArea(c) >= min_area] or list(contours)
    large.sort(key=cv2.contourArea, reverse=True)
    polygons = []
    for contour in large:
        epsilon = epsilon_factor * cv2.arcLength(contour, True)
        simplified = cv2.approxPolyDP(contour, epsilon, True)
        if len(simplified) >= 3:
            polygons.append(simplified.reshape(-1, 2).tolist())
    return polygons


def union_outlines(
    rings: list, size: tuple[int, int], epsilon_factor: float, min_area: float
) -> list:
    """Return the outlines of the area the rings cover together, in an image of
    ``size`` (width, height). Overlapping rings become one outline. This joins
    shapes of one label that lie one inside the other."""
    width, height = size
    mask = np.zeros((height, width), dtype=np.uint8)
    for ring in rings:
        if len(ring) >= 3:
            cv2.fillPoly(mask, [np.rint(np.array(ring, dtype=np.float64)).astype(np.int32)], 1)
    return mask_to_outlines(mask, epsilon_factor, min_area)


def mask_to_polygons(
    mask: np.ndarray, simplify_tolerance: float = 2.0, min_area: int = 100
) -> list:
    """Convert a mask to simplified polygon rings (largest first), dropping
    contours smaller than min_area and any with fewer than 3 points."""
    mask_uint8 = _to_255(mask)
    contours, _ = cv2.findContours(mask_uint8, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not contours:
        return []
    valid_contours = [c for c in contours if cv2.contourArea(c) >= min_area]
    valid_contours.sort(key=cv2.contourArea, reverse=True)
    if not valid_contours:
        return []
    polygons = []
    for contour in valid_contours:
        simplified = cv2.approxPolyDP(contour, simplify_tolerance, True)
        if len(simplified) >= 3:
            points = simplified.reshape(-1, 2).tolist()
            polygons.append(points)
    return polygons
