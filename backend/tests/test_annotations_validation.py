"""Save-all guard rails on the annotation endpoints."""

import uuid

import pytest_asyncio

from src.schemas.annotation import AnnotationCreate
from src.services.annotation_service import (
    MAX_SAVE_ENTRIES,
    MAX_SAVE_REQUEST_ENTRIES,
    save_too_large,
)
from tests.helpers import point_annotation, polygon_annotation


@pytest_asyncio.fixture
async def ctx(project, make_label):
    owner = project["owner"]
    label = await make_label(owner, project["ws"]["id"])
    return {"owner": owner, "sid": project["sample"]["id"], "label_id": label["id"]}


async def test_save_all_rejects_mismatched_sample(ctx, project):
    owner = ctx["owner"]
    other = (
        await owner.post(f"/api/samples?dataset_id={project['ds']['id']}", {"name": "S3"})
    ).json()
    # URL sample differs from payload sample
    r = await owner.put(
        f"/api/annotations/save/{ctx['sid']}",
        json={"annotations": [point_annotation(other["id"], ctx["label_id"])]},
    )
    assert r.status_code == 400


async def test_save_all_deletes_the_known_rows_it_leaves_out(ctx):
    owner, sid, lid = ctx["owner"], ctx["sid"], ctx["label_id"]
    first = await owner.put(
        f"/api/annotations/save/{sid}",
        json={"annotations": [point_annotation(sid, lid, 0), point_annotation(sid, lid, 1)]},
    )
    # A second save that knew both and keeps neither replaces them.
    r = await owner.put(
        f"/api/annotations/save/{sid}",
        json={
            "annotations": [point_annotation(sid, lid, 5)],
            "known_ids": [a["id"] for a in first.json()],
        },
    )
    assert r.status_code == 200
    listing = await owner.get(f"/api/annotations?sample_id={sid}")
    frames = sorted(a["frame_number"] for a in listing.json())
    assert frames == [5]


async def test_a_reduced_frame_rate_sample_refuses_frames_it_does_not_keep(
    ctx, project, set_dataset_row
):
    """A 10 fps sample of a 30 fps video keeps frames 0, 3, 6 and so on. A shape
    on frame 10 (for example imported from a full-rate sample) is refused,
    because the editor could never reach, show or delete it."""
    owner, ds = ctx["owner"], project["ds"]["id"]
    await set_dataset_row(ds, video_status="ready", frame_count=90, fps=30.0)
    r = await owner.post(
        f"/api/samples?dataset_id={ds}",
        {
            "name": "10 fps",
            "sample_type": "reduced_fps",
            "sampling_mode": "fps",
            "sampling_fps": 10,
        },
    )
    assert r.status_code == 201, r.text
    sid = r.json()["id"]

    r = await owner.put(
        f"/api/annotations/save/{sid}",
        {"annotations": [point_annotation(sid, ctx["label_id"], f) for f in (0, 10, 20, 30)]},
    )
    assert r.status_code == 400
    assert r.json()["detail"] == (
        "Annotations on frames this sample does not keep (it keeps 1 frame in 3): 10, 20."
    )
    r = await owner.post("/api/annotations", point_annotation(sid, ctx["label_id"], 10))
    assert r.status_code == 400
    r = await owner.put(
        f"/api/annotations/save/{sid}",
        {"annotations": [point_annotation(sid, ctx["label_id"], f) for f in (0, 3, 30)]},
    )
    assert r.status_code == 200, r.text


# ── Saves while the video changes, save limits and frames outside the sample ──


SQUARE = [[0, 0], [10, 0], [10, 10], [0, 10]]


async def _team(project, make_user, add_member, n: int = 2):
    """``n`` annotators and a reviewer on the project's sample, started."""
    owner, slug, sid = project["owner"], project["org"]["slug"], project["sample"]["id"]
    annotators = [await make_user(f"A{i + 1}") for i in range(n)]
    rev = await make_user("R")
    for p in (*annotators, rev):
        await add_member(owner, slug, p, "annotator")
    r = await owner.put(
        f"/api/samples/{sid}/assignments",
        {"annotator_ids": [a.id for a in annotators], "reviewer_ids": [rev.id]},
    )
    assert r.status_code == 200, r.text
    r = await annotators[0].put(f"/api/samples/{sid}/status", {"status": "in_progress"})
    assert r.status_code == 200, r.text
    return owner, annotators, rev, sid


