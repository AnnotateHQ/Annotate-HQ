"""Tracked objects: keyframes, objects out of sight and found again, and samples
made of clips."""

import re

import pytest
from sqlalchemy import select

from src.models.tracking import TrackedObject, TrackedShape, TrackingStatus
from tests import tracking_world
from tests.tracking_world import AWAY, HERE, draw, objects, run_to_end, shapes, start, the_run

# The fixture the tracking worker tests share, defined in tests/tracking_world.py.
world = tracking_world.world


async def clips_sample(world, clips):
    r = await world["owner"].post(
        f"/api/samples?dataset_id={world['ds']['id']}",
        {"name": "Event", "sample_type": "clips", "clips": clips},
    )
    assert r.status_code == 201, r.text
    world["sid"] = r.json()["id"]


def frames_of(clips, step=1):
    return [f for first, last in clips for f in range(first, last + 1, step)]


async def frames_by_object(world) -> dict[int, list[int]]:
    """Object number -> the frames it has a shape on."""
    async with world["factory"]() as db:
        rows = (
            await db.execute(
                select(TrackedObject.number, TrackedShape.frame_number).join(
                    TrackedShape, TrackedShape.object_id == TrackedObject.id
                )
            )
        ).all()
    out: dict[int, list[int]] = {}
    for number, frame in rows:
        out.setdefault(number, []).append(frame)
    return {n: sorted(f) for n, f in out.items()}


async def test_a_keyframe_drawn_ahead_of_a_running_run_is_taken_up(world):
    world["ai"].by_seed = True
    await draw(world, 0, HERE)
    await start(world)
    await world["worker"].one_pass()
    await draw(world, 800, AWAY)
    await run_to_end(world)
    assert [o.start_frame for o in await objects(world)] == [0, 800]


async def test_hand_drawn_frames_stay_in_memory_from_chunk_to_chunk(world):
    await draw(world, 0)
    await start(world)
    await run_to_end(world)
    second = world["ai"].sessions[1]
    # The first frame, after the chunk's own, seeded as well.
    assert second["numbers"][-1] == 0
    positions = [s[0] for s in second["seeds"]]
    assert len(second["numbers"]) - 1 in positions


async def test_a_fix_past_where_an_object_ended_is_a_new_object(world):
    """Ended on 100 and drawn again on 500, tied to it: a start past its end
    would be nonsense, and the end is the person's. Nor do the two merge."""
    await draw(world, 0, HERE)
    await start(world, end_frame=200)
    await run_to_end(world)
    obj = (await objects(world))[0]
    r = await world["owner"].post(f"/api/tracking/objects/{obj.id}/end", {"frame": 100})
    assert r.status_code == 204
    await draw(world, 500, AWAY, track_id=str(obj.id))
    await start(world, end_frame=600)
    await run_to_end(world)
    objs = await objects(world)
    assert [(o.start_frame, o.end_frame) for o in objs] == [(0, 100), (500, None)]


async def test_an_object_too_small_to_outline_is_not_out_of_sight(world):
    """A spot of blood that grows: it has a mask and no outline to begin with."""
    await draw(world, 0)
    await start(world, end_frame=600)
    world["ai"].tiny[1] = (1, 300)
    await run_to_end(world)
    frames = await shapes(world)
    assert 150 not in frames
    assert 300 in frames
    assert max(frames) == 600


async def test_drawing_an_object_again_brings_it_back(world):
    await draw(world, 0, HERE)
    await start(world, end_frame=300)
    world["ai"].lost_from[1] = 100
    await run_to_end(world)
    world["ai"].lost_from.clear()
    # Where it was last seen: the same object.
    await draw(world, 200, HERE)
    await start(world, start_frame=200, end_frame=300)
    await run_to_end(world)
    assert len(await objects(world)) == 1
    assert max(await shapes(world)) == 300


