"""Media routes: upload permissions and HLS streaming access.

Uploads are manager-only and validated before anything touches disk; HLS
playlists and segments require the same org authorization as the rest of the
API and refuse path-traversal shaped parameters.
"""

import uuid

import pytest
from sqlalchemy import select

from src.config import settings
from src.models.dataset import Dataset
from src.models.sample import Sample
from src.routes import media as media_route
from src.services.video_pipeline import _fit_samples_to_video
from tests.helpers import MP4_HEADER


async def test_upload_requires_auth(client, project):
    ds_id = project["ds"]["id"]
    r = await client.post(
        f"/api/media/{ds_id}/upload",
        files={"file": ("clip.mp4", b"\x00" * 64, "video/mp4")},
    )
    assert r.status_code == 401


async def test_upload_rejects_non_manager_member(project, make_user, add_member):
    annotator = await make_user("Annotator")
    await add_member(project["owner"], project["org"]["slug"], annotator, "annotator")
    r = await annotator._client.post(
        f"/api/media/{project['ds']['id']}/upload",
        files={"file": ("clip.mp4", b"\x00" * 64, "video/mp4")},
        headers=annotator._h,
    )
    assert r.status_code == 403


async def test_upload_rejects_wrong_extension(project):
    owner = project["owner"]
    r = await owner._client.post(
        f"/api/media/{project['ds']['id']}/upload",
        files={"file": ("payload.exe", b"MZ\x90\x00", "application/octet-stream")},
        headers=owner._h,
    )
    assert r.status_code == 400


async def test_upload_rejects_fake_video_content(project):
    # Right extension, wrong bytes: magic-byte sniffing must catch it.
    owner = project["owner"]
    r = await owner._client.post(
        f"/api/media/{project['ds']['id']}/upload",
        files={"file": ("clip.mp4", b"<html>not a video</html>", "video/mp4")},
        headers=owner._h,
    )
    assert r.status_code == 400


def _refused_fields(r) -> list[str]:
    """The fields a 422 names."""
    assert r.status_code == 422, r.text
    return [entry["loc"][-1] for entry in r.json()["detail"]]


async def test_upload_rejects_invalid_stream_quality(project):
    # The opt-in streaming ceiling must be one of the known rungs; anything else
    # (typo'd "4k", "original", injection attempts) is a 422 before any file work.
    owner = project["owner"]
    r = await owner._client.post(
        f"/api/media/{project['ds']['id']}/upload",
        files={"file": ("clip.mp4", b"\x00\x00\x00\x18ftypmp42", "video/mp4")},
        data={"stream_quality": "4k"},
        headers=owner._h,
    )
    assert _refused_fields(r) == ["stream_quality"]
    assert "720p, 1080p or 2160p" in r.text


@pytest.mark.parametrize("fps", ["0.001", "0", "241", "nan", "fast"])
async def test_upload_takes_one_to_240_frames_a_second(project, fps):
    owner = project["owner"]
    r = await owner._client.post(
        f"/api/media/{project['ds']['id']}/upload",
        files={"file": ("clip.mp4", b"\x00\x00\x00\x18ftypmp42", "video/mp4")},
        data={"target_fps": fps},
        headers=owner._h,
    )
    assert _refused_fields(r) == ["target_fps"]


async def test_hls_requires_membership(client, project, make_user):
    ds_id = project["ds"]["id"]
    assert (await client.get(f"/api/media/{ds_id}/hls/master.m3u8")).status_code == 401
    outsider = await make_user("Outsider")
    assert (await outsider.get(f"/api/media/{ds_id}/hls/master.m3u8")).status_code == 403


async def test_hls_playlist_rejects_traversal_quality(project):
    ds_id = project["ds"]["id"]
    r = await project["owner"].get(f"/api/media/{ds_id}/hls/..%2F..%2Fsecrets/playlist.m3u8")
    # Traversal-shaped quality must never reach the filesystem: either the
    # router refuses the path shape (404) or the handler rejects it (400).
    assert r.status_code in (400, 404)


