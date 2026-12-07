"""The shapes a run writes: points as prompts, shapes of one label joined into one,
reports, small masks, boxes, and the words on shapes."""

import uuid

import pytest
from sqlalchemy import select

from src.models.annotation import Annotation, AnnotationSource
from src.models.tracking import TrackedShape, TrackingStatus
from src.services import tracking_masks
from src.services.tracking_ai import AIRefused
from tests import tracking_world
from tests.tracking_world import (
    AWAY,
    FOUND,
    HERE,
    annotation,
    draw,
    objects,
    post_shape,
    run_to_end,
    shapes,
    start,
    the_run,
)

# The fixture the tracking worker tests share, defined in tests/tracking_world.py.
world = tracking_world.world


async def draw_points(world, frame, points, label=None, **over):
    r = await world["owner"].post(
        "/api/annotations",
        {
            "sample_id": world["sid"],
            "label_id": (label or world["label"])["id"],
            "frame_number": frame,
            "annotation_type": "point",
            "geometry": {"points": points},
            **over,
        },
    )
    assert r.status_code == 201, r.text


#: Inside FOUND (80 to 160), in capture coordinates.
WITHIN = [[90, 90], [120, 90], [120, 120], [90, 120]]


async def merged_rows(world) -> dict[int, list[TrackedShape]]:
    async with world["factory"]() as db:
        rows = (await db.execute(select(TrackedShape))).scalars().all()
    out: dict[int, list[TrackedShape]] = {}
    for row in rows:
        out.setdefault(row.frame_number, []).append(row)
    return out


async def texts_by_frame(world) -> dict[int, set]:
    async with world["factory"]() as db:
        rows = (await db.execute(select(TrackedShape))).scalars().all()
    out: dict[int, set] = {}
    for row in rows:
        out.setdefault(row.frame_number, set()).add(row.geometry.get("text"))
    return out


async def test_points_are_a_keyframe(world):
    await draw_points(world, 0, [[150.0, 150.0]])
    await start(world, end_frame=50)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    points, negatives, min_area, base_model, model_id = world["ai"].points_asked[0]
    assert points == [[pytest.approx(120.0), pytest.approx(120.0)]]
    assert negatives == []
    # 500 pixels on the video are 320 on a capture at 0.8.
    assert min_area == pytest.approx(320.0)
    assert (base_model, model_id) == ("large", None)
    # What the model made of them is the mask that goes on, as with any keyframe.
    seeds = world["ai"].sessions[0]["seeds"]
    assert seeds[0][2] == "mask"
    assert tracking_masks.from_png(seeds[0][3]).getbbox() == (120, 120, 221, 221)
    assert sorted(await shapes(world)) == list(range(51))


async def test_the_points_of_everything_else_are_negative_points(world, make_label):
    other = await make_label(world["owner"], world["ws"]["id"], name="Forceps")
    await draw_points(world, 0, [[150.0, 150.0]])
    await draw_points(world, 0, [[900.0, 500.0]])
    await draw_points(world, 0, [[500.0, 300.0]], label=other)
    await draw_points(world, 9, [[10.0, 10.0]])
    await start(world, end_frame=5)
    await run_to_end(world)
    given = world["ai"].points_asked
    assert len(given) == 3
    assert all(len(asked[0]) == 1 and len(asked[1]) == 2 for asked in given)


async def test_the_points_of_one_group_are_one_object(world):
    await draw_points(world, 0, [[150.0, 150.0]], group_id=3)
    await draw_points(world, 0, [[160.0, 160.0]], group_id=3)
    await start(world, end_frame=5)
    await run_to_end(world)
    assert len(await objects(world)) == 1
    points, negatives, *_ = world["ai"].points_asked[0]
    assert len(points) == 2
    assert negatives == []


async def test_points_on_a_tracked_object_correct_it(world):
    await draw(world, 0, HERE)
    await draw_points(world, 100, [[150.0, 150.0]])
    await start(world, end_frame=200)
    await run_to_end(world)
    assert len(await objects(world)) == 1
    assert len(world["ai"].points_asked) == 1


