"""Tracking runs as a whole: stopping and resuming, the models a run keeps, runs
taking turns, and when a run waits or stops."""

import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import select, text, update

from src.models.tracking import TrackingRun, TrackingStatus
from src.models.workspace import Workspace
from src.services import detection_service
from src.services.tracking_ai import ModelGone
from src.workers import tracker, tracker_commit
from tests import tracking_world
from tests.tracking_world import AWAY, HERE, draw, own_frames, run_to_end, shapes, start, the_run

# The fixture the tracking worker tests share, defined in tests/tracking_world.py.
world = tracking_world.world


async def test_a_stop_during_a_chunk_takes_effect_at_once(world):
    await draw(world, 0)
    run_id = await start(world)

    async def stop():
        r = await world["owner"].post(f"/api/tracking/runs/{run_id}/stop")
        assert r.json()["stop_requested"] is True

    world["ai"].during_propagate = stop
    world["worker"].look_seconds = 0
    await world["worker"].one_pass()
    run = await the_run(world)
    assert run.status == TrackingStatus.stopped
    assert run.frontier == -1
    assert await shapes(world) == {}
    assert world["ai"].closed == 1


async def test_a_stop_during_a_chunk_keeps_what_was_tracked(world):
    """Stopped at 51 of 101 frames, the 51 are kept (as Detect keeps its
    boxes), and Resume goes on from there, not from the start."""
    await draw(world, 600)
    run_id = await start(world, start_frame=600, end_frame=700)

    async def stop():
        r = await world["owner"].post(f"/api/tracking/runs/{run_id}/stop")
        assert r.json()["stop_requested"] is True

    world["ai"].during_propagate = stop
    world["ai"].done_before_stop = 51  # frame 600, then 601..650
    world["worker"].look_seconds = 0
    await world["worker"].one_pass()
    run = await the_run(world)
    assert run.status == TrackingStatus.stopped
    assert (run.frontier, run.frames_done) == (650, 51)
    assert sorted(await shapes(world)) == list(range(600, 651))
    assert world["ai"].closed == 1

    world["ai"].sessions.clear()
    r = await world["owner"].post(f"/api/tracking/runs/{run_id}/resume")
    assert r.status_code == 200, r.text
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert own_frames(world["ai"].sessions[0])[0] == 650
    assert sorted(await shapes(world)) == list(range(600, 701))


async def test_a_stop_with_two_models_keeps_what_each_tracked(world, make_label):
    """One label tracked with a fine-tuned model, the other with the base
    one: stopped while the second model is at 51 of 101 frames, the first
    model's objects are kept as far as the second got, the second's too, and
    Resume goes on from there for both. Throwing the whole chunk away would
    lose the first model's finished work."""
    other = await make_label(world["owner"], world["ws"]["id"], "other", "#00ff00")
    await draw(world, 600)
    await draw(world, 600, AWAY, label_id=other["id"])
    run_id = await start(world, start_frame=600, end_frame=700)
    ai = world["ai"]

    async def stop():
        r = await world["owner"].post(f"/api/tracking/runs/{run_id}/stop")
        assert r.json()["stop_requested"] is True

    calls = {"n": 0}
    propagate = ai.propagate

    async def stop_in_the_second(session, seats, keep_going, outline=None, on_progress=None):
        calls["n"] += 1
        if calls["n"] == 2:
            ai.during_propagate = stop
        return await propagate(session, seats, keep_going, outline, on_progress)

    ai.models = [{"model_id": "fine-tuned", "label_id": other["id"], "active": True}]
    ai.propagate = stop_in_the_second
    ai.done_before_stop = 51  # frame 600, then 601..650
    world["worker"].look_seconds = 0
    await world["worker"].one_pass()
    run = await the_run(world)
    assert run.status == TrackingStatus.stopped
    assert (run.frontier, run.frames_done) == (650, 51)
    assert await shapes(world) == dict.fromkeys(range(600, 651), 2)
    assert {s["model"] for s in ai.sessions} == {None, "fine-tuned"}

    ai.sessions.clear()
    ai.done_before_stop = None
    r = await world["owner"].post(f"/api/tracking/runs/{run_id}/resume")
    assert r.status_code == 200, r.text
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert {own_frames(s)[0] for s in ai.sessions} == {650}
    assert await shapes(world) == dict.fromkeys(range(600, 701), 2)