async def test_hls_missing_video_is_404_for_members(project):
    r = await project["owner"].get(f"/api/media/{project['ds']['id']}/hls/master.m3u8")
    assert r.status_code == 404


async def test_reprocess_validates_stream_quality(project):
    """A quality switch is sent through /reprocess; a bogus value is refused
    (422) before any file lookup or status change."""
    owner = project["owner"]
    r = await owner._client.post(
        f"/api/media/{project['ds']['id']}/reprocess",
        json={"stream_quality": "original"},
        headers=owner._h,
    )
    assert _refused_fields(r) == ["stream_quality"]


@pytest.mark.parametrize("fps", [0.001, 0, 241])
async def test_reprocess_takes_the_same_frame_rates_as_the_upload(project, fps):
    """A stream re-timed below one frame a second is far longer than the
    video, so Reprocess refuses the rates the upload refuses."""
    owner = project["owner"]
    r = await owner._client.post(
        f"/api/media/{project['ds']['id']}/reprocess",
        json={"target_fps": fps},
        headers=owner._h,
    )
    assert _refused_fields(r) == ["target_fps"]


async def test_reprocess_without_upload_is_404_and_leaves_quality_alone(project):
    """With a valid quality but no stored source file, reprocess must refuse
    (404) and must not save the new quality: the switch only takes effect
    together with a real re-transcode."""
    owner = project["owner"]
    ds_id = project["ds"]["id"]
    r = await owner._client.post(
        f"/api/media/{ds_id}/reprocess",
        json={"stream_quality": "1080p"},
        headers=owner._h,
    )
    assert r.status_code == 404
    r = await owner._client.get(f"/api/datasets/{ds_id}", headers=owner._h)
    assert r.status_code == 200
    assert r.json()["stream_quality"] == "720p"


async def test_reset_restores_ready_when_streams_are_intact(
    project, tmp_path, monkeypatch, set_dataset_row
):
    """Resetting a stuck status must never demote a servable video to
    re-upload: with complete streams on disk the dataset returns to ready,
    and stream_quality is reconciled to the rungs actually on disk."""
    from src.config import settings as app_settings

    owner, ds_id = project["owner"], project["ds"]["id"]
    monkeypatch.setattr(app_settings, "hls_dir", str(tmp_path))

    # Fake a complete 360p+720p stream set (an aborted 1080p upgrade never landed).
    base = tmp_path / ds_id
    for rung in ("360p", "720p"):
        d = base / rung
        d.mkdir(parents=True)
        (d / "playlist.m3u8").write_text("#EXTM3U\n#EXTINF:4.0,\nseg_0000.ts\n#EXT-X-ENDLIST\n")
        (d / "seg_0000.ts").write_bytes(b"x")
    (base / "master.m3u8").write_text("#EXTM3U\n")

    # Simulate the aborted upgrade: processing state, column already flipped to 1080p.
    await set_dataset_row(ds_id, video_status="processing", stream_quality="1080p")

    r = await owner.post(f"/api/media/{ds_id}/reset-status", {})
    assert r.status_code == 200
    assert "restored" in r.json()["detail"]

    r = await owner.get(f"/api/datasets/{ds_id}")
    body = r.json()
    assert body["video_status"] == "ready"
    assert body["stream_quality"] == "720p"  # reconciled: no 1080 rung on disk


async def test_reset_falls_back_to_pending_without_streams(
    project, tmp_path, monkeypatch, set_dataset_row
):
    from src.config import settings as app_settings

    owner, ds_id = project["owner"], project["ds"]["id"]
    monkeypatch.setattr(app_settings, "hls_dir", str(tmp_path))  # empty dir: nothing servable

    await set_dataset_row(ds_id, video_status="error")

    r = await owner.post(f"/api/media/{ds_id}/reset-status", {})
    assert r.status_code == 200
    assert r.json()["detail"] == "Status reset to pending"
    r = await owner.get(f"/api/datasets/{ds_id}")
    assert r.json()["video_status"] == "pending"


