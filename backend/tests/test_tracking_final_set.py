"""Track in the final set: the final set's owner tracks from its shapes, the
objects belong to the final set, and the shapes accepted from them are
final-set rows. A person's own objects and the final set's never mix."""

import uuid

import pytest_asyncio
from sqlalchemy import select, update

from src.models.annotation import Annotation, AnnotationSource
from src.models.sample import Sample
from src.models.tracking import TrackingRun, TrackingStatus
from src.services import detection_service
from tests import tracking_world
from tests.helpers import to_review
from tests.tracking_world import AWAY, HERE, objects, run_to_end, shapes

# The fixture the tracking worker tests share, defined in tests/tracking_world.py.
world = tracking_world.world


async def drawn(actor, world, frame, points=HERE, **over) -> str:
    r = await actor.post(
        "/api/annotations",
        {
            "sample_id": world["sid"],
            "label_id": world["label"]["id"],
            "frame_number": frame,
            "annotation_type": "polygon",
            "geometry": {"points": points},
            **over,
        },
    )
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def start(actor, world, **body):
    return await actor.post("/api/tracking/runs", {"sample_id": world["sid"], **body})


async def accept(actor, world, object_ids, **body):
    return await actor.post(
        f"/api/tracking/samples/{world['sid']}/accept",
        {"object_ids": [str(i) for i in object_ids], **body},
    )


async def rows(world, final=None) -> list[Annotation]:
    async with world["factory"]() as db:
        stmt = select(Annotation).order_by(Annotation.frame_number)
        if final is not None:
            stmt = stmt.where(Annotation.is_final.is_(final))
        return list((await db.execute(stmt)).scalars().all())


@pytest_asyncio.fixture
async def team(world, make_user, add_member):
    """The world's sample with one annotator (Ann) and a second reviewer (Rev
    Two). The owner, a manager who does not annotate it, reviews it too."""
    owner = world["owner"]
    ann, rev2 = await make_user("Ann"), await make_user("Rev Two")
    for u in (ann, rev2):
        await add_member(owner, world["org"]["slug"], u, "annotator")
    r = await owner.put(
        f"/api/samples/{world['sid']}/assignments",
        {"annotator_ids": [ann.id], "reviewer_ids": [rev2.id]},
    )
    assert r.status_code == 200, r.text
    return {**world, "ann": ann, "rev2": rev2}


async def build(world) -> None:
    await to_review(world["owner"], world["sid"])
    r = await world["owner"].post(f"/api/samples/{world['sid']}/final/build", {})
    assert r.status_code == 200, r.text


@pytest_asyncio.fixture
async def reviewed(team):
    """Ann drew the object on frame 100; the owner built the final set and
    has it."""
    await drawn(team["ann"], team, 100)
    await build(team)
    return team


async def test_the_owner_tracks_in_the_final_set_and_its_shapes_go_into_it(reviewed):
    owner = reviewed["owner"]
    r = await start(owner, reviewed, is_final=True, start_frame=100, end_frame=160)
    assert r.status_code == 201, r.text
    assert r.json()["is_final"] is True
    run = await run_to_end(reviewed)
    assert run.status == TrackingStatus.done, run.error
    assert sorted(await shapes(reviewed)) == list(range(100, 161))
    (obj,) = await objects(reviewed)
    assert (obj.is_final, obj.owner_id, obj.start_frame) == (True, uuid.UUID(owner.id), 100)

    r = await accept(owner, reviewed, [obj.id], is_final=True)
    assert r.status_code == 200, r.text
    # Frame 100 has the final set's own shape, which the run tied to the object.
    assert r.json() == {"accepted": 60}
    finals = await rows(reviewed, final=True)
    assert {a.frame_number for a in finals} == set(range(100, 161))
    assert all(a.created_by_id == uuid.UUID(owner.id) and a.track_id == obj.id for a in finals)
    assert len({a.group_id for a in finals}) == 1
    accepted = [a for a in finals if a.frame_number > 100]
    assert {a.source for a in accepted} == {AnnotationSource.propagated}
    # Ann's work is as she left it, and nothing went into anyone's own layer.
    (hers,) = await rows(reviewed, final=False)
    assert (hers.created_by_id, hers.track_id) == (uuid.UUID(reviewed["ann"].id), None)

    # The object, accepted in full, stays with no tracked shapes left. Its
    # accepted shapes do not become keyframes of the next run, which starts
    # from the set's own shape alone, continues the object and replaces them.
    assert [o.id for o in await objects(reviewed)] == [obj.id]
    sessions = len(reviewed["ai"].sessions)
    r = await start(owner, reviewed, is_final=True, start_frame=100, end_frame=160)
    assert r.status_code == 201, r.text
    assert (await run_to_end(reviewed)).status == TrackingStatus.done
    seeds = [seed for s in reviewed["ai"].sessions[sessions:] for seed in s["seeds"]]
    assert [frame for frame, *_ in seeds] == [0]
    assert [o.id for o in await objects(reviewed)] == [obj.id]
    assert [a.frame_number for a in await rows(reviewed, final=True)] == [100]
    assert sorted(await shapes(reviewed)) == list(range(100, 161))


