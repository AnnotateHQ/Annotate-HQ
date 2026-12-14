"""Who may start, watch and change a tracking run. A run works on one person's
layer, so the rules are those of annotations: blind for annotators, every layer
for those who review."""

import json

import pytest_asyncio
from sqlalchemy import select, text

from src.models.tracking import TrackedObject, TrackedShape, TrackingRun, TrackingStatus
from src.services import tracking_service

SQUARE = [[100, 100], [200, 100], [200, 200], [100, 200]]


def poly(sample_id, label_id, frame=10, **over):
    return {
        "sample_id": sample_id,
        "label_id": label_id,
        "frame_number": frame,
        "annotation_type": "polygon",
        "geometry": {"points": SQUARE},
        **over,
    }


@pytest_asyncio.fixture
async def scene(project, make_user, add_member, make_label, set_dataset_row):
    """A ready video of 1,000 frames, two annotators and a reviewer."""
    await set_dataset_row(
        project["ds"]["id"],
        video_status="ready",
        hls_path="streams",
        frame_count=1000,
        fps=30.0,
        width=1280,
        height=720,
    )
    a1 = await make_user("Ann One")
    a2 = await make_user("Ann Two")
    rev = await make_user("Rev")
    for u in (a1, a2, rev):
        await add_member(project["owner"], project["org"]["slug"], u, "annotator")
    sid = project["sample"]["id"]
    r = await project["owner"].put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a1.id, a2.id], "reviewer_ids": [rev.id]},
    )
    assert r.status_code == 200, r.text
    label = await make_label(project["owner"], project["ws"]["id"])
    return {**project, "a1": a1, "a2": a2, "rev": rev, "sid": sid, "label": label}


async def draw(actor, scene, frame=10):
    r = await actor.post("/api/annotations", poly(scene["sid"], scene["label"]["id"], frame))
    assert r.status_code == 201, r.text
    return r.json()


async def start(actor, scene, **body):
    return await actor.post("/api/tracking/runs", {"sample_id": scene["sid"], **body})


async def finish(db_session, run_id):
    """As the worker ends a run: it no longer counts as under way."""
    await db_session.execute(
        text("UPDATE tracking_runs SET status = 'done' WHERE id = :i"), {"i": run_id}
    )
    await db_session.commit()


async def tracked(db_session, scene, owner_id, frames=(11, 12, 13)):
    """An object of ``owner_id`` with a shape on each of ``frames``."""
    obj = TrackedObject(
        sample_id=scene["sid"],
        owner_id=owner_id,
        label_id=scene["label"]["id"],
        number=1,
        start_frame=frames[0] - 1,
    )
    db_session.add(obj)
    await db_session.flush()
    for f in frames:
        db_session.add(TrackedShape(object_id=obj.id, frame_number=f, geometry={"rings": [SQUARE]}))
    await db_session.commit()
    return str(obj.id)


async def test_a_run_starts_from_the_shapes_the_person_drew(scene):
    await draw(scene["a1"], scene, frame=40)
    r = await start(scene["a1"], scene)
    assert r.status_code == 201, r.text
    run = r.json()
    assert run["status"] == "queued"
    assert (run["start_frame"], run["end_frame"]) == (0, 999)
    # Forward only, from the first shape: frames 40 to 999.
    assert run["frames_total"] == 960
    assert run["frontier"] == -1


async def test_every_nth_frame_counts_that_many_fewer(scene):
    await draw(scene["a1"], scene, frame=0)
    r = await start(scene["a1"], scene, step=5)
    assert r.json()["frames_total"] == 200


async def test_nothing_drawn_is_reported_as_such(scene):
    r = await start(scene["a1"], scene)
    assert r.status_code == 400
    assert r.json()["detail"] == (
        "Nothing to track: draw the object first (a polygon, a box or points)."
    )


async def test_another_persons_shapes_are_not_a_start(scene):
    """A run follows one's own keyframes, as an annotator works blind."""
    await draw(scene["a2"], scene)
    r = await start(scene["a1"], scene)
    assert r.status_code == 400


async def test_someone_not_on_the_sample_is_refused(scene, make_user, add_member):
    other = await make_user("Other")
    await add_member(scene["owner"], scene["org"]["slug"], other, "annotator")
    r = await start(other, scene)
    assert r.status_code == 403


async def test_a_second_run_at_once_is_refused(scene):
    await draw(scene["a1"], scene)
    assert (await start(scene["a1"], scene)).status_code == 201
    r = await start(scene["a1"], scene)
    assert r.status_code == 409
    assert "already have" in r.json()["detail"]


async def test_two_people_can_track_the_same_sample(scene):
    await draw(scene["a1"], scene)
    await draw(scene["a2"], scene)
    assert (await start(scene["a1"], scene)).status_code == 201
    assert (await start(scene["a2"], scene)).status_code == 201


async def test_the_stretch_must_be_inside_the_sample(scene):
    await draw(scene["a1"], scene)
    r = await start(scene["a1"], scene, end_frame=5000)
    assert r.status_code == 400
    assert "0 to 999" in r.json()["detail"]


async def test_a_frame_range_sample_tracks_its_own_frames(scene, set_dataset_row):
    r = await scene["owner"].post(
        f"/api/samples?dataset_id={scene['ds']['id']}",
        {"name": "clip", "sample_type": "frame_range", "start_frame": 100, "end_frame": 199},
    )
    clip = r.json()
    await scene["owner"].post("/api/annotations", poly(clip["id"], scene["label"]["id"], 120))
    r = await scene["owner"].post("/api/tracking/runs", {"sample_id": clip["id"]})
    assert r.status_code == 201, r.text
    assert (r.json()["start_frame"], r.json()["end_frame"]) == (100, 199)
    assert r.json()["frames_total"] == 80


async def test_a_sampled_set_of_frames_cannot_be_tracked(scene):
    r = await scene["owner"].post(
        f"/api/samples?dataset_id={scene['ds']['id']}",
        {"name": "some", "sampling_mode": "even", "sampling_percent": 10},
    )
    clip = r.json()
    r = await scene["owner"].post("/api/tracking/runs", {"sample_id": clip["id"]})
    assert r.status_code == 400
    assert "separate frames" in r.json()["detail"]