async def test_reset_offers_reprocess_when_the_upload_is_still_there(
    project, tmp_path, monkeypatch, set_dataset_row
):
    """When a first processing is cut off by a worker restart (jobs are not
    retried) and the upload is still on the server, Reset sets an error that
    points to Reprocess. Going back to "pending" would show only the upload
    area, and the whole file would have to be sent again."""
    from src.config import settings as app_settings

    owner, ds_id = project["owner"], project["ds"]["id"]
    monkeypatch.setattr(app_settings, "hls_dir", str(tmp_path / "hls"))
    uploads = tmp_path / "uploads"
    uploads.mkdir()
    (uploads / f"{ds_id}_clip.mp4").write_bytes(b"not decoded here")
    monkeypatch.setattr(app_settings, "upload_dir", str(uploads))

    await set_dataset_row(ds_id, video_status="processing")
    r = await owner.post(f"/api/media/{ds_id}/reset-status", {})
    assert r.status_code == 200
    body = (await owner.get(f"/api/datasets/{ds_id}")).json()
    assert body["video_status"] == "error"
    assert "use Reprocess" in body["video_error"]


async def _annotate(project, make_label, frame=0):
    """One annotation on the project's sample, drawn by the owner (a manager
    may annotate without an assignment)."""
    owner = project["owner"]
    label = await make_label(owner, project["ws"]["id"])
    r = await owner.post(
        "/api/annotations",
        {
            "sample_id": project["sample"]["id"],
            "label_id": label["id"],
            "frame_number": frame,
            "annotation_type": "point",
            "geometry": {"points": [[1, 1]]},
        },
    )
    assert r.status_code == 201, r.text


async def test_upload_is_refused_once_the_dataset_has_annotations(project, make_label):
    """Annotations are keyed by frame number, so a different video underneath
    them would silently shift or orphan every one. A fresh upload is therefore
    refused once the dataset has annotations, as /reprocess refuses to re-time
    an annotated video."""
    await _annotate(project, make_label)
    owner = project["owner"]
    r = await owner._client.post(
        f"/api/media/{project['ds']['id']}/upload",
        files={"file": ("clip.mp4", b"\x00\x00\x00\x18ftypmp42", "video/mp4")},
        headers=owner._h,
    )
    assert r.status_code == 409, r.text
    assert "1 annotation" in r.json()["detail"]
    # Refused before anything changed: the row still waits for its first video.
    ds = (await owner.get(f"/api/datasets/{project['ds']['id']}")).json()
    assert ds["video_status"] == "pending"
    assert ds["video_filename"] is None


async def test_reprocess_without_a_source_names_the_real_options_once_annotated(
    project, make_label
):
    """With annotations, "please re-upload" would suggest something the
    previous test shows is refused, so the message names what can be done."""
    await _annotate(project, make_label)
    owner = project["owner"]
    r = await owner.post(f"/api/media/{project['ds']['id']}/reprocess", {})
    assert r.status_code == 404, r.text
    detail = r.json()["detail"]
    assert "1 annotation" in detail
    assert "re-upload" not in detail


async def test_app_config_reports_the_configured_upload_limit(client, make_user, monkeypatch):
    """The panel must not keep its own copy of the number; it asks for it.

    Authenticated like the rest of the API: the only caller is the upload
    panel, which already sits behind the auth guard, so this adds nothing to
    the unauthenticated surface.
    """
    from src.config import settings as app_settings

    monkeypatch.setattr(app_settings, "max_upload_gb", 25)
    assert (await client.get("/api/config")).status_code == 401

    user = await make_user()
    r = await user.get("/api/config")
    assert r.status_code == 200, r.text
    assert r.json() == {"max_upload_bytes": 25 * 1024**3}


# ── A new video under annotations, issues and samples ──


async def _no_dispatch(*_a, **_k) -> None:
    """Stands in for media._dispatch_processing: nothing is queued."""


