"""The progress of a TotalSegmentator job as a fraction of the whole, for the
progress bar above the editor, as the other AI tools have.

A job reads the scan, then runs nnU-Net once per model pass, then outlines
structure by structure. nnU-Net counts its own steps (the tiles of its sliding
window, through tqdm): each pass is an equal part of the middle phase. The
number of passes is worked out the way TotalSegmentator decides it: a rough
pass to crop when only some structures are requested, then one model ("fast")
or every model that contains a requested structure.

Needs no model and no PyTorch, so it is tested in CI (test_progress.py).
"""

from __future__ import annotations

import json
import os
import time
from collections.abc import Iterable, Mapping

READ = 0.03
MODELS = 0.87
OUTLINES = 0.10
WRITE_EVERY_S = 0.5


def model_passes(
    fast: bool,
    structures: Iterable[str] | None,
    parts: Mapping[str, Mapping[int, str]],
) -> int:
    """Return the number of nnU-Net passes TotalSegmentator makes for the
    "total" task. ``parts`` is its map of model parts ({part: {class id:
    name}}), so the count follows the installed version (see
    totalsegmentator/nnunet.py)."""
    crop = 1 if structures is not None else 0
    if fast:
        return crop + 1
    if structures is None:
        return len(parts)
    wanted = set(structures)
    return crop + sum(1 for names in parts.values() if wanted & set(names.values()))


class Progress:
    """Writes {"stage", "progress"} to status.json, at most every half second
    unless the stage changes. Progress never goes backwards: a pass beyond the
    expected count (a very large scan split in three) makes the remaining
    steps smaller instead of moving the bar back."""

    def __init__(self, folder: str, clock=time.monotonic) -> None:
        self.folder = folder
        self.clock = clock
        self.stage = ""
        self.value = 0.0
        self.passes = 1
        self.begun = 0
        self.last_write = float("-inf")

    def _write(self, force: bool) -> None:
        now = self.clock()
        if not force and now - self.last_write < WRITE_EVERY_S:
            return
        self.last_write = now
        path = os.path.join(self.folder, "status.json")
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"stage": self.stage, "progress": round(self.value, 3)}, f)
        os.replace(tmp, path)

    def set(self, stage: str, value: float) -> None:
        force = stage != self.stage
        self.stage = stage
        self.value = max(self.value, min(1.0, value))
        self._write(force)

    def expect_passes(self, n: int) -> None:
        self.passes = max(1, n)

    def begin_pass(self) -> None:
        self.begun += 1
        self.passes = max(self.passes, self.begun)

    def step(self, done: int, total: int) -> None:
        """Record that nnU-Net's current pass (number `begun`) has done `done`
        of its `total` steps."""
        within = done / total if total else 0.0
        share = ((self.begun - 1) + within) / self.passes
        self.set(self.stage or "Finding the organs", READ + MODELS * share)

    def outlined(self, done: int, total: int) -> None:
        self.set("Outlining the organs", READ + MODELS + OUTLINES * (done / max(1, total)))


def counting_bar(progress: Progress):
    """Return a stand-in for tqdm in nnU-Net's predictor. It counts the
    sliding window's steps into `progress`, whether or not nnU-Net shows its
    bars. Bars with a description ("Collecting results") are not counted as
    passes."""

    class Bar:
        def __init__(self, iterable=None, desc=None, total=None, disable=False, **_):
            self.iterable = iterable
            if total is None and iterable is not None and hasattr(iterable, "__len__"):
                total = len(iterable)
            self.total = total or 0
            self.n = 0
            self.counted = desc is None
            if self.counted:
                progress.begin_pass()
                progress.step(0, self.total)

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def __iter__(self):
            for item in self.iterable or ():
                yield item
                self.update()

        def update(self, n: int = 1) -> None:
            self.n += n
            if self.counted:
                progress.step(self.n, self.total)

        def close(self) -> None:
            pass

        def refresh(self, *_, **__) -> None:
            pass

        def set_description(self, *_, **__) -> None:
            pass

        def set_postfix(self, *_, **__) -> None:
            pass

    return Bar
