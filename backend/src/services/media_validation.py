"""Pure validation helpers for video uploads: no database, no filesystem.

Magic-byte container sniffing and filename sanitization (path-traversal +
charset hardening). Kept pure so the security-relevant checks are unit-tested.
"""

import os
import re

VIDEO_MAGIC: list[tuple[int, bytes]] = [
    (0, b"RIFF"),  # AVI
    (4, b"ftyp"),  # MP4, MOV (ISO base media)
    (4, b"free"),  # MP4 variant
    (4, b"mdat"),  # MP4 variant
    (0, b"\x1a\x45\xdf\xa3"),  # MKV / WebM
    (0, b"\x00\x00\x00\x1c"),  # QuickTime MOV
    (0, b"\x00\x00\x00\x08"),  # MOV variant
]


def validate_video_magic(header: bytes) -> bool:
    """Return True if `header` matches at least one known video container signature."""
    for offset, sig in VIDEO_MAGIC:
        end = offset + len(sig)
        if len(header) >= end and header[offset:end] == sig:
            return True
    return False


def sanitize_filename(name: str) -> str:
    """Strip path components and non-safe characters from an upload filename."""
    # Take only the final component (prevent path traversal)
    name = os.path.basename(name)
    # Keep alphanumerics, dots, hyphens, underscores, spaces
    name = re.sub(r"[^\w.\- ]", "_", name)
    # Capped in bytes, not characters: the file is stored as
    # "<dataset id>_<name>", and a file name can be at most 255 bytes. A
    # character cap would let a name in a multi-byte script through and fail
    # only after the whole upload had arrived. The extension is kept; the
    # rest is shortened.
    stem, ext = os.path.splitext(name)
    if len(ext.encode("utf-8")) > 16:
        stem, ext = name, ""
    room = 150 - len(ext.encode("utf-8"))
    stem = stem.encode("utf-8")[:room].decode("utf-8", errors="ignore")
    return (stem or "upload") + ext if (stem or ext) else "upload"
