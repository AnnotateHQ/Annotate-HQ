"""The fraction of a TotalSegmentator job done, as the editor's progress bar
shows it."""

import json
import os

from progress import MODELS, OUTLINES, READ, Progress, counting_bar, model_passes

PARTS = {
    "organs": {1: "liver", 2: "spleen", 3: "kidney_left"},
    "vertebrae": {10: "vertebrae_L1"},
    "cardiac": {20: "heart"},
    "muscles": {30: "gluteus_maximus_left"},
    "ribs": {40: "rib_left_1"},
}


def test_passes_follow_totalsegmentator():
    # A rough pass to crop when some structures are asked for, then the model.
    assert model_passes(True, ["liver"], PARTS) == 2
    assert model_passes(True, None, PARTS) == 1
    # Default: only the parts that contain the requested structures.
    assert model_passes(False, ["liver", "spleen"], PARTS) == 2
    assert model_passes(False, ["liver", "heart"], PARTS) == 3
    assert model_passes(False, None, PARTS) == 5


def read(folder):
    with open(os.path.join(folder, "status.json"), encoding="utf-8") as f:
        return json.load(f)


def test_steps_of_each_pass_are_a_share(tmp_path):
    clock = iter(range(0, 1000, 1)).__next__
    p = Progress(str(tmp_path), clock=lambda: float(clock()))
    p.set("Finding the organs", READ)
    p.expect_passes(2)
    Bar = counting_bar(p)
    with Bar(total=10) as bar:
        for _ in range(10):
            bar.update()
    assert abs(read(tmp_path)["progress"] - (READ + MODELS / 2)) < 1e-3
    with Bar(total=4) as bar:
        bar.update(2)
    assert abs(read(tmp_path)["progress"] - (READ + MODELS * 0.75)) < 1e-3
    # "Collecting results" is not a pass.
    with Bar(desc="Collecting results", total=3) as bar:
        bar.update(3)
    assert p.begun == 2
    p.outlined(1, 2)
    status = read(tmp_path)
    assert status["stage"] == "Outlining the organs"
    assert abs(status["progress"] - (READ + MODELS + OUTLINES / 2)) < 1e-3


def test_never_goes_back(tmp_path):
    p = Progress(str(tmp_path), clock=lambda: 0.0)
    p.set("Finding the organs", READ)
    p.expect_passes(1)
    Bar = counting_bar(p)
    with Bar(total=2) as bar:
        bar.update(2)
    before = p.value
    # One more pass than expected (a very large scan split in three).
    with Bar(total=2) as bar:
        bar.update(1)
    assert p.value >= before
    assert p.passes == 2


def test_writes_at_most_every_half_second_but_each_new_stage(tmp_path):
    now = [0.0]
    p = Progress(str(tmp_path), clock=lambda: now[0])
    p.set("Reading the scan", 0.0)
    p.set("Reading the scan", 0.02)
    assert read(tmp_path)["progress"] == 0.0
    now[0] = 0.6
    p.set("Reading the scan", 0.025)
    assert read(tmp_path)["progress"] == 0.025
    p.set("Finding the organs", 0.03)
    assert read(tmp_path)["stage"] == "Finding the organs"


def test_iterating_counts_too(tmp_path):
    p = Progress(str(tmp_path), clock=lambda: 0.0)
    p.expect_passes(1)
    Bar = counting_bar(p)
    assert list(Bar(range(4))) == [0, 1, 2, 3]
    assert abs(p.value - (READ + MODELS)) < 1e-3
