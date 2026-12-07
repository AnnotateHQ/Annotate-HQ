"""Sample creation/validation, listing, soft-delete, status logs, counts."""

import uuid
from datetime import UTC, datetime

from sqlalchemy import select

from src.db.engine import async_session_factory
from src.models.sample import Sample, SampleStatus
from src.models.status_log import SampleStatusLog
from src.services import sample_service
from tests.helpers import PASSWORD


async def test_frame_range_validation(project):
    owner, ds_id = project["owner"], project["ds"]["id"]
    r = await owner.post(
        f"/api/samples?dataset_id={ds_id}",
        {"name": "bad", "sample_type": "frame_range", "start_frame": 10, "end_frame": 5},
    )
    assert r.status_code == 422  # end_frame < start_frame


async def test_moving_one_end_past_the_other_is_refused(project, set_dataset_row):
    """The range is checked as it would be stored, not only when both ends
    are sent."""
    owner, ds_id = project["owner"], project["ds"]["id"]
    await set_dataset_row(ds_id, video_status="ready", frame_count=1000, fps=30.0)
    r = await owner.post(
        f"/api/samples?dataset_id={ds_id}",
        {"name": "range", "sample_type": "frame_range", "start_frame": 0, "end_frame": 100},
    )
    assert r.status_code == 201, r.text
    sid = r.json()["id"]
    r = await owner.patch(f"/api/samples/{sid}", {"start_frame": 500})
    assert r.status_code == 422, r.text
    assert r.json()["detail"] == "The sample's last frame cannot come before its first."
    r = await owner.patch(f"/api/samples/{sid}", {"end_frame": 50})
    assert r.status_code == 200, r.text


async def test_a_sampled_samples_frames_are_fixed(project, set_dataset_row):
    owner, ds_id = project["owner"], project["ds"]["id"]
    await set_dataset_row(ds_id, video_status="ready", frame_count=100, fps=30.0)
    r = await owner.post(
        f"/api/samples?dataset_id={ds_id}",
        {"name": "1 fps", "sample_type": "reduced_fps", "sampling_mode": "fps", "sampling_fps": 1},
    )
    assert r.status_code == 201, r.text
    sid = r.json()["id"]
    r = await owner.patch(f"/api/samples/{sid}", {"start_frame": 10})
    assert r.status_code == 409, r.text
    assert "frames are fixed" in r.json()["detail"]
    r = await owner.patch(f"/api/samples/{sid}", {"name": "renamed"})
    assert r.status_code == 200, r.text


async def test_list_samples_for_dataset(project):
    owner, ds_id = project["owner"], project["ds"]["id"]
    await owner.post(f"/api/samples?dataset_id={ds_id}", {"name": "S2"})
    r = await owner.get(f"/api/samples?dataset_id={ds_id}")
    assert r.status_code == 200
    assert len(r.json()) == 2  # the fixture sample + this one


async def test_sample_pagination(project):
    owner, ds_id = project["owner"], project["ds"]["id"]
    await owner.post(f"/api/samples?dataset_id={ds_id}", {"name": "S2"})
    r = await owner.get(f"/api/samples?dataset_id={ds_id}&skip=0&limit=1")
    assert r.status_code == 200
    assert len(r.json()) == 1


async def test_rename_sample(project):
    sid = project["sample"]["id"]
    r = await project["owner"].patch(f"/api/samples/{sid}", {"name": "Renamed"})
    assert r.status_code == 200
    assert r.json()["name"] == "Renamed"


async def test_soft_delete_removes_from_list(project):
    owner, ds_id, sid = project["owner"], project["ds"]["id"], project["sample"]["id"]
    assert (await owner.delete(f"/api/samples/{sid}", {"password": PASSWORD})).status_code == 204
    listing = await owner.get(f"/api/samples?dataset_id={ds_id}")
    assert all(s["id"] != sid for s in listing.json())
    assert (await owner.get(f"/api/samples/{sid}")).status_code == 404


async def test_list_my_samples(project, make_user, add_member):
    owner, sid = project["owner"], project["sample"]["id"]
    annotator = await make_user("Ann")
    await add_member(owner, project["org"]["slug"], annotator, "annotator")
    # not assigned yet -> not in "mine"
    assert (await annotator.get("/api/samples/mine")).json() == []
    await owner.put(
        f"/api/samples/{sid}/assignments", {"annotator_ids": [annotator.id], "reviewer_ids": []}
    )
    mine = await annotator.get("/api/samples/mine")
    assert [s["id"] for s in mine.json()] == [sid]