async def test_a_video_not_ready_is_refused(scene, set_dataset_row):
    await draw(scene["a1"], scene)
    await set_dataset_row(scene["ds"]["id"], video_status="processing")
    r = await start(scene["a1"], scene)
    assert r.status_code == 409


async def test_under_review_it_is_read_only_for_its_annotators(scene, db_session):
    await draw(scene["a1"], scene)
    await db_session.execute(
        text("UPDATE samples SET status = 'review' WHERE id = :i"), {"i": scene["sid"]}
    )
    await db_session.commit()
    r = await start(scene["a1"], scene)
    assert r.status_code == 409


async def test_an_annotator_sees_only_their_own(scene, db_session):
    await tracked(db_session, scene, scene["a1"].id)
    theirs = await tracked(db_session, scene, scene["a2"].id)
    r = await scene["a1"].get(f"/api/tracking/samples/{scene['sid']}")
    assert theirs not in [o["id"] for o in r.json()["objects"]]
    assert len(r.json()["objects"]) == 1
    r = await scene["a1"].get(f"/api/tracking/samples/{scene['sid']}/shapes?start=0&end=99")
    assert {s["object_id"] for s in r.json()["shapes"]} != {theirs}
    assert theirs not in {s["object_id"] for s in r.json()["shapes"]}
    assert len(r.json()["shapes"]) == 3


async def test_a_run_reports_how_many_runs_it_takes_turns_with(scene, db_session):
    """Runs take turns person by person, so one person's many runs cannot delay
    everyone else. The editor shows how many other runs there are, not whose."""
    for actor in (scene["a1"], scene["a2"]):
        await draw(actor, scene)
        r = await start(actor, scene)
        assert r.status_code == 201, r.text
    r = await scene["a1"].get(f"/api/tracking/samples/{scene['sid']}")
    (mine,) = r.json()["runs"]
    assert mine["turns_with"] == 1
    await finish(db_session, mine["id"])
    r = await scene["a1"].get(f"/api/tracking/samples/{scene['sid']}")
    assert r.json()["runs"][0]["turns_with"] == 0


async def test_a_reviewer_and_a_manager_see_everyone(scene, db_session):
    await tracked(db_session, scene, scene["a1"].id)
    await tracked(db_session, scene, scene["a2"].id)
    for actor in (scene["rev"], scene["owner"]):
        r = await actor.get(f"/api/tracking/samples/{scene['sid']}/shapes?start=0&end=99")
        assert len(r.json()["shapes"]) == 6


async def test_someone_not_on_the_sample_sees_nothing(scene, make_user, add_member):
    other = await make_user("Other")
    await add_member(scene["owner"], scene["org"]["slug"], other, "annotator")
    r = await other.get(f"/api/tracking/samples/{scene['sid']}")
    assert r.status_code == 403
    r = await other.get(f"/api/tracking/samples/{scene['sid']}/shapes?start=0&end=9")
    assert r.status_code == 403


async def test_a_member_of_another_organization_is_turned_away(scene, make_user):
    other = await make_user("Stranger")
    r = await other.get(f"/api/tracking/samples/{scene['sid']}")
    assert r.status_code in (403, 404)


async def test_the_window_of_shapes_is_bounded(scene):
    r = await scene["a1"].get(f"/api/tracking/samples/{scene['sid']}/shapes?start=0&end=5000")
    assert r.status_code == 400
    r = await scene["a1"].get(f"/api/tracking/samples/{scene['sid']}/shapes?start=9&end=3")
    assert r.status_code == 400


async def test_another_persons_run_cannot_be_stopped(scene):
    await draw(scene["a1"], scene)
    run = (await start(scene["a1"], scene)).json()
    r = await scene["a2"].post(f"/api/tracking/runs/{run['id']}/stop")
    assert r.status_code == 404
    r = await scene["owner"].post(f"/api/tracking/runs/{run['id']}/resume")
    assert r.status_code == 404


async def test_a_reviewer_of_the_sample_can_stop_anyones_run(scene):
    """Otherwise only the person who started it could, and nobody could stop
    the run of someone who has left the organisation (as for detection)."""
    await draw(scene["a1"], scene)
    run = (await start(scene["a1"], scene)).json()
    r = await scene["rev"].post(f"/api/tracking/runs/{run['id']}/stop")
    assert r.status_code == 200
    assert r.json()["status"] == "stopped"


async def test_resume_asks_what_a_start_asks(scene, db_session):
    """Resume is refused where a start is: on a sample under review, for its
    annotators, and for someone taken off the sample."""
    await draw(scene["a1"], scene)
    run = (await start(scene["a1"], scene)).json()
    await scene["a1"].post(f"/api/tracking/runs/{run['id']}/stop")
    await db_session.execute(
        text("UPDATE samples SET status = 'review' WHERE id = :i"), {"i": scene["sid"]}
    )
    await db_session.commit()
    r = await scene["a1"].post(f"/api/tracking/runs/{run['id']}/resume")
    assert r.status_code == 409
    await db_session.execute(
        text("UPDATE samples SET status = 'in_progress' WHERE id = :i"), {"i": scene["sid"]}
    )
    # Off the sample: its assignments, and the first annotator it names.
    await db_session.execute(
        text("UPDATE samples SET assigned_to_id = NULL WHERE id = :i"), {"i": scene["sid"]}
    )
    await db_session.execute(
        text("DELETE FROM sample_assignments WHERE sample_id = :s AND user_id = :u"),
        {"s": scene["sid"], "u": scene["a1"].id},
    )
    await db_session.commit()
    r = await scene["a1"].post(f"/api/tracking/runs/{run['id']}/resume")
    assert r.status_code in (403, 404)


