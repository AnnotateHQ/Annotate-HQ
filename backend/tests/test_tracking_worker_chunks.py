"""How a tracking run goes through the video in chunks: where they fall, what each
is seeded with, how big they are, and what happens when the AI service refuses
or fails."""

import pytest
from sqlalchemy import select

from src.models.tracking import TrackedShape, TrackingStatus
from src.services.tracking_ai import AIOutOfMemory, AIUnavailable, SessionLost
from src.workers import tracker, tracker_common
from tests import tracking_world
from tests.tracking_world import (
    AWAY,
    FRAMES,
    HERE,
    draw,
    objects,
    own_frames,
    run_to_end,
    shapes,
    start,
    the_run,
)

# The fixture the tracking worker tests share, defined in tests/tracking_world.py.
world = tracking_world.world


async def test_a_run_goes_through_the_video_in_chunks(world):
    await draw(world, 0)
    await start(world)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert run.frames_done == run.frames_total
    # 500 frames at most, the first of the next being the last of the one before.
    numbers = [own_frames(s) for s in world["ai"].sessions]
    assert [(n[0], n[-1]) for n in numbers] == [(0, 499), (499, 999), (999, 1199)]
    assert all(len(n) <= 501 for n in numbers)
    # Every frame once.
    assert sorted(await shapes(world)) == list(range(FRAMES))
    assert world["ai"].closed == 3


async def test_each_chunk_starts_from_the_last_mask(world):
    await draw(world, 0)
    await start(world)
    await run_to_end(world)
    first, second = world["ai"].sessions[:2]
    # The drawn mask on the first frame.
    assert [s[:3] for s in first["seeds"]] == [(0, 1, "mask")]
    # The one found at the end of the chunk before, on its own frame.
    assert second["seeds"][0][:3] == (0, 1, "mask")
    assert second["numbers"][0] == 499


async def test_shapes_are_in_the_annotation_space(world):
    await draw(world, 0)
    await start(world)
    await run_to_end(world)
    async with world["factory"]() as db:
        row = (await db.execute(select(TrackedShape).limit(1))).scalar_one()
    assert row.geometry["rings"] == [
        [[100.0, 100.0], [200.0, 100.0], [200.0, 200.0], [100.0, 200.0]]
    ]


async def test_a_stretch_stops_where_it_was_asked_to(world):
    await draw(world, 10)
    await start(world, end_frame=300)
    await run_to_end(world)
    assert max(await shapes(world)) == 300
    # Forward only, from where it is drawn.
    assert min(await shapes(world)) == 10


async def test_an_object_drawn_later_joins_there(world):
    world["ai"].by_seed = True
    await draw(world, 0, HERE)
    await draw(world, 700, AWAY)
    await start(world)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert [o.start_frame for o in await objects(world)] == [0, 700]
    # The chunk stopped just short of it, and the next went on from there.
    numbers = [own_frames(s) for s in world["ai"].sessions]
    assert (numbers[1][0], numbers[1][-1]) == (499, 699)
    assert numbers[2][:2] == [699, 700]
    # Forward only: the second object from where it is drawn.
    counts = await shapes(world)
    assert counts[699] == 1
    assert counts[700] == 2


async def test_a_shape_over_a_tracked_object_corrects_it(world):
    await draw(world, 0, HERE)
    await draw(world, 700, HERE)
    await start(world)
    await run_to_end(world)
    assert len(await objects(world)) == 1
    assert (await shapes(world))[700] == 1


async def test_a_fix_tied_to_an_object_needs_no_stop(world):
    await draw(world, 0)
    await start(world, end_frame=400)
    await run_to_end(world)
    obj = (await objects(world))[0]
    await draw(world, 300, AWAY, track_id=str(obj.id))
    world["ai"].sessions.clear()
    await start(world, start_frame=250, end_frame=400)
    await run_to_end(world)
    only = world["ai"].sessions
    assert len(only) == 1
    assert only[0]["numbers"][0] == 249


