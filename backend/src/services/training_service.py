"""What a fine-tune learns from: for each sample, which layer of annotations.

A sample can contain several layers of the same objects: each annotator's own
drawings, a reviewer's corrections of them, and the final set built from them
(final_set_service). Training on every layer at once would teach the same
object of a reviewed sample two or three times, once per annotator and once
more from the final set, so the source picks one layer per sample:

- ``final``: the sample's final set;
- ``rule`` (only as the layer ``auto`` picks): the sample's annotators' work
  (as its final set counts them, those who have drawn on it), combined exactly
  as its final set would be built, by its rule (its own, else its
  workspace's: majority, intersection or union; consensus.plan_shapes),
  without storing anything;
- ``mine``: the caller's own annotations;
- ``person``: one person's own annotations;
- ``all``: every annotator's own drawings, a reviewer's correction standing
  in for the shape it corrects, a shape a reviewer rejected left out;
- ``auto``, the default: the final set where the sample has one, else the
  final set its rule would build, else the caller's own.

Who sees which layers follows the platform's single rule, the same one used by
inter-rater agreement, the final set, exports and the annotations themselves
(access.roles_can_see_all_layers, read from each sample by
sample_metrics.is_blind_on): someone assigned to annotate a sample, and not to
review it, works blind there, managers, admins and superusers included; its
reviewers, and managers not annotating it, see every layer. Training is a
manager's action in the first place (the route checks it). On a sample the
caller annotates blind, only their own shapes exist for them. The choices that
include the caller's own shapes (the default, every layer, their own, or
themselves as the person) use those; the others (the final set, someone
else's layer) leave the sample out. Nobody else's
drawings there are counted in ``people``.

Outlines are used for training (the fine-tune turns each object into a mask):
polygons, and masks, which are stored as their outline. Boxes are not, except
for an object detector, which learns boxes (``examples(boxes=True)``). The
combining by the rule uses boxes too, as a final set's does, and keeps the
results that are outlines: exactly what training would take from that final
set.
"""

import asyncio
import time
import uuid
from array import array
from collections import Counter, OrderedDict, defaultdict
from collections.abc import Awaitable, Callable, Iterable
from dataclasses import dataclass, field

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from src.config import settings
from src.models.adjudication import Adjudication, AdjudicationVerdict
from src.models.annotation import Annotation, AnnotationType
from src.models.dataset import Dataset
from src.models.sample import Sample
from src.models.user import User
from src.services import (
    agreement_service,
    consensus,
    final_set_service,
    media_words,
    sample_clips,
    sample_metrics,
)
from src.services.agreement_math import AgreementTooLarge, WorkBudget
from src.services.raters import rater_ids as roster_of

SOURCES = ("auto", "final", "all", "mine", "person")

# The kinds a final set combines by area (consensus); of these, the outlines
# are used for training.
_AREA = (AnnotationType.polygon, AnnotationType.mask, AnnotationType.bounding_box)
#: The annotation types used for training (the ``trains`` parameters below):
#: outlines for SAM2; outlines and boxes for an object detector, which learns
#: the box around an object, so a drawn box is the most direct thing for it to
#: learn from.
OUTLINES = (AnnotationType.polygon, AnnotationType.mask)
OUTLINES_AND_BOXES = (*OUTLINES, AnnotationType.bounding_box)
Trains = tuple[AnnotationType, ...]

# Combining a whole workspace's samples has to finish within a request. After
# settings.training_combine_seconds, the samples not yet combined are listed
# with a note instead of delaying the response. Whether a final set is still
# up to date is checked sample by sample; with many reviewed samples, the
# checks stop after settings.training_final_check_seconds, so that some time
# is always left for the combining.

Ring = list[list[float]]


def _now() -> float:
    """The clock the deadline uses (separate, so a test can move it without
    moving the event loop's clock)."""
    return time.monotonic()