async def test_objects_of_a_label_on_one_spot_are_made_one_where_nothing_is_drawn(world):
    """Two objects of one label found on the same spot: one thing tracked
    twice. Its shapes are joined into one, except on the frame the person
    drew: what they drew stands."""
    await draw(world, 0, HERE)
    await draw(world, 300, AWAY)
    await start(world, end_frame=400)
    run = await run_to_end(world)
    objs = await objects(world)
    assert [(o.number, o.start_frame) for o in objs] == [(1, 0), (2, 300)]
    frames = await shapes(world)
    assert sorted(frames) == list(range(401))
    assert frames[300] == 2
    assert all(frames[f] == 1 for f in range(301, 401))
    # A run makes no report.
    assert run.quality is None


async def test_a_shape_inside_another_of_its_label_is_made_one_with_it(world):
    """Each object where it was drawn, and the second one inside the first on
    frames 0 to 19: one outline of both, kept by the first."""
    world["ai"].by_seed = True
    world["ai"].rings_on = {1: {f: [FOUND] for f in range(20)}, 2: {f: [WITHIN] for f in range(20)}}
    await draw(world, 0, HERE)
    await draw(world, 0, AWAY)
    await start(world, end_frame=40)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    first, second = await objects(world)
    if first.number != 1:
        first, second = second, first
    by_frame = await merged_rows(world)
    # Frame 0 is drawn: left as found.
    assert len(by_frame[0]) == 2
    for f in range(1, 20):
        (row,) = by_frame[f]
        assert row.object_id == first.id
        assert row.geometry["merged"] == [str(second.id)]
        # The fake outline is the box around both, in annotation coordinates.
        assert row.geometry["rings"] == [HERE]
    for f in range(20, 41):
        assert {row.object_id for row in by_frame[f]} == {first.id, second.id}
        assert all("merged" not in row.geometry for row in by_frame[f])
    # Asked once, for the 19 frames, with both shapes each time.
    (asked,) = world["ai"].unions
    assert len(asked) == 19
    assert all(len(rings) == 2 for rings in asked)


async def test_with_no_outline_from_the_ai_service_shapes_are_kept_apart(world):
    world["ai"].by_seed = True
    world["ai"].rings_on = {1: {f: [FOUND] for f in range(20)}, 2: {f: [WITHIN] for f in range(20)}}
    world["ai"].union_fails = AIRefused("404 on /masks/union")
    await draw(world, 0, HERE)
    await draw(world, 0, AWAY)
    await start(world, end_frame=40)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    by_frame = await merged_rows(world)
    assert all(len(by_frame[f]) == 2 for f in range(41))


async def test_objects_of_different_labels_that_overlap_are_both_kept(world, make_label):
    other = await make_label(world["owner"], world["ws"]["id"], name="Forceps")
    await draw(world, 0, HERE)
    await draw(world, 0, HERE, label_id=other["id"])
    await start(world, end_frame=50)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert len(await objects(world)) == 2


async def test_a_fix_before_the_first_keyframe_is_honoured_from_a_later_frame(world):
    await draw(world, 500)
    await start(world, end_frame=700)
    await run_to_end(world)
    obj = (await objects(world))[0]
    await draw(world, 200, HERE, track_id=str(obj.id))
    world["ai"].sessions.clear()
    await start(world, start_frame=250, end_frame=700)
    await run_to_end(world)
    first = world["ai"].sessions[0]
    assert 200 in first["numbers"]
    assert [o.id for o in await objects(world)] == [obj.id]


async def test_a_fix_of_an_object_short_of_its_first_keyframe_in_a_shorter_run(world):
    await draw(world, 500, HERE)
    await start(world, end_frame=600)
    await run_to_end(world)
    obj = (await objects(world))[0]
    await draw(world, 200, HERE, track_id=str(obj.id))
    await start(world, end_frame=300)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done, run.error
    assert [o.id for o in await objects(world)] == [obj.id]


async def test_a_shape_just_past_an_end_is_not_swallowed_by_the_ended_object(world):
    world["ai"].by_seed = True
    await draw(world, 0, HERE)
    await start(world, end_frame=100)
    await run_to_end(world)
    obj = (await objects(world))[0]
    r = await world["owner"].post(f"/api/tracking/objects/{obj.id}/end", {"frame": 150})
    assert r.status_code == 204
    await draw(world, 160, HERE)
    await start(world, start_frame=140, end_frame=200)
    await run_to_end(world)
    assert [(o.start_frame, o.end_frame) for o in await objects(world)] == [(0, 150), (160, None)]