async def test_a_run_no_worker_has_leased_stops_at_once(scene):
    await draw(scene["a1"], scene)
    run = (await start(scene["a1"], scene)).json()
    r = await scene["a1"].post(f"/api/tracking/runs/{run['id']}/stop")
    assert r.status_code == 200
    assert r.json()["status"] == "stopped"


async def test_a_run_a_worker_has_leased_stops_at_its_next_look(scene, db_session):
    await draw(scene["a1"], scene)
    run = (await start(scene["a1"], scene)).json()
    await db_session.execute(
        text(
            "UPDATE tracking_runs SET status = 'running', lease_until = now() + interval '1 minute'"
            " WHERE id = :i"
        ),
        {"i": run["id"]},
    )
    await db_session.commit()
    r = await scene["a1"].post(f"/api/tracking/runs/{run['id']}/stop")
    assert r.json()["status"] == "running"
    assert r.json()["stop_requested"] is True


async def test_a_stop_waits_for_a_worker_taking_the_run(scene, db_session, test_db_url):
    """A worker takes the run while it is being stopped: the stop waits for
    the worker's claim, then asks that worker to stop, rather than marking a
    run the worker has now leased as stopped."""
    import asyncio

    from sqlalchemy.ext.asyncio import create_async_engine
    from sqlalchemy.pool import NullPool

    await draw(scene["a1"], scene)
    run = (await start(scene["a1"], scene)).json()
    engine = create_async_engine(test_db_url, poolclass=NullPool)
    try:
        async with engine.connect() as worker:
            claim = await worker.begin()
            await worker.execute(
                text("SELECT id FROM tracking_runs WHERE id = :i FOR UPDATE"), {"i": run["id"]}
            )
            stop = asyncio.create_task(scene["a1"].post(f"/api/tracking/runs/{run['id']}/stop"))
            waiting = 0
            for _ in range(100):
                waiting = (
                    await db_session.execute(
                        text(
                            "SELECT count(*) FROM pg_stat_activity WHERE datname = "
                            "current_database() AND wait_event_type = 'Lock'"
                        )
                    )
                ).scalar_one()
                # A new transaction for each look: pg_stat_activity is read
                # once per transaction.
                await db_session.rollback()
                if waiting:
                    break
                await asyncio.sleep(0.05)
            assert waiting, "the stop never waited for the worker's claim"
            await worker.execute(
                text(
                    "UPDATE tracking_runs SET status = 'running', "
                    "lease_until = now() + interval '1 minute' WHERE id = :i"
                ),
                {"i": run["id"]},
            )
            await claim.commit()
        r = await stop
    finally:
        await engine.dispose()
    assert r.status_code == 200, r.text
    assert r.json()["status"] == "running"
    assert r.json()["stop_requested"] is True


async def test_a_stopped_run_resumes_where_it_was(scene, db_session):
    await draw(scene["a1"], scene)
    run = (await start(scene["a1"], scene)).json()
    await scene["a1"].post(f"/api/tracking/runs/{run['id']}/stop")
    await db_session.execute(
        text("UPDATE tracking_runs SET frontier = 499, frames_done = 490 WHERE id = :i"),
        {"i": run["id"]},
    )
    await db_session.commit()
    r = await scene["a1"].post(f"/api/tracking/runs/{run['id']}/resume")
    assert r.json()["status"] == "queued"
    assert r.json()["frontier"] == 499
    assert r.json()["frames_done"] == 490


async def test_a_finished_run_does_not_resume(scene, db_session):
    await draw(scene["a1"], scene)
    run = (await start(scene["a1"], scene)).json()
    await finish(db_session, run["id"])
    r = await scene["a1"].post(f"/api/tracking/runs/{run['id']}/resume")
    assert r.status_code == 409


async def test_a_run_from_a_later_frame_goes_on_from_what_is_tracked(scene, db_session):
    await tracked(db_session, scene, scene["a1"].id, frames=(11, 12, 13))
    r = await start(scene["a1"], scene, start_frame=13)
    assert r.status_code == 201, r.text
    assert r.json()["frontier"] == 12
    assert r.json()["frames_total"] == 987


async def test_ending_an_object_drops_what_came_after(scene, db_session):
    oid = await tracked(db_session, scene, scene["a1"].id)
    r = await scene["a1"].post(f"/api/tracking/objects/{oid}/end", {"frame": 12})
    assert r.status_code == 204
    r = await scene["a1"].get(f"/api/tracking/samples/{scene['sid']}")
    obj = r.json()["objects"][0]
    assert obj["end_frame"] == 12
    assert obj["last_frame"] == 12
    assert obj["tracked_frames"] == 2


async def test_an_object_cannot_end_before_it_starts(scene, db_session):
    oid = await tracked(db_session, scene, scene["a1"].id)
    r = await scene["a1"].post(f"/api/tracking/objects/{oid}/end", {"frame": 2})
    assert r.status_code == 400


async def test_another_persons_object_cannot_be_changed(scene, db_session):
    oid = await tracked(db_session, scene, scene["a1"].id)
    for actor in (scene["a2"], scene["rev"], scene["owner"]):
        r = await actor.post(f"/api/tracking/objects/{oid}/end", {"frame": 12})
        assert r.status_code == 404
        r = await actor.delete(f"/api/tracking/objects/{oid}")
        assert r.status_code == 404


async def test_a_shape_deleted_in_the_editor_goes_from_the_tracked_object(scene, db_session):
    """The editor accepts a frame's tracked shapes when it is shown: one the
    person deleted there must not be accepted again."""
    oid = await tracked(db_session, scene, scene["a1"].id, frames=tuple(range(11, 40_011)))
    url = f"/api/tracking/objects/{oid}/shapes/delete"
    # More frames than asyncpg takes query arguments: one array.
    r = await scene["a1"].post(url, {"frames": list(range(11, 40_000))})
    assert r.status_code == 204, r.text
    left = (await db_session.execute(select(TrackedShape.frame_number))).scalars().all()
    assert sorted(left) == list(range(40_000, 40_011))
    # The object stays: the person's shapes on other frames are tied to it.
    r = await scene["a1"].get(f"/api/tracking/samples/{scene['sid']}")
    assert r.json()["objects"][0]["tracked_frames"] == 11
    for actor in (scene["a2"], scene["rev"], scene["owner"]):
        r = await actor.post(url, {"frames": [40_000]})
        assert r.status_code == 404
    r = await scene["a1"].post(url, {"frames": []})
    assert r.status_code == 422
    # A frame number past what the database stores is refused, not a 500.
    for frame in (2**31, -1):
        r = await scene["a1"].post(url, {"frames": [frame]})
        assert r.status_code == 422, r.text