async def test_no_annotation_is_saved_while_the_video_is_being_replaced(
    project, make_label, set_dataset_row
):
    """Annotations are positions on one video's frames: a save landing while a
    new video arrives (or the frames are re-timed) belongs to the old one."""
    owner, sid, ds = project["owner"], project["sample"]["id"], project["ds"]["id"]
    label = await make_label(owner, project["ws"]["id"])
    entry = {
        "sample_id": sid,
        "label_id": label["id"],
        "frame_number": 0,
        "annotation_type": "point",
        "geometry": {"points": [[1, 1]]},
    }
    # A new upload: no stream left.
    await set_dataset_row(ds, video_status="uploading", hls_path=None)
    r = await owner.put(f"/api/annotations/save/{sid}", {"annotations": [entry]})
    assert r.status_code == 409, r.text
    assert "video is being processed" in r.text
    assert (await owner.post("/api/annotations", entry)).status_code == 409
    # Once ready, saving works; and a quality change on an annotated dataset
    # (the stream stays) does not stop saves.
    await set_dataset_row(ds, video_status="ready", hls_path="/app/hls/x")
    saved = await owner.put(f"/api/annotations/save/{sid}", {"annotations": [entry]})
    assert saved.status_code == 200
    await set_dataset_row(ds, video_status="processing", fps=30.0, source_fps=30.0)
    r = await owner.put(
        f"/api/annotations/save/{sid}",
        {"annotations": [entry, {**entry, "frame_number": 1}]},
    )
    assert r.status_code == 200, r.text


async def test_a_quality_change_does_not_stop_saves_but_a_rate_change_does(
    project, make_label, set_dataset_row
):
    """A quality change keeps the frames, so saves go on during it, even on a
    dataset with no annotations yet. A frame rate change moves every frame."""
    owner, sid, ds = project["owner"], project["sample"]["id"], project["ds"]["id"]
    label = await make_label(owner, project["ws"]["id"])
    entry = {
        "sample_id": sid,
        "label_id": label["id"],
        "frame_number": 0,
        "annotation_type": "point",
        "geometry": {"points": [[1, 1]]},
    }
    # A quality change: the stream stays, at its rate.
    await set_dataset_row(
        ds,
        video_status="processing",
        hls_path="/app/hls/x",
        fps=30.0,
        source_fps=30.0,
        target_fps=None,
    )
    r = await owner.put(f"/api/annotations/save/{sid}", {"annotations": [entry]})
    assert r.status_code == 200, r.text
    # A rate change on the same dataset: every frame moves.
    await owner.put(
        f"/api/annotations/save/{sid}",
        {"annotations": [], "known_ids": [a["id"] for a in r.json()]},
    )
    await set_dataset_row(ds, target_fps=15.0)
    r = await owner.put(f"/api/annotations/save/{sid}", {"annotations": [entry]})
    assert r.status_code == 409, r.text
    assert "re-timed to another frame rate" in r.text


def test_the_rate_rule_matches_the_reprocess_route():
    from src.services.dataset_service import changes_frame_rate

    assert not changes_frame_rate(30.0, 30.0, None)
    assert not changes_frame_rate(30.0, 30.0, 60.0)  # above the source: kept
    assert changes_frame_rate(30.0, 30.0, 15.0)
    assert changes_frame_rate(15.0, 30.0, None)  # back to the source rate
    assert changes_frame_rate(None, None, None)  # unknown: treated as a change


async def test_coordinates_far_outside_any_picture_are_refused(project, make_label):
    owner = project["owner"]
    label = await make_label(owner, project["ws"]["id"])
    sid = project["sample"]["id"]

    async def polygon(points):
        return await owner.post(
            "/api/annotations",
            {
                "sample_id": sid,
                "label_id": label["id"],
                "frame_number": 0,
                "annotation_type": "polygon",
                "geometry": {"points": points},
            },
        )

    assert (await polygon([[0, 0], [1e200, 0], [0, 1e200]])).status_code == 422
    assert (await polygon([[0, 0], [28_800, 0], [0, 720]])).status_code == 201


async def test_a_long_videos_event_tags_can_be_saved(project, make_label):
    """Tagging every frame of a video longer than three minutes makes a layer
    of more than 5,000 tags. Tags have no geometry, so they count toward the
    per-person cap, not the 5,000 shapes a save may contain."""
    owner, sid = project["owner"], project["sample"]["id"]
    label = await make_label(owner, project["ws"]["id"], name="Event")

    def tag(f):
        return {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": f,
            "annotation_type": "tag",
            "geometry": {"points": []},
        }

    r = await owner.put(
        f"/api/annotations/save/{sid}", {"annotations": [tag(f) for f in range(6000)]}
    )
    assert r.status_code == 200, r.text[:300]

    def poly(f):
        return {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": f,
            "annotation_type": "polygon",
            "geometry": {"points": [[0, 0], [5, 0], [0, 5]]},
        }

    r = await owner.put(
        f"/api/annotations/save/{sid}", {"annotations": [poly(f) for f in range(5001)]}
    )
    assert r.status_code == 400
    assert "5,000 shapes in one save request" in r.json()["detail"]