async def test_every_frame_of_a_reduced_sample_looked_at_shapes_on_its_own(world):
    """A 1 fps sample of the 30 fps video, with SAM2 asked to look at every
    frame: it is given every frame, and keeps shapes on the sample's, every
    30th."""
    r = await world["owner"].post(
        f"/api/samples?dataset_id={world['ds']['id']}",
        {"name": "1 fps", "sample_type": "reduced_fps", "sampling_mode": "fps", "sampling_fps": 1},
    )
    assert r.status_code == 201, r.text
    here = {**world, "sid": r.json()["id"]}
    await draw(here, 0)
    await start(here, end_frame=300, every_frame=True)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done, run.error
    looked = sorted({n for s in world["ai"].sessions for n in s["numbers"]})
    assert looked == list(range(301))
    assert sorted(await shapes(world)) == list(range(0, 301, 30))
    (obj,) = await objects(world)
    assert obj.step == 30


async def test_keyframes_never_crowd_out_the_frames_to_track(world):
    """Many keyframes on a machine with little room: fewer are kept, and the run
    does not wait for room that never comes."""
    for frame in range(0, 400, 10):
        await draw(world, frame)
    await start(world, end_frame=600)
    world["ai"].room = 40
    run = await run_to_end(world, passes=200)
    assert run.status == TrackingStatus.done, run.error
    assert max(await shapes(world)) == 600
    assert all(len(s["numbers"]) <= 40 for s in world["ai"].sessions)


async def test_the_last_phase_needs_no_video(world, set_dataset_row):
    await draw(world, 0)
    await start(world, end_frame=20)
    await world["worker"].one_pass()
    await world["worker"].one_pass()
    assert (await the_run(world)).phase == "tidying"
    await set_dataset_row(world["ds"]["id"], video_status="error")
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done, run.error


async def test_a_stretch_short_of_a_first_keyframe_leaves_that_object_alone(world):
    """This run cannot reach its keyframe to track it again."""
    world["ai"].by_seed = True
    await draw(world, 10, HERE)
    await draw(world, 100, AWAY)
    await start(world, end_frame=200)
    await run_to_end(world)
    before = await shapes(world)
    assert before[30] == 1
    assert before[150] == 2
    await start(world, end_frame=50)
    await run_to_end(world)
    after = await shapes(world)
    assert after[30] == 1
    assert after[150] == 2


async def test_keyframes_off_the_beat_never_take_progress_past_all_of_it(world):
    for frame in range(1, 40, 3):
        await draw(world, frame, HERE)
    await start(world, end_frame=99, step=10)
    await world["worker"].one_pass()
    run = await the_run(world)
    assert run.frames_done <= run.frames_total


async def test_small_masks_are_kept(world):
    """A car far away is a few hundred pixels: what the model found stays,
    whatever its size."""
    await draw(world, 0)
    await start(world, end_frame=100)
    small = [[300, 300], [324, 300], [324, 324], [300, 324]]
    world["ai"].rings_on[1] = {n: [small] for n in range(50, 60)}
    run = await run_to_end(world)
    frames = await shapes(world)
    assert run.status == TrackingStatus.done
    assert sorted(frames) == list(range(101))


async def test_an_object_of_nothing_but_small_masks_stays(world):
    await draw(world, 0, [[100.0, 100.0], [120.0, 100.0], [120.0, 120.0], [100.0, 120.0]])
    await start(world, end_frame=20)
    small = [[300, 300], [324, 300], [324, 324], [300, 324]]
    world["ai"].rings_on[1] = {n: [small] for n in range(21)}
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert len(await objects(world)) == 1
    assert sorted(await shapes(world)) == list(range(21))


async def test_a_box_is_seeded_as_a_box(world):
    r = await world["owner"].post(
        "/api/annotations",
        {
            "sample_id": world["sid"],
            "label_id": world["label"]["id"],
            "frame_number": 5,
            "annotation_type": "bounding_box",
            "geometry": {"points": HERE},
        },
    )
    assert r.status_code == 201, r.text
    await start(world, end_frame=50)
    await run_to_end(world)
    seed = world["ai"].sessions[0]["seeds"][0]
    assert seed[2] == "box"
    assert seed[3] == pytest.approx([80.0, 80.0, 160.0, 160.0])