async def test_annotations_drawn_while_a_file_arrived_keep_their_video(
    project, make_label, monkeypatch, db_session
):
    """The check for annotations runs before the transfer, which can take
    minutes; the switch to the new file checks again."""
    owner, sid, dataset_id = project["owner"], project["sample"]["id"], project["ds"]["id"]
    label = await make_label(owner, project["ws"]["id"])
    r = await owner.put(
        f"/api/annotations/save/{sid}",
        {
            "annotations": [
                {
                    "sample_id": sid,
                    "label_id": label["id"],
                    "frame_number": 0,
                    "annotation_type": "point",
                    "geometry": {"points": [[1, 1]]},
                }
            ]
        },
    )
    assert r.status_code == 200, r.text

    # As if the first check ran before that annotation was drawn.
    async def _none_yet(*_a, **_k):
        return 0

    monkeypatch.setattr(media_route.ds_svc, "annotation_count_for_dataset", _none_yet)
    monkeypatch.setattr(media_route, "_dispatch_processing", _no_dispatch)
    r = await owner.post(
        f"/api/media/{dataset_id}/upload",
        files={"file": ("clip.mp4", MP4_HEADER, "video/mp4")},
        data={},
    )
    assert r.status_code == 409, r.text
    assert "changed while the file was arriving" in r.text
    row = (
        await db_session.execute(select(Dataset).where(Dataset.id == uuid.UUID(dataset_id)))
    ).scalar_one()
    assert row.video_filename != "clip.mp4"


async def test_an_object_tracked_while_a_file_arrived_keeps_its_video(
    project, make_label, monkeypatch, db_session
):
    """A tracked object is keyed by frame number like an annotation: the
    switch to the new file checks for one again too."""
    from src.models.tracking import TrackedObject

    owner, sid, dataset_id = project["owner"], project["sample"]["id"], project["ds"]["id"]
    label = await make_label(owner, project["ws"]["id"])
    db_session.add(
        TrackedObject(
            sample_id=uuid.UUID(sid),
            owner_id=uuid.UUID(owner.id),
            label_id=uuid.UUID(label["id"]),
            number=1,
            start_frame=0,
        )
    )
    await db_session.commit()

    # As if the first check ran before that object was tracked.
    async def _none_yet(*_a, **_k):
        return 0

    monkeypatch.setattr(media_route.ds_svc, "annotation_count_for_dataset", _none_yet)
    monkeypatch.setattr(media_route, "_dispatch_processing", _no_dispatch)
    r = await owner.post(
        f"/api/media/{dataset_id}/upload",
        files={"file": ("clip.mp4", MP4_HEADER, "video/mp4")},
        data={},
    )
    assert r.status_code == 409, r.text
    assert "changed while the file was arriving" in r.text


async def test_an_issue_pinned_to_a_frame_waits_for_the_new_video(project, set_dataset_row):
    owner, sid, ds = project["owner"], project["sample"]["id"], project["ds"]["id"]
    await set_dataset_row(ds, video_status="uploading", hls_path=None)
    r = await owner.post("/api/reviews", {"sample_id": sid, "text": "look here", "frame_number": 3})
    assert r.status_code == 409, r.text
    # A thread about the sample as a whole is not tied to the video.
    r = await owner.post("/api/reviews", {"sample_id": sid, "text": "general note"})
    assert r.status_code == 201, r.text


