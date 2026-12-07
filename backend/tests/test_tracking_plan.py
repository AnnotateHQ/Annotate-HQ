"""The plan of a tracking run: where chunks start and stop, and which object a
hand-drawn shape belongs to. Pure logic: masks here are sets of cells."""

from src.services.tracking_plan import (
    Keyframe,
    Known,
    new_key,
    place_shapes,
    plan_chunk,
    planned_after,
)

SQUARE = (((0.0, 0.0), (10.0, 0.0), (10.0, 10.0)),)


def shape(frame, label="tool", at=1, object_id=None):
    """A shape; ``at`` stands for where it is (see ``overlap``)."""
    return Keyframe(frame, label, ((tuple(float(at) for _ in range(2)),) * 3,), object_id=object_id)


def overlap(k: Keyframe, other: Known) -> float:
    """Shapes overlap when they sit at the same place."""
    return 1.0 if k.rings[0][0][0] == other.mask else 0.0


def where(k: Keyframe):
    return k.rings[0][0][0]


def known(oid, frame, at=1.0, label="tool", visible=True):
    return Known(oid, label, frame, at, visible)


def plan(frontier, keyframes, alive=(), start=0, end=999, step=1, chunk=100):
    return plan_chunk(frontier, start, end, step, keyframes, alive, chunk, overlap, where)


def test_a_first_chunk_starts_on_the_first_keyframe():
    """It starts where the object is first drawn: runs go forward only."""
    p = plan(-1, [shape(40)])
    assert p.frames[0] == 40
    assert not p.continues
    assert len(p.frames) == 100
    assert [k.frame for k in p.new_objects] == [40]


def test_nothing_drawn_and_nothing_under_way_ends_the_run():
    assert plan(-1, []) is None


def test_the_last_chunk_stops_at_the_end_of_the_stretch():
    p = plan(95, [], [known("a", 95)], end=120)
    assert p.frames[0] == 95
    assert p.continues
    assert p.frames[-1] == 120


def test_past_the_end_there_is_nothing_more():
    assert plan(120, [], [known("a", 120)], end=120) is None


def test_a_chunk_goes_on_from_the_last_frame_tracked():
    p = plan(99, [], [known("a", 99)])
    assert p.frames[0] == 99
    assert p.frames[1] == 100
    assert p.continues
    # The chunk's size counts only frames not done yet.
    assert len(p.frames) == 101


def test_a_shape_over_a_tracked_object_corrects_it():
    p = plan(99, [shape(100, at=1)], [known("a", 99, at=1.0)])
    assert p.new_objects == []
    assert [k.frame for k in p.corrections["a"]] == [100]


def test_a_shape_anywhere_else_starts_a_new_object():
    p = plan(99, [shape(100, at=7)], [known("a", 99, at=1.0)])
    assert [k.frame for k in p.new_objects] == [100]
    assert p.corrections == {}


def test_a_shape_of_another_label_never_corrects():
    p = plan(99, [shape(100, label="blood", at=1)], [known("a", 99, at=1.0)])
    assert len(p.new_objects) == 1


def test_a_chunk_ends_before_a_shape_nothing_can_place():
    """The AI service cannot be told of a new object mid-chunk, and an object
    must not exist before it is drawn."""
    p = plan(99, [shape(150, at=7)], [known("a", 99, at=1.0)])
    assert p.frames[-1] == 149
    assert p.new_objects == []
    # The next chunk starts there, with the new object on its first new frame.
    q = plan(149, [shape(150, at=7)], [known("a", 149, at=1.0)])
    assert q.frames[:2] == [149, 150]
    assert [k.frame for k in q.new_objects] == [150]


def test_a_shape_far_from_anything_known_starts_the_next_chunk():
    """Over a tracked object's last known place, but a long way on: only the
    tracking result can show which object it is, so the chunk stops short of it."""
    p = plan(99, [shape(300, at=1)], [known("a", 99, at=1.0)], chunk=400)
    assert p.frames[-1] == 299


def test_a_shape_tied_to_an_object_needs_no_stop():
    """The person fixed a tracked shape: it is that object's, however far on."""
    p = plan(99, [shape(150, at=7, object_id="a")], [known("a", 99, at=1.0)])
    assert p.frames[-1] == 199
    assert [k.frame for k in p.corrections["a"]] == [150]


def test_close_keyframes_place_each_other():
    """A stretch drawn frame by frame does not make a chunk per frame."""
    keyframes = [shape(f, at=1) for f in range(100, 130)]
    p = plan(99, keyframes, [known("a", 99, at=1.0)])
    assert len(p.frames) == 101
    assert len(p.corrections["a"]) == 30


def test_two_shapes_go_to_the_better_object():
    a = shape(100, at=1)
    b = shape(100, at=2)
    placed, new = place_shapes([a, b], [known("x", 99, at=2.0), known("y", 99, at=1.0)], overlap)
    assert placed == {"x": [b], "y": [a]}
    assert new == []


def test_one_object_takes_one_shape():
    """Two shapes over one object: the second is a new object, not a second
    correction fighting the first."""
    a, b = shape(100, at=1), shape(100, at=1)
    placed, new = place_shapes([a, b], [known("x", 99, at=1.0)], overlap)
    assert len(placed["x"]) == 1
    assert len(new) == 1


def test_an_object_out_of_sight_can_be_corrected():
    """It left the picture and came back: drawn where it was last seen, it is
    the same object."""
    p = plan(99, [shape(100, at=1)], [known("a", 40, at=1.0, visible=False)])
    assert p.new_objects == []
    assert "a" in p.corrections
    # Nothing to go on from: the chunk starts on the new frame.
    assert not p.continues
    assert p.frames[0] == 100