async def test_an_object_out_of_sight_stays_remembered(world):
    """It left the picture at the end of a chunk: the next has no mask to go
    on from, and is told where it was last seen instead."""
    await draw(world, 0)
    await start(world)
    world["ai"].lost_from[1] = 400
    await world["worker"].one_pass()
    run = await the_run(world)
    state = next(iter(run.checkpoint["live"].values()))
    assert state["frame"] == 399
    world["ai"].lost_from.clear()
    await world["worker"].one_pass()
    second = world["ai"].sessions[1]
    assert second["numbers"][0] == 500
    assert 399 in second["numbers"]


async def test_an_object_the_model_loses_stays_under_way_and_comes_back(world):
    """The model decides when an object is back, however long it was gone:
    nothing is thrown away, and the run spends no fewer frames on it."""
    await draw(world, 0)
    await start(world, end_frame=900)
    world["ai"].gaps[1] = (100, 800)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    frames = await shapes(world)
    assert 99 in frames
    assert 800 in frames
    assert 900 in frames
    assert 400 not in frames
    assert len(await objects(world)) == 1


async def test_a_lost_object_is_found_again_on_a_one_fps_video(world, set_dataset_row):
    """Two frames gone is a long time at 1 fps, and proves nothing."""
    await set_dataset_row(world["ds"]["id"], fps=1.0)
    await draw(world, 0)
    await start(world, end_frame=30)
    world["ai"].gaps[1] = (10, 20)
    await run_to_end(world)
    frames = await shapes(world)
    assert 9 in frames
    assert 20 in frames
    assert 30 in frames


async def test_a_shape_drawn_far_from_where_an_object_was_lost_is_that_object(world):
    """A label's object out of sight, and the label drawn somewhere else: as in
    keyframes that keep an object's number however far it has moved."""
    await draw(world, 0, HERE)
    await start(world, end_frame=300)
    world["ai"].lost_from[1] = 100
    await run_to_end(world)
    world["ai"].lost_from.clear()
    await draw(world, 200, AWAY)
    await start(world, start_frame=200, end_frame=300)
    await run_to_end(world)
    assert len(await objects(world)) == 1
    assert max(await shapes(world)) == 300


async def test_every_keyframe_stays_in_memory(world):
    for frame in (0, 100, 200, 300, 400):
        await draw(world, frame)
    await start(world, end_frame=1000)
    await run_to_end(world)
    assert {0, 100, 200, 300} <= set(world["ai"].sessions[-1]["numbers"])


async def test_a_keyframe_has_a_shape_like_any_other_frame(world):
    await draw(world, 0)
    await start(world, end_frame=50)
    await run_to_end(world)
    assert sorted(await shapes(world)) == list(range(51))


async def test_outlines_are_asked_for_as_the_pipeline_draws_them(world):
    """100 pixels on the video is 64 on a capture at 0.8."""
    await draw(world, 0)
    await start(world, end_frame=50)
    await run_to_end(world)
    assert world["ai"].outline == {"epsilon_factor": 0.002, "min_area": pytest.approx(64.0)}


async def test_an_object_stays_in_its_clip(world):
    """The next clip may be long after: nothing drawn there, nothing tracked."""
    clips = [[100, 199], [400, 499], [700, 799]]
    await clips_sample(world, clips)
    await draw(world, 120)
    run_id = await start(world)
    assert (await the_run(world, run_id)).frames_total == 280
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert await frames_by_object(world) == {1: list(range(120, 200))}
    assert run.frames_done == run.frames_total


async def test_a_run_goes_through_the_clips_and_nothing_between_them(world):
    """A keyframe in each clip: each clip's own object, every frame of it."""
    clips = [[100, 199], [400, 499], [700, 799]]
    await clips_sample(world, clips)
    for frame in (120, 420, 720):
        await draw(world, frame)
    run_id = await start(world)
    run = await the_run(world, run_id)
    assert run.frames_total == 280
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert sorted(await shapes(world)) == frames_of([[120, 199], [420, 499], [720, 799]])
    assert await frames_by_object(world) == {
        1: list(range(120, 200)),
        2: list(range(420, 500)),
        3: list(range(720, 800)),
    }
    assert run.frames_done == run.frames_total
    # Only frames of the clips are ever read.
    read = {f for first, count, step in world["read"] for f in range(first, first + count * step)}
    assert read <= set(frames_of(clips))


