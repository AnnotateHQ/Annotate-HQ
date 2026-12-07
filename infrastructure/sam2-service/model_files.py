"""Uploaded model files: a user's own SAM2 or YOLOX checkpoint.

A PyTorch checkpoint is a pickle, and loading one the ordinary way runs any
code it contains. An uploaded file is therefore only ever read with
``weights_only=True``, which builds tensors and plain containers and refuses
anything else (a file that contains code is refused, not run). Its contents
are then checked against the model it claims to be (finetune.save_upload,
detector.inspect_upload) before it is kept.

Accepted: a checkpoint in the format SAM2's or Megvii's own tools save
(``{"model": weights, ...}``), a bare set of weights, a PyTorch Lightning
checkpoint (``state_dict``), and a model downloaded from Annotate HQ (a zip
of the checkpoint and its training report).
"""

from __future__ import annotations

import json
import os
import tempfile
import zipfile
import zlib
from pathlib import Path

import torch

# The largest file accepted. SAM2 large is about 900 MB, YOLOX-x about 760 MB.
UPLOAD_MAX_BYTES = 2 * 1024**3
_CHUNK = 8 * 1024 * 1024
REPORT_NAME = "training_report.json"
# The largest training report read from a download: a real one is a few
# kilobytes, and a zip can expand a small entry into gigabytes.
REPORT_MAX_BYTES = 8 * 1024 * 1024
# The checkpoint's name inside each kind of Annotate HQ download, with what a
# person who uploads that download as the other kind is told to do instead.
_UPLOAD_ELSEWHERE = {
    "checkpoint.torch": "This file is a SAM2 model. Upload it as a SAM2 model.",
    "yolox_model.pth": "This file is a YOLOX detector. Upload it as a detector.",
}


class UploadRefused(ValueError):
    """Raised when a file cannot be accepted as a model. The message gives the
    reason in plain words."""


class UploadTooLarge(UploadRefused):
    """An upload refused for its size alone, which is answered with a 413."""


def receive(stream, length: int | None, directory: Path) -> Path:
    """Write the request body to a temporary file in ``directory`` and return
    its path.

    ``length`` is the declared Content-Length. ``directory`` is on the volume
    where the model will be stored. Raises UploadTooLarge above
    UPLOAD_MAX_BYTES, and UploadRefused when the body is empty or its size
    differs from ``length``."""
    if length is not None and length > UPLOAD_MAX_BYTES:
        raise UploadTooLarge("The file is larger than 2 GB.")
    directory.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(dir=directory, prefix="upload.", suffix=".partial")
    path = Path(name)
    written = 0
    try:
        with os.fdopen(fd, "wb") as out:
            while chunk := stream.read(_CHUNK):
                written += len(chunk)
                if written > UPLOAD_MAX_BYTES:
                    raise UploadTooLarge("The file is larger than 2 GB.")
                out.write(chunk)
        if written == 0 or (length is not None and written != length):
            raise UploadRefused("The file did not arrive whole. Upload it again.")
    except BaseException:
        path.unlink(missing_ok=True)
        raise
    return path


# The most entries a zip may list. Reading a zip's list costs memory for each
# entry (about 500 bytes) before anything else is checked, so a small file
# listing millions of empty entries could use gigabytes. A PyTorch checkpoint
# has one entry per tensor (SAM2 Large about 1,000), an Annotate HQ download
# two or three.
ZIP_MAX_ENTRIES = 20_000
ZIP_MAX_DIRECTORY_BYTES = 8 * 1024 * 1024


def _check_zip_directory(path: Path) -> None:
    """Refuse a zip whose list of entries is too long, from the zip's end
    record alone, before the list is read."""
    with open(path, "rb") as f:
        end = zipfile._EndRecData(f)  # the zip module's own end-record reader
    if end is None:
        return
    entries, size = end[zipfile._ECD_ENTRIES_TOTAL], end[zipfile._ECD_SIZE]
    if entries > ZIP_MAX_ENTRIES or size > ZIP_MAX_DIRECTORY_BYTES:
        raise UploadRefused("The file lists too many entries to be a model.")


def _is_export(path: Path) -> bool:
    """Return whether the file is an Annotate HQ download: a zip with a
    training report. (A checkpoint saved by PyTorch is also a zip, but has no
    training report.)"""
    if not zipfile.is_zipfile(path):
        return False
    _check_zip_directory(path)
    with zipfile.ZipFile(path) as z:
        return REPORT_NAME in z.namelist()


