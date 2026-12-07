"""Fixes and reruns: runs of one object, fixes of earlier runs, reruns from a
frame, and shapes accepted from a run."""

from sqlalchemy import func, select, text, update

from src.models.annotation import Annotation, AnnotationSource
from src.models.tracking import TrackedShape, TrackingStatus
from src.services import detection_service, tracking_masks
from tests import tracking_world
from tests.tracking_world import (
    AWAY,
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


async def _accepted(world) -> dict[int, AnnotationSource]:
    """Frame -> source of the person's shapes tied to a tracked object."""
    async with world["factory"]() as db:
        rows = (
            await db.execute(
                select(Annotation.frame_number, Annotation.source).where(
                    Annotation.track_id.is_not(None)
                )
            )
        ).all()
    return dict(rows)


async def _accept(world, frames, obj, source="propagated"):
    for frame in frames:
        await draw(world, frame, HERE, source=source, track_id=str(obj.id))


async def test_a_run_of_one_object_follows_only_it(world):
    """A Propagate past 600 frames runs on the server, from the shape it starts
    from only, leaving the person's other objects and shapes of the label as
    they are."""
    await draw(world, 0, AWAY, group_id=2)
    await start(world, end_frame=50)
    await run_to_end(world)
    (other,) = await objects(world)
    seed = await post_shape(world, 0, HERE, group_id=1, instance_id=1)
    stray = await post_shape(world, 10, AWAY, kind="bounding_box", group_id=3)
    sessions_before = len(world["ai"].sessions)
    run_id = await start(world, seed_ids=[seed], end_frame=50)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    made = [o for o in await objects(world) if o.id != other.id]
    assert len(made) == 1
    assert run.object_ids == [str(made[0].id)]
    # One object in its sessions, seeded from its own shape only.
    assert all(
        {seat for _p, seat, *_ in s["seeds"]} == {1} for s in world["ai"].sessions[sessions_before:]
    )
    # The shape it started from is that object's now; the stray box is unused.
    assert (await annotation(world, seed)).track_id == made[0].id
    assert (await annotation(world, stray)).annotation_type.value == "bounding_box"
    # The other object's shapes are as they were.
    async with world["factory"]() as db:
        kept = (
            await db.execute(select(func.count()).where(TrackedShape.object_id == other.id))
        ).scalar_one()
    assert kept == 51
    assert (await the_run(world, run_id)).seed_ids == [seed]


async def test_a_run_of_one_object_from_a_fix_goes_on_as_that_object(world):
    await draw(world, 0, HERE, group_id=1)
    await start(world, end_frame=50)
    await run_to_end(world)
    (obj,) = await objects(world)
    fix = await post_shape(world, 20, HERE, track_id=str(obj.id), group_id=1)
    await start(world, seed_ids=[fix], end_frame=80)
    run = await run_to_end(world)
    assert [o.id for o in await objects(world)] == [obj.id]
    assert run.object_ids == [str(obj.id)]
    assert max(await shapes(world)) == 80


async def test_a_run_of_one_object_keeps_to_what_is_tied_to_it(world):
    """Two objects of a label drawn on frame 0, then Propagate past 600 from a
    fix of one: the other's outline on frame 0 must not be given to the model
    as this object's own, or it could follow the other."""
    await draw(world, 0, HERE, group_id=1)
    await draw(world, 0, AWAY, group_id=2)
    await start(world, end_frame=50)
    await run_to_end(world)
    first, _second = await objects(world)
    fix = await post_shape(world, 20, HERE, track_id=str(first.id), group_id=1)
    world["ai"].sessions.clear()
    await start(world, seed_ids=[fix], end_frame=80)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done, run.error
    assert run.object_ids == [str(first.id)]
    # Frame 0 goes in with this object's own outline only (that outline became
    # part of the object in the first run), never the other's.
    here = tracking_masks.draw_rings([HERE], 0.8, (1024, 576))
    away = tracking_masks.draw_rings([AWAY], 0.8, (1024, 576))
    for s in world["ai"].sessions:
        if 0 not in s["numbers"]:
            continue
        at = s["numbers"].index(0)
        masks = [
            tracking_masks.from_png(m) for p, _, kind, m in s["seeds"] if p == at and kind == "mask"
        ]
        assert masks
        for m in masks:
            assert tracking_masks.overlap_share(m, here) > 0.9
            assert tracking_masks.overlap_share(m, away) == 0


async def test_a_run_of_one_object_goes_on_from_a_shape_a_run_made(world):
    """A Propagate past 600 frames can start from a shape an earlier Track run
    made (accepted while going through the frames). Such shapes are not
    keyframes of a Track run, but one chosen to start from is used as one, and
    the run keeps it, instead of failing with "Nothing to track"."""
    await draw(world, 0, HERE, group_id=1)
    await start(world, end_frame=50)
    await run_to_end(world)
    (obj,) = await objects(world)
    await _accept(world, [20, 21], obj)
    async with world["factory"]() as db:
        seed = (
            await db.execute(
                select(Annotation.id).where(
                    Annotation.track_id == obj.id, Annotation.frame_number == 20
                )
            )
        ).scalar_one()
    await start(world, seed_ids=[str(seed)], end_frame=80)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done, run.error
    assert [o.id for o in await objects(world)] == [obj.id]
    assert max(await shapes(world)) == 80
    # Its own shape stays; the one accepted after it is replaced, as in Track.
    accepted = await _accepted(world)
    assert 20 in accepted
    assert 21 not in accepted


async def test_what_a_run_of_one_object_refuses(world):
    import uuid as _uuid

    here = await post_shape(world, 0, HERE)
    there = await post_shape(world, 5, HERE)
    for seeds in ([str(_uuid.uuid4())], [here, there]):
        r = await world["owner"].post(
            "/api/tracking/runs", {"sample_id": world["sid"], "seed_ids": seeds}
        )
        assert r.status_code == 400, r.text


async def test_an_outline_names_no_box(world):
    await draw(world, 5, HERE)
    await start(world, end_frame=50)
    await run_to_end(world)
    r = await world["owner"].get(f"/api/tracking/samples/{world['sid']}/shapes?start=0&end=50")
    assert all(s["box_id"] is None for s in r.json()["shapes"])


async def test_the_pieces_of_one_object_are_one_object(world):
    await draw(world, 0, HERE, group_id=4)
    await draw(world, 0, AWAY, group_id=4)
    await start(world, end_frame=50)
    await run_to_end(world)
    assert len(await objects(world)) == 1


async def test_someone_elses_shapes_are_not_read(world, make_user, add_member):
    other = await make_user("Colleague")
    await add_member(world["owner"], world["org"]["slug"], other, "annotator")
    r = await world["owner"].put(
        f"/api/samples/{world['sid']}/assignments", {"annotator_ids": [other.id]}
    )
    assert r.status_code == 200, r.text
    await other.post(
        "/api/annotations",
        {
            "sample_id": world["sid"],
            "label_id": world["label"]["id"],
            "frame_number": 300,
            "annotation_type": "polygon",
            "geometry": {"points": AWAY},
        },
    )
    await draw(world, 0, HERE)
    await start(world, end_frame=400)
    await run_to_end(world)
    assert [o.start_frame for o in await objects(world)] == [0]


async def test_propagated_shapes_are_not_keyframes(world):
    await draw(world, 0, HERE)
    await draw(world, 300, AWAY, source="propagated")
    await start(world, end_frame=400)
    await run_to_end(world)
    assert len(await objects(world)) == 1


async def test_track_all_takes_up_a_fix_of_an_earlier_run(world):
    """The object is not under way when the run starts, but its fix is taken
    up; otherwise tracking would write over the frame the fix was made on."""
    await draw(world, 0)
    await start(world, end_frame=600)
    await run_to_end(world)
    obj = (await objects(world))[0]
    await draw(world, 300, HERE, track_id=str(obj.id))
    world["ai"].sessions.clear()
    await start(world, end_frame=600)
    await run_to_end(world)
    assert [str(o.id) for o in await objects(world)] == [str(obj.id)]
    seeded = [s["numbers"][position] for s in world["ai"].sessions for position, *_ in s["seeds"]]
    assert 300 in seeded


async def test_a_fix_alone_starts_its_object_again(world):
    """Its first keyframe was deleted: the fix is where it starts now."""
    await draw(world, 300, HERE)
    await start(world, end_frame=400)
    await run_to_end(world)
    obj = (await objects(world))[0]
    drawn = (await world["owner"].get(f"/api/annotations?sample_id={world['sid']}")).json()
    r = await world["owner"].put(
        f"/api/annotations/save/{world['sid']}",
        {
            "annotations": [
                {
                    "sample_id": world["sid"],
                    "label_id": world["label"]["id"],
                    "frame_number": 350,
                    "annotation_type": "polygon",
                    "geometry": {"points": HERE},
                    "track_id": str(obj.id),
                }
            ],
            "known_ids": [a["id"] for a in drawn],
        },
    )
    assert r.status_code == 200, r.text
    await start(world, end_frame=500)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    objs = await objects(world)
    assert [(str(o.id), o.start_frame) for o in objs] == [(str(obj.id), 350)]
    assert max(await shapes(world)) == 500


async def test_a_rerun_starts_from_a_fix_just_before_it(world):
    """Fixed on 300, re-run from 301: from the fix, not the shape it replaced."""
    await draw(world, 0)
    await start(world, end_frame=400)
    await run_to_end(world)
    obj = (await objects(world))[0]
    await draw(world, 300, AWAY, track_id=str(obj.id))
    world["ai"].sessions.clear()
    await start(world, start_frame=301, end_frame=400)
    await run_to_end(world)
    run_state = world["ai"].sessions[0]
    assert run_state["numbers"][0] == 300
    mask = tracking_masks.from_png(run_state["seeds"][0][3])
    # AWAY's corner, in capture coordinates; HERE is nowhere near.
    assert mask.getpixel((760, 440)) == 255
    assert mask.getpixel((120, 120)) == 0


async def test_a_rerun_keeps_what_was_drawn_in_memory(world):
    await draw(world, 0)
    await start(world, end_frame=400)
    await run_to_end(world)
    world["ai"].sessions.clear()
    await start(world, start_frame=300, end_frame=400)
    await run_to_end(world)
    # The hand-drawn first frame goes along, after the chunk's own.
    assert world["ai"].sessions[0]["numbers"][-1] == 0


async def test_a_rerun_from_just_after_the_only_drawn_frame(world):
    """A drawn frame has no tracked shape: the drawing is what is known."""
    await draw(world, 700, AWAY)
    await draw(world, 0, HERE)
    await start(world, end_frame=800)
    await run_to_end(world)
    before = {o.start_frame: o.id for o in await objects(world)}
    world["ai"].sessions.clear()
    await start(world, start_frame=701, end_frame=800)
    await run_to_end(world)
    assert {o.start_frame: o.id for o in await objects(world)} == before
    assert len(world["ai"].sessions[0]["seeds"]) >= 2


async def test_removing_an_object_during_its_chunk_does_not_fail_the_run(world):
    await draw(world, 0, HERE)
    await draw(world, 0, AWAY)
    await start(world)
    await world["worker"].one_pass()
    gone, stays = await objects(world)

    async def remove():
        r = await world["owner"].delete(f"/api/tracking/objects/{gone.id}")
        assert r.status_code == 204

    world["ai"].during_propagate = remove
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert [o.id for o in await objects(world)] == [stays.id]
    assert set((await shapes(world)).values()) == {1}


async def test_everything_ended_short_of_the_beat_is_not_the_end(world):
    """On every 5th frame, the only object ends between two of them: a shape
    drawn further on is still to come."""
    world["ai"].by_seed = True
    await draw(world, 0, HERE)
    await start(world, end_frame=1000, step=5)
    await world["worker"].one_pass()
    obj = (await objects(world))[0]
    r = await world["owner"].post(f"/api/tracking/objects/{obj.id}/end", {"frame": 2497})
    assert r.status_code == 204
    async with world["factory"]() as db:
        await db.execute(text("UPDATE tracking_runs SET frontier = 495"))
        await db.commit()
    r = await world["owner"].post(f"/api/tracking/objects/{obj.id}/end", {"frame": 497})
    assert r.status_code == 204
    await draw(world, 800, AWAY)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert [o.start_frame for o in await objects(world)] == [0, 800]


async def test_nothing_to_go_on_from_is_reported(world):
    await draw(world, 0)
    await start(world, end_frame=100)
    await run_to_end(world)
    # Nothing under way at 200, and nothing drawn after it.
    await start(world, start_frame=200, end_frame=300)
    async with world["factory"]() as db:
        await db.execute(text("DELETE FROM tracked_shapes"))
        await db.execute(text("DELETE FROM annotations"))
        await db.commit()
    run = await run_to_end(world)
    assert run.status == TrackingStatus.failed
    assert "Nothing to track" in run.error


async def test_a_second_run_tells_two_objects_of_a_label_apart(world):
    """Drawn on one frame: each must come back as itself, with its own end."""
    await draw(world, 0, AWAY, group_id=1)
    await draw(world, 0, HERE, group_id=2)
    await start(world, end_frame=100)
    async with world["factory"]() as db:
        await db.commit()
    world["ai"].by_seed = True
    await run_to_end(world)
    first = {o.number: o.id for o in await objects(world)}
    assert len(first) == 2
    for _ in range(3):
        await start(world, end_frame=100)
        await run_to_end(world)
        assert {o.number: o.id for o in await objects(world)} == first


async def test_an_object_remembers_its_sparsest_step(world):
    await draw(world, 0)
    await start(world, end_frame=200, step=5)
    await run_to_end(world)
    assert (await objects(world))[0].step == 5
    await start(world, start_frame=100, end_frame=200)
    await run_to_end(world)
    assert (await objects(world))[0].step == 5


async def test_one_label_is_tracked_and_the_others_left_as_they_are(world, make_label):
    """Track runs on one label or on all of them."""
    world["ai"].by_seed = True
    tool = await make_label(world["owner"], world["ws"]["id"], "Tool")
    await draw(world, 10, HERE)
    await draw(world, 10, AWAY, label_id=tool["id"])
    await start(world, end_frame=100)
    await run_to_end(world)
    assert len(await objects(world)) == 2
    tool_object = next(o for o in await objects(world) if str(o.label_id) == tool["id"])
    async with world["factory"]() as db:
        tool_shapes = (
            await db.execute(
                select(func.count())
                .select_from(TrackedShape)
                .where(TrackedShape.object_id == tool_object.id)
            )
        ).scalar_one()
    # Only the first label, again, further: the tool's object and shapes stay.
    await start(world, end_frame=200, label_ids=[world["label"]["id"]])
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    by_label = {str(o.label_id): o for o in await objects(world)}
    assert set(by_label) == {world["label"]["id"], tool["id"]}
    async with world["factory"]() as db:
        assert (
            await db.execute(
                select(func.count())
                .select_from(TrackedShape)
                .where(TrackedShape.object_id == tool_object.id)
            )
        ).scalar_one() == tool_shapes
    async with world["factory"]() as db:
        last = (
            await db.execute(
                select(func.max(TrackedShape.frame_number)).where(
                    TrackedShape.object_id == by_label[world["label"]["id"]].id
                )
            )
        ).scalar_one()
    assert last == 200


async def test_tracking_again_replaces_the_shapes_accepted_on_its_frames(world):
    """Shapes accepted by going through the frames are what an earlier run
    found, so a new run from frame 20 replaces them from there, as it replaces
    its tracked shapes; otherwise they would hide what it finds. One the
    person changed is theirs (manual), and stays."""
    await draw(world, 0)
    await start(world, end_frame=100)
    await run_to_end(world)
    obj = (await objects(world))[0]
    await _accept(world, range(10, 61), obj)
    async with world["factory"]() as db:
        await db.execute(
            update(Annotation)
            .where(Annotation.frame_number == 30, Annotation.track_id == obj.id)
            .values(source=AnnotationSource.manual)
        )
        await db.commit()
    await start(world, start_frame=20, end_frame=100)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done, run.error
    accepted = await _accepted(world)
    # And the shape drawn on frame 0, part of the object.
    assert sorted(accepted) == [0, *range(10, 20), 30]
    assert accepted[0] == accepted[30] == AnnotationSource.manual
    # The new run's shapes are there to be accepted on those frames.
    tracked = await shapes(world)
    assert all(f in tracked for f in range(20, 101))


async def test_tracking_again_after_the_check_mark_makes_no_second_shape(world):
    """The check mark moves all of an object's shapes into the person's
    annotations. The object stays, so tracking again from the same shape
    continues it and replaces the shapes accepted then, instead of adding a
    second object whose shapes would sit beside them."""
    await draw(world, 0)
    await start(world, end_frame=60)
    await run_to_end(world)
    (obj,) = await objects(world)
    r = await world["owner"].post(
        f"/api/tracking/samples/{world['sid']}/accept", {"object_ids": [str(obj.id)]}
    )
    assert r.status_code == 200, r.text
    assert await shapes(world) == {}
    assert [o.id for o in await objects(world)] == [obj.id]

    await start(world, end_frame=60)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done, run.error
    assert [o.id for o in await objects(world)] == [obj.id]
    # Only the drawn shape on frame 0 is still an annotation; every other
    # frame has the new run's tracked shape alone.
    assert sorted(await _accepted(world)) == [0]
    assert sorted(await shapes(world)) == list(range(0, 61))


async def test_a_run_stops_when_its_layer_may_no_longer_change(world, monkeypatch):
    """The sample went to review, or its starter left it: the run stops, as a
    detection run does, and leaves the person's accepted shapes as they are,
    rather than tracking the whole video on the shared AI service."""
    await draw(world, 0)
    await start(world, end_frame=50)
    await run_to_end(world)
    obj = (await objects(world))[0]
    await _accept(world, range(10, 21), obj)
    sessions = len(world["ai"].sessions)

    async def closed(db, run):
        return "Stopped: the sample went to review. What was tracked is kept."

    monkeypatch.setattr(detection_service, "why_it_cannot_go_on", closed)
    await start(world, end_frame=50)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.stopped
    assert run.error == "Stopped: the sample went to review. What was tracked is kept."
    # And the shape drawn on frame 0, part of the object.
    assert sorted(await _accepted(world)) == [0, *range(10, 21)]
    # Nothing was tracked for it.
    assert len(world["ai"].sessions) == sessions
