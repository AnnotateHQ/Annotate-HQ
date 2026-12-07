"""The layer rules of training_service on thousands of generated cases.

Random people (some unknown, as a deleted account leaves them), frames,
groups, tracks, corrections (chains, broken links, loops) and rejections, and
the invariants every answer must keep: each outline at most once, nothing a
reviewer corrected or rejected trains in "every layer", objects joined only
where their pieces share a group or a track, a correction in its original's
object, one person's objects never fused with another's, and an object's key
the same on every frame (its track, else its group). Pure: no database.
"""

import random
import uuid
from types import SimpleNamespace

import pytest

from src.models.annotation import AnnotationType
from src.services.agreement_math import WorkBudget
from src.services.consensus import Piece, _area, plan_shapes
from src.services.training_service import OUTLINES, SampleExamples, _everyone, _own

PEOPLE = ["ann", "bob", "cat", None]


def _rows(rng: random.Random, n: int) -> list[SimpleNamespace]:
    rows = []
    for i in range(n):
        x, y = rng.randint(0, 500), rng.randint(0, 500)
        rows.append(
            SimpleNamespace(
                id=f"r{i:03d}",
                annotation_type=AnnotationType.polygon,
                created_by_id=rng.choice(PEOPLE),
                frame_number=rng.randint(0, 3),
                group_id=rng.choice([None, None, 1, 2]),
                track_id=rng.choice([None, None, None, "T1", "T2"]),
                adjudicates_id=None,
                geometry={"points": [[x, y], [x + 9, y], [x + 9, y + 9]]},
            )
        )
    # Corrections: some point at another row (a chain may form, or a loop),
    # some at a row that is not here.
    for r in rows:
        roll = rng.random()
        if roll < 0.15:
            r.adjudicates_id = rng.choice(rows).id
        elif roll < 0.2:
            r.adjudicates_id = f"gone{rng.randint(0, 9)}"
    return rows


def _out(kind: str) -> SampleExamples:
    return SampleExamples(uuid.uuid4(), "s", uuid.uuid4(), "d", 30.0, kind)


def _placed(out: SampleExamples) -> dict[tuple, str]:
    """Each output outline (by its first point and frame) -> its object key."""
    placed: dict[tuple, str] = {}
    for frame, objects in out.frames.items():
        for key, rings in objects.items():
            for ring in rings:
                k = (frame, tuple(map(tuple, ring)))
                assert k not in placed, "an outline placed twice"
                placed[k] = key
    return placed


def _ring_key(r) -> tuple:
    return (r.frame_number, tuple(tuple(map(float, p)) for p in r.geometry["points"]))


@pytest.mark.parametrize("seed", range(400))
def test_every_layer_keeps_its_invariants(seed):
    rng = random.Random(seed)
    rows = _rows(rng, rng.randint(1, 30))
    # Duplicate outlines would make the "at most once" check ambiguous.
    seen = set()
    rows = [r for r in rows if not (_ring_key(r) in seen or seen.add(_ring_key(r)))]
    corrected = {r.adjudicates_id for r in rows if r.adjudicates_id is not None}
    rejected = {r.id for r in rows if rng.random() < 0.1}
    out = _out("all")
    _everyone(out, rows, corrected, rejected, trains=OUTLINES)
    placed = _placed(out)
    by_ring = {_ring_key(r): r for r in rows}

    expected = {_ring_key(r) for r in rows if r.id not in corrected and r.id not in rejected}
    # Exactly the rows not corrected nor rejected, each once.
    assert set(placed) == expected

    by_id = {r.id: r for r in rows}
    for ring, key in placed.items():
        r = by_ring[ring]
        # Follow r's correction chain the way the rule does.
        root, seen_ids, alone = r, {r.id}, False
        while root.adjudicates_id is not None:
            nxt = by_id.get(root.adjudicates_id)
            if nxt is None or nxt.id in seen_ids:
                alone = True
                break
            seen_ids.add(nxt.id)
            root = nxt
        if alone:
            assert key == f"u:{r.id}"
        else:
            # Its object is its root's owner's: never someone else's.
            assert key.startswith(f"{root.created_by_id or '-'}:")


@pytest.mark.parametrize("seed", range(400))
def test_one_layer_joins_exactly_what_shares_a_group_or_a_track(seed):
    rng = random.Random(10_000 + seed)
    owner = rng.choice(["ann", None])
    rows = _rows(rng, rng.randint(1, 25))
    for r in rows:
        r.created_by_id = owner
        r.adjudicates_id = None
    seen = set()
    rows = [r for r in rows if not (_ring_key(r) in seen or seen.add(_ring_key(r)))]
    out = _out("mine")
    _own(out, rows, trains=OUTLINES)
    placed = _placed(out)
    assert len(placed) == len(rows)
    key_of = {r.id: placed[_ring_key(r)] for r in rows}

    # Same object if and only if connected by shared (frame, group) or
    # (frame, track) links: worked out here the slow, obvious way.
    def linked(a, b) -> bool:
        if a.frame_number != b.frame_number:
            return False
        return (a.group_id is not None and a.group_id == b.group_id) or (
            a.track_id is not None and a.track_id == b.track_id
        )

    component = {r.id: r.id for r in rows}
    changed = True
    while changed:
        changed = False
        for a in rows:
            for b in rows:
                if linked(a, b) and component[a.id] != component[b.id]:
                    lo = min(component[a.id], component[b.id])
                    for k, v in list(component.items()):
                        if v in (component[a.id], component[b.id]):
                            component[k] = lo
                    changed = True
    for a in rows:
        for b in rows:
            # Within a frame: one key exactly for one joined object.
            if a.frame_number == b.frame_number:
                assert (key_of[a.id] == key_of[b.id]) == (component[a.id] == component[b.id])
    # The key names the object by what joins it, so it stays the same from
    # frame to frame (the held-out clip follows one object over frames): its
    # track if it has one, else its group.
    for a in rows:
        members = [r for r in rows if component[r.id] == component[a.id]]
        tracks = sorted({r.track_id for r in members if r.track_id is not None})
        groups = sorted({r.group_id for r in members if r.group_id is not None})
        who = a.created_by_id or "-"
        if tracks:
            assert key_of[a.id] == f"{who}:t:{tracks[0]}"
        elif groups:
            assert key_of[a.id] == f"{who}:g:{groups[0]}"
        else:
            assert key_of[a.id].startswith(f"{who}:u:")


@pytest.mark.parametrize("seed", range(150))
def test_the_intersection_of_boxes_drawn_alike_is_their_common_box(seed):
    """For rectangles the combining is exact: what all annotators cover is the
    rectangle they have in common."""
    rng = random.Random(20_000 + seed)
    raters = rng.randint(2, 4)
    boxes = []
    for _ in range(raters):
        x, y = rng.randint(0, 40), rng.randint(0, 40)
        boxes.append((x, y, x + rng.randint(100, 160), y + rng.randint(100, 160)))
    pieces = [
        Piece(
            f"p{i}",
            i,
            0,
            "lbl",
            "polygon",
            ((x0, y0), (x1, y0), (x1, y1), (x0, y1)),
        )
        for i, (x0, y0, x1, y1) in enumerate(boxes)
    ]
    shapes = plan_shapes(pieces, raters, "intersection", WorkBudget(10**9))
    common = (
        max(b[0] for b in boxes),
        max(b[1] for b in boxes),
        min(b[2] for b in boxes),
        min(b[3] for b in boxes),
    )
    want = (common[2] - common[0]) * (common[3] - common[1])
    got = sum(abs(_area(s.points)) for s in shapes)
    assert got == pytest.approx(want, rel=1e-6)