def _weights_of(obj) -> dict[str, torch.Tensor]:
    """Return the weights in a loaded checkpoint: under "model" (SAM2, Megvii,
    Annotate HQ's detectors), "state_dict" (Lightning) or
    "model_state_dict", else the whole object. A "module." prefix (from a
    model saved while wrapped for several GPUs) is removed."""
    if isinstance(obj, dict):
        for key in ("model", "state_dict", "model_state_dict"):
            if isinstance(obj.get(key), dict):
                obj = obj[key]
                break
    if (
        not isinstance(obj, dict)
        or not obj
        or not all(isinstance(k, str) and torch.is_tensor(v) for k, v in obj.items())
    ):
        raise UploadRefused("The file has no model weights.")
    if all(k.startswith("module.") for k in obj):
        obj = {k[len("module.") :]: v for k, v in obj.items()}
    return obj


def _check_checkpoint_zip(path: Path) -> None:
    """Refuse a checkpoint zip with a compressed entry. PyTorch stores every
    entry as is, and a compressed one is unpacked whole into memory, where a
    small file can declare hundreds of megabytes."""
    if not zipfile.is_zipfile(path):
        return
    _check_zip_directory(path)
    try:
        with zipfile.ZipFile(path) as z:
            packed = any(
                i.compress_type != zipfile.ZIP_STORED or i.file_size != i.compress_size
                for i in z.infolist()
            )
    except (zipfile.BadZipFile, OSError, ValueError):
        return  # torch.load refuses it below
    if packed:
        raise UploadRefused("The file is compressed. Upload the checkpoint as PyTorch saved it.")


def _load(path: Path) -> dict[str, torch.Tensor]:
    _check_checkpoint_zip(path)
    try:
        held = torch.load(str(path), map_location="cpu", weights_only=True)
    except Exception as exc:
        raise UploadRefused(
            "The file could not be read as model weights. It may be damaged, or contain "
            "more than weights, which is refused because loading it could run code."
        ) from exc
    return _weights_of(held)


def _report(z: zipfile.ZipFile) -> dict | None:
    """Read a download's training report, never more than REPORT_MAX_BYTES.
    Returns None when it is not a JSON object."""
    if z.getinfo(REPORT_NAME).file_size > REPORT_MAX_BYTES:
        raise UploadRefused("The training report in this download is too large.")
    with z.open(REPORT_NAME) as f:
        raw = f.read(REPORT_MAX_BYTES + 1)
    if len(raw) > REPORT_MAX_BYTES:
        raise UploadRefused("The training report in this download is too large.")
    try:
        report = json.loads(raw)
    except ValueError:
        return None
    return report if isinstance(report, dict) else None


def _extract(z: zipfile.ZipFile, inner: str, out) -> None:
    """Copy one entry of a download to ``out``, stopping beyond
    UPLOAD_MAX_BYTES whatever size the entry declares."""
    too_large = UploadTooLarge("The model in this download is larger than the 2 GB allowed.")
    if z.getinfo(inner).file_size > UPLOAD_MAX_BYTES:
        raise too_large
    copied = 0
    with z.open(inner) as src:
        while chunk := src.read(_CHUNK):
            copied += len(chunk)
            if copied > UPLOAD_MAX_BYTES:
                raise too_large
            out.write(chunk)


def read(
    path: Path, checkpoint_names: tuple[str, ...]
) -> tuple[dict[str, torch.Tensor], dict | None]:
    """Return the weights of an uploaded file, plus the training report when
    the file is an Annotate HQ download (else None). ``checkpoint_names`` are
    the names the checkpoint can have inside such a download."""
    if not _is_export(path):
        return _load(path), None
    try:
        with zipfile.ZipFile(path) as z:
            report = _report(z)
            inner = next((n for n in z.namelist() if n in checkpoint_names), None)
            if inner is None:
                other = next((n for n in z.namelist() if n in _UPLOAD_ELSEWHERE), None)
                raise UploadRefused(
                    _UPLOAD_ELSEWHERE.get(other, "This download has a different kind of model.")
                )
            fd, name = tempfile.mkstemp(dir=path.parent, prefix="upload.", suffix=".inner")
            inner_path = Path(name)
            try:
                with os.fdopen(fd, "wb") as out:
                    _extract(z, inner, out)
                return _load(inner_path), report
            finally:
                inner_path.unlink(missing_ok=True)
    except (zipfile.BadZipFile, zlib.error, EOFError) as exc:
        raise UploadRefused("The download is damaged. Download the model again.") from exc


def shape_mismatch(model: torch.nn.Module, weights: dict[str, torch.Tensor]) -> str | None:
    """Return why ``weights`` do not fit ``model`` exactly, or None when they do."""
    own = model.state_dict()
    missing = [k for k in own if k not in weights]
    extra = [k for k in weights if k not in own]
    wrong = [k for k in own if k in weights and tuple(own[k].shape) != tuple(weights[k].shape)]
    if not (missing or extra or wrong):
        return None
    parts = []
    if missing:
        parts.append(f"{len(missing)} missing")
    if extra:
        parts.append(f"{len(extra)} not expected")
    if wrong:
        parts.append(f"{len(wrong)} of another size")
    return ", ".join(parts)
