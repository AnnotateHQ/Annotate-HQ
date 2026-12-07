"""Joining shapes of the same label where one lies inside the other on a frame.

SAM2 sometimes follows one thing as two objects: two pieces drawn apart end up
on the same patch, or a piece of one object sits inside the outline of another.
Where at least half of a shape is inside a shape of another object of the same
label, the two become one outline of the area they cover together. Nothing the
model covered is lost: the outline covers both. Shapes that only touch at the
edge stay apart.

No database or model access here. The joined outline itself is drawn by the AI
service (/masks/union), as every outline of a mask is.
"""

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass

from src.services.tracking_masks import Ring, share_inside
from src.services.tracking_quality import touching

#: The fraction of the smaller shape that must lie inside the other for the
#: two to count as one inside the other. On a real tracking run, most
#: overlapping pairs of shapes from two objects shared under a tenth (they
#: touch at the edge) and a few shared over nine tenths (one thing followed
#: twice), so the threshold sits well between the two.
INSIDE_SHARE = 0.5


@dataclass
class Merge:
    """Shapes on one frame to join into one: for each object, the indexes of
    its rings on that frame that are joined, and the object (``into``) that
    keeps the joined outline."""

    frame: int
    into: str
    parts: dict[str, list[int]]


def merges_on_frame(
    frame: int,
    shapes: Mapping[str, Sequence[Ring]],
    label_of: dict[str, str],
    rank: Callable[[str], tuple],
) -> list[Merge]:
    """The merges on one frame. Each joins rings of at least two objects of
    the same label: a ring inside another, and any ring inside either of
    those. The object that comes first by ``rank`` (the lowest number) keeps
    the joined outline, so where two objects follow one thing, the same
    object keeps it from frame to frame."""
    nodes = [(oid, i) for oid, rings in shapes.items() for i, ring in enumerate(rings)]
    nodes = [(oid, i) for oid, i in nodes if len(shapes[oid][i]) >= 3]
    parent = {node: node for node in nodes}

    def root(node: tuple[str, int]) -> tuple[str, int]:
        while parent[node] != node:
            parent[node] = parent[parent[node]]
            node = parent[node]
        return node

    for a, (one, i) in enumerate(nodes):
        for other, j in nodes[a + 1 :]:
            if one == other or label_of[one] != label_of[other]:
                continue
            ring, theirs = [shapes[one][i]], [shapes[other][j]]
            if touching(ring, theirs) and share_inside(ring, theirs) >= INSIDE_SHARE:
                parent[root((one, i))] = root((other, j))

    groups: dict[tuple[str, int], list[tuple[str, int]]] = {}
    for node in nodes:
        groups.setdefault(root(node), []).append(node)
    out = []
    for members in groups.values():
        parts: dict[str, list[int]] = {}
        for oid, i in members:
            parts.setdefault(oid, []).append(i)
        if len(parts) < 2:
            continue
        out.append(Merge(frame, min(parts, key=rank), {o: sorted(ix) for o, ix in parts.items()}))
    return out


def made(
    found: dict[str, dict[int, list]],
    merges: Sequence[Merge],
    outlines: Sequence[list],
    still: Callable[[str, int], bool],
) -> tuple[dict[str, dict[int, list]], dict[tuple[str, int], list[str]]]:
    """Apply the merges to ``found``: each merge's rings are removed from
    their objects, and its outline (one per merge, in ``outlines``) is given
    to the object that keeps it.

    A merge is skipped when it has no outline, or when one of its objects no
    longer accepts shapes on that frame (``still``: the object was ended
    there in the meantime). Also returns, by object and frame, the objects
    merged into it there."""
    out = {oid: dict(frames) for oid, frames in found.items()}
    taken: dict[tuple[str, int], set[int]] = {}
    added: dict[tuple[str, int], list] = {}
    into: dict[tuple[str, int], list[str]] = {}
    for merge, rings in zip(merges, outlines, strict=True):
        if not rings or not all(still(oid, merge.frame) for oid in merge.parts):
            continue
        for oid, ix in merge.parts.items():
            taken.setdefault((oid, merge.frame), set()).update(ix)
        added.setdefault((merge.into, merge.frame), []).extend(rings)
        others = into.setdefault((merge.into, merge.frame), [])
        others += [oid for oid in merge.parts if oid != merge.into and oid not in others]
    for (oid, frame), gone in taken.items():
        kept = [r for i, r in enumerate(found[oid][frame]) if i not in gone]
        kept += added.get((oid, frame), [])
        if kept:
            out[oid][frame] = kept
        else:
            out[oid].pop(frame, None)
    return out, into