async def test_status_logs_record_transitions(project, db_session):
    """Asserted against the rows, not an endpoint: the log is written for the
    statistics aggregate to read, and is never served raw."""
    owner, sid = project["owner"], project["sample"]["id"]
    await owner.put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    rows = (
        (
            await db_session.execute(
                select(SampleStatusLog).where(SampleStatusLog.sample_id == uuid.UUID(sid))
            )
        )
        .scalars()
        .all()
    )
    assert [(r.from_status, r.to_status) for r in rows] == [("pending", "in_progress")]


async def test_annotation_counts_in_response(project, make_label):
    owner, sid = project["owner"], project["sample"]["id"]
    label = await make_label(owner, project["ws"]["id"])
    for frame in (0, 1):
        await owner.post(
            "/api/annotations",
            {
                "sample_id": sid,
                "label_id": label["id"],
                "frame_number": frame,
                "annotation_type": "point",
                "geometry": {"points": [[1, 1]]},
            },
        )
    await owner.post(
        "/api/annotations",
        {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": 0,
            "annotation_type": "tag",
            "geometry": {"points": []},
        },
    )
    r = await owner.get(f"/api/samples/{sid}")
    counts = r.json()["annotation_counts"]
    assert counts.get("point") == 2
    assert counts.get("tag") == 1


# ── Frame sampling math (pure) ───────────────────────────────────────────────


def test_fps_sampling_true_temporal_spacing():
    """5 fps of a 29.97 fps video: indices fall at round(i*5.994), true
    wall-clock spacing, not a drifting integer stride."""
    from src.services.sample_service import sampled_frames_at_fps

    frames = sampled_frames_at_fps(300, 0, None, 29.97, 5.0)
    assert frames[:6] == [0, 6, 12, 18, 24, 30]
    # One sample every ~0.2s across 300 frames (~10.01s) → ~51 frames.
    assert 49 <= len(frames) <= 52
    assert frames == sorted(set(frames))
    assert frames[-1] <= 299


def test_fps_sampling_at_or_above_native_keeps_every_frame():
    from src.services.sample_service import sampled_frames_at_fps

    assert sampled_frames_at_fps(50, 10, 19, 30.0, 30.0) == list(range(10, 20))
    assert sampled_frames_at_fps(50, 10, 19, 30.0, 120.0) == list(range(10, 20))


def test_fps_sampling_respects_window_and_degenerate_inputs():
    from src.services.sample_service import sampled_frames_at_fps

    # Window clamped to the video; frames stay inside [start, end].
    frames = sampled_frames_at_fps(100, 40, 900, 30.0, 1.0)
    assert frames == [40, 70]
    # Degenerate: inverted window, zero fps.
    assert sampled_frames_at_fps(100, 60, 50, 30.0, 1.0) == []
    assert sampled_frames_at_fps(100, 0, None, 0.0, 1.0) == []


def test_a_reduced_frame_rate_keeps_every_nth_frame():
    """A reduced frame rate (for example 1 fps) keeps every nth frame and
    nothing in between."""
    from src.services.sample_service import reduced_frames

    assert reduced_frames(100, 0, None, 30.0, 1.0) == ([0, 30, 60, 90], 30)
    # 29.97 fps to 1 fps: every 30th, evenly apart.
    assert reduced_frames(91, 0, None, 29.97, 1.0) == ([0, 30, 60, 90], 30)
    # 30 fps to 7 fps: every 4th (7.5 fps), the nearest a video at one rate gets.
    assert reduced_frames(10, 0, None, 30.0, 7.0)[1] == 4
    # At or above the video's rate: every frame.
    assert reduced_frames(5, 0, None, 30.0, 60.0) == ([0, 1, 2, 3, 4], 1)
    assert reduced_frames(100, 60, 50, 30.0, 1.0) == ([], 1)


def test_percent_sampling_even_and_random_shapes():
    from src.services.sample_service import sampled_frames

    even = sampled_frames(100, 0, None, "even", 10.0)
    assert len(even) == 10
    assert even == sorted(set(even))
    assert even[0] == 0
    rand = sampled_frames(100, 0, None, "random", 10.0)
    assert len(rand) == 10
    assert rand == sorted(set(rand))
    assert all(0 <= f <= 99 for f in rand)