async def test_a_sample_at_a_reduced_frame_rate_is_tracked_on_its_frames(scene):
    """Its frames, every 30th, one after the other: as a 1 fps video."""
    r = await scene["owner"].post(
        f"/api/samples?dataset_id={scene['ds']['id']}",
        {"name": "1 fps", "sample_type": "reduced_fps", "sampling_mode": "fps", "sampling_fps": 1},
    )
    assert r.status_code == 201, r.text
    sid = r.json()["id"]
    drawn = poly(sid, scene["label"]["id"], 60)
    assert (await scene["owner"].post("/api/annotations", drawn)).status_code == 201
    # Off its frames, From goes to the next of them, and How often is its own.
    r = await scene["owner"].post(
        "/api/tracking/runs", {"sample_id": sid, "start_frame": 31, "step": 1}
    )
    assert r.status_code == 201, r.text
    run = r.json()
    assert (run["start_frame"], run["step"]) == (60, 30)
    assert run["frames_total"] == len(range(60, 1000, 30))
    assert run["every_frame"] is False


async def test_on_such_a_sample_sam2_may_look_at_every_frame(scene):
    """For comparison, SAM2 can look at every frame of the video; progress
    counts those frames, and shapes stay on the sample's frames (step)."""
    r = await scene["owner"].post(
        f"/api/samples?dataset_id={scene['ds']['id']}",
        {"name": "1 fps", "sample_type": "reduced_fps", "sampling_mode": "fps", "sampling_fps": 1},
    )
    sid = r.json()["id"]
    assert (
        await scene["owner"].post("/api/annotations", poly(sid, scene["label"]["id"], 60))
    ).status_code == 201
    r = await scene["owner"].post("/api/tracking/runs", {"sample_id": sid, "every_frame": True})
    assert r.status_code == 201, r.text
    run = r.json()
    assert (run["step"], run["every_frame"]) == (30, True)
    assert run["frames_total"] == len(range(60, 1000))
    # A whole video has every frame already: nothing to choose.
    await draw(scene["a1"], scene)
    r = await start(scene["a1"], scene, every_frame=True)
    assert r.status_code == 201, r.text
    assert r.json()["every_frame"] is False


def test_frames_as_runs():
    assert tracking_service.frame_runs([]) == []
    assert tracking_service.frame_runs([4]) == [[4, 4, 1]]
    assert tracking_service.frame_runs([0, 1, 2, 3, 10, 15, 20, 21]) == [
        [0, 3, 1],
        [10, 20, 5],
        [21, 21, 1],
    ]


async def test_the_frames_of_each_object_for_the_editor_to_count(scene, db_session):
    """The editor hides an object whose shapes the person has all seen."""
    mine = await tracked(db_session, scene, scene["a1"].id, frames=(11, 12, 13, 20, 25, 30))
    theirs = await tracked(db_session, scene, scene["a2"].id, frames=(5, 6))
    r = await scene["a1"].get(f"/api/tracking/samples/{scene['sid']}/frames")
    assert r.status_code == 200, r.text
    assert r.json() == {"frames": {mine: [[11, 13, 1], [20, 30, 5]]}}
    # A reviewer sees everyone's.
    r = await scene["rev"].get(f"/api/tracking/samples/{scene['sid']}/frames")
    assert r.json()["frames"][theirs] == [[5, 6, 1]]


async def test_removing_an_object_takes_its_shapes(scene, db_session):
    oid = await tracked(db_session, scene, scene["a1"].id)
    r = await scene["a1"].delete(f"/api/tracking/objects/{oid}")
    assert r.status_code == 204
    left = await db_session.scalar(select(TrackedShape).limit(1))
    assert left is None


async def test_deleting_the_sample_takes_everything(scene, db_session, password):
    await draw(scene["a1"], scene)
    await tracked(db_session, scene, scene["a1"].id)
    run = (await start(scene["a1"], scene)).json()
    r = await scene["owner"].delete(f"/api/samples/{scene['sid']}", json={"password": password})
    assert r.status_code == 204, r.text
    db_session.expire_all()
    assert await db_session.get(TrackingRun, run["id"]) is None
    assert await db_session.scalar(select(TrackedObject).limit(1)) is None
    assert await db_session.scalar(select(TrackedShape).limit(1)) is None


async def test_tracked_results_guard_a_video_as_annotations_do(scene, db_session):
    """Keyed by frame number, they could outlive the shapes they came from, and
    a re-timed video would move them onto other pictures."""
    from src.services.dataset_service import annotation_count_for_dataset

    assert await annotation_count_for_dataset(db_session, scene["ds"]["id"]) == 0
    await tracked(db_session, scene, scene["a1"].id)
    assert await annotation_count_for_dataset(db_session, scene["ds"]["id"]) == 1
    await draw(scene["a1"], scene)
    assert await annotation_count_for_dataset(db_session, scene["ds"]["id"]) == 2


async def test_tracked_shapes_count_against_no_limit_on_annotations(scene, db_session, monkeypatch):
    """Tracked shapes are stored apart from annotations, and the ceiling per
    person is on annotations only."""
    from src.services import annotation_service

    monkeypatch.setattr(annotation_service, "MAX_OWN_PER_SAMPLE", 50)
    MAX_OWN_PER_SAMPLE = 50
    await tracked(db_session, scene, scene["a1"].id, frames=tuple(range(1, 700)))
    obj = (await db_session.execute(select(TrackedObject))).scalars().first()
    rows = [
        {"object_id": obj.id, "frame_number": f, "geometry": {"rings": [SQUARE]}}
        for f in range(1000, 1000 + MAX_OWN_PER_SAMPLE + 10)
    ]
    await db_session.execute(TrackedShape.__table__.insert(), rows)
    await db_session.commit()
    r = await draw(scene["a1"], scene)
    assert r["id"]