async def test_a_built_shape_from_tracking_is_a_keyframe_and_stays_through_runs(team):
    """A final shape built from the annotators' tracked shapes keeps their
    source (propagated). It still counts as drawn in the final set: a run
    starts from it, and a later run replaces only the shapes accepted from
    the run before, not it."""
    owner = team["owner"]
    await drawn(team["ann"], team, 100, source="propagated", track_id=str(uuid.uuid4()))
    await build(team)
    (built,) = await rows(team, final=True)
    assert built.source == AnnotationSource.propagated

    assert (
        await start(owner, team, is_final=True, start_frame=0, end_frame=140)
    ).status_code == 201
    assert (await run_to_end(team)).status == TrackingStatus.done
    (obj,) = await objects(team)
    assert obj.start_frame == 100
    r = await accept(owner, team, [obj.id], is_final=True, end_frame=120)
    assert r.json() == {"accepted": 20}

    assert (
        await start(owner, team, is_final=True, start_frame=0, end_frame=140)
    ).status_code == 201
    assert (await run_to_end(team)).status == TrackingStatus.done
    finals = await rows(team, final=True)
    # The built shape is still there and tied to the object; the accepted
    # ones were replaced by the new run's tracked shapes.
    assert [(a.id, a.frame_number) for a in finals] == [(built.id, 100)]
    assert finals[0].track_id == obj.id
    assert sorted(await shapes(team)) == list(range(100, 141))


async def test_a_persons_own_objects_and_the_final_sets_never_mix(reviewed):
    owner = reviewed["owner"]
    # The owner's own shape, outside the final set.
    await drawn(owner, reviewed, 300, AWAY)

    assert (await start(owner, reviewed, start_frame=0, end_frame=400)).status_code == 201
    assert (await run_to_end(reviewed)).status == TrackingStatus.done
    (own,) = await objects(reviewed)
    assert (own.is_final, own.start_frame) == (False, 300)

    r = await start(owner, reviewed, is_final=True, start_frame=0, end_frame=400)
    assert r.status_code == 201, r.text
    assert (await run_to_end(reviewed)).status == TrackingStatus.done
    final = [o for o in await objects(reviewed) if o.is_final]
    assert [o.start_frame for o in final] == [100]
    # Numbered in its own layer.
    assert final[0].number == 1

    # Each layer accepts only its own objects.
    assert (await accept(owner, reviewed, [own.id], is_final=True)).status_code == 404
    assert (await accept(owner, reviewed, [final[0].id])).status_code == 404
    assert (await accept(owner, reviewed, [own.id])).json()["accepted"] > 0
    assert all(not a.is_final for a in await rows(reviewed) if a.track_id == own.id)

    # The caller's latest run of each layer is listed.
    body = (await owner.get(f"/api/tracking/samples/{reviewed['sid']}")).json()
    assert sorted(r["is_final"] for r in body["runs"]) == [False, True]


async def test_only_the_final_sets_owner_tracks_in_it(team):
    owner, ann, rev2 = team["owner"], team["ann"], team["rev2"]
    await drawn(ann, team, 100)
    await to_review(owner, team["sid"])
    r = await start(owner, team, is_final=True)
    assert r.status_code == 409
    assert r.json()["detail"] == "The final set has not been built yet."
    assert (await owner.post(f"/api/samples/{team['sid']}/final/build", {})).status_code == 200

    r = await start(rev2, team, is_final=True)
    assert r.status_code == 409
    assert "has the final set. Take it over" in r.json()["detail"]
    # An annotator never works in the final set.
    assert (await start(ann, team, is_final=True)).status_code in (403, 409)

    r = await owner.put(f"/api/samples/{team['sid']}/status", {"status": "approved"})
    assert r.status_code == 200, r.text
    r = await start(owner, team, is_final=True)
    assert r.status_code == 409
    assert "approved" in r.json()["detail"]