async def test_a_keyframe_in_a_later_clip_is_tracked_from_there_to_its_clips_end(world):
    clips = [[100, 199], [400, 499]]
    await clips_sample(world, clips)
    await draw(world, 420)
    run = (await start(world), await run_to_end(world))[1]
    assert run.status == TrackingStatus.done
    assert await frames_by_object(world) == {1: list(range(420, 500))}
    assert run.frames_done == run.frames_total


async def test_a_keyframe_in_the_next_clip_is_a_new_object_even_where_the_last_one_was(world):
    """Each clip is a moment of its own, maybe long after the one before."""
    clips = [[100, 199], [400, 499], [700, 799]]
    await clips_sample(world, clips)
    await draw(world, 100, HERE)
    await draw(world, 400, HERE)
    await draw(world, 750, AWAY)
    await start(world)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert [(o.number, o.start_frame) for o in await objects(world)] == [
        (1, 100),
        (2, 400),
        (3, 750),
    ]
    assert await frames_by_object(world) == {
        1: list(range(100, 200)),
        2: list(range(400, 500)),
        3: list(range(750, 800)),
    }
    # The model is never given frames of two clips at once, kept ones included.
    for session in world["ai"].sessions:
        held = {i for f in session["numbers"] for i, c in enumerate(clips) if c[0] <= f <= c[1]}
        assert len(held) == 1


async def test_a_shape_tied_to_an_object_of_another_clip_is_its_own_clips_object(world):
    """A fix of clip 1's shape, shown across the jump onto clip 2's first frame,
    is tied to clip 1's object but starts an object of clip 2. Taken as clip
    1's object, it would extend that object into clip 2 and lose the object's
    frames before its first keyframe in clip 1."""
    clips = [[100, 199], [400, 499]]
    await clips_sample(world, clips)
    await draw(world, 150)
    await start(world)
    await run_to_end(world)
    first = (await objects(world))[0]
    await draw(world, 400, HERE, track_id=str(first.id))
    await start(world)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert await frames_by_object(world) == {
        1: list(range(150, 200)),
        2: list(range(400, 500)),
    }


async def test_every_nth_frame_of_the_clips(world):
    clips = [[100, 199], [400, 499]]
    await clips_sample(world, clips)
    await draw(world, 100)
    await draw(world, 400)
    run_id = await start(world, step=5)
    run = await run_to_end(world)
    done = sorted(await shapes(world))
    assert set(done) <= set(frames_of(clips))
    assert done[:3] == [100, 105, 110]
    assert 495 in done
    assert run.frames_done == (await the_run(world, run_id)).frames_total == len(done)


async def test_drawn_on_the_first_frame_of_each_clip_nothing_goes_back(world):
    clips = [[100, 199], [400, 499]]
    await clips_sample(world, clips)
    await draw(world, 100)
    await draw(world, 400)
    run_id = await start(world)
    run = await run_to_end(world)
    assert sorted(await shapes(world)) == frames_of(clips)
    assert all(s["numbers"] == sorted(s["numbers"]) for s in world["ai"].sessions)
    assert run.frames_done == (await the_run(world, run_id)).frames_total == 200


async def test_a_sample_of_clips_exports_only_its_frames(world):
    clips = [[100, 104], [110, 114]]
    await clips_sample(world, clips)
    await draw(world, 100)
    await start(world)
    await run_to_end(world)
    r = await world["owner"].get(f"/api/tracking/samples/{world['sid']}/export?format=cvat")
    numbers = [int(n) for n in re.findall(r'<image id="(\d+)"', r.text)]
    assert numbers == frames_of(clips)
    r = await world["owner"].get(f"/api/tracking/samples/{world['sid']}/export")
    assert r.json()["info"]["sample"]["clips"] == clips


async def test_nothing_goes_back_when_it_starts_at_the_start(world):
    await draw(world, 0)
    await start(world, end_frame=100)
    run = await run_to_end(world)
    assert len(world["ai"].sessions) == 1
    assert run.phase == "tidying"