async def test_accepting_makes_them_the_persons_annotations(scene, db_session):
    oid = await tracked(db_session, scene, scene["a1"].id)
    r = await scene["a1"].post(
        f"/api/tracking/samples/{scene['sid']}/accept", {"object_ids": [oid]}
    )
    assert r.status_code == 200, r.text
    assert r.json()["accepted"] == 3
    rows = (await scene["a1"].get(f"/api/annotations?sample_id={scene['sid']}")).json()
    assert sorted(a["frame_number"] for a in rows) == [11, 12, 13]
    assert {a["source"] for a in rows} == {"propagated"}
    assert {a["track_id"] for a in rows} == {oid}
    assert rows[0]["geometry"]["points"] == SQUARE
    # Moved: the object has no tracked shapes left, and stays, so a later run
    # continues it.
    r = await scene["a1"].get(f"/api/tracking/samples/{scene['sid']}")
    (obj,) = r.json()["objects"]
    assert (obj["id"], obj["tracked_frames"]) == (oid, 0)


async def test_accepting_a_stretch_leaves_the_rest_tracked(scene, db_session):
    oid = await tracked(db_session, scene, scene["a1"].id)
    r = await scene["a1"].post(
        f"/api/tracking/samples/{scene['sid']}/accept",
        {"object_ids": [oid], "start_frame": 12, "end_frame": 12},
    )
    assert r.json()["accepted"] == 1
    r = await scene["a1"].get(f"/api/tracking/samples/{scene['sid']}")
    assert r.json()["objects"][0]["tracked_frames"] == 2


async def test_accepting_someone_elses_object_is_refused(scene, db_session):
    oid = await tracked(db_session, scene, scene["a1"].id)
    r = await scene["a2"].post(
        f"/api/tracking/samples/{scene['sid']}/accept", {"object_ids": [oid]}
    )
    assert r.status_code == 404


ACCEPT = "/api/tracking/samples/{}/accept"


async def test_accepting_more_than_fits_explains_what_to_do(scene, db_session, monkeypatch):
    """Past the ceiling on a person's annotations on the sample."""
    from src.services import tracking_service

    monkeypatch.setattr(tracking_service, "MAX_OWN_PER_SAMPLE", 2)
    oid = await tracked(db_session, scene, scene["a1"].id)
    r = await scene["a1"].post(ACCEPT.format(scene["sid"]), {"object_ids": [oid]})
    assert r.status_code == 409
    assert "shorter stretch" in r.json()["detail"]
    # Nothing moved.
    r = await scene["a1"].get(f"/api/tracking/samples/{scene['sid']}")
    assert r.json()["objects"][0]["tracked_frames"] == 3


async def test_accepting_leaves_a_fixed_frame_as_it_was_fixed(scene, db_session):
    """The fix is the object there: the shape it replaced is not added beside it."""
    oid = await tracked(db_session, scene, scene["a1"].id)
    r = await scene["a1"].post(
        "/api/annotations", poly(scene["sid"], scene["label"]["id"], 12, track_id=oid)
    )
    assert r.status_code == 201, r.text
    r = await scene["a1"].post(ACCEPT.format(scene["sid"]), {"object_ids": [oid]})
    assert r.json()["accepted"] == 2
    rows = (await scene["a1"].get(f"/api/annotations?sample_id={scene['sid']}")).json()
    assert sorted(a["frame_number"] for a in rows) == [11, 12, 13]
    assert [a["source"] for a in rows if a["frame_number"] == 12] == ["manual"]


async def test_accepting_keeps_the_group_of_the_shapes_already_accepted(scene, db_session):
    """Accepted all at once, an object keeps the group of the frames already
    accepted in the editor, rather than taking a new one, which would make one
    object read as two."""
    oid = await tracked(db_session, scene, scene["a1"].id)
    r = await scene["a1"].post(
        "/api/annotations",
        poly(
            scene["sid"],
            scene["label"]["id"],
            12,
            track_id=oid,
            source="propagated",
            group_id=7,
            instance_id=1,
        ),
    )
    assert r.status_code == 201, r.text
    r = await scene["a1"].post(ACCEPT.format(scene["sid"]), {"object_ids": [oid]})
    assert r.json()["accepted"] == 2
    rows = (await scene["a1"].get(f"/api/annotations?sample_id={scene['sid']}")).json()
    assert {a["group_id"] for a in rows} == {7}


async def test_accepting_twice_makes_no_second_shape_on_a_frame(scene, db_session):
    oid = await tracked(db_session, scene, scene["a1"].id)
    r = await scene["a1"].post(
        ACCEPT.format(scene["sid"]),
        {"object_ids": [oid], "start_frame": 11, "end_frame": 12},
    )
    assert r.json()["accepted"] == 2
    # A later run tracks those frames again.
    db_session.add(TrackedShape(object_id=oid, frame_number=11, geometry={"rings": [SQUARE]}))
    await db_session.commit()
    r = await scene["a1"].post(ACCEPT.format(scene["sid"]), {"object_ids": [oid]})
    assert r.json()["accepted"] == 1
    rows = (await scene["a1"].get(f"/api/annotations?sample_id={scene['sid']}")).json()
    assert sorted(a["frame_number"] for a in rows) == [11, 12, 13]


async def test_accepting_is_refused_on_a_sample_under_review(scene, db_session):
    oid = await tracked(db_session, scene, scene["a1"].id)
    await db_session.execute(
        text("UPDATE samples SET status = 'review' WHERE id = :i"), {"i": scene["sid"]}
    )
    await db_session.commit()
    r = await scene["a1"].post(ACCEPT.format(scene["sid"]), {"object_ids": [oid]})
    assert r.status_code == 409