async def test_an_empty_final_set_has_nothing_to_track(team):
    await build(team)
    r = await start(team["owner"], team, is_final=True)
    assert r.status_code == 400
    assert r.json()["detail"].startswith("Nothing to track")


async def test_one_run_per_person_whatever_the_layer(reviewed):
    owner = reviewed["owner"]
    await drawn(owner, reviewed, 300, AWAY)
    assert (await start(owner, reviewed, start_frame=300)).status_code == 201
    r = await start(owner, reviewed, is_final=True)
    assert r.status_code == 409
    assert r.json()["detail"].startswith("Track is running in your own annotations")


async def test_building_again_waits_for_the_run_and_removes_what_it_tracked(reviewed):
    owner = reviewed["owner"]
    run_id = (await start(owner, reviewed, is_final=True, start_frame=100, end_frame=130)).json()[
        "id"
    ]
    r = await owner.post(f"/api/samples/{reviewed['sid']}/final/build", {"rebuild": True})
    assert r.status_code == 409
    assert r.json()["detail"].startswith("Track is running in the final set")

    assert (await run_to_end(reviewed)).status == TrackingStatus.done
    (obj,) = await objects(reviewed)
    assert (await accept(owner, reviewed, [obj.id], is_final=True)).status_code == 200
    r = await owner.post(f"/api/samples/{reviewed['sid']}/final/build", {"rebuild": True})
    assert r.status_code == 200, r.text
    assert await objects(reviewed) == []
    assert await shapes(reviewed) == {}
    finals = await rows(reviewed, final=True)
    assert [(a.frame_number, a.track_id) for a in finals] == [(100, None)]
    async with reviewed["factory"]() as db:
        assert await db.get(TrackingRun, uuid.UUID(run_id)) is None


async def test_taking_the_final_set_over_gives_its_objects_and_stops_its_run(reviewed):
    owner, rev2 = reviewed["owner"], reviewed["rev2"]
    assert (await start(owner, reviewed, is_final=True, end_frame=130)).status_code == 201
    assert (await run_to_end(reviewed)).status == TrackingStatus.done
    run_id = (await start(owner, reviewed, is_final=True, start_frame=110)).json()["id"]

    r = await rev2.post(f"/api/samples/{reviewed['sid']}/final/claim")
    assert r.status_code == 200, r.text
    (obj,) = await objects(reviewed)
    assert obj.owner_id == uuid.UUID(rev2.id)
    async with reviewed["factory"]() as db:
        run = await db.get(TrackingRun, uuid.UUID(run_id))
        assert run.status == TrackingStatus.stopped
        # No worker had it yet, so the takeover stopped it and says why.
        assert run.error == (
            "Stopped: someone else has the final set now. Nothing was tracked yet."
        )
        # Its owner no longer has the final set, so it may not write any more.
        # It was stopped before it saved anything, and says so.
        assert await detection_service.why_it_cannot_go_on(db, run) == (
            "Stopped: someone else has the final set now. Nothing was tracked yet."
        )
        run.frames_done = 20
        assert await detection_service.why_it_cannot_go_on(db, run) == (
            "Stopped: someone else has the final set now. What was tracked is kept."
        )
    # The previous owner can no longer resume it, nor change the objects.
    r = await owner.post(f"/api/tracking/runs/{run_id}/resume")
    assert r.status_code == 409
    assert "Rev Two has the final set" in r.json()["detail"]
    assert (await owner.delete(f"/api/tracking/objects/{obj.id}")).status_code == 404
    # The new owner accepts them into the final set.
    assert (await accept(rev2, reviewed, [obj.id], is_final=True)).status_code == 200
    finals = await rows(reviewed, final=True)
    assert {a.created_by_id for a in finals} == {uuid.UUID(rev2.id)}


async def test_annotators_never_see_the_final_sets_tracking(reviewed):
    owner, ann, rev2 = reviewed["owner"], reviewed["ann"], reviewed["rev2"]
    assert (await start(owner, reviewed, is_final=True, end_frame=110)).status_code == 201
    assert (await run_to_end(reviewed)).status == TrackingStatus.done
    sid = reviewed["sid"]

    seen = (await ann.get(f"/api/tracking/samples/{sid}")).json()
    assert seen == {"runs": [], "objects": []}
    assert (await ann.get(f"/api/tracking/samples/{sid}/frames")).json() == {"frames": {}}
    window = (await ann.get(f"/api/tracking/samples/{sid}/shapes?start=0&end=500")).json()
    assert window["shapes"] == []
    coco = (await ann.get(f"/api/tracking/samples/{sid}/export")).json()
    assert coco["annotations"] == []

    # A reviewer sees them, marked as the final set's.
    seen = (await rev2.get(f"/api/tracking/samples/{sid}")).json()
    assert [o["is_final"] for o in seen["objects"]] == [True]
    coco = (await rev2.get(f"/api/tracking/samples/{sid}/export")).json()
    assert coco["annotations"]
    assert all(a["final"] is True for a in coco["annotations"])