async def test_a_video_with_pinned_issues_is_not_replaced(project, monkeypatch):
    """An issue pinned to a frame or a region is keyed to the video like an
    annotation: replacing the video under it would leave it pointing at the
    wrong moment. A thread about the sample as a whole does not count."""
    owner, sid, ds = project["owner"], project["sample"]["id"], project["ds"]["id"]
    monkeypatch.setattr(media_route, "_dispatch_processing", _no_dispatch)
    r = await owner.post("/api/reviews", {"sample_id": sid, "text": "general note"})
    assert r.status_code == 201, r.text
    r = await owner.post("/api/reviews", {"sample_id": sid, "text": "look", "frame_number": 3})
    assert r.status_code == 201, r.text
    r = await owner.post(
        f"/api/media/{ds}/upload", files={"file": ("clip.mp4", MP4_HEADER, "video/mp4")}, data={}
    )
    assert r.status_code == 409, r.text
    assert "pinned" in r.text

    # And when the first check missed it (raised while the file arrived).
    async def _none_yet(*_a, **_k):
        return 0

    monkeypatch.setattr(media_route.ds_svc, "pinned_review_count_for_dataset", _none_yet)
    r = await owner.post(
        f"/api/media/{ds}/upload", files={"file": ("clip.mp4", MP4_HEADER, "video/mp4")}, data={}
    )
    assert r.status_code == 409, r.text
    assert "changed while the file was arriving" in r.text


async def test_a_general_issue_does_not_block_a_new_video(project, monkeypatch):
    """An issue with no region is stored with a JSON null, not SQL NULL, so the
    check for "pinned" must not count it."""
    owner, sid, ds = project["owner"], project["sample"]["id"], project["ds"]["id"]
    monkeypatch.setattr(media_route, "_dispatch_processing", _no_dispatch)
    r = await owner.post("/api/reviews", {"sample_id": sid, "text": "general note"})
    assert r.status_code == 201, r.text
    r = await owner.post(
        f"/api/media/{ds}/upload", files={"file": ("clip.mp4", MP4_HEADER, "video/mp4")}, data={}
    )
    assert r.status_code in (200, 202), r.text


async def test_an_issue_pinned_to_a_region_blocks_a_rate_change(project, set_dataset_row):
    owner, sid, ds = project["owner"], project["sample"]["id"], project["ds"]["id"]
    region = {"x": 1, "y": 1, "width": 5, "height": 5}
    r = await owner.post(
        "/api/reviews", {"sample_id": sid, "text": "here", "frame_number": 2, "region": region}
    )
    assert r.status_code == 201, r.text
    await set_dataset_row(ds, video_status="ready", fps=30.0, target_fps=None)
    r = await owner.post(f"/api/media/{ds}/reprocess", {"target_fps": 15})
    assert r.status_code == 409, r.text
    assert "pinned" in r.text


async def test_a_stream_file_linked_outside_its_folder_is_not_served(
    project, monkeypatch, tmp_path, set_dataset_row
):
    """The worker writes the stream folder and could plant a link to any file
    the API can read, so every stream route checks, not only the segment route."""
    owner, ds = project["owner"], project["ds"]["id"]
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path / "hls"))
    (tmp_path / "hls" / ds / "720p").mkdir(parents=True)
    secret = tmp_path / "secret.txt"
    secret.write_text("not for you")
    (tmp_path / "hls" / ds / "master.m3u8").symlink_to(secret)
    (tmp_path / "hls" / ds / "720p" / "playlist.m3u8").symlink_to(secret)
    (tmp_path / "hls" / ds / "thumbnail.jpg").symlink_to(secret)
    await set_dataset_row(ds, video_status="ready", hls_path=str(tmp_path / "hls" / ds))
    for url in (
        f"/api/media/{ds}/hls/master.m3u8",
        f"/api/media/{ds}/hls/720p/playlist.m3u8",
        f"/api/media/{ds}/thumbnail",
    ):
        r = await owner.get(url)
        assert r.status_code == 404, (url, r.status_code)
        assert "not for you" not in r.text