@dataclass
class SampleExamples:
    """One sample's training objects for a label, and where they came from."""

    sample_id: uuid.UUID
    sample_name: str
    dataset_id: uuid.UUID
    dataset_name: str
    fps: float
    # The layer used: final | rule | all | mine | person.
    source: str
    # How many annotators' work the rule combined (else None).
    layers: int | None = None
    # The rule a "rule" layer was combined by: majority | intersection | union.
    rule: str | None = None
    # frame -> object key -> rings. One object is one training mask.
    frames: dict[int, dict[str, list[Ring]]] = field(default_factory=dict)
    # Why the sample gives nothing although it might have, or what else to
    # know about it.
    note: str | None = None
    # Its objects are known but not yet their outlines (in a listing, only the
    # rule's matching is done): computed when training starts.
    pending: bool = False
    # (frame, object key) -> the words written on the object ("left hand"),
    # for the objects that have some. A training export writes them.
    words: dict[tuple[int, str], str] = field(default_factory=dict)
    # For a video joined from clips, the videos its clips come from (id and
    # name): the same pictures.
    clips_from: list[dict[str, str]] = field(default_factory=list)

    def add(self, frame: int, key: str, ring: Ring, words: str | None = None) -> None:
        self.frames.setdefault(frame, {}).setdefault(key, []).append(ring)
        if words:
            self.words.setdefault((frame, key), words)

    @property
    def examples(self) -> int:
        return sum(len(objs) for objs in self.frames.values())

    def as_dict(self) -> dict:
        return {
            "sample_id": str(self.sample_id),
            "sample_name": self.sample_name,
            "dataset_id": str(self.dataset_id),
            "dataset_name": self.dataset_name,
            "fps": self.fps,
            "source": self.source,
            "layers": self.layers,
            "rule": self.rule,
            "examples": self.examples,
            "note": self.note,
            "pending": self.pending,
            "clips_from": self.clips_from,
            "frames": [
                {
                    "frame": f,
                    "objects": [
                        # Rounded to a tenth of a pixel, finer than any mask is
                        # drawn at, which keeps a workspace's response much
                        # smaller.
                        {
                            "key": k,
                            "polygons": [
                                [[round(x, 1), round(y, 1)] for x, y in ring]
                                for ring in self.frames[f][k]
                            ],
                        }
                        for k in sorted(self.frames[f])
                    ],
                }
                for f in sorted(self.frames)
            ],
        }


@dataclass
class TrainingExamples:
    samples: list[SampleExamples]
    # Who has drawn the label here (their own work, not the final set nor
    # corrections), for choosing one person's layer: id, name, shapes.
    people: list[dict]


def _ring(a: Annotation, *, trains: Trains) -> Ring | None:
    """A polygon's or a mask's outline (a mask is stored as its outline), a
    box's corners when boxes are used for training, or None (another kind, or
    too few points)."""
    if a.annotation_type not in trains:
        return None
    pts = a.geometry.get("points", []) if isinstance(a.geometry, dict) else []
    ring = [[float(p[0]), float(p[1])] for p in pts if isinstance(p, list | tuple) and len(p) >= 2]
    return ring if len(ring) >= 3 else None


def _shape_words(a: Annotation) -> str | None:
    """The words written on a shape, if any."""
    words = a.geometry.get("text") if isinstance(a.geometry, dict) else None
    return words if isinstance(words, str) and words else None


def _object_keys(rows: Iterable[Annotation], *, one_layer: bool = False) -> dict[uuid.UUID, str]:
    """Each annotation's object: one person's pieces on one frame that share a
    track or a group are one object (the group tool sets a group without
    changing a propagated piece's track, so either one joins pieces). Group
    numbers are per person, so among several people's shapes, a deleted
    account's shapes have no group to join by. Within ``one_layer`` (one
    person's layer, or the final set, whose owner may be deleted) they all
    join."""
    rows = list(rows)
    parent = {a.id: a.id for a in rows}

    def find(x: uuid.UUID) -> uuid.UUID:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    first: dict[tuple, uuid.UUID] = {}
    for a in rows:
        handles: list[tuple] = []
        if a.track_id is not None:
            handles.append(("t", a.frame_number, a.track_id))
        if a.group_id is not None and (one_layer or a.created_by_id is not None):
            handles.append(("g", a.created_by_id, a.frame_number, a.group_id))
        for h in handles:
            if h in first:
                ra, rb = find(a.id), find(first[h])
                if ra != rb:
                    lo, hi = sorted((ra, rb), key=str)
                    parent[hi] = lo
            else:
                first[h] = a.id
    # The key names the object by what joins its pieces, not by one of them,
    # so the same object keeps it from frame to frame. The evaluation clip that
    # scores a model is one object followed over frames (selectEvalClip), so a
    # key per piece would make it a new object on every frame and no clip
    # would be found. A track comes first (one object, wherever it is), then
    # a group.
    tracks: dict[uuid.UUID, set[str]] = defaultdict(set)
    groups: dict[uuid.UUID, set[int]] = defaultdict(set)
    for a in rows:
        root = find(a.id)
        if a.track_id is not None:
            tracks[root].add(str(a.track_id))
        if a.group_id is not None:
            groups[root].add(a.group_id)

    def key(a: Annotation) -> str:
        root = find(a.id)
        owner = a.created_by_id or "-"
        if tracks[root]:
            return f"{owner}:t:{min(tracks[root])}"
        if groups[root] and (one_layer or a.created_by_id is not None):
            return f"{owner}:g:{min(groups[root])}"
        return f"{owner}:u:{root}"

    return {a.id: key(a) for a in rows}