async def test_an_approved_final_set_is_not_tracked_or_changed(reviewed):
    owner = reviewed["owner"]
    assert (await start(owner, reviewed, is_final=True, end_frame=110)).status_code == 201
    assert (await run_to_end(reviewed)).status == TrackingStatus.done
    (obj,) = await objects(reviewed)
    r = await owner.put(f"/api/samples/{reviewed['sid']}/status", {"status": "approved"})
    assert r.status_code == 200, r.text
    assert (await accept(owner, reviewed, [obj.id], is_final=True)).status_code == 409
    r = await owner.post(f"/api/tracking/objects/{obj.id}/end", {"frame": 105})
    assert r.status_code == 409
    assert (await owner.delete(f"/api/tracking/objects/{obj.id}")).status_code == 409


async def test_a_final_run_stops_when_its_owner_no_longer_has_the_set(reviewed):
    """Checked by the worker before each chunk is written: a run in the final
    set goes on under review (what the final set is for), and stops with the
    reason once its owner no longer has the set."""
    owner = reviewed["owner"]
    run_id = (await start(owner, reviewed, is_final=True, end_frame=130)).json()["id"]
    async with reviewed["factory"]() as db:
        run = await db.get(TrackingRun, uuid.UUID(run_id))
        assert await detection_service.why_it_cannot_go_on(db, run) is None
        await db.execute(
            update(Sample)
            .where(Sample.id == uuid.UUID(reviewed["sid"]))
            .values(final_holder_id=uuid.UUID(reviewed["rev2"].id))
        )
        await db.commit()
    run = await run_to_end(reviewed)
    assert run.status == TrackingStatus.stopped
    assert run.error == "Stopped: someone else has the final set now. Nothing was tracked yet."
    assert await shapes(reviewed) == {}


async def test_a_long_propagate_in_the_final_set_starts_from_a_final_shape(reviewed):
    owner = reviewed["owner"]
    (built,) = await rows(reviewed, final=True)
    r = await start(owner, reviewed, is_final=True, seed_ids=[str(built.id)], end_frame=150)
    assert r.status_code == 201, r.text
    assert (await run_to_end(reviewed)).status == TrackingStatus.done
    (obj,) = await objects(reviewed)
    assert obj.is_final
    # The shape it started from is tied to the object it made.
    (seed,) = await rows(reviewed, final=True)
    assert seed.track_id == obj.id
    # A seed from the final set is not accepted for a run in one's own layer.
    r = await start(owner, reviewed, seed_ids=[str(built.id)])
    assert r.status_code == 400


async def test_the_final_set_says_how_many_tracked_shapes_are_not_in_it_yet(reviewed):
    """Approving from the dataset page asks about them, as the editor does."""
    owner, sid = reviewed["owner"], reviewed["sid"]

    async def left() -> int:
        r = await owner.get(f"/api/samples/{sid}/final")
        assert r.status_code == 200, r.text
        return r.json()["tracked_left"]

    # The owner's own objects are not the final set's.
    await drawn(owner, reviewed, 300, AWAY)
    assert (await start(owner, reviewed, start_frame=300, end_frame=320)).status_code == 201
    assert (await run_to_end(reviewed)).status == TrackingStatus.done
    assert await left() == 0

    r = await start(owner, reviewed, is_final=True, start_frame=100, end_frame=160)
    assert r.status_code == 201, r.text
    assert (await run_to_end(reviewed)).status == TrackingStatus.done
    obj = next(o for o in await objects(reviewed) if o.is_final)
    # Frame 100 has the set's own shape, which the run tied to the object.
    assert await left() == 60

    # Shapes added with the check mark, and a shape of the set drawn with the
    # object's label, are in the set.
    r = await accept(owner, reviewed, [obj.id], is_final=True, start_frame=101, end_frame=110)
    assert r.status_code == 200, r.text
    await drawn(owner, reviewed, 130, is_final=True)
    assert await left() == 49

    r = await accept(owner, reviewed, [obj.id], is_final=True)
    assert r.status_code == 200, r.text
    assert await left() == 0