async def test_annotations_outside_the_sample_are_refused_and_old_ones_stay_saveable(
    project, make_label, set_dataset_row
):
    owner, sid = project["owner"], project["sample"]["id"]
    label = await make_label(owner, project["ws"]["id"])

    def poly(f, **extra):
        return {
            "sample_id": sid,
            "label_id": label["id"],
            "frame_number": f,
            "annotation_type": "polygon",
            "geometry": {"points": [[0, 0], [5, 0], [0, 5]]},
            **extra,
        }

    # Stored before the range was narrowed (or before the check existed).
    old = (await owner.post("/api/annotations", poly(80))).json()
    await set_dataset_row(project["ds"]["id"], frame_count=100)
    r = await owner.patch(f"/api/samples/{sid}", {"start_frame": 10, "end_frame": 39})
    assert r.status_code == 200, r.text
    r = await owner.post("/api/annotations", poly(80))
    assert r.status_code == 400
    assert "outside this sample" in r.json()["detail"]
    assert (await owner.post("/api/annotations", poly(5))).status_code == 400
    assert (await owner.post("/api/annotations", poly(20))).status_code == 201
    # A save that keeps the old row as it is goes through; moving a row out
    # of the range does not.
    kept = poly(80, id=old["id"])
    r = await owner.put(
        f"/api/annotations/save/{sid}",
        {"annotations": [kept, poly(25)], "known_ids": [old["id"]], "known_versions": {}},
    )
    assert r.status_code == 200, r.text
    rows = (await owner.get(f"/api/annotations?sample_id={sid}")).json()
    inside = next(a for a in rows if a["frame_number"] == 25)
    r = await owner.patch(f"/api/annotations/{inside['id']}", {"frame_number": 99})
    assert r.status_code == 400, r.text


def test_the_save_limits_are_stated_per_save_request():
    """The messages say that the limit applies to one save request, and give
    the request's own count."""
    sid, lid = uuid.uuid4(), uuid.uuid4()
    shape = AnnotationCreate(
        sample_id=sid,
        label_id=lid,
        frame_number=0,
        annotation_type="polygon",
        geometry={"points": [[0, 0], [1, 0], [0, 1]]},
    )
    tag = AnnotationCreate(
        sample_id=sid, label_id=lid, frame_number=0, annotation_type="tag", geometry={"points": []}
    )
    msg = save_too_large([shape] * (MAX_SAVE_ENTRIES + 1))
    assert msg is not None
    assert msg.startswith("At most 5,000 shapes in one save request, and this one has 5,001.")
    msg = save_too_large([tag] * (MAX_SAVE_REQUEST_ENTRIES + 1))
    assert msg is not None
    assert msg.startswith("At most 10,000 annotations in one save request, event tags included")


async def test_a_save_using_a_deleted_label_reports_how_many_shapes_use_it(
    project, make_user, add_member, make_label
):
    """The message names the label and how many shapes use it, rather than
    "Labels do not belong to this workspace: {UUID('...')}"."""
    owner, (a1, _a2), _rev, sid = await _team(project, make_user, add_member)
    label = (await make_label(owner, project["ws"]["id"], name="Gone"))["id"]
    assert (await owner.delete(f"/api/labels/{label}")).status_code == 204
    r = await a1.put(
        f"/api/annotations/save/{sid}",
        {"annotations": [polygon_annotation(sid, label, SQUARE, f) for f in (1, 2, 3)]},
    )
    assert r.status_code == 400
    assert r.json()["detail"] == (
        "3 of your shapes use a label that is not in this workspace (it may have been deleted). "
        "Delete those shapes or give them another label, then save."
    )
    # The editor fetches the labels again on this code.
    assert r.json()["code"] == "label_gone"
    r = await a1.put(
        f"/api/annotations/save/{sid}", {"annotations": [polygon_annotation(sid, label, SQUARE, 1)]}
    )
    assert r.json()["detail"].startswith(
        "One of your shapes uses a label that is not in this workspace"
    )