async def test_a_label_with_tracked_objects_cannot_go(scene, db_session):
    """It would take them with it, with no annotation left to count."""
    await tracked(db_session, scene, scene["a1"].id)
    r = await scene["owner"].delete(f"/api/labels/{scene['label']['id']}")
    assert r.status_code in (400, 409)
    assert "tracked object" in r.json()["detail"]


async def test_accepting_waits_for_a_run_to_be_over(scene, db_session):
    oid = await tracked(db_session, scene, scene["a1"].id)
    await draw(scene["a1"], scene)
    assert (await start(scene["a1"], scene)).status_code == 201
    r = await scene["a1"].post(
        f"/api/tracking/samples/{scene['sid']}/accept", {"object_ids": [oid]}
    )
    assert r.status_code == 409


async def test_the_export_is_coco_of_what_the_person_may_see(scene, db_session):
    mine = await tracked(db_session, scene, scene["a1"].id)
    await tracked(db_session, scene, scene["a2"].id)
    r = await scene["a1"].get(f"/api/tracking/samples/{scene['sid']}/export")
    assert r.status_code == 200, r.text
    assert "attachment" in r.headers["content-disposition"]
    coco = r.json()
    assert [i["frame_number"] for i in coco["images"]] == [11, 12, 13]
    assert len(coco["annotations"]) == 3
    one = coco["annotations"][0]
    assert one["track_id"] == mine
    assert one["source"] == "tracked"
    assert one["object"] == f"{scene['label']['name']} 1"
    assert one["created_by"] == "Ann One"
    assert one["segmentation"] == [[100, 100, 200, 100, 200, 200, 100, 200]]
    assert one["bbox"] == [100, 100, 100, 100]
    assert one["area"] == 10000
    assert coco["categories"][0]["name"] == scene["label"]["name"]
    # A reviewer sees both people's.
    r = await scene["rev"].get(f"/api/tracking/samples/{scene['sid']}/export")
    assert len(r.json()["annotations"]) == 6


async def test_the_export_of_a_joined_video_says_where_its_clips_come_from(scene, db_session):
    r = await scene["a1"].get(f"/api/tracking/samples/{scene['sid']}/export")
    assert "clips_from" not in r.json()["info"]
    made = {
        "event": "Smoke",
        "parts": [
            {
                "dataset_id": "a1b2",
                "dataset_name": "Case A",
                "first": 100,
                "last": 599,
                "at": 0,
                "frames": 500,
            },
            {
                "dataset_id": "c3d4",
                "dataset_name": "Case B",
                "first": 0,
                "last": 499,
                "at": 500,
                "frames": 500,
            },
        ],
    }
    await db_session.execute(
        text("UPDATE datasets SET made_from = CAST(:m AS jsonb) WHERE id = :id"),
        {"m": json.dumps(made), "id": scene["ds"]["id"]},
    )
    await db_session.commit()
    r = await scene["a1"].get(f"/api/tracking/samples/{scene['sid']}/export")
    assert r.status_code == 200, r.text
    block = r.json()["info"]["clips_from"]
    assert [v["name"] for v in block["videos"]] == ["Case A", "Case B"]
    assert [(p["frame_start"], p["frame_end"], p["video_frame_start"]) for p in block["parts"]] == [
        (0, 499, 100),
        (500, 999, 0),
    ]


async def test_an_export_with_nothing_tracked_is_an_empty_file(scene, db_session):
    r = await scene["a1"].get(f"/api/tracking/samples/{scene['sid']}/export")
    assert r.status_code == 200
    assert r.json()["annotations"] == []


async def test_the_export_as_cvat_xml(scene, db_session):
    import xml.etree.ElementTree as ET

    await tracked(db_session, scene, scene["a1"].id)
    await tracked(db_session, scene, scene["a2"].id)
    r = await scene["a1"].get(f"/api/tracking/samples/{scene['sid']}/export?format=cvat")
    assert r.status_code == 200, r.text
    assert r.headers["content-type"].startswith("application/xml")
    assert r.headers["content-disposition"].endswith('.xml"')
    root = ET.fromstring(r.content)
    assert [n.text for n in root.findall("./meta/job/labels/label/name")] == [
        scene["label"]["name"]
    ]
    images = root.findall("image")
    # Every frame of the sample, as a CVAT task has them.
    assert len(images) == 1000
    assert images[11].get("id") == "11"
    assert images[11].get("width") == "1280"
    assert images[11].get("height") == "720"
    polygon = images[11].find("polygon")
    assert polygon.get("label") == scene["label"]["name"]
    assert polygon.get("points") == "100.00,100.00;200.00,100.00;200.00,200.00;100.00,200.00"
    assert polygon.get("group_id") == "1"
    assert images[10].find("polygon") is None
    # Only what the person may see.
    assert sum(len(i.findall("polygon")) for i in images) == 3
    r = await scene["rev"].get(f"/api/tracking/samples/{scene['sid']}/export?format=cvat")
    assert sum(len(i.findall("polygon")) for i in ET.fromstring(r.content).findall("image")) == 6


async def test_names_xml_cannot_contain_do_not_break_the_file(scene, db_session):
    import xml.etree.ElementTree as ET

    await db_session.execute(
        text("UPDATE labels SET name = :n WHERE id = :i"),
        {"n": 'a\x01b & "c" <d>', "i": scene["label"]["id"]},
    )
    await db_session.commit()
    await tracked(db_session, scene, scene["a1"].id)
    r = await scene["a1"].get(f"/api/tracking/samples/{scene['sid']}/export?format=cvat")
    assert r.status_code == 200, r.text
    root = ET.fromstring(r.content)
    assert root.find("./meta/job/labels/label/name").text == 'ab & "c" <d>'
    assert root.findall("image")[11].find("polygon").get("label") == 'ab & "c" <d>'


async def test_an_unknown_export_format_is_refused(scene):
    r = await scene["a1"].get(f"/api/tracking/samples/{scene['sid']}/export?format=png")
    assert r.status_code == 422