async def test_a_run_from_a_later_frame_keeps_what_comes_before(world):
    await draw(world, 0)
    await start(world, end_frame=300)
    await run_to_end(world)
    before = await shapes(world)
    await start(world, start_frame=200, end_frame=500)
    await run_to_end(world)
    after = await shapes(world)
    assert sorted(after) == list(range(501))
    assert all(after[f] == 1 for f in before)
    assert len(await objects(world)) == 1


async def test_a_second_run_over_the_same_frames_replaces_them(world):
    await draw(world, 0)
    await start(world, end_frame=300)
    await run_to_end(world)
    await start(world, end_frame=300)
    await run_to_end(world)
    counts = await shapes(world)
    assert set(counts.values()) == {1}
    objs = await objects(world)
    assert len(objs) == 1
    assert objs[0].number == 1


async def test_an_ended_object_stays_ended_in_a_later_run(world):
    await draw(world, 0)
    await start(world, end_frame=300)
    await run_to_end(world)
    obj = (await objects(world))[0]
    r = await world["owner"].post(f"/api/tracking/objects/{obj.id}/end", {"frame": 100})
    assert r.status_code == 204
    await start(world, end_frame=300)
    await run_to_end(world)
    assert max(await shapes(world)) == 100


async def test_ending_an_object_while_its_chunk_runs(world):
    """The chunk under way was begun with no end: its results must not put
    back what the person just removed."""
    await draw(world, 0)
    await start(world)
    await world["worker"].one_pass()
    obj = (await objects(world))[0]

    async def end_it():
        r = await world["owner"].post(f"/api/tracking/objects/{obj.id}/end", {"frame": 250})
        assert r.status_code == 204

    world["ai"].during_propagate = end_it
    await run_to_end(world)
    assert max(await shapes(world)) == 250


async def test_every_nth_frame_with_a_keyframe_off_the_beat(world):
    await draw(world, 0)
    await draw(world, 7, HERE)
    await start(world, end_frame=40, step=5)
    await run_to_end(world)
    assert sorted(await shapes(world)) == [0, 5, 7, 10, 15, 20, 25, 30, 35, 40]
    assert own_frames(world["ai"].sessions[0])[:4] == [0, 5, 7, 10]
    # The stream is read on the beat, and the frame off it alone.
    assert (0, 2, 5) in world["read"]
    assert (7, 1, 5) in world["read"]


async def test_a_chunk_that_does_not_fit_is_halved_and_tried_again(world):
    await draw(world, 0)
    await start(world, end_frame=900)
    world["ai"].fail = [AIOutOfMemory("CUDA out of memory")]
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert run.chunk_frames == 250
    assert own_frames(world["ai"].sessions[0])[-1] == 249
    assert sorted(await shapes(world)) == list(range(901))


async def test_a_chunk_keeps_to_what_the_service_has_room_for(world):
    await draw(world, 0)
    await start(world, end_frame=900)
    world["ai"].room = 204
    await run_to_end(world)
    assert all(len(s["numbers"]) <= 204 for s in world["ai"].sessions)
    assert sorted(await shapes(world)) == list(range(901))


async def test_a_chunk_is_sized_with_a_margin(world):
    """The service checks its free memory again as a chunk arrives, so chunks
    are sized with a margin. Sized to the last frame it reported room for, they
    would be refused by a few frames."""
    await draw(world, 0)
    await start(world, end_frame=900)
    world["ai"].room = 204
    await run_to_end(world)
    assert max(len(s["numbers"]) for s in world["ai"].sessions) <= 204 - 204 // 20
    assert sorted(await shapes(world)) == list(range(901))


async def test_a_chunk_refused_by_a_few_frames_is_not_halved_for_good(world):
    """Refused for 4 frames of 250, the run tries again at the same size, sized
    afresh from the room the service has, rather than going on with chunks of
    125 to its end (and halving again at the next refusal)."""
    await draw(world, 0)
    await start(world, end_frame=900)
    said = "Too many frames (500). At this video size, about 496 fit in the server's free memory"
    world["ai"].fail = [AIOutOfMemory(said, asked=500, fits=496)]
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert run.chunk_frames == 500
    assert sorted(await shapes(world)) == list(range(901))