async def test_create_sample_by_fps_via_api(project):
    """End-to-end: fps sampling requires video fps on the dataset; the sample
    comes back as keyframes with the fps recorded in its metadata."""
    owner, ds_id = project["owner"], project["ds"]["id"]
    # The fixture dataset has no processed video yet → clean 400, not a 500.
    r = await owner.post(
        f"/api/samples?dataset_id={ds_id}",
        {"name": "fps sample", "sampling_mode": "fps", "sampling_fps": 2.0},
    )
    assert r.status_code == 400

    # Missing sampling_fps for mode "fps" is a schema-level 422.
    r = await owner.post(
        f"/api/samples?dataset_id={ds_id}",
        {"name": "bad", "sampling_mode": "fps"},
    )
    assert r.status_code == 422


async def test_create_a_sample_at_a_reduced_frame_rate(project, set_dataset_row):
    owner, ds_id = project["owner"], project["ds"]["id"]
    await set_dataset_row(ds_id, video_status="ready", frame_count=100, fps=30.0)
    r = await owner.post(
        f"/api/samples?dataset_id={ds_id}",
        {"name": "1 fps", "sample_type": "reduced_fps", "sampling_mode": "fps", "sampling_fps": 1},
    )
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["sample_type"] == "reduced_fps"
    assert body["keyframes"] == {
        "frames": [0, 30, 60, 90],
        "mode": "stride",
        "stride": 30,
        "fps": 30.0 / 30,
    }
    # It is given its rate.
    r = await owner.post(
        f"/api/samples?dataset_id={ds_id}", {"name": "bad", "sample_type": "reduced_fps"}
    )
    assert r.status_code == 422


# ── Listing visibility ──
#
# A sample an annotator has no role on is one they cannot open, so listing it
# only advertises work that is not theirs to take. Managers still see the whole
# dataset, because assigning work means seeing all of it.


async def test_annotator_sees_only_their_own_samples(project, make_user, add_member):
    owner, ds_id = project["owner"], project["ds"]["id"]
    mine = (await owner.post(f"/api/samples?dataset_id={ds_id}", {"name": "Mine"})).json()
    member = await make_user("Annotator")
    await add_member(owner, project["org"]["slug"], member, "annotator")
    await owner.put(
        f"/api/samples/{mine['id']}/assignments",
        {"annotator_ids": [member.id], "reviewer_ids": []},
    )
    r = await member.get(f"/api/samples?dataset_id={ds_id}")
    assert r.status_code == 200
    assert [s["name"] for s in r.json()] == ["Mine"]  # not the fixture's S1


async def test_reviewer_sees_the_samples_they_review(project, make_user, add_member):
    owner, ds_id = project["owner"], project["ds"]["id"]
    member = await make_user("Reviewer")
    await add_member(owner, project["org"]["slug"], member, "annotator")
    await owner.put(
        f"/api/samples/{project['sample']['id']}/assignments",
        {"annotator_ids": [], "reviewer_ids": [member.id]},
    )
    r = await member.get(f"/api/samples?dataset_id={ds_id}")
    assert [s["id"] for s in r.json()] == [project["sample"]["id"]]


async def test_annotator_with_no_assignments_sees_an_empty_list(project, make_user, add_member):
    member = await make_user("Idle")
    await add_member(project["owner"], project["org"]["slug"], member, "annotator")
    r = await member.get(f"/api/samples?dataset_id={project['ds']['id']}")
    assert r.status_code == 200
    assert r.json() == []


async def test_manager_still_sees_every_sample(project, make_user, add_member):
    owner, ds_id = project["owner"], project["ds"]["id"]
    await owner.post(f"/api/samples?dataset_id={ds_id}", {"name": "S2"})
    manager = await make_user("Manager")
    await add_member(owner, project["org"]["slug"], manager, "manager")
    r = await manager.get(f"/api/samples?dataset_id={ds_id}")
    assert len(r.json()) == 2  # assigned to nobody, still visible