def _own(out: SampleExamples, rows: Iterable[Annotation], *, trains: Trains) -> None:
    """One person's drawings."""
    keep = [(a, r) for a in rows if (r := _ring(a, trains=trains)) is not None]
    keys = _object_keys((a for a, _ in keep), one_layer=True)
    for a, ring in keep:
        out.add(a.frame_number, keys[a.id], ring, _shape_words(a))


def _final(
    out: SampleExamples, finals: list[Annotation], work: list[Annotation], *, trains: Trains
) -> None:
    """The final set (owned by one person), with its objects keyed as a
    combining by the rule keys them: by the annotators' groups each was built from (its
    ``from``), so an object they grouped the same way on every frame keeps one
    key. A final set numbers its groups per object and frame, giving an
    untracked object a new number on each frame, so keyed by those, a
    reviewed sample could never provide the evaluation clip.

    Decided per object, following the owner's grouping: an object keeps its
    own key unless every piece of it was built from annotators' grouped work
    that still exists (not a tracked object, nor one the owner drew or added
    a piece to), and two objects on one frame that would share a key keep
    their own keys."""
    keep = [(a, r) for a in finals if (r := _ring(a, trains=trains)) is not None]
    keys = _object_keys((a for a, _ in keep), one_layer=True)
    by_id = {str(a.id): a for a in work}

    def marks(a: Annotation) -> set[str] | None:
        final = a.attributes.get("final") if isinstance(a.attributes, dict) else None
        sources = final.get("from") if isinstance(final, dict) else None
        if a.track_id is not None or not isinstance(sources, list) or not sources:
            return None
        drawn = [o for x in sources if (o := by_id.get(str(x))) is not None]
        if len(drawn) < len(sources) or any(
            o.group_id is None or o.created_by_id is None for o in drawn
        ):
            return None
        return {f"{o.created_by_id}:{o.group_id}" for o in drawn}

    objects: dict[tuple[int, str], list[Annotation]] = defaultdict(list)
    for a, _ in keep:
        objects[(a.frame_number, keys[a.id])].append(a)
    renamed: dict[tuple[int, str], str] = {}
    for (frame, key), pieces in objects.items():
        union: set[str] = set()
        for a in pieces:
            if (m := marks(a)) is None:
                break
            union |= m
        else:
            renamed[(frame, key)] = "g:" + "|".join(sorted(union))
    taken = Counter((frame, new) for (frame, _), new in renamed.items())
    for (frame, key), new in renamed.items():
        if taken[(frame, new)] == 1:
            for a in objects[(frame, key)]:
                keys[a.id] = new
    for a, ring in keep:
        out.add(a.frame_number, keys[a.id], ring, _shape_words(a))


def _everyone(
    out: SampleExamples,
    rows: list[Annotation],
    corrected: set[uuid.UUID],
    rejected: set[uuid.UUID],
    *,
    trains: Trains,
) -> None:
    """Every annotator's drawings, with each person's objects kept separate. A
    correction replaces what it corrects and joins that shape's object
    (following a correction of a correction back to the original shape); a
    shape a reviewer rejected is left out. ``corrected`` has every corrected
    id of the sample, whatever the correction's label or kind, so a
    correction to another label removes the shape from this one."""
    by_id = {a.id: a for a in rows}
    keys = _object_keys(rows)
    for a in rows:
        if a.id in corrected or a.id in rejected:
            continue
        ring = _ring(a, trains=trains)
        if ring is None:
            continue
        root, seen, alone = a, {a.id}, False
        while root.adjudicates_id is not None:
            nxt = by_id.get(root.adjudicates_id)
            if nxt is None or nxt.id in seen:
                # The original is not available, or the chain loops: the correction is an
                # object of its own.
                alone = True
                break
            seen.add(nxt.id)
            root = nxt
        out.add(a.frame_number, f"u:{a.id}" if alone else keys[root.id], ring, _shape_words(a))