def test_a_shape_away_from_everything_is_an_object_out_of_sight():
    """An object of the label that tracking no longer follows, wherever it has
    moved: an object keeps its identity from keyframe to keyframe, as long as
    nothing else claims it."""
    p = plan(99, [shape(100, at=9)], [known("a", 40, at=1.0, visible=False)])
    assert p.new_objects == []
    assert "a" in p.corrections


def test_nothing_goes_to_an_object_past_where_it_was_ended():
    ended = Known("a", "tool", 99, 1.0, end_frame=99)
    # Over it, tied to it, or looking for one out of sight.
    assert plan(99, [shape(100, at=1)], [ended]).corrections == {}
    tied = plan(99, [shape(100, at=1, object_id="a")], [ended])
    assert tied.corrections == {}
    assert len(tied.new_objects) == 1
    lost = Known("a", "tool", 50, 1.0, visible=False, end_frame=60)
    assert plan(99, [shape(100, at=9)], [lost]).corrections == {}


def test_a_shape_past_an_end_within_a_chunk_stops_the_chunk_there():
    ended = Known("a", "tool", 140, 1.0, end_frame=150)
    p = plan(140, [shape(160, at=1)], [ended], chunk=100)
    assert p.frames[-1] == 159
    assert p.corrections == {}


def test_a_shape_away_from_an_object_in_sight_is_a_new_one():
    p = plan(99, [shape(100, at=9)], [known("a", 99, at=1.0)])
    assert len(p.new_objects) == 1
    assert p.corrections == {}


def test_an_object_out_of_sight_of_another_label_is_left_alone():
    p = plan(99, [shape(100, at=9)], [known("a", 40, at=1.0, label="other", visible=False)])
    assert len(p.new_objects) == 1


def test_two_shapes_take_two_objects_out_of_sight_and_the_rest_are_new():
    gone = [known("a", 40, at=1.0, visible=False), known("b", 41, at=2.0, visible=False)]
    p = plan(99, [shape(100, at=7), shape(100, at=8), shape(100, at=9)], gone)
    assert set(p.corrections) == {"a", "b"}
    assert len(p.new_objects) == 1


def test_every_nth_frame_with_keyframes_off_the_beat():
    assert planned_after(-1, 0, 20, 5, []) == [0, 5, 10, 15, 20]
    assert planned_after(5, 0, 20, 5, []) == [10, 15, 20]
    assert planned_after(5, 0, 20, 5, [7]) == [7, 10, 15, 20]
    # From a frame off the beat, back on it.
    assert planned_after(7, 0, 20, 5, []) == [10, 15, 20]
    assert planned_after(-1, 3, 13, 5, []) == [3, 8, 13]


def test_keyframes_outside_the_stretch_are_left_out():
    assert plan(-1, [shape(5), shape(900)], start=10, end=20) is None


def test_a_new_object_places_the_shapes_close_after_it():
    """No chunk per frame just after an object's first frame."""
    p = plan(-1, [shape(0, at=1), shape(5, at=1), shape(9, at=1)])
    assert len(p.frames) == 100
    assert len(p.new_objects) == 1
    assert [k.frame for k in p.corrections[new_key(0)]] == [5, 9]


def test_a_jump_over_empty_frames_when_nothing_is_under_way():
    """Everything ended: the run goes straight to the next thing drawn."""
    p = plan(99, [shape(400, at=3)], [])
    assert p.frames[0] == 400
    assert not p.continues


def clips(*stretches):
    return lambda frame: any(a <= frame <= b for a, b in stretches)


def test_an_object_stops_at_the_end_of_its_clip():
    """The next clip may be long after: nothing drawn there, nothing tracked."""
    within = clips((0, 99), (500, 599))
    assert plan_chunk(99, 0, 999, 1, [], [known("a", 99)], 100, overlap, where, within) is None


def test_a_shape_in_the_next_clip_is_a_new_object_even_where_the_last_one_was():
    within = clips((0, 99), (500, 599))
    p = plan_chunk(99, 0, 999, 1, [shape(500, at=1)], [known("a", 99)], 100, overlap, where, within)
    assert p.frames[0] == 500
    assert not p.continues
    assert [k.frame for k in p.new_objects] == [500]
    assert not p.corrections
    assert p.left == ["a"]


def test_an_object_lost_in_an_earlier_clip_takes_no_shape_in_this_one():
    within = clips((0, 99), (500, 599))
    p = plan_chunk(
        519,
        0,
        999,
        1,
        [shape(530, at=1)],
        [known("a", 80, at=1.0, visible=False), known("b", 519, at=5)],
        100,
        overlap,
        where,
        within,
    )
    assert p.frames[0] == 519
    assert p.continues
    assert p.frames[-1] == 529
    assert p.left == ["a"]
    p = plan_chunk(
        529, 0, 999, 1, [shape(530, at=1)], [known("b", 529, at=5)], 100, overlap, where, within
    )
    assert [where(k) for k in p.new_objects] == [1]


def test_a_chunk_ends_with_its_clip():
    within = clips((0, 99), (500, 599))
    p = plan_chunk(-1, 0, 999, 1, [shape(50)], [], 1000, overlap, where, within)
    assert p.frames == list(range(50, 100))
    p = plan_chunk(99, 0, 999, 1, [shape(550)], [known("a", 99)], 1000, overlap, where, within)
    assert p.frames == list(range(550, 600))


def test_inside_a_clip_a_shape_away_from_an_object_in_sight_is_still_new():
    within = clips((0, 99), (500, 599))
    p = plan_chunk(
        519, 0, 999, 1, [shape(520, at=7)], [known("a", 519)], 100, overlap, where, within
    )
    assert [where(k) for k in p.new_objects] == [7]
