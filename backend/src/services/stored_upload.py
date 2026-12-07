"""The uploads folder, where each dataset's uploaded file is kept.

A finished upload is stored as "<dataset id>_<token>_<file name>"
(new_upload_path). A file still arriving has a name of another shape
(upload_stream), so nothing here ever takes a half-written file for a
dataset's upload. Every function is synchronous: call it through
``asyncio.to_thread`` from async code, since the folder may be on a slow
network disk.
"""

import logging
import os
import uuid

from src.config import settings

logger = logging.getLogger(__name__)


def _prefix(dataset_id: str) -> str:
    return f"{dataset_id}_"


def new_upload_path(dataset_id: str, filename: str) -> str:
    """A path for a new upload of the dataset, with a token of its own, in a
    folder that exists. ``filename`` must already be sanitized."""
    name = f"{_prefix(dataset_id)}{uuid.uuid4().hex[:8]}_{os.path.basename(filename)}"
    os.makedirs(settings.upload_dir, exist_ok=True)
    return os.path.join(settings.upload_dir, name)


def upload_paths(dataset_id: str) -> list[str]:
    """The dataset's stored upload files, newest first (normally one; empty
    when there is none or the folder cannot be read)."""
    prefix = _prefix(dataset_id)
    try:
        names = [n for n in os.listdir(settings.upload_dir) if n.startswith(prefix)]
    except OSError:
        return []
    dated: list[tuple[float, str]] = []
    for name in names:
        path = os.path.join(settings.upload_dir, name)
        try:
            dated.append((os.path.getmtime(path), path))
        except OSError:
            continue  # removed in the meantime
    return [path for _, path in sorted(dated, reverse=True)]


def newest_upload(dataset_id: str) -> str | None:
    """The dataset's stored upload file (the newest, should there be two)."""
    paths = upload_paths(dataset_id)
    return paths[0] if paths else None


def has_upload(dataset_id: str) -> bool:
    """Whether the dataset's uploaded file is on disk (what Reprocess uses)."""
    prefix = _prefix(dataset_id)
    try:
        return any(n.startswith(prefix) for n in os.listdir(settings.upload_dir))
    except OSError:
        return False


def video_version(dataset_id: str) -> str | None:
    """The token in the stored upload's name, which changes with every new
    upload; None when there is no upload."""
    path = newest_upload(dataset_id)
    if path is None:
        return None
    return os.path.basename(path)[len(_prefix(dataset_id)) :].split("_", 1)[0] or None


def delete_uploads(dataset_id: str) -> None:
    """Remove every stored upload of the dataset. Never raises: a file that
    cannot be removed is logged and left as an orphan."""
    for path in upload_paths(dataset_id):
        try:
            os.remove(path)
        except OSError:
            logger.warning("Could not remove upload file %s", os.path.basename(path))


def remove_quietly(path: str) -> None:
    """Remove a file if it can be removed; a file already gone, or one the
    disk refuses to remove, is left as it is."""
    try:
        os.unlink(path)
    except OSError:
        pass