def _pieces(work: list[Annotation], raters: list[uuid.UUID]) -> list[consensus.Piece]:
    """The raters' work in the form the final set's combining takes it,
    including boxes and masks, as final_set_service.build passes them."""
    index = {uid: i for i, uid in enumerate(raters)}
    pieces = []
    for a in work:
        if a.created_by_id not in index:
            continue
        points = final_set_service._points(a)
        if not points:
            continue
        pieces.append(
            consensus.Piece(
                str(a.id),
                index[a.created_by_id],
                a.frame_number,
                str(a.label_id),
                a.annotation_type.value,
                points,
                str(a.track_id) if a.track_id else None,
                a.group_id,
            )
        )
    return pieces


def _combined_key(sources: list[str], by_id: dict[str, consensus.Piece], fallback: str) -> str:
    """One combined object's key, the same from frame to frame where its
    annotators grouped it the same way (object 1 is everyone's group 1
    throughout), because the evaluation clip needs one object over several
    frames. Otherwise the combining's own key (its track, or the object on
    that one frame)."""
    marks = sorted({(by_id[a].rater, by_id[a].group) for a in sources if a in by_id}, key=str)
    if marks and all(g is not None for _, g in marks):
        return "g:" + "|".join(f"{r}:{g}" for r, g in marks)
    return fallback


# Combined outlines, per sample and label, kept for as long as nothing they
# were combined from has changed, so opening the dialog again, or starting a
# run after looking, does not combine everything again. Keyed by every input
# (the raters, each row and when it last changed), so stale results are never
# served. Per process, bounded by the number of points stored (a long
# propagated video gives tens of thousands per sample), with each ring stored
# as a flat array of doubles: 2 million points take about 32 MB. Each entry:
# frame, object key, ring, and the words its annotators wrote on it.
_Combined = list[tuple[int, str, array, str | None]]
_COMBINED: OrderedDict[tuple, _Combined] = OrderedDict()
_COMBINED_MAX_POINTS = 2_000_000
_combined_points = 0