async def test_points_are_enough_to_start_from(scene):
    r = await scene["a1"].post(
        "/api/annotations",
        {
            "sample_id": scene["sid"],
            "label_id": scene["label"]["id"],
            "frame_number": 10,
            "annotation_type": "point",
            "geometry": {"points": [[100, 100]]},
        },
    )
    assert r.status_code == 201, r.text
    r = await start(scene["a1"], scene)
    assert r.status_code == 201, r.text
    assert r.json()["phase"] == "forward"


async def test_a_run_counts_from_the_first_frame_drawn(scene):
    """Forward only: an object drawn on frame 500 is tracked from there, and
    nothing before it."""
    await draw(scene["a1"], scene, 500)
    r = await start(scene["a1"], scene)
    assert r.json()["frames_total"] == 500


async def test_a_run_tracks_one_label_when_asked(scene, make_label):
    other = await make_label(scene["owner"], scene["ws"]["id"], "Tool")
    await draw(scene["a1"], scene, 500)
    r = await start(scene["a1"], scene, label_ids=[other["id"]])
    assert r.status_code == 400
    assert r.json()["detail"] == "Nothing to track: draw an object of that label first."
    r = await start(scene["a1"], scene, label_ids=[scene["label"]["id"]])
    assert r.status_code == 201, r.text
    assert r.json()["label_ids"] == [scene["label"]["id"]]


async def test_a_label_of_another_workspace_is_refused(scene, make_user, make_label):
    stranger = await make_user("Stranger")
    r = await stranger.post(
        "/api/organizations", {"name": "Elsewhere", "slug": f"else-{stranger.id[:8]}"}
    )
    assert r.status_code == 201, r.text
    r = await stranger.post(
        f"/api/workspaces?organization_id={r.json()['id']}",
        {"name": "W", "slug": f"w-{stranger.id[:8]}"},
    )
    assert r.status_code == 201, r.text
    theirs = await make_label(stranger, r.json()["id"], "Theirs")
    await draw(scene["a1"], scene, 500)
    r = await start(scene["a1"], scene, label_ids=[theirs["id"]])
    assert r.status_code == 400
    assert "not a shape label of this workspace" in r.json()["detail"]


async def test_a_run_has_no_quality_report(scene):
    await draw(scene["a1"], scene)
    run = (await start(scene["a1"], scene)).json()
    r = await scene["a1"].get(f"/api/tracking/runs/{run['id']}/quality")
    assert r.status_code == 404


async def test_objects_show_where_their_shapes_begin(scene, db_session):
    await tracked(db_session, scene, scene["a1"].id, frames=(3, 4, 11))
    r = await scene["a1"].get(f"/api/tracking/samples/{scene['sid']}")
    obj = r.json()["objects"][0]
    assert obj["first_frame"] == 3
    assert obj["last_frame"] == 11


async def test_a_rerun_can_start_from_shapes_before_the_first_keyframe(scene, db_session):
    """The object's first keyframe is now at frame 500, after all its shapes
    (as when the keyframe has been deleted); a run can still start from them."""
    await tracked(db_session, scene, scene["a1"].id, frames=(30, 31, 32))
    await db_session.execute(text("UPDATE tracked_objects SET start_frame = 500"))
    await db_session.commit()
    r = await start(scene["a1"], scene, start_frame=33)
    assert r.status_code == 201, r.text


async def test_an_object_cannot_be_ended_before_its_first_keyframe(scene, db_session):
    """The first keyframe defines the object, so an end before it is refused."""
    oid = await tracked(db_session, scene, scene["a1"].id, frames=(30, 31, 32))
    await db_session.execute(text("UPDATE tracked_objects SET start_frame = 500"))
    await db_session.commit()
    r = await scene["a1"].post(f"/api/tracking/objects/{oid}/end", {"frame": 31})
    assert r.status_code == 400
    assert "frame 500" in r.json()["detail"]


async def test_accepting_keeps_the_shape_of_an_object_that_only_touches_a_keyframe(
    scene, db_session
):
    """Another object of the label beside the one drawn on that frame."""
    r = await scene["a1"].post(
        "/api/annotations",
        {
            **poly(scene["sid"], scene["label"]["id"], 12),
            "geometry": {"points": [[180, 100], [400, 100], [400, 320], [180, 320]]},
        },
    )
    assert r.status_code == 201, r.text
    oid = await tracked(db_session, scene, scene["a1"].id)
    r = await scene["a1"].post(
        f"/api/tracking/samples/{scene['sid']}/accept", {"object_ids": [oid]}
    )
    assert r.json()["accepted"] == 3


async def test_accepting_does_not_copy_a_shape_onto_the_person_s_own_keyframe(scene, db_session):
    """A run stores a shape on the frames people drew on too, and an untied
    keyframe does not show which object it is."""
    await draw(scene["a1"], scene, 12)
    oid = await tracked(db_session, scene, scene["a1"].id)
    r = await scene["a1"].post(
        f"/api/tracking/samples/{scene['sid']}/accept", {"object_ids": [oid]}
    )
    assert r.status_code == 200, r.text
    assert r.json()["accepted"] == 2


async def test_accepting_does_not_copy_a_shape_onto_a_keyframe_drawn_in_pieces(scene, db_session):
    """One object drawn in pieces far apart (one group): the tracked shape is
    all of them together, and each piece alone is too unlike it, so no shape
    is copied onto that keyframe (the object would show twice)."""
    left = [[10, 10], [50, 10], [50, 50], [10, 50]]
    middle = [[300, 10], [340, 10], [340, 50], [300, 50]]
    right = [[600, 10], [640, 10], [640, 50], [600, 50]]
    for points in (left, middle, right):
        r = await scene["a1"].post(
            "/api/annotations",
            {
                **poly(scene["sid"], scene["label"]["id"], 12),
                "geometry": {"points": points},
                "group_id": 7,
            },
        )
        assert r.status_code == 201, r.text
    oid = await tracked(db_session, scene, scene["a1"].id)
    await db_session.execute(
        text(
            "UPDATE tracked_shapes SET geometry = CAST(:g AS jsonb) "
            "WHERE object_id = :o AND frame_number = 12"
        ),
        {"g": json.dumps({"rings": [left, middle, right]}), "o": oid},
    )
    await db_session.commit()
    r = await scene["a1"].post(
        f"/api/tracking/samples/{scene['sid']}/accept", {"object_ids": [oid]}
    )
    assert r.status_code == 200, r.text
    assert r.json()["accepted"] == 2


