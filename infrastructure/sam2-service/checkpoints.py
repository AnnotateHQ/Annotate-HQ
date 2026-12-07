"""Model checkpoints: downloaded once, and used only when they match the
published files exactly.

A checkpoint is a pickle-based PyTorch file: loading one runs whatever code it
contains. So every file is checked against its published SHA-256, after each
download and once per process before first use (the volume that stores it
outlives the image, and anything that can write to the volume could replace
the file). A file that does not match is never loaded: a download is
discarded, and a file already on disk is replaced by a fresh download.

The SAM2 hashes below are the published ones (the same values appear on the
Hugging Face model pages facebook/sam2.1-hiera-large and -small); MedSAM2's
is the one Hugging Face publishes for wanglab/MedSAM2 at the revision the
service downloads (see finetune.MEDSAM2_CHECKPOINT_URL). Figshare publishes
an MD5 only for SurgiSAM2's file: its SHA-256 below is that of the file whose
MD5 matches (6a217860325ed6a1ce802be87b418e5b). Another
checkpoint needs its own hash, given with SAM2_CHECKPOINT_SHA256 (or
SAM2_SMALL_CHECKPOINT_SHA256 for the small one).
"""

from __future__ import annotations

import hashlib
import logging
import threading
import urllib.request
from pathlib import Path

logger = logging.getLogger(__name__)

PUBLISHED_SHA256 = {
    "sam2.1_hiera_large.pt": "2647878d5dfa5098f2f8649825738a9345572bae2d4350a2468587ece47dd318",
    "sam2.1_hiera_small.pt": "6d1aa6f30de5c92224f8172114de081d104bbd23dd9dc5c58996f0cad5dc4d38",
    "MedSAM2_latest.pt": "c92743b99f00d078bf32a3afcc38aaa9faf1c1692dffe3eaa7a90938c1991060",
    "SurgiSAM2_Curated400_checkpoint_26.pt": (
        "e395a7a8f09f8d2e7167b9233a1c1b2e92e91866ce8a4995a6e1bfd7d7138a76"
    ),
}

_CHUNK = 8 * 1024 * 1024
# A stalled connection is abandoned after this many seconds without data,
# rather than blocking the download (and everything waiting on it) forever.
_READ_TIMEOUT_SECONDS = 60

# One lock per file. With a single lock for all files, a workspace on the small
# model would wait for the large model's download (minutes on a fresh volume)
# or hash check, while keeping the model-loading lock that every other request
# waits on. _locks_lock only guards the table of locks.
_locks_lock = threading.Lock()
_locks: dict[Path, threading.Lock] = {}
# Files checked by this process, with the hash they matched.
_verified: dict[Path, str] = {}


def _lock_for(path: Path) -> threading.Lock:
    with _locks_lock:
        return _locks.setdefault(path, threading.Lock())


class ChecksumMismatch(RuntimeError):
    """A checkpoint is not the published file."""


def expected_sha256(name: str, override: str | None) -> str:
    """Return the SHA-256 that ``name`` must have: the override when one is
    set, else the published hash. A checkpoint with neither is refused rather
    than trusted."""
    value = (override or PUBLISHED_SHA256.get(name) or "").strip().lower()
    if len(value) != 64 or any(c not in "0123456789abcdef" for c in value):
        raise ChecksumMismatch(
            f"No SHA-256 known for checkpoint {name}: set its hash "
            "(SAM2_CHECKPOINT_SHA256 or SAM2_SMALL_CHECKPOINT_SHA256) to use it."
        )
    return value


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(_CHUNK):
            digest.update(chunk)
    return digest.hexdigest()


def forget(path: Path) -> None:
    """Mark ``path`` as unverified, so it is checked again before its next use.
    Call this after the file is deleted or replaced."""
    with _lock_for(path):
        _verified.pop(path, None)


def _download(url: str, tmp: Path) -> str:
    """Download ``url`` to ``tmp``, hashing the data as it arrives, and return
    its SHA-256."""
    digest = hashlib.sha256()
    with urllib.request.urlopen(url, timeout=_READ_TIMEOUT_SECONDS) as response:
        with open(tmp, "wb") as out:
            while chunk := response.read(_CHUNK):
                digest.update(chunk)
                out.write(chunk)
    return digest.hexdigest()


def ensure(url: str, path: Path, sha256: str) -> Path:
    """Return ``path`` once it contains exactly the file with ``sha256``.

    An existing file is checked; a missing or mismatching one is downloaded
    from ``url``. Raises ChecksumMismatch when the download does not match
    either."""
    with _lock_for(path):
        if _verified.get(path) == sha256 and path.exists():
            return path
        if path.exists():
            if sha256_of(path) == sha256:
                _verified[path] = sha256
                logger.info("Checkpoint %s matches its published SHA-256", path)
                return path
            logger.warning(
                "Checkpoint %s does not match its published SHA-256; downloading it again",
                path,
            )
            path.unlink(missing_ok=True)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(path.name + ".partial")
        logger.info("Downloading checkpoint %s from %s", path.name, url)
        try:
            got = _download(url, tmp)
        except BaseException:
            tmp.unlink(missing_ok=True)
            raise
        if got != sha256:
            tmp.unlink(missing_ok=True)
            raise ChecksumMismatch(
                f"The downloaded {path.name} has SHA-256 {got}, not the published "
                f"{sha256}; it was deleted and will not be used."
            )
        tmp.replace(path)
        _verified[path] = sha256
        logger.info("Downloaded and verified checkpoint %s", path)
        return path
