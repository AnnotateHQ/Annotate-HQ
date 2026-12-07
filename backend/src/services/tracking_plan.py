"""Planning the next chunk of a tracking run. No database or model access.

A run goes through its frames in chunks, as many frames as the AI service can
take, each starting from the last masks of the chunk before. This module
decides which object a hand-drawn shape belongs to, by one rule a person can
keep in mind: a shape drawn over a tracked object corrects it, a shape drawn
elsewhere is an object of its label that the model lost track of, and if there
is no such object it starts a new one. The person never has to say which case
applies.

The AI service cannot be told that a shape is a new object once a chunk has
started, and an object must not exist before it is first drawn, so a chunk
ends just before a shape that the masks known at planning time cannot place.

In a sample made of clips, each clip is a separate moment, possibly long after
the one before: an object ends with its clip, and every shape in the next clip
is an object of that clip. A chunk never spans two clips.
"""

from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, field
from typing import Any

#: A picture of a shape, in whatever form the caller chooses: only the
#: caller's `overlap` function looks inside it.
Mask = Any


@dataclass(frozen=True)
class Keyframe:
    """One object's shapes on one frame, as drawn by the person."""

    frame: int
    label_id: str
    #: The object's outlines in annotation coordinates (several for a split
    #: object).
    rings: tuple[tuple[tuple[float, float], ...], ...]
    #: A box seeds the AI service with a box prompt, and what it finds inside
    #: is tracked.
    box: tuple[float, float, float, float] | None = None
    #: The box's annotation id. The shape a run stores on this frame records
    #: that it came from this box, and the box annotation is then turned into
    #: that outline (tracker_commit._boxes_become_outlines). Only a box a run
    #: started from is converted: other drawn or detected boxes stay boxes.
    box_id: str | None = None
    #: Set when the person corrected a tracked object's shape, so no matching
    #: is needed. If the object is not being tracked yet, it starts again from
    #: here.
    object_id: str | None = None
    #: Points seed the AI service with point prompts: the object's own points
    #: and, as negatives, those on everything else on the frame. `rings` then
    #: only mark where the points are.
    points: tuple[tuple[float, float], ...] = ()
    negatives: tuple[tuple[float, float], ...] = ()
    #: Text the person wrote on the shape ("left hand"). The object's shapes
    #: have this text from here on.
    text: str | None = None
    #: The annotation ids of a drawn outline (not a box, not points). The
    #: object it starts or corrects takes them as its own
    #: (tracker_commit._tie_drawn).
    ids: tuple[str, ...] = ()


@dataclass(frozen=True)
class Known:
    """Where an object was last known to be."""

    object_id: str
    label_id: str
    frame: int
    mask: Mask
    #: False when the frame is the last one it was seen on, rather than the
    #: last frame tracked.
    visible: bool = True
    #: Where the person ended it: no shape after that frame belongs to it.
    end_frame: int | None = None


@dataclass
class ChunkPlan:
    #: The frames to track, in order. When `continues` is set, the first is a
    #: frame already tracked (the one the chunk continues from).
    frames: list[int]
    continues: bool
    #: Keyframes starting new objects, on the first new frame.
    new_objects: list[Keyframe] = field(default_factory=list)
    #: Corrections, by the object they belong to. Corrections of a new object
    #: are under `new_key(i)`, where i is its index in `new_objects`.
    corrections: dict[str, list[Keyframe]] = field(default_factory=dict)
    #: Objects from a clip before the chunk's clip: they end there.
    left: list[str] = field(default_factory=list)


#: How many frames back a keyframe may look for a mask to be placed on, when no
#: tracking result is available: only a nearby earlier frame shows reliably
#: where something is.
_PLACE_WITHIN_FRAMES = 30
#: How much two shapes must overlap, as a fraction of the smaller, for one to
#: count as the same object as the other. Deliberately low: a shape correcting
#: an object that has drifted overlaps it only partly.
MIN_OVERLAP = 0.15


def new_key(index: int) -> str:
    return f"new:{index}"


def planned_after(
    frontier: int,
    start: int,
    end: int,
    step: int,
    keyframes: Iterable[int],
    within: Callable[[int], bool] | None = None,
) -> list[int]:
    """Every frame still to visit, in order: the run's own frames and its
    keyframes. ``within`` tests which frames are in the sample, when not all
    of them are."""
    first = max(frontier + 1, start)
    offset = (first - start) % step
    regular = range(first + (step - offset if offset else 0), end + 1, step)
    extra = {f for f in keyframes if first <= f <= end}
    todo = list(regular) if step == 1 else sorted(set(regular) | extra)
    return todo if within is None else [f for f in todo if within(f)]


def apart(a: int, b: int, within: Callable[[int], bool] | None) -> bool:
    """Whether frame ``a`` and the later frame ``b`` are in different clips."""
    return within is not None and any(not within(f) for f in range(a + 1, b))


def frames_planned(
    start: int, end: int, step: int, within: Callable[[int], bool] | None = None
) -> int:
    """How many frames a run from ``start`` to ``end`` processes."""
    return len(planned_after(start - 1, start, end, step, (), within))


