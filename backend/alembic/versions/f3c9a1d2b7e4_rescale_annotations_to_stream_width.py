"""move annotations to the 720p stream's true width, where they were not in it

The annotation coordinate space is the 720p stream: 720 pixels tall, as wide
as ffmpeg makes it. ffmpeg rounds HALF the width to the nearest pixel and
doubles it; older versions of the editor (and the exports) rounded the whole
width and then dropped to the even number below, so for some sources the two
differ by two pixels: an 854x480 source gives 1282, not 1280. Both now use
ffmpeg's width.

Whether a dataset's annotations were drawn in the narrower width depends on
what the older editor did with it. It started from the narrower width, then
took the width the browser reported for the 720p stream when that was larger.
So the annotations are already in the stream's width when the browser showed
the 720p stream with square (or wide) pixels, and were drawn in the narrower
one when:

- the top stream is taller than 720p (the editor then never took the 720p
  stream's width), or
- the 720p stream's pixels are narrower than ffmpeg's rounding alone makes
  them, so that the browser reports the stream no wider than the narrower
  width (for example a source with a pixel aspect of 253:255). For a
  square-pixel source of this kind, ffmpeg itself gives the stream pixels an
  aspect of (old+1):new, so the browser reported a width of old+1 or new;
  those datasets are left as they are (the difference is at most a pixel).

Only those datasets are moved, by the ratio of the two widths (at most two
pixels, at the right edge), annotations and the issue regions reviewers drew.
What decides it is read from the dataset's own files (the master playlist, and
ffprobe on a 720p segment); a dataset whose files cannot be read is left as it
is and named in the log. Moved annotations get a new updated_at, so an editor
tab still open from before the upgrade cannot save the old positions back
over them (its save is refused as made from an older copy).

Revision ID: f3c9a1d2b7e4
Revises: c4e8a2f6d1b9
"""

import json
import logging
import os
import re
import subprocess
from collections.abc import Sequence
from fractions import Fraction

import sqlalchemy as sa

from alembic import op
from src.config import settings

revision: str = "f3c9a1d2b7e4"
down_revision: str | None = "c4e8a2f6d1b9"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_HEIGHT = 720
_log = logging.getLogger("alembic.runtime.migration")


def _old_width(w: int, h: int) -> int:
    # The width formula of older editor versions: Math.round, then down to an even number.
    r = int(_HEIGHT * w / h + 0.5)
    return r - (r % 2)


def _new_width(w: int, h: int) -> int:
    # ffmpeg's scale=-2 (media_service._even_scaled_width).
    return 2 * ((_HEIGHT * w + h) // (2 * h))


def factor(w: int, h: int, top_height: int | None, sar: Fraction | None) -> float | None:
    """Return how much to stretch the x coordinates of one dataset, or None to
    leave them. ``top_height`` is the tallest stream in its master playlist, ``sar``
    the 720p stream's pixel aspect (None when either could not be read)."""
    old, new = _old_width(w, h), _new_width(w, h)
    if old <= 0 or new <= 0 or old == new or top_height is None:
        return None
    if top_height > _HEIGHT + 2:
        return new / old
    # The width the browser reported is about new * sar; only when that is no
    # wider than `old` did the editor keep `old`.
    if sar is not None and sar <= Fraction(old, new):
        return new / old
    return None


def _top_height(base: str) -> int | None:
    """Return the height of a dataset's tallest stream.

    It is read from the master playlist, which names each stream's size, and
    from the streams' folders, named by height ("720p"). Playlists written by
    older versions give no usable size ("RESOLUTION=auto x 720", or none at
    all), so with the playlist alone every such dataset would be skipped as
    unreadable."""
    try:
        with open(os.path.join(base, "master.m3u8"), encoding="utf-8") as f:
            text = f.read()
    except OSError:
        return None
    heights = [int(m) for m in re.findall(r"RESOLUTION=[^,\s]*\s*x\s*(\d+)", text)]
    heights += [int(m) for m in re.findall(r"^(\d+)p/", text, re.MULTILINE)]
    return max(heights) if heights else None


def _unlinked(path: str) -> bool:
    """Return whether ``path`` is a file reached through no symbolic link below
    the streams folder. The video worker writes these files, and this runs in
    the API (which has the secrets and the owner's database role): a link the
    worker planted must not lead it to decode anything else."""
    root = os.path.realpath(settings.hls_dir)
    expected = os.path.join(root, os.path.relpath(path, settings.hls_dir))
    return os.path.realpath(path) == expected and os.path.isfile(expected)


def _sar_720(base: str) -> Fraction | None:
    rung = os.path.join(base, "720p")
    try:
        segment = next(n for n in sorted(os.listdir(rung)) if n.endswith(".ts"))
    except (OSError, StopIteration):
        return None
    if not _unlinked(os.path.join(rung, segment)):
        return None
    try:
        out = subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                "-protocol_whitelist",
                "file",
                "-f",
                "mpegts",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=sample_aspect_ratio",
                "-of",
                "csv=p=0",
                os.path.join(rung, segment),
            ],
            capture_output=True,
            text=True,
            timeout=60,
            check=True,
        ).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return None
    # ffprobe can print the value more than once (the stream, and again for
    # the program it belongs to); the first line is the stream's.
    lines = [line for line in out.splitlines() if line.strip()]
    if not lines:
        return Fraction(1)
    num, _, den = lines[0].strip().partition(":")
    if not num.isdigit() or not den.isdigit() or int(num) == 0 or int(den) == 0:
        return Fraction(1)  # "0:1" / "N/A": no aspect recorded, square pixels
    return Fraction(int(num), int(den))