async def test_a_replaced_videos_streams_are_never_served_from_the_old_cache(
    project, set_dataset_row, monkeypatch, tmp_path
):
    import os
    import time

    from src.config import settings

    owner, ds = project["owner"], project["ds"]["id"]
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path))
    rung = tmp_path / ds / "720p"
    rung.mkdir(parents=True)
    seg = rung / "seg_0000.ts"
    seg.write_bytes(b"old video")
    (tmp_path / ds / "thumbnail.jpg").write_bytes(b"")
    await set_dataset_row(ds, video_status="ready", hls_path=str(tmp_path / ds))
    url = f"/api/media/{ds}/hls/720p/seg_0000.ts"
    first = await owner.get(url)
    assert first.status_code == 200
    assert first.content == b"old video"
    assert first.headers["cache-control"] == "private, no-cache"
    etag = first.headers["etag"]
    again = await owner._client.get(
        url, headers={"Authorization": f"Bearer {owner.token}", "If-None-Match": etag}
    )
    assert again.status_code == 304
    # A new video under the same name: a new answer, not the kept one.
    seg.write_bytes(b"the new video")
    later = time.time() + 5
    os.utime(seg, (later, later))
    fresh = await owner._client.get(
        url, headers={"Authorization": f"Bearer {owner.token}", "If-None-Match": etag}
    )
    assert fresh.status_code == 200
    assert fresh.content == b"the new video"
    # An empty thumbnail (as a one-frame video can produce) is not served as one.
    assert (await owner.get(f"/api/media/{ds}/thumbnail")).status_code == 404


async def test_a_new_video_brings_its_samples_inside_its_frames(project, db_session):
    """Samples cut from the old video are fitted to the new one. Keeping the
    old frames (300 to 599 on a 90-frame video) would let annotations be made
    on frames that do not exist."""
    import uuid

    from src.services.video_pipeline import _fit_samples_to_video

    owner, ds = project["owner"], project["ds"]["id"]
    r = await owner.post(
        f"/api/samples?dataset_id={ds}", {"name": "Late", "start_frame": 300, "end_frame": 599}
    )
    assert r.status_code == 201, r.text
    late = r.json()["id"]
    r = await owner.post(
        f"/api/samples?dataset_id={ds}", {"name": "Early", "start_frame": 10, "end_frame": 50}
    )
    early = r.json()["id"]
    await _fit_samples_to_video(db_session, uuid.UUID(ds), 90)
    got = {s["id"]: s for s in (await owner.get(f"/api/samples?dataset_id={ds}")).json()}
    assert (got[late]["start_frame"], got[late]["end_frame"]) == (89, 89)
    assert (got[early]["start_frame"], got[early]["end_frame"]) == (10, 50)


async def test_samples_fitted_to_a_shorter_video_keep_their_keyframes_inside(project, db_session):
    """A keyframed sample on frames 100 to 179 of a 180-frame video, after a
    90-frame video replaces it, must not end up as 89 to 89 with its keyframes
    at [0], outside its own range."""
    sid = uuid.UUID(project["sample"]["id"])
    sample = (await db_session.execute(select(Sample).where(Sample.id == sid))).scalar_one()
    sample.start_frame, sample.end_frame = 100, 179
    sample.keyframes = {"mode": "even", "frames": list(range(100, 180, 10))}
    await db_session.commit()
    await _fit_samples_to_video(db_session, uuid.UUID(project["ds"]["id"]), 90)
    await db_session.refresh(sample)
    assert (sample.start_frame, sample.end_frame) == (89, 89)
    assert sample.keyframes["frames"] == [89]


async def test_the_dataset_identifies_which_upload_its_video_is(project, tmp_path, monkeypatch):
    """The open editor cannot tell a file re-uploaded under the same name, size
    and frame count from the earlier one, so the dataset gives the token in the
    stored upload's name, which differs."""
    from src.config import settings

    owner, ds = project["owner"], project["ds"]["id"]
    monkeypatch.setattr(settings, "upload_dir", str(tmp_path))
    assert (await owner.get(f"/api/datasets/{ds}")).json()["video_version"] is None
    (tmp_path / f"{ds}_ab12cd34_clip.mp4").write_bytes(b"x")
    assert (await owner.get(f"/api/datasets/{ds}")).json()["video_version"] == "ab12cd34"
    (tmp_path / f"{ds}_ab12cd34_clip.mp4").unlink()
    (tmp_path / f"{ds}_ff00ee11_clip.mp4").write_bytes(b"x")
    assert (await owner.get(f"/api/datasets/{ds}")).json()["video_version"] == "ff00ee11"
