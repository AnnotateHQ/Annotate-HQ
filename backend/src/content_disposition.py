"""The Content-Disposition header of a file download."""

import re
import unicodedata
from urllib.parse import quote

_NOT_PLAIN = re.compile(r"[^A-Za-z0-9._ -]+")


def _plain(text: str) -> str:
    ascii_only = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode("ascii")
    return _NOT_PLAIN.sub("_", ascii_only).strip(" ._")


def ascii_filename(filename: str, fallback: str = "download") -> str:
    """Return ``filename`` in plain ASCII: accents dropped, any other
    character replaced by an underscore, the extension kept. ``fallback`` is
    used for a name with nothing readable left."""
    stem, dot, ext = filename.rpartition(".")
    if not dot or not stem:
        stem, ext = filename, ""
    plain_stem = _plain(stem)
    if not plain_stem.replace("_", ""):
        plain_stem = fallback
    plain_ext = _plain(ext)
    return f"{plain_stem}.{plain_ext}" if plain_ext else plain_stem


def attachment(filename: str) -> str:
    """Return a Content-Disposition value that downloads the body as ``filename``.

    HTTP headers are Latin-1, so a name in another script cannot go in the
    plain ``filename`` parameter: it gets an ASCII stand-in there, and the real
    name goes in ``filename*`` (RFC 6266), which current browsers read first.
    """
    plain = ascii_filename(filename)
    if plain == filename:
        return f'attachment; filename="{plain}"'
    return f"attachment; filename=\"{plain}\"; filename*=UTF-8''{quote(filename, safe='')}"