async def test_a_run_reports_how_many_models_are_still_to_go_on_its_chunk(world, make_label):
    """A Stop while an earlier model tracks the chunk keeps nothing of it (by
    design), so the run reports how many models are still to go after the one
    tracking now, and the chunk's last frame, for the Track panel to ask before
    it stops. 0 and None between chunks."""
    other = await make_label(world["owner"], world["ws"]["id"], "other", "#00ff00")
    await draw(world, 600)
    await draw(world, 600, AWAY, label_id=other["id"])
    await start(world, start_frame=600, end_frame=700)
    ai = world["ai"]
    ai.models = [{"model_id": "fine-tuned", "label_id": other["id"], "active": True}]
    propagate, seen = ai.propagate, []

    async def watching(session, seats, keep_going, outline=None, on_progress=None):
        listed = (await world["owner"].get(f"/api/tracking/samples/{world['sid']}")).json()
        run = listed["runs"][0]
        seen.append((run["chunk_models_left"], run["chunk_last_frame"]))
        return await propagate(session, seats, keep_going, outline, on_progress)

    ai.propagate = watching
    await world["worker"].one_pass()
    assert seen == [(1, 700), (0, 700)]
    run = await the_run(world)
    assert (run.chunk_models_left, run.chunk_last_frame) == (0, None)
    await run_to_end(world)

    # One model: nothing to go after it.
    seen.clear()
    ai.models = []
    await start(world, start_frame=600, end_frame=700, label_ids=[other["id"]])
    await world["worker"].one_pass()
    assert seen == [(0, 700)]


async def test_a_run_keeps_the_models_it_started_with_to_its_end(world):
    """Each label's model is recorded when the run starts, kept to its end,
    Resume included, and given in the API; a new run takes the new pairing.
    Reading the pairing at every chunk would let a run resumed after its label
    was paired with another model go on with that one (fine-tuned, base,
    fine-tuned again in one run)."""
    ai, label = world["ai"], world["label"]["id"]
    ai.models = [{"model_id": "m-a", "name": "Grasper A", "label_id": label, "active": True}]
    await draw(world, 0)
    run_id = await start(world)
    await world["worker"].one_pass()
    r = await world["owner"].post(f"/api/tracking/runs/{run_id}/stop")
    assert r.json()["status"] == "stopped"
    assert r.json()["label_models"] == {label: {"id": "m-a", "name": "Grasper A"}}

    # Paired again while stopped: the run goes on with its own model.
    ai.models = [
        {"model_id": "m-a", "name": "Grasper A", "label_id": label, "active": False},
        {"model_id": "m-b", "name": "Grasper B", "label_id": label, "active": True},
    ]
    assert (await world["owner"].post(f"/api/tracking/runs/{run_id}/resume")).status_code == 200
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert [s["model"] for s in ai.sessions] == ["m-a"] * len(ai.sessions)
    listed = (await world["owner"].get(f"/api/tracking/samples/{world['sid']}")).json()
    assert listed["runs"][0]["label_models"] == {label: {"id": "m-a", "name": "Grasper A"}}

    ai.sessions.clear()
    await start(world)
    await run_to_end(world)
    assert {s["model"] for s in ai.sessions} == {"m-b"}