async def test_chunks_refused_by_a_few_frames_again_and_again_are_halved(world):
    await draw(world, 0)
    await start(world, end_frame=900)
    said = "Too many frames (500). At this video size, about 496 fit in the server's free memory"
    world["ai"].fail = [AIOutOfMemory(said, asked=500, fits=496) for _ in range(4)]
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert run.chunk_frames == 250


async def test_the_frames_a_refusal_reports_as_fitting_are_read(monkeypatch):
    import httpx

    from src.services.tracking_ai import TrackingAI

    said = "Too many frames (250). At this video size, about 246 fit in the server's free memory"

    def answer(request):
        return httpx.Response(
            400,
            json={
                "error": said,
                "code": "too_many_frames",
                "frames": 250,
                "max_frames": 246,
                "limiting": "memory",
            },
        )

    ai = TrackingAI(httpx.AsyncClient(transport=httpx.MockTransport(answer), base_url="http://ai"))
    with pytest.raises(AIOutOfMemory) as refused:
        await ai._call("POST", "/video/session")
    assert (refused.value.asked, refused.value.fits) == (250, 246)
    await ai.aclose()


async def test_too_little_room_for_anything_fails_with_a_reason(world):
    await draw(world, 0)
    await start(world)
    world["ai"].fail = [AIOutOfMemory("x") for _ in range(9)]
    run = await run_to_end(world)
    assert run.status == TrackingStatus.failed
    assert "out of memory" in run.error
    assert run.chunk_frames == 16


async def test_the_ai_service_away_is_waited_for(world, monkeypatch):
    await draw(world, 0)
    await start(world, end_frame=100)
    world["ai"].fail = [AIUnavailable("connection refused")]
    pause = await world["worker"].one_pass()
    assert pause == tracker.WAIT_SECONDS
    run = await the_run(world)
    assert run.status == TrackingStatus.running
    assert "Waiting" in run.waiting_for
    # And goes on by itself, the note gone.
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert run.waiting_for is None


async def test_no_room_at_all_is_waited_for(world):
    await draw(world, 0)
    await start(world, end_frame=100)
    world["ai"].room = 3
    assert await world["worker"].one_pass() == tracker.WAIT_SECONDS
    assert (await the_run(world)).status == TrackingStatus.running


async def test_a_lost_session_is_tried_again(world):
    await draw(world, 0)
    await start(world, end_frame=100)
    world["ai"].fail = [SessionLost("Session not found or expired")]
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done


async def test_what_keeps_failing_stops_and_keeps_what_is_done(world):
    await draw(world, 0)
    await start(world, end_frame=1000)
    await world["worker"].one_pass()
    done = await shapes(world)
    world["ai"].fail = [SessionLost("x") for _ in range(3)]
    run = await run_to_end(world)
    assert run.status == TrackingStatus.failed
    assert "Press Resume" in run.error
    assert await shapes(world) == done
    # Resumed, it goes on from there, not from the start.
    world["ai"].sessions.clear()
    r = await world["owner"].post(f"/api/tracking/runs/{run.id}/resume")
    assert r.status_code == 200
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert world["ai"].sessions[0]["numbers"][0] == 499


async def test_reading_stretches_keeps_a_far_frame_out_of_them():
    assert tracker_common.uniform_runs([0, 1, 2, 3], 1) == [(0, 4, 1)]
    assert tracker_common.uniform_runs([5, 50000, 50001, 50002], 1) == [(5, 1, 1), (50000, 3, 1)]
    assert tracker_common.uniform_runs([0, 5, 7, 10, 15], 5) == [(0, 2, 5), (7, 1, 5), (10, 2, 5)]