def _points_in(combined: _Combined) -> int:
    return sum(len(entry[2]) // 2 for entry in combined)


def _remember(cache_key: tuple, combined: _Combined) -> None:
    global _combined_points
    # Two requests may combine the same sample at once (Train pressed again
    # while the first still runs): the second replaces the first's entry.
    if (old := _COMBINED.pop(cache_key, None)) is not None:
        _combined_points -= _points_in(old)
    n = _points_in(combined)
    if n > _COMBINED_MAX_POINTS:
        return  # larger than the whole cache, so it is not kept
    _COMBINED[cache_key] = combined
    _combined_points += n
    while _combined_points > _COMBINED_MAX_POINTS and _COMBINED:
        _, old = _COMBINED.popitem(last=False)
        _combined_points -= _points_in(old)


def _combined_cache_key(
    sample_id: uuid.UUID, raters: list[uuid.UUID], work: list[Annotation], rule: str
) -> tuple:
    return (
        sample_id,
        rule,
        tuple(raters),
        tuple(sorted((str(a.id), str(a.updated_at)) for a in work)),
    )


async def _combined(
    out: SampleExamples,
    rows: list[Annotation],
    raters: list[uuid.UUID],
    rule: str,
    budget: WorkBudget,
    *,
    one_sample: bool,
    deadline: float,
    trains: Trains,
    label_name: str,
    outlines: bool = True,
) -> None:
    """What ``raters``' work gives combined by ``rule``, as a final set built
    by that rule would be. Runs off the event loop, because combining can take
    a while.

    Without ``outlines``, only which objects all of them drew, frame by frame
    (the matching, a tenth of the work), which is what the list of samples
    needs. The outlines are computed when training starts, for the samples
    kept; outlines already combined, and unchanged since, are returned at once.

    After ``deadline``, nothing more is combined, and the sample gets a note.
    A single layer, or outlines already combined, cost nothing and are still
    returned."""
    work = [a for a in rows if not a.is_final and a.adjudicates_id is None]
    if len(raters) == 1:
        # A single layer is what every rule keeps: its shapes are used as drawn,
        # instead of being redrawn by the combining (which approximates an
        # outline in bands).
        _own(out, (a for a in work if a.created_by_id == raters[0]), trains=trains)
        return
    theirs = [a for a in work if a.created_by_id in raters]
    if not theirs:
        return
    boxes_train = AnnotationType.bounding_box in trains
    cache_key = (*_combined_cache_key(out.sample_id, raters, theirs, rule), boxes_train)
    combined = _COMBINED.get(cache_key)
    if combined is None and _now() > deadline:
        out.note = (
            f"{label_name}: not computed in time. Build its final set, or choose other annotations."
        )
        return
    pieces = _pieces(work, raters)
    if not pieces:
        return
    by_id = {pc.annotation_id: pc for pc in pieces}
    # One sample, from its editor, has a larger budget than each sample of
    # the whole workspace; past either, the advice is the same.
    too_large = (
        f"{label_name}: too many outlines to combine. Build its final set, or choose other "
        "annotations."
    )
    if not outlines and combined is None:
        try:
            found = await asyncio.to_thread(
                _matched_objects, pieces, len(raters), budget, boxes_train, rule
            )
        except AgreementTooLarge:
            out.note = too_large
            return
        for frame, sources, fallback in found:
            out.frames.setdefault(frame, {})[_combined_key(sources, by_id, fallback)] = []
        out.pending = bool(found)
        return
    if combined is None:
        try:
            shapes = await asyncio.to_thread(
                consensus.plan_shapes, pieces, len(raters), rule, budget
            )
        except AgreementTooLarge:
            out.note = too_large
            return
        words_of = {str(a.id): _shape_words(a) for a in theirs}
        combined = [
            (
                sh.frame,
                _combined_key(sh.sources, by_id, sh.object_key),
                array("d", (float(c) for pt in sh.points for c in pt[:2])),
                # As the final set writes them (the words most of them have).
                final_set_service._words_of_shapes([words_of.get(i) for i in sh.sources]),
            )
            for sh in shapes
            if (sh.kind == "polygon" or (sh.kind == "bounding_box" and boxes_train))
            and len(sh.points) >= 3
        ]
        _remember(cache_key, combined)
    else:
        _COMBINED.move_to_end(cache_key)
    for frame, key, flat, words in combined:
        out.add(frame, key, [[flat[i], flat[i + 1]] for i in range(0, len(flat), 2)], words)


def _keeps(rule: str, raters: int) -> str:
    """The rule as a sample's notes name it: "the intersection", "the union",
    "the majority (2 of 3)" (with two annotators, a majority needs both, which
    is not obvious), as the final set panel says it (shortLabelLines)."""
    if rule == "majority":
        return f"the majority ({consensus.needed(rule, raters)} of {raters})"
    return f"the {rule}"


def _matched_objects(
    pieces: list[consensus.Piece],
    raters: int,
    budget: WorkBudget,
    boxes: bool = False,
    rule: str = "intersection",
) -> list[tuple[int, list[str], str]]:
    """The objects ``rule`` keeps of the raters' work, per frame, without combining their
    outlines: (frame, the annotations it is made of, its key). This is the
    same matching that plan_shapes then combines, so an object's key is the
    same here as once its outlines are computed. Only objects whose combining
    gives what training uses are kept: an outline, or, with ``boxes``, a box
    (boxes alone stay a box)."""
    kept = ("polygon", "bounding_box") if boxes else ("polygon",)
    return [
        (o.frame, o.sources, o.key)
        for o in consensus.plan_objects(pieces, raters, rule, budget)
        if consensus.combined_kind(o.group) in kept
    ]


async def _raters_by_sample(
    db: AsyncSession, samples: list[Sample]
) -> dict[uuid.UUID, list[uuid.UUID]]:
    """Each sample's annotators, as its final set counts them, who have drawn
    anything on it: theirs are the layers that exist (someone assigned who
    has not started would leave every intersection and majority empty).

    The same result as final_set_service._rater_ids, for all the samples at
    once, from their assignments (loaded with them) and one query for who has
    worked where. Done sample by sample, a large workspace would spend seconds
    here and reach the time limit before any combining (a test checks that
    the two give the same result)."""
    work: dict[uuid.UUID, set[uuid.UUID]] = defaultdict(set)
    if samples:
        for sid, uid in (
            await db.execute(
                select(Annotation.sample_id, Annotation.created_by_id)
                .where(
                    Annotation.sample_id.in_([smp.id for smp in samples]),
                    Annotation.is_final.is_(False),
                    Annotation.adjudicates_id.is_(None),
                    Annotation.created_by_id.is_not(None),
                )
                .distinct()
            )
        ).all():
            work[sid].add(uid)
    out: dict[uuid.UUID, list[uuid.UUID]] = {}
    for smp in samples:
        assigned, reviewers = roster_of(smp)
        if not assigned:
            assigned = set(work[smp.id])
        out[smp.id] = [r for r in sorted(assigned - reviewers, key=str) if r in work[smp.id]]
    return out


def _in_layer(
    a: Annotation,
    chosen: str,
    *,
    user_id: uuid.UUID,
    person_id: uuid.UUID | None,
    raters: list[uuid.UUID],
    taken_out: set[uuid.UUID],
    trains: Trains,
) -> bool:
    """Whether a shape would have been used for training in the layer a sample
    gives (for counting what was left out of it). ``taken_out``: the shapes a
    reviewer corrected or rejected, which every layer leaves out anyway."""
    if chosen == "final":
        return a.is_final and a.annotation_type in trains
    if a.is_final:
        return False
    if chosen == "all":
        return a.annotation_type in trains and a.id not in taken_out
    if a.adjudicates_id is not None:
        return False
    if chosen == "rule":
        # Boxes feed a combining; one annotator's layer is taken as drawn.
        return a.created_by_id in raters and (len(raters) > 1 or a.annotation_type in trains)
    who = user_id if chosen == "mine" else person_id
    return a.created_by_id == who and a.annotation_type in trains


async def examples(
    db: AsyncSession,
    workspace_id: uuid.UUID,
    label_id: uuid.UUID,
    label_name: str,
    source: str,
    user: User,
    person_id: uuid.UUID | None = None,
    sample_id: uuid.UUID | None = None,
    release: Callable[[], Awaitable[None]] | None = None,
    *,
    outlines: bool = True,
    sample_ids: list[uuid.UUID] | None = None,
    blind_rule: bool = True,
    boxes: bool = False,
) -> TrainingExamples:
    """The training objects of ``label_id`` in each sample of the workspace
    (or the one sample), from the layer ``source`` picks. A sample that gives
    nothing is left out, unless its layer might have given something and had
    none: then it is listed with a ``note`` explaining why. With ``boxes``,
    drawn boxes are used as well as outlines (for an object detector).

    Everything is read first; ``release`` then ends the transaction, so the
    combining, which can take a while, does not keep a database connection."""
    if source not in SOURCES:
        raise ValueError(f"Unknown source {source!r}")
    trains = OUTLINES_AND_BOXES if boxes else OUTLINES
    started = _now()
    deadline = started + settings.training_combine_seconds
    stale_deadline = started + settings.training_final_check_seconds
    q = (
        select(Sample, Dataset)
        .join(Dataset, Dataset.id == Sample.dataset_id)
        .where(Dataset.workspace_id == workspace_id)
        .order_by(Dataset.name, Dataset.id, Sample.name, Sample.id)
        # For the blind rule (sample_metrics.is_blind_on reads them).
        .options(selectinload(Sample.assignments))
    )
    if sample_id is not None:
        q = q.where(Sample.id == sample_id)
    if sample_ids is not None:
        q = q.where(Sample.id.in_(sample_ids))
    pairs: list[tuple[Sample, Dataset]] = [(s, d) for s, d in (await db.execute(q)).all()]
    ids = [s.id for s, _ in pairs]
    rows = (
        (
            await db.execute(
                select(Annotation)
                .where(
                    Annotation.sample_id.in_(ids),
                    Annotation.label_id == label_id,
                    Annotation.annotation_type.in_(_AREA),
                )
                .order_by(Annotation.frame_number, Annotation.created_at, Annotation.id)
            )
        )
        .scalars()
        .all()
        if ids
        else []
    )
    # A shape on a frame the video does not have (from an import, for
    # example) would be captured on the video's last frame instead, pairing
    # its mask with the wrong picture. It is left out, and the sample's note
    # gives how many of its layer's shapes were.
    frames_of = {smp.id: ds.frame_count for smp, ds in pairs}
    past_end: dict[uuid.UUID, list[Annotation]] = defaultdict(list)
    kept_rows = []
    for a in rows:
        n = frames_of.get(a.sample_id)
        if a.frame_number < 0 or (n and a.frame_number >= n):
            past_end[a.sample_id].append(a)
        else:
            kept_rows.append(a)
    rows = kept_rows
    by_sample: dict[uuid.UUID, list[Annotation]] = defaultdict(list)
    for a in rows:
        by_sample[a.sample_id].append(a)
    # On a sample the caller annotates blind, only their own shapes exist for
    # them: nobody else's, including the final set's, so that whether others
    # drew the label there is not revealed (not even as an empty listing).
    # With ``blind_rule`` False (the workspace page, where a manager can train
    # on any layer), every layer is available, whoever annotates.
    blind = (
        {
            smp.id
            for smp, _ in pairs
            if by_sample.get(smp.id) and sample_metrics.is_blind_on(smp, user.id)
        }
        if blind_rule
        else set()
    )
    for sid in blind:
        by_sample[sid] = [
            a
            for a in by_sample[sid]
            if a.created_by_id == user.id and not a.is_final and a.adjudicates_id is None
        ]
    own_ids = {a.id for sid in blind for a in by_sample[sid]}
    rows = [a for a in rows if a.sample_id not in blind or a.id in own_ids]
    for sid in blind & past_end.keys():
        past_end[sid] = [
            a
            for a in past_end[sid]
            if a.created_by_id == user.id and not a.is_final and a.adjudicates_id is None
        ]
    # Only samples with shapes of the label can give anything: the rest are
    # not looked at further (most of a large workspace, for one label).
    pairs = [(s, d) for s, d in pairs if by_sample.get(s.id)]
    ids = [s.id for s, _ in pairs]
    if not pairs:
        if release is not None:
            await release()
        return TrainingExamples([], [])

    # Which samples have a final set at all (of any label): those use it in
    # "auto", even when it has nothing of this label.
    with_final = set(
        (
            await db.execute(
                select(Annotation.sample_id)
                .where(Annotation.sample_id.in_(ids), Annotation.is_final.is_(True))
                .distinct()
            )
        ).scalars()
    )
    # Corrections of any label or kind, and rejections, for "all".
    corrected: set[uuid.UUID] = {
        aid
        for aid in (
            await db.execute(
                select(Annotation.adjudicates_id).where(
                    Annotation.sample_id.in_(ids), Annotation.adjudicates_id.is_not(None)
                )
            )
        ).scalars()
        if aid is not None
    }
    rejected = set(
        (
            await db.execute(
                select(Adjudication.annotation_id)
                .join(Annotation, Annotation.id == Adjudication.annotation_id)
                .where(
                    Annotation.sample_id.in_(ids),
                    Adjudication.verdict == AdjudicationVerdict.rejected,
                )
            )
        ).scalars()
    )

    # Each sample's layer, and whose work its rule combines.
    raters_of = await _raters_by_sample(db, [smp for smp, _ in pairs]) if source == "auto" else {}
    ws_rule = await final_set_service.rule_of_workspace(db, workspace_id)
    plans: list[tuple[Sample, Dataset, str, list[uuid.UUID], str | None, bool, str]] = []
    for sample, ds in pairs:
        has_final = sample.final_built_at is not None or sample.id in with_final
        chosen, raters, note = source, [], None
        # The rule its final set is built by (final_set_service.effective_rule).
        rule = sample.overlap_rule or ws_rule
        if sample.id in blind:
            if not (
                source in ("auto", "all", "mine") or (source == "person" and person_id == user.id)
            ):
                # The final set or someone else's layer, neither of which the
                # caller can see on this sample.
                continue
            chosen = "mine"
            note = "You annotate this sample, so only your own shapes are used."
        elif source == "auto" and has_final:
            chosen = "final"
        elif source == "auto":
            raters = raters_of.get(sample.id, [])
            # Nobody's work, or only the caller's (annotating alone): use their
            # own.
            chosen = "rule" if raters and raters != [user.id] else "mine"
        if chosen == "final" and has_final and _now() > stale_deadline:
            note = "Not checked in time whether its final set is up to date."
        elif (
            chosen == "final" and has_final and await final_set_service.approval_blocker(db, sample)
        ):
            # Only changed work counts: a final set built by a rule other than
            # the current one is still valid (it keeps its rule).
            note = "Its final set was built before later changes to the annotators' work."
        plans.append((sample, ds, chosen, raters, note, has_final, rule))

    # Who drew what (on a sample the caller annotates blind, ``rows`` has only
    # their own shapes, so nobody else is named from it).
    names: dict[uuid.UUID, str] = {}
    drawn: dict[uuid.UUID, int] = defaultdict(int)
    for a in rows:
        if (
            a.is_final
            or a.adjudicates_id is not None
            or a.created_by_id is None
            or a.annotation_type not in trains
        ):
            continue
        drawn[a.created_by_id] += 1
    # An annotator whose work the rule combines and who drew none of these
    # shapes is named in the sample's note.
    named = set(drawn) | {r for plan in plans for r in plan[3]}
    if named:
        for uid, name in (
            await db.execute(select(User.id, User.full_name).where(User.id.in_(named)))
        ).all():
            names[uid] = name

    if release is not None:
        await release()

    # One sample, from its editor, may take as long as building its final
    # set; for the workspace, or some of its samples, each sample gets the
    # bulk per-sample budget.
    one_sample = sample_id is not None
    out: list[SampleExamples] = []
    for sample, ds, chosen, raters, note, has_final, rule in plans:
        here = by_sample[sample.id]
        ex = SampleExamples(
            sample.id, sample.name, ds.id, ds.name, float(ds.fps or 30), chosen, note=note
        )
        ex.clips_from = sample_clips.joined_from(ds.made_from)
        work = [a for a in here if not a.is_final]
        might = False  # whether this sample's layer could have given anything
        if chosen == "final":
            might = has_final
            _final(ex, [a for a in here if a.is_final], work, trains=trains)
            if might and not ex.examples and not ex.note:
                ex.note = f"{label_name}: none in its final set."
        elif chosen == "rule":
            might = bool(raters)
            ex.rule = rule
            # Fewer annotators with a shape of this label that the combining
            # takes (_pieces: a box counts, as in a final set) than the rule
            # needs leave nothing it keeps: said at once, without combining
            # the others' work.
            drew = {
                a.created_by_id
                for a in work
                if a.adjudicates_id is None and final_set_service._points(a)
            }
            need = consensus.needed(rule, len(raters))
            missing = [r for r in raters if r not in drew] if len(raters) > 1 else []
            if missing and len(raters) - len(missing) < need:
                ex.layers = len(raters)
                who = (
                    " and ".join(names.get(r) or "an annotator" for r in missing)
                    if len(missing) <= 2
                    else f"{len(missing)} of its annotators"
                )
                ex.note = f"{label_name}: {who} drew none, so {_keeps(rule, len(raters))} of this label is null."
            elif raters:
                ex.layers = len(raters)
                budget = (
                    final_set_service.build_budget()
                    if one_sample
                    else agreement_service.bulk_sample_budget()
                )
                await _combined(
                    ex,
                    here,
                    raters,
                    rule,
                    budget,
                    one_sample=one_sample,
                    deadline=deadline,
                    trains=trains,
                    label_name=label_name,
                    outlines=outlines,
                )
                if not ex.examples and not ex.note:
                    ex.note = f"{label_name}: {_keeps(rule, len(raters))} keeps no shape."
        elif chosen == "mine":
            _own(
                ex,
                (a for a in work if a.created_by_id == user.id and a.adjudicates_id is None),
                trains=trains,
            )
            # Listed when the default fell back to the caller's own shapes (or
            # they work blind here) and found none.
            might = source == "auto" or sample.id in blind
            if might and not ex.examples and not ex.note:
                ex.note = f"{label_name}: none drawn by you."
        elif chosen == "person":
            _own(
                ex,
                (a for a in work if a.created_by_id == person_id and a.adjudicates_id is None),
                trains=trains,
            )
        else:  # all
            _everyone(ex, work, corrected, rejected, trains=trains)
            # Listed when review removed all its outlines.
            might = any(a.annotation_type in trains for a in work)
            if might and not ex.examples:
                ex.note = (
                    f"{label_name}: every shape was rejected, or corrected into another label "
                    "or kind."
                )
        # Only the chosen layer's shapes are counted (on a sample the caller
        # annotates blind, only their own exist to count).
        n = sum(
            _in_layer(
                a,
                chosen,
                user_id=user.id,
                person_id=person_id,
                raters=raters,
                taken_out=corrected | rejected,
                trains=trains,
            )
            for a in past_end.get(sample.id, ())
        )
        if n:
            w = media_words.words(ds)
            past = (
                f"{n} shape{'s' if n != 1 else ''} on {w.frames} past the end of the {w.video} "
                "left out."
            )
            ex.note = f"{ex.note} {past}" if ex.note else past
        if ex.examples or (might and ex.note):
            out.append(ex)

    people = sorted(
        (
            {"id": str(uid), "name": names.get(uid) or "Unknown", "shapes": n}
            for uid, n in drawn.items()
        ),
        key=lambda p: (str(p["name"]).lower(), p["id"]),
    )
    return TrainingExamples(out, people)