async def test_a_run_uses_the_model_chosen_for_every_label_unless_its_label_chose(world):
    """Tracking uses the model AI Segment uses: the one for every label, or
    the label's own choice, plain SAM2 included."""
    ai, label = world["ai"], world["label"]["id"]
    ai.models = [{"model_id": "m-all", "name": "Surgery"}]
    ai.choice = {"all": "m-all", "labels": {}}
    await draw(world, 0)
    await start(world)
    run = await run_to_end(world)
    assert run.label_models == {label: {"id": "m-all", "name": "Surgery"}}
    assert {s["model"] for s in ai.sessions} == {"m-all"}

    ai.sessions.clear()
    ai.choice = {"all": "m-all", "labels": {label: None}}
    await start(world)
    run = await run_to_end(world)
    assert run.label_models == {label: {"base": "large"}}
    assert {s["model"] for s in ai.sessions} == {None}


async def test_a_label_on_plain_sam2_is_tracked_at_its_own_size(world, make_label):
    """A label given plain SAM2 Small in a Large workspace is tracked with
    Small, recorded for the run, while another label stays on Large."""
    ai, label = world["ai"], world["label"]["id"]
    other = await make_label(world["owner"], world["ws"]["id"], "other", "#00ff00")
    ai.choice = {"all": None, "labels": {label: None}, "sizes": {label: "small"}}
    await draw(world, 0)
    await draw(world, 0, AWAY, label_id=other["id"])
    run_id = await start(world)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    sizes = {label: {"base": "small"}, other["id"]: {"base": "large"}}
    assert run.label_models == sizes
    assert {(s["base"], s["model"]) for s in ai.sessions} == {("small", None), ("large", None)}
    listed = (await world["owner"].get(f"/api/tracking/samples/{world['sid']}")).json()
    run_out = next(r for r in listed["runs"] if r["id"] == str(run_id))
    assert run_out["label_models"] == sizes

    # The size of the workspace: one group.
    ai.sessions.clear()
    ai.choice = {"all": None, "labels": {label: None}, "sizes": {label: "large"}}
    await start(world)
    run = await run_to_end(world)
    assert {(s["base"], s["model"]) for s in ai.sessions} == {("large", None)}


async def test_a_label_on_surgisam2_is_tracked_with_it(world):
    ai, label = world["ai"], world["label"]["id"]
    ai.choice = {"all": None, "labels": {label: None}, "sizes": {label: "surgisam2"}}
    await draw(world, 0)
    await start(world)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert run.label_models == {label: {"base": "surgisam2"}}
    assert {(s["base"], s["model"]) for s in ai.sessions} == {("surgisam2", None)}


async def test_a_run_keeps_the_size_of_the_workspace_it_started_with(world):
    """The workspace's size of plain SAM2 is recorded too, so a workspace set
    to Small during a run does not switch the run to Small halfway."""
    ai, label = world["ai"], world["label"]["id"]
    await draw(world, 0)
    await start(world)
    await world["worker"].one_pass()
    async with world["factory"]() as db:
        await db.execute(
            update(Workspace)
            .where(Workspace.id == uuid.UUID(world["ws"]["id"]))
            .values(default_base_model="small")
        )
        await db.commit()
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert len(ai.sessions) > 1
    assert {(s["base"], s["model"]) for s in ai.sessions} == {("large", None)}
    assert run.label_models == {label: {"base": "large"}}


async def test_a_model_deleted_during_a_run_leaves_its_label_to_the_base_model(world):
    ai, label = world["ai"], world["label"]["id"]
    ai.models = [{"model_id": "m-a", "name": "Grasper A", "label_id": label, "active": True}]
    await draw(world, 0)
    await start(world)
    await world["worker"].one_pass()
    ai.models = []
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert [s["model"] for s in ai.sessions] == ["m-a", None, None]
    assert run.label_models == {}
    assert run.error == (
        'The fine-tuned model "Grasper A" was deleted during the run: obj goes on with '
        "the base model."
    )


async def test_a_model_deleted_as_its_chunk_opens_is_reported_too(world):
    """Deleted between the run's lookup of the models and the chunk's session,
    the model is replaced by the service's base model while the run would go
    on naming the fine-tuned one, so the run reports it."""
    ai, label = world["ai"], world["label"]["id"]
    ai.models = [{"model_id": "m-a", "name": "Grasper A", "label_id": label, "active": True}]
    ai.fail = [ModelGone("fine-tuned model m-a not found")]
    await draw(world, 0)
    await start(world)
    await world["worker"].one_pass()
    ai.models = []
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done
    assert {s["model"] for s in ai.sessions} == {None}
    assert run.label_models == {}
    assert run.error == (
        'The fine-tuned model "Grasper A" was deleted during the run: obj goes on with '
        "the base model."
    )