async def test_runs_report_their_time_left_and_when_one_waiting_starts(scene, db_session):
    """A run in the middle of a chunk counts that chunk's frames, so the time
    left does not stand still for a whole chunk, and a run waiting for its
    turn shows when it starts, in the editor."""
    for actor in (scene["a1"], scene["a2"]):
        await draw(actor, scene)
    first = (await start(scene["a1"], scene)).json()
    # In a chunk for 200 s: 600 frames done in 1,200 s, 400 to go.
    await db_session.execute(
        text(
            "UPDATE tracking_runs SET status = 'running', frames_total = 1000,"
            " frames_done = 500, seconds_tracking = 1000, chunk_frames = 250,"
            " chunk_done = 100, chunk_started_at = now() - interval '200 seconds',"
            " lease_until = now() + interval '60 seconds',"
            " last_chunk_at = now() - interval '10 minutes' WHERE id = :i"
        ),
        {"i": first["id"]},
    )
    await db_session.commit()
    second = (await start(scene["a2"], scene)).json()
    r = await scene["a1"].get(f"/api/tracking/samples/{scene['sid']}")
    (mine,) = r.json()["runs"]
    assert mine["turns_with"] == 1
    assert mine["starts_in"] is None
    # Its chunk ends at 300 s. The newcomer's first 500 frames go next, at
    # the same pace (it has none of its own yet), to 1,300 s; then its own
    # last 250, to 1,800 s; then the newcomer's last 490, to 2,780 s.
    assert 1790 <= mine["seconds_left"] <= 1810
    r = await scene["a2"].get(f"/api/tracking/samples/{scene['sid']}")
    (theirs,) = r.json()["runs"]
    assert theirs["id"] == second["id"]
    assert theirs["turns_with"] == 1
    assert 290 <= theirs["starts_in"] <= 310
    assert theirs["frames_total"] == 990
    assert 2770 <= theirs["seconds_left"] <= 2795


async def test_the_status_values_are_the_ones_the_migration_makes():
    assert [s.value for s in TrackingStatus] == ["queued", "running", "stopped", "done", "failed"]


async def test_a_label_with_tracked_objects_keeps_its_type(scene, db_session):
    """Accepted, tracked shapes become shapes of the label, which they could
    not be if it had become an event label, so its type cannot change."""
    await tracked(db_session, scene, scene["a1"].id)
    r = await scene["owner"].patch(f"/api/labels/{scene['label']['id']}", {"label_type": "event"})
    assert r.status_code == 409
    assert "tracked object" in r.text


async def test_tracked_shapes_have_the_words_of_their_object(scene, db_session):
    """Words on a shape ("left hand"): on the shapes a run made, and on those
    accepted all at once from the person's own shape of the object."""
    oid = await tracked(db_session, scene, scene["a1"].id)
    await db_session.execute(
        text(
            "UPDATE tracked_shapes SET geometry = CAST(:g AS jsonb) "
            "WHERE object_id = :o AND frame_number = 11"
        ),
        {"g": json.dumps({"rings": [SQUARE], "text": "left hand"}), "o": oid},
    )
    await db_session.commit()
    r = await scene["a1"].get(f"/api/tracking/samples/{scene['sid']}/shapes?start=0&end=20")
    assert {s["frame"]: s.get("text") for s in r.json()["shapes"]} == {
        11: "left hand",
        12: None,
        13: None,
    }
    # Words written since on one of the person's shapes of the object go to
    # the others, replacing what the run had when it ran.
    held = {
        **poly(scene["sid"], scene["label"]["id"], 30),
        "geometry": {"points": SQUARE, "text": "right hand"},
        "track_id": oid,
        "source": "propagated",
    }
    assert (await scene["a1"].post("/api/annotations", held)).status_code == 201
    r = await scene["a1"].post(
        f"/api/tracking/samples/{scene['sid']}/accept", {"object_ids": [oid]}
    )
    assert r.status_code == 200
    assert r.json()["accepted"] == 3
    rows = (await scene["a1"].get(f"/api/annotations?sample_id={scene['sid']}")).json()
    words = {a["frame_number"]: a["geometry"].get("text") for a in rows}
    assert words == {11: "right hand", 12: "right hand", 13: "right hand", 30: "right hand"}


async def test_words_cleared_on_the_object_stay_cleared(scene, db_session):
    """Words cleared on the person's shapes of the object stay cleared: the
    words a run put on its shapes come back neither in its export nor on
    accepting."""
    oid = await tracked(db_session, scene, scene["a1"].id)
    await db_session.execute(
        text("UPDATE tracked_shapes SET geometry = CAST(:g AS jsonb) WHERE object_id = :o"),
        {"g": json.dumps({"rings": [SQUARE], "text": "left hand"}), "o": oid},
    )
    await db_session.commit()
    held = {
        **poly(scene["sid"], scene["label"]["id"], 30),
        "track_id": oid,
        "source": "propagated",
    }
    assert (await scene["a1"].post("/api/annotations", held)).status_code == 201
    r = await scene["a1"].get(f"/api/tracking/samples/{scene['sid']}/export")
    assert r.status_code == 200, r.text
    assert len(r.json()["annotations"]) == 3
    assert all("text" not in a for a in r.json()["annotations"])
    r = await scene["a1"].post(
        f"/api/tracking/samples/{scene['sid']}/accept", {"object_ids": [oid]}
    )
    assert r.status_code == 200
    assert r.json()["accepted"] == 3
    rows = (await scene["a1"].get(f"/api/annotations?sample_id={scene['sid']}")).json()
    assert len(rows) == 4
    assert all("text" not in a["geometry"] for a in rows)