async def test_the_shape_on_a_box_frame_names_the_box(world):
    # Drawn boxes stay boxes, even those from YOLO; a box becomes an outline
    # only when a SAM2 run starts from it. The shape stored where a box started
    # the object records which box, so the editor turns that one box into the
    # outline and no other.
    r = await world["owner"].post(
        "/api/annotations",
        {
            "sample_id": world["sid"],
            "label_id": world["label"]["id"],
            "frame_number": 5,
            "annotation_type": "bounding_box",
            "geometry": {"points": HERE},
        },
    )
    assert r.status_code == 201, r.text
    box_id = r.json()["id"]
    await start(world, end_frame=50)
    await run_to_end(world)
    r = await world["owner"].get(f"/api/tracking/samples/{world['sid']}/shapes?start=0&end=50")
    assert r.status_code == 200, r.text
    shapes = r.json()["shapes"]
    named = {s["frame"]: s["box_id"] for s in shapes if s["box_id"]}
    assert named == {5: box_id}
    assert all(s["box_id"] is None for s in shapes if s["frame"] != 5)


async def test_a_box_the_run_used_becomes_its_outline_as_the_shape_is_stored(world):
    """The box becomes the outline when the shape is stored, not only when the
    editor shows its frame. Otherwise a frame not looked at yet, an object
    accepted all at once, or one ended after the run would leave boxes beside
    the outlines."""
    first = await post_shape(world, 5, kind="bounding_box", group_id=9, instance_id=1)
    later = await post_shape(world, 30, kind="bounding_box", group_id=12, instance_id=1)
    unused = await post_shape(world, 70, kind="bounding_box", group_id=13, instance_id=1)
    await start(world, end_frame=50)
    await run_to_end(world)
    (obj,) = await objects(world)
    for ann_id in (first, later):
        a = await annotation(world, ann_id)
        assert a.annotation_type.value == "polygon"
        assert a.source == AnnotationSource.sam2
        assert a.confidence is None
        assert a.track_id == obj.id
        # One object, one group: the first box's.
        assert (a.group_id, a.instance_id) == (9, obj.number)
        assert a.geometry["points"] == HERE
    # A box past the stretch was not used: it stays a box.
    assert (await annotation(world, unused)).annotation_type.value == "bounding_box"


async def test_the_words_on_a_shape_go_on_every_frame_it_is_tracked_to(world):
    await post_shape(world, 0, geometry={"points": HERE, "text": "left hand"})
    await start(world, end_frame=700)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    texts = await texts_by_frame(world)
    # Across chunks too (they end at 499 and 999).
    assert sorted(texts) == list(range(701))
    assert all(t == {"left hand"} for t in texts.values())


async def test_words_written_on_a_later_shape_go_on_from_there(world):
    await post_shape(world, 0, geometry={"points": HERE, "text": "left hand"})
    await post_shape(world, 30, geometry={"points": HERE, "text": "right hand"})
    # A shape with no words leaves them as they were.
    await post_shape(world, 60)
    await start(world, end_frame=90)
    await run_to_end(world)
    assert len(await objects(world)) == 1
    texts = await texts_by_frame(world)
    assert all(texts[f] == {"left hand"} for f in range(30))
    assert all(texts[f] == {"right hand"} for f in range(30, 91))


async def test_words_written_after_a_run_go_on_with_the_next(world):
    """Written on a shape the run had made, then tracked again from there."""
    await draw(world, 0)
    await start(world, end_frame=50)
    await run_to_end(world)
    (obj,) = await objects(world)
    await post_shape(
        world,
        10,
        geometry={"points": HERE, "text": "left hand"},
        track_id=str(obj.id),
        source="propagated",
    )
    await start(world, start_frame=20, end_frame=60)
    await run_to_end(world)
    texts = await texts_by_frame(world)
    assert all(texts[f] == {"left hand"} for f in range(21, 61))


async def test_a_box_becoming_its_outline_keeps_its_words(world):
    box = await post_shape(
        world,
        5,
        kind="bounding_box",
        group_id=9,
        instance_id=1,
        geometry={"points": HERE, "text": "right hand"},
    )
    await start(world, end_frame=20)
    await run_to_end(world)
    a = await annotation(world, box)
    assert a.annotation_type.value == "polygon"
    assert a.geometry == {"points": HERE, "text": "right hand"}
    texts = await texts_by_frame(world)
    assert all(texts[f] == {"right hand"} for f in range(5, 21))