async def test_a_sample_deleted_during_a_chunk_ends_the_run_quietly(world, password):
    await draw(world, 0)
    await start(world)

    async def delete_it():
        r = await world["owner"].delete(f"/api/samples/{world['sid']}", json={"password": password})
        assert r.status_code == 204, r.text

    world["ai"].during_propagate = delete_it
    await world["worker"].one_pass()
    assert world["ai"].closed == 1
    async with world["factory"]() as db:
        assert (await db.execute(select(TrackingRun))).first() is None


async def test_a_worker_gone_leaves_the_run_to_the_next(world):
    await draw(world, 0)
    run_id = await start(world, end_frame=100)
    async with world["factory"]() as db:
        await db.execute(
            update(TrackingRun)
            .where(TrackingRun.id == run_id)
            .values(
                status=TrackingStatus.running,
                lease_until=datetime.now(UTC) + timedelta(minutes=5),
            )
        )
        await db.commit()
    # Leased by another worker: left alone.
    assert await world["worker"].one_pass() == tracker.IDLE_SECONDS
    assert world["ai"].sessions == []
    async with world["factory"]() as db:
        await db.execute(
            update(TrackingRun)
            .where(TrackingRun.id == run_id)
            .values(lease_until=datetime.now(UTC) - timedelta(seconds=1))
        )
        await db.commit()
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done


async def test_runs_take_turns(world, make_user, add_member):
    """A long video does not keep the next person waiting until morning."""
    await draw(world, 0)
    first = await start(world)
    # Another sample of the same dataset.
    r = await world["owner"].post(f"/api/samples?dataset_id={world['ds']['id']}", {"name": "S2"})
    other = r.json()["id"]
    await world["owner"].post(
        "/api/annotations",
        {
            "sample_id": other,
            "label_id": world["label"]["id"],
            "frame_number": 0,
            "annotation_type": "polygon",
            "geometry": {"points": HERE},
        },
    )
    r = await world["owner"].post("/api/tracking/runs", {"sample_id": other})
    second = r.json()["id"]
    await world["worker"].one_pass()
    await world["worker"].one_pass()
    a = await the_run(world, first)
    b = await the_run(world, second)
    assert a.frames_done > 0
    assert b.frames_done > 0


async def test_runs_take_turns_person_by_person(world, make_user):
    """Someone with two runs does not have two turns for each of another
    person's one: person by person, then run by run."""
    other = await make_user("Other")
    r = await world["owner"].post(f"/api/samples?dataset_id={world['ds']['id']}", {"name": "S2"})
    second_sample = r.json()["id"]
    now = datetime.now(UTC)

    def run(sample: str, who: str, ago: int) -> TrackingRun:
        return TrackingRun(
            sample_id=uuid.UUID(sample),
            created_by_id=uuid.UUID(who),
            status=TrackingStatus.running,
            start_frame=0,
            end_frame=100,
            frontier=-1,
            chunk_frames=500,
            frames_total=101,
            checkpoint={},
            last_chunk_at=now - timedelta(seconds=ago),
        )

    async with world["factory"]() as db:
        mine = run(world["sid"], world["owner"].id, 30)
        mine_too = run(second_sample, world["owner"].id, 20)
        theirs = run(world["sid"], other.id, 10)
        db.add_all([mine, mine_too, theirs])
        await db.commit()
        names = {mine.id: "mine", mine_too.id: "mine too", theirs.id: "theirs"}
    taken = []
    for _ in range(3):
        run_id = await tracker._claim("test")
        assert run_id is not None
        taken.append(names[run_id])
        async with world["factory"]() as db:
            await db.execute(
                update(TrackingRun)
                .where(TrackingRun.id == run_id)
                .values(lease_until=None, last_chunk_at=datetime.now(UTC))
            )
            await db.commit()
    # Run by run, the order would be mine, mine too, theirs.
    assert taken == ["mine", "theirs", "mine too"]