async def test_listing_is_not_duplicated_by_co_assignees(project, make_user, add_member):
    # The assignment join fans a sample out into one row per assignee, and the
    # legacy assigned_to_id matches on every one of them. Without DISTINCT, a
    # sample with two annotators would appear twice to the first of them.
    owner = project["owner"]
    first = await make_user("First")
    second = await make_user("Second")
    await add_member(owner, project["org"]["slug"], first, "annotator")
    await add_member(owner, project["org"]["slug"], second, "annotator")
    r = await owner.put(
        f"/api/samples/{project['sample']['id']}/assignments",
        {"annotator_ids": [first.id, second.id], "reviewer_ids": []},
    )
    assert r.status_code == 200, r.text
    got = await first.get(f"/api/samples?dataset_id={project['ds']['id']}")
    assert [s["id"] for s in got.json()] == [project["sample"]["id"]]


# ── Deleting, sampling, paging and the status history ──


async def test_deleting_a_sample_asks_for_the_password(project, password):
    """Otherwise the dataset's password could be side-stepped one sample at a time."""
    owner, sid = project["owner"], project["sample"]["id"]
    assert (await owner.delete(f"/api/samples/{sid}")).status_code == 403
    assert (await owner.get(f"/api/samples/{sid}")).status_code == 200
    assert (await owner.delete(f"/api/samples/{sid}", {"password": password})).status_code == 204
    assert (await owner.get(f"/api/samples/{sid}")).status_code == 404


def test_sampling_never_sizes_a_list_from_an_absurd_frame_count():
    """The frame count is written by the video worker, which opens uploaded
    files, so a value of two billion must not make one request allocate a list
    that size."""
    from src.services.sample_service import sampled_frames

    frames = sampled_frames(2_000_000_000, 0, None, "even", 0.01)
    assert len(frames) <= 601


async def test_a_new_sample_stays_inside_its_video(project, set_dataset_row):
    """A range past the end of the video, or wholly outside it, is refused on
    creation, as it is on a change."""
    await set_dataset_row(project["ds"]["id"], frame_count=90)
    owner, url = project["owner"], f"/api/samples?dataset_id={project['ds']['id']}"
    for start, end in ((0, 200), (100, 120)):
        r = await owner.post(url, {"name": "Out", "start_frame": start, "end_frame": end})
        assert r.status_code == 422, r.text
        assert r.json()["detail"].startswith("The video has 90 frames (0 to 89)")
    r = await owner.post(url, {"name": "In", "start_frame": 10, "end_frame": 89})
    assert r.status_code == 201, r.text


async def test_samples_created_together_page_in_a_fixed_order(project):
    """Rows created in one transaction share their creation time: ordered by
    it alone, an offset page could repeat or skip some."""
    ds_id = project["ds"]["id"]
    async with async_session_factory() as s:
        at = datetime.now(UTC)
        for i in range(4):
            s.add(Sample(dataset_id=uuid.UUID(ds_id), name=f"T{i}", created_at=at))
        await s.commit()
    owner = project["owner"]
    pages = [
        (await owner.get(f"/api/samples?dataset_id={ds_id}&limit=1&skip={skip}")).json()
        for skip in range(5)
    ]
    ids = [p[0]["id"] for p in pages]
    assert len(set(ids)) == 5
    together = [i for i, p in zip(ids, pages, strict=True) if p[0]["name"].startswith("T")]
    assert together == sorted(together, key=uuid.UUID, reverse=True)


async def test_status_changes_are_logged_in_the_order_they_happen(project, db_session):
    """now() is the moment the transaction began, so a log using it would give
    two changes in one transaction (or two transactions that began in one order
    and took the sample's lock in the other) the same or swapped times. The
    latest change shows whether a sample was sent back, so the order matters."""
    sid = uuid.UUID(project["sample"]["id"])
    sample = (await db_session.execute(select(Sample).where(Sample.id == sid))).scalar_one()
    await sample_service.update_sample_status(db_session, sample, SampleStatus.in_progress)
    await sample_service.update_sample_status(db_session, sample, SampleStatus.pending)
    await db_session.commit()
    logs = (
        (await db_session.execute(select(SampleStatusLog).where(SampleStatusLog.sample_id == sid)))
        .scalars()
        .all()
    )
    by_move = {(log.from_status, log.to_status): log.created_at for log in logs}
    assert by_move[("in_progress", "pending")] > by_move[("pending", "in_progress")]