async def test_words_cleared_while_a_run_goes_stay_cleared(world):
    """Words cleared between two chunks on the person's shapes of the object
    stay cleared: the run's own words from before do not come back."""
    drawn = await post_shape(world, 0, geometry={"points": HERE, "text": "left hand"})
    await start(world, end_frame=700)
    await world["worker"].one_pass()
    (obj,) = await objects(world)
    # A shape of it accepted, and the words cleared on every shape of it.
    await post_shape(world, 100, track_id=str(obj.id), source="propagated")
    r = await world["owner"].patch(f"/api/annotations/{drawn}", {"geometry": {"points": HERE}})
    assert r.status_code == 200, r.text
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done, run.error
    texts = await texts_by_frame(world)
    assert all(texts[f] == {"left hand"} for f in range(1, 500))
    assert all(texts[f] == {None} for f in range(500, 701))


async def test_the_outlines_a_run_goes_from_become_part_of_the_object(world):
    first = await post_shape(world, 0, group_id=7, instance_id=5)
    fix = await post_shape(world, 30, group_id=9, instance_id=6)
    await start(world, end_frame=60)
    await run_to_end(world)
    (obj,) = await objects(world)
    for ann_id in (first, fix):
        a = await annotation(world, ann_id)
        assert (a.track_id, a.group_id, a.instance_id) == (obj.id, 7, obj.number)


async def test_an_outline_with_no_group_gets_the_one_its_object_will_have(world):
    """Made through the API, or loaded from a COCO file of another tool, a shape
    may have no group. It gets the group its object will have, so it and the
    shapes accepted from the run end up in one group, not two."""
    await post_shape(world, 40, points=[[700.0, 50.0], [800.0, 50.0], [800.0, 150.0]], group_id=4)
    drawn = await post_shape(world, 0)
    await start(world, end_frame=10)
    await run_to_end(world)
    objs = await objects(world)
    (obj,) = [o for o in objs if o.start_frame == 0]
    r = await world["owner"].post(
        f"/api/tracking/samples/{world['sid']}/accept", {"object_ids": [str(obj.id)]}
    )
    assert r.status_code == 200, r.text
    async with world["factory"]() as db:
        rows = (
            (await db.execute(select(Annotation).where(Annotation.track_id == obj.id)))
            .scalars()
            .all()
        )
    assert drawn in {str(a.id) for a in rows}
    assert sorted(a.frame_number for a in rows) == list(range(11))
    groups = {a.group_id for a in rows}
    assert len(groups) == 1
    assert None not in groups
    assert 4 not in groups


async def test_a_propagate_track_and_points_are_not_taken(world):
    other = str(uuid.uuid4())
    drawn = await post_shape(world, 0, track_id=other)
    await draw_points(world, 0, [[400.0, 400.0]])
    await start(world, end_frame=10)
    await run_to_end(world)
    assert str((await annotation(world, drawn)).track_id) == other
    async with world["factory"]() as db:
        points = (
            (await db.execute(select(Annotation).where(Annotation.annotation_type == "point")))
            .scalars()
            .all()
        )
    assert points
    assert all(a.track_id is None for a in points)


@pytest.mark.parametrize("words", ["right hand", None])
async def test_words_changed_on_the_drawn_shape_reach_the_whole_object(world, words):
    """The shape a run started from, its words changed or cleared after: the
    shapes accepted from the run have them, in its group."""
    drawn = await post_shape(world, 0, group_id=7, geometry={"points": HERE, "text": "left hand"})
    await start(world, end_frame=20)
    await run_to_end(world)
    (obj,) = await objects(world)
    geometry = {"points": HERE, **({"text": words} if words else {})}
    r = await world["owner"].patch(f"/api/annotations/{drawn}", {"geometry": geometry})
    assert r.status_code == 200, r.text
    r = await world["owner"].post(
        f"/api/tracking/samples/{world['sid']}/accept", {"object_ids": [str(obj.id)]}
    )
    assert r.status_code == 200, r.text
    async with world["factory"]() as db:
        rows = (
            (await db.execute(select(Annotation).where(Annotation.track_id == obj.id)))
            .scalars()
            .all()
        )
    assert sorted(a.frame_number for a in rows) == list(range(21))
    assert {a.geometry.get("text") for a in rows} == {words}
    assert {a.group_id for a in rows} == {7}


@pytest.mark.parametrize("kind", ["GIF", "TIFF", "PPM"])
def test_a_mask_that_is_not_a_png_is_refused(kind):
    import base64
    import io

    from PIL import Image, UnidentifiedImageError

    picture = io.BytesIO()
    Image.new("L", (4, 4), 255).save(picture, kind)
    with pytest.raises(UnidentifiedImageError):
        tracking_masks.from_png(base64.b64encode(picture.getvalue()).decode())