async def test_a_run_whose_frames_are_all_done_goes_first(world, make_user):
    """Its last step takes seconds. Behind other people's chunks it would sit
    at 100%, with its shapes locked, for twenty minutes."""
    other = await make_user("Other")
    now = datetime.now(UTC)

    def run(who: str, done: int, ago: int) -> TrackingRun:
        return TrackingRun(
            sample_id=uuid.UUID(world["sid"]),
            created_by_id=uuid.UUID(who),
            status=TrackingStatus.running,
            start_frame=0,
            end_frame=100,
            frontier=done - 1,
            chunk_frames=500,
            frames_total=101,
            frames_done=done,
            checkpoint={},
            last_chunk_at=now - timedelta(seconds=ago),
        )

    async with world["factory"]() as db:
        theirs = run(other.id, 40, 600)
        finished = run(world["owner"].id, 101, 0)
        db.add_all([theirs, finished])
        await db.commit()
        names = {theirs.id: "theirs", finished.id: "finished"}
    assert names[await tracker._claim("test")] == "finished"


async def test_the_last_step_follows_the_end_of_the_frames_at_once(world):
    await draw(world, 0)
    await start(world, end_frame=100)
    await world["worker"].one_pass()  # the frames
    await world["worker"].one_pass()  # nothing left to track: finished there and then
    run = await the_run(world)
    assert run.status == TrackingStatus.done
    assert run.frames_done == run.frames_total == 101


async def test_a_video_being_processed_is_waited_for(world, set_dataset_row):
    """A dataset with work on it can only be changing its quality, so its
    frames stay the same and the run waits instead of stopping."""
    await draw(world, 0)
    await start(world, end_frame=1000)
    await world["worker"].one_pass()
    await set_dataset_row(world["ds"]["id"], video_status="processing")
    assert await world["worker"].one_pass() == tracker.WAIT_SECONDS
    run = await the_run(world)
    assert run.status == TrackingStatus.running
    assert "finish processing" in run.waiting_for
    await set_dataset_row(world["ds"]["id"], video_status="ready")
    assert (await run_to_end(world)).status == TrackingStatus.done


async def test_a_video_that_failed_stops_the_run_and_gives_the_reason(world, set_dataset_row):
    await draw(world, 0)
    await start(world, end_frame=1000)
    await world["worker"].one_pass()
    await set_dataset_row(world["ds"]["id"], video_status="error")
    await world["worker"].one_pass()
    run = await the_run(world)
    assert run.status == TrackingStatus.failed
    assert "cannot be read" in run.error


async def test_a_run_a_chunk_is_on_stays_leased_until_it_is_written(world):
    """A long read of frames must not leave it looking free: a stop would then
    take at once, with the chunk going on regardless."""
    await draw(world, 0)
    run_id = await start(world, end_frame=100)
    held = {}

    async def look():
        run = await the_run(world, run_id)
        held["lease"] = run.lease_until

    world["ai"].during_propagate = look
    world["worker"].look_seconds = 0
    await run_to_end(world)
    assert held["lease"] is not None
    assert (await the_run(world, run_id)).lease_until is None


async def test_an_owner_gone_stops_the_run(world):
    await draw(world, 0)
    await start(world, end_frame=1000)
    async with world["factory"]() as db:
        await db.execute(text("UPDATE tracking_runs SET created_by_id = NULL"))
        await db.commit()
    await world["worker"].one_pass()
    assert (await the_run(world)).status == TrackingStatus.stopped