def place_shapes(
    shapes: Sequence[Keyframe],
    known: Sequence[Known],
    overlap: Callable[[Keyframe, Known], float],
    under_way: set[str] | None = None,
    ends: dict[str, int | None] | None = None,
) -> tuple[dict[str, list[Keyframe]], list[Keyframe]]:
    """Which shapes on a frame correct a known object, and which are new.

    Shapes are matched within a label, best overlaps first, each object taking
    one shape. A shape the person tied to an object belongs to that object
    without matching, while the object is ``under_way`` (by default, the
    objects in ``known``). A shape tied to an object that is not being tracked
    starts that object again and is never given to another. A shape on no
    object goes to an object of its label that is out of sight, because an
    object keeps its identity from keyframe to keyframe however far it has
    moved. No shape goes to an object on a frame after the one where it was
    ended (``ends``). Returns the corrections by object, and the shapes that
    start new objects."""
    going = {k.object_id for k in known} if under_way is None else under_way
    last_of = {k.object_id: k.end_frame for k in known} if ends is None else ends

    def past_end(object_id: str | None, frame: int) -> bool:
        end = last_of.get(str(object_id))
        return end is not None and frame > end

    placed: dict[str, list[Keyframe]] = {}
    rest: list[Keyframe] = []
    for shape in shapes:
        if shape.object_id in going and not past_end(shape.object_id, shape.frame):
            placed.setdefault(str(shape.object_id), []).append(shape)
        else:
            rest.append(shape)
    pairs = []
    for i, shape in enumerate(rest):
        if shape.object_id is not None:
            continue
        for other in known:
            if other.label_id != shape.label_id or other.object_id in placed:
                continue
            if past_end(other.object_id, shape.frame):
                continue
            share = overlap(shape, other)
            if share >= MIN_OVERLAP:
                pairs.append((share, i, other.object_id))
    pairs.sort(key=lambda p: -p[0])
    taken: set[int] = set()
    for _share, i, object_id in pairs:
        if i in taken or object_id in placed:
            continue
        placed[object_id] = [rest[i]]
        taken.add(i)
    for i, shape in enumerate(rest):
        if i in taken or shape.object_id is not None:
            continue
        for other in known:
            if (
                not other.visible
                and other.label_id == shape.label_id
                and other.object_id not in placed
                and not past_end(other.object_id, shape.frame)
            ):
                placed[other.object_id] = [shape]
                taken.add(i)
                break
    return placed, [s for i, s in enumerate(rest) if i not in taken]


def plan_chunk(
    frontier: int,
    start: int,
    end: int,
    step: int,
    keyframes: Sequence[Keyframe],
    known: Sequence[Known],
    chunk_frames: int,
    overlap: Callable[[Keyframe, Known], float],
    mask_of: Callable[[Keyframe], Mask],
    within: Callable[[int], bool] | None = None,
) -> ChunkPlan | None:
    """The next chunk after ``frontier``, or None when the run is finished.

    ``keyframes`` are the shapes on frames after the frontier. When no object
    is being tracked, the chunk starts on the next keyframe. ``known`` has the
    objects being tracked, each at the frontier or the last frame it was seen
    on. ``mask_of`` draws a keyframe's shape, so that ``overlap`` can compare
    later shapes with it.
    """
    by_frame: dict[int, list[Keyframe]] = {}
    for k in keyframes:
        if frontier < k.frame <= end and k.frame >= start:
            by_frame.setdefault(k.frame, []).append(k)
    left: list[str] = []
    if known and within is not None:
        upcoming = planned_after(frontier, start, end, step, by_frame, within)
        if upcoming:
            left = [k.object_id for k in known if apart(k.frame, upcoming[0], within)]
            known = [k for k in known if k.object_id not in left]
    alive = [k for k in known if k.visible]
    if not known:
        if not by_frame:
            return None
        frontier = min(by_frame) - 1
    todo = planned_after(frontier, start, end, step, by_frame, within)
    if not todo:
        return None
    first = todo[0]

    # Shapes on the first new frame are placed on the masks at the frontier,
    # the only information here about where the objects really are now.
    corrections, new_objects = place_shapes(by_frame.get(first, ()), known, overlap)

    # Add the following frames until a shape cannot be placed: that frame
    # starts the next chunk.
    references = {k.object_id: k for k in known}
    ends = {k.object_id: k.end_frame for k in known}

    def note(object_id: str, shape: Keyframe) -> None:
        references[object_id] = Known(object_id, shape.label_id, shape.frame, mask_of(shape))

    for object_id, shapes in corrections.items():
        note(object_id, shapes[0])
    for i, shape in enumerate(new_objects):
        note(new_key(i), shape)
    chunk = [first]
    for frame in todo[1:chunk_frames]:
        if apart(chunk[-1], frame, within):
            break
        drawn = by_frame.get(frame)
        if drawn:
            # Always allow at least the previous run frame, however far apart
            # the run's frames are.
            reach = max(_PLACE_WITHIN_FRAMES, step)
            close = [r for r in references.values() if frame - r.frame <= reach]
            placed, unplaced = place_shapes(drawn, close, overlap, set(references), ends)
            if unplaced:
                break
            for object_id, kept in placed.items():
                corrections.setdefault(object_id, []).extend(kept)
                note(object_id, kept[0])
        chunk.append(frame)

    if alive:
        return ChunkPlan([frontier, *chunk], True, new_objects, corrections, left)
    return ChunkPlan(chunk, False, new_objects, corrections, left)
