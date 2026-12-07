"""The free disk space an upload must leave.

A video or a scan is stored once as it arrives, and its streams (or its
unpacked scan) take about as much again. An upload is refused unless the disk
has room for both and still keeps settings.min_free_disk_gb free, so that one
large upload cannot fill the disk the database and the other datasets use.
A training export, written next to the uploads, stops when that disk goes
under the same free space.
"""

import os
import shutil

from fastapi import HTTPException

from src.config import settings

_GB = 1024**3


def _folder(path: str) -> str:
    """``path``, or its nearest existing parent (a folder not created yet)."""
    path = os.path.abspath(path)
    while not os.path.exists(path) and os.path.dirname(path) != path:
        path = os.path.dirname(path)
    return path


def _disks() -> tuple[int, int]:
    """How many copies of a file the fuller disk must keep (2 when the uploads
    and the streams share a disk, else 1), and that disk's free bytes."""
    uploads, streams = _folder(settings.upload_dir), _folder(settings.hls_dir)
    if os.stat(uploads).st_dev == os.stat(streams).st_dev:
        return 2, shutil.disk_usage(uploads).free
    return 1, min(shutil.disk_usage(uploads).free, shutil.disk_usage(streams).free)


def upload_room() -> int:
    """The largest file an upload may bring now, in bytes."""
    copies, free = _disks()
    return max(0, (free - settings.min_free_disk_gb * _GB) // copies)


def below_floor(path: str) -> bool:
    """Whether the disk of ``path`` has less than settings.min_free_disk_gb free."""
    return shutil.disk_usage(_folder(path)).free < settings.min_free_disk_gb * _GB


def no_room_error(size: int) -> HTTPException:
    """The refusal of an upload of ``size`` bytes that does not fit."""
    copies, free = _disks()
    needed = copies * size + settings.min_free_disk_gb * _GB
    return HTTPException(
        status_code=507,
        detail=(
            "The server does not have enough free disk space for this file "
            f"({needed / _GB:.0f} GB needed, {free / _GB:.0f} GB free)."
        ),
    )