async def test_a_chunk_that_may_no_longer_be_written_is_dropped(world, monkeypatch):
    """Sent to review while the chunk was being tracked: checked again under
    the sample's lock, before anything is written."""
    await draw(world, 0)
    await start(world, end_frame=50)
    calls = []

    async def closes_during_the_chunk(db, run):
        calls.append(1)
        return None if len(calls) == 1 else "Stopped: the sample went to review."

    monkeypatch.setattr(detection_service, "why_it_cannot_go_on", closes_during_the_chunk)
    run = await run_to_end(world)
    assert run.status == TrackingStatus.stopped
    assert await shapes(world) == {}


async def test_a_run_stopped_after_its_lease_ran_out_gets_nothing_from_the_chunk(world):
    """A chunk that outlasts its lease: Stop ends the run at once (no worker
    has it), and the chunk, when it finishes, writes nothing."""
    await draw(world, 0)
    run_id = await start(world, end_frame=50)

    async def stopped_meanwhile():
        async with world["factory"]() as db:
            await db.execute(
                update(TrackingRun)
                .where(TrackingRun.id == run_id)
                .values(status=TrackingStatus.stopped, lease_until=None)
            )
            await db.commit()

    world["ai"].during_propagate = stopped_meanwhile
    await world["worker"].one_pass()
    run = await the_run(world, run_id)
    assert run.status == TrackingStatus.stopped
    assert run.frontier == -1
    assert await shapes(world) == {}


async def test_a_chunk_another_worker_wrote_meanwhile_is_not_written_twice(world):
    """The lease ran out, a second worker claimed the run and wrote the same
    chunk: the first worker's copy of it is dropped."""
    await draw(world, 0)
    run_id = await start(world, end_frame=50)

    async def written_by_another_worker():
        async with world["factory"]() as db:
            await db.execute(
                update(TrackingRun).where(TrackingRun.id == run_id).values(frontier=20)
            )
            await db.commit()

    world["ai"].during_propagate = written_by_another_worker
    await world["worker"].one_pass()
    run = await the_run(world, run_id)
    assert run.frontier == 20
    assert await shapes(world) == {}


async def test_a_run_stopped_before_its_last_step_stays_stopped(world):
    await draw(world, 0)
    run_id = await start(world, end_frame=50)
    async with world["factory"]() as db:
        await db.execute(
            update(TrackingRun)
            .where(TrackingRun.id == run_id)
            .values(status=TrackingStatus.stopped)
        )
        await db.commit()
    await tracker_commit.tidy(uuid.UUID(run_id))
    assert (await the_run(world, run_id)).status == TrackingStatus.stopped


async def test_progress_moves_while_a_chunk_is_tracked(world):
    """The chunk under way reports how far it has got, as a propagation in the
    editor does, so a sample tracked in one chunk does not read 0% until it is
    done."""
    await draw(world, 0)
    await start(world, end_frame=99)
    seen = []

    async def look():
        run = await the_run(world)
        seen.append((run.chunk_done, run.frames_done, run.ai_ahead))

    world["ai"].during_propagate = look
    run = await run_to_end(world)
    assert run.status == TrackingStatus.done, run.error
    assert seen[0][1] == 0
    assert seen[0][0] > 0
    # And how many propagations are ahead of it in the AI service.
    assert seen[0][2] == 2
    assert run.chunk_done == 0
    assert run.ai_ahead == 0


async def test_a_late_end_does_not_change_how_a_stopped_run_ended(world):
    """A run stopped while its chunk outlasted the lease ends at once; the
    worker finishing that chunk later must not turn it into "failed"."""
    now = datetime.now(UTC)
    async with world["factory"]() as db:
        run = TrackingRun(
            sample_id=uuid.UUID(world["sid"]),
            created_by_id=uuid.UUID(world["owner"].id),
            status=TrackingStatus.stopped,
            start_frame=0,
            end_frame=100,
            frontier=40,
            chunk_frames=500,
            frames_total=101,
            checkpoint={},
            finished_at=now,
        )
        db.add(run)
        await db.commit()
        run_id = run.id
    await tracker_commit.finish(run_id, TrackingStatus.failed, "the chunk failed late")
    ended = await the_run(world, run_id)
    assert ended.status == TrackingStatus.stopped
    assert ended.error is None