def _scaled_points(points: list, f: float) -> list:
    out = []
    for p in points:
        if isinstance(p, list) and len(p) >= 2 and isinstance(p[0], int | float):
            out.append([round(p[0] * f, 4), *p[1:]])
        else:
            out.append(p)
    return out


def _rescale(upgrade: bool) -> None:
    conn = op.get_bind()
    datasets = conn.execute(
        sa.text("SELECT id, name, width, height FROM datasets WHERE width > 0 AND height > 0")
    ).all()
    for ds_id, name, w, h in datasets:
        if _old_width(w, h) == _new_width(w, h):
            continue
        base = os.path.join(settings.hls_dir, str(ds_id))
        top = _top_height(base)
        sar = _sar_720(base) if top is not None and top <= _HEIGHT + 2 else None
        f = factor(w, h, top, sar)
        if f is None:
            if top is None or (top <= _HEIGHT + 2 and sar is None):
                _log.warning(
                    "Annotations of dataset %s (%s, %sx%s) left as they are: its stream "
                    "files could not be read to tell which width they were drawn in",
                    ds_id,
                    name,
                    w,
                    h,
                )
            continue
        if not upgrade:
            f = 1 / f
        _log.info("Moving annotations of dataset %s (%s) by %.6f", ds_id, name, f)
        rows = conn.execute(
            sa.text(
                "SELECT a.id, a.geometry FROM annotations a "
                "JOIN samples s ON s.id = a.sample_id WHERE s.dataset_id = :d"
            ),
            {"d": ds_id},
        ).all()
        for ann_id, geometry in rows:
            if not isinstance(geometry, dict) or not geometry.get("points"):
                continue
            moved = {**geometry, "points": _scaled_points(geometry["points"], f)}
            conn.execute(
                sa.text(
                    "UPDATE annotations SET geometry = CAST(:g AS jsonb), updated_at = now() "
                    "WHERE id = :id"
                ),
                {"g": json.dumps(moved), "id": ann_id},
            )
        regions = conn.execute(
            sa.text(
                "SELECT r.id, r.region FROM reviews r "
                "JOIN samples s ON s.id = r.sample_id "
                "WHERE s.dataset_id = :d AND r.region IS NOT NULL"
            ),
            {"d": ds_id},
        ).all()
        for review_id, region in regions:
            if not isinstance(region, dict):
                continue
            moved = dict(region)
            for key in ("x", "width"):
                if isinstance(moved.get(key), int | float):
                    moved[key] = round(moved[key] * f, 4)
            conn.execute(
                sa.text("UPDATE reviews SET region = CAST(:g AS jsonb) WHERE id = :id"),
                {"g": json.dumps(moved), "id": review_id},
            )


def upgrade() -> None:
    _rescale(upgrade=True)


def downgrade() -> None:
    # Not undone in place: deciding again from the files at downgrade time
    # can differ from the decision made at upgrade (a dataset reprocessed to
    # another quality since), and would then move annotations that were never
    # moved. To undo, restore the backup taken before the upgrade.
    _log.warning(
        "Annotations moved by f3c9a1d2b7e4 stay as they are; restore the backup "
        "taken before the upgrade to undo it"
    )
