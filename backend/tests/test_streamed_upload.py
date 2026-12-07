"""Uploads are read as they arrive and written once, straight into the uploads
folder (media._receive_body). Starlette's form parser would write each video to
a temporary file inside the container first, for the route to copy it: twice
the disk, and minutes more for a large video.

The tests check that, whatever the pieces the body arrives in, the stored file
is the one sent, byte for byte; nothing is left on disk when an upload is
refused, cut off or abandoned; a file still arriving is never visible under
the name of a finished upload; and the dataset is changed only once the whole
upload has arrived and been accepted.
"""

import asyncio
import hashlib
import os
import time
import uuid

import anyio
import pytest
from sqlalchemy import select
from starlette.requests import Request

from src.config import settings
from src.models.dataset import Dataset, VideoStatus
from src.routes import media as media_route
from src.services import disk_space, stored_upload, upload_stream
from tests.helpers import MP4_HEADER

BOUNDARY = "annotatehqtestboundary"


def _field(name: str, value: str) -> bytes:
    return (
        f'--{BOUNDARY}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'
    ).encode()


def _file_part(content: bytes, filename: str = "clip.mp4", name: str = "file") -> bytes:
    return (
        (
            f"--{BOUNDARY}\r\n"
            f'Content-Disposition: form-data; name="{name}"; filename="{filename}"\r\n'
            "Content-Type: video/mp4\r\n\r\n"
        ).encode()
        + content
        + b"\r\n"
    )


def _end() -> bytes:
    return f"--{BOUNDARY}--\r\n".encode()


def _pieces(body: bytes, small: int = 7, first: int = 400, large: int = 65536) -> list[bytes]:
    """The body cut as a slow network might: tiny pieces at first (so the
    boundary, the headers and the first bytes of the file are split), then
    larger ones. Together exactly the body, nothing repeated or missing."""
    cut = min(first, len(body))
    out = [body[i : min(i + small, cut)] for i in range(0, cut, small)]
    out += [body[i : i + large] for i in range(cut, len(body), large)]
    assert b"".join(out) == body
    return out


class _Sender:
    """An upload body sent in pieces, counting how many the server asked for."""

    def __init__(self, pieces: list[bytes]):
        self.pieces = pieces
        self.taken = 0

    async def __aiter__(self):
        for piece in self.pieces:
            self.taken += 1
            yield piece


async def _send(actor, dataset_id: str, sender: _Sender, length: int):
    return await actor._client.post(
        f"/api/media/{dataset_id}/upload",
        content=sender,
        headers={
            **actor._h,
            "Content-Type": f"multipart/form-data; boundary={BOUNDARY}",
            "Content-Length": str(length),
        },
    )


async def _row(db_session, dataset_id: str) -> Dataset:
    row = (
        await db_session.execute(select(Dataset).where(Dataset.id == uuid.UUID(dataset_id)))
    ).scalar_one()
    await db_session.refresh(row)
    return row


def _left_in(folder) -> list[str]:
    return sorted(os.listdir(folder)) if os.path.isdir(folder) else []


@pytest.fixture
def uploads(tmp_path, monkeypatch):
    """A fresh uploads folder, and no processing queued."""
    folder = tmp_path / "uploads"
    monkeypatch.setattr(settings, "upload_dir", str(folder))
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path / "hls"))
    sent: dict = {}

    async def _dispatch(*a, **_k) -> None:
        sent["path"] = a[2]

    monkeypatch.setattr(media_route, "_dispatch_processing", _dispatch)
    return folder, sent


async def test_the_file_arrives_whole_however_it_is_cut(project, db_session, uploads):
    folder, sent = uploads
    ds = project["ds"]["id"]
    video = MP4_HEADER + os.urandom(3 * 1024 * 1024 + 123)
    body = (
        _field("stream_quality", "1080p") + _file_part(video) + _field("target_fps", "15") + _end()
    )
    sender = _Sender(_pieces(body))

    r = await _send(project["owner"], ds, sender, len(body))

    assert r.status_code == 200, r.text
    # The fields before and after the file both count.
    row = await _row(db_session, ds)
    assert row.stream_quality == "1080p"
    assert row.target_fps == 15
    assert row.video_status == VideoStatus.uploading
    # The one stored file is the video sent, under the name of a finished
    # upload, and it is the one handed to processing.
    stored = _left_in(folder)
    assert len(stored) == 1
    assert stored[0].startswith(f"{ds}_")
    assert stored[0].endswith("clip.mp4")
    path = os.path.join(folder, stored[0])
    assert sent["path"] == path
    with open(path, "rb") as f:
        assert hashlib.sha256(f.read()).hexdigest() == hashlib.sha256(video).hexdigest()


async def test_no_temporary_copy_is_made(project, uploads, monkeypatch):
    """The form parser's temporary file is not used at all."""
    import starlette.formparsers

    def no_spooling(*_a, **_k):
        raise AssertionError("the upload went through a temporary file")

    monkeypatch.setattr(starlette.formparsers, "SpooledTemporaryFile", no_spooling)
    r = await project["owner"]._client.post(
        f"/api/media/{project['ds']['id']}/upload",
        files={"file": ("clip.mp4", MP4_HEADER + os.urandom(2 * 1024 * 1024), "video/mp4")},
        headers=project["owner"]._h,
    )
    assert r.status_code == 200, r.text


async def test_a_file_that_is_not_a_video_is_refused_as_soon_as_that_shows(
    project, db_session, uploads
):
    folder, _ = uploads
    ds = project["ds"]["id"]
    body = _file_part(b"GIF89a" + b"\x00" * (4 * 1024 * 1024)) + _end()
    sender = _Sender(_pieces(body, large=16384))

    r = await _send(project["owner"], ds, sender, len(body))

    assert r.status_code == 400
    assert "valid video container" in r.text
    # Refused from its first bytes, not once all of it had been received.
    assert sender.taken < len(sender.pieces) // 2
    assert _left_in(folder) == []
    assert (await _row(db_session, ds)).video_status == VideoStatus.pending


async def test_a_name_without_a_video_extension_is_refused_unread(project, db_session, uploads):
    folder, _ = uploads
    ds = project["ds"]["id"]
    body = _file_part(MP4_HEADER + b"\x00" * (2 * 1024 * 1024), filename="clip.exe") + _end()
    sender = _Sender(_pieces(body, large=16384))

    r = await _send(project["owner"], ds, sender, len(body))

    assert r.status_code == 400
    assert "Unsupported format" in r.text
    assert sender.taken < len(sender.pieces) // 2
    assert _left_in(folder) == []


async def test_a_file_over_the_limit_is_refused_as_it_arrives(
    project, db_session, uploads, monkeypatch
):
    folder, _ = uploads
    ds = project["ds"]["id"]
    monkeypatch.setattr(upload_stream, "MAX_UPLOAD_SIZE", 64 * 1024)
    body = _file_part(MP4_HEADER + b"\x00" * (2 * 1024 * 1024)) + _end()
    sender = _Sender(_pieces(body, large=16384))

    r = await _send(project["owner"], ds, sender, len(body))

    assert r.status_code == 413, r.text
    assert sender.taken < len(sender.pieces) // 2
    assert _left_in(folder) == []
    assert (await _row(db_session, ds)).video_status == VideoStatus.pending


async def test_a_body_that_stops_before_its_end_is_not_kept(project, db_session, uploads):
    """Stored, a cut-off upload would become a video that fails to process."""
    folder, _ = uploads
    ds = project["ds"]["id"]
    whole = _file_part(MP4_HEADER + os.urandom(256 * 1024)) + _end()
    cut = whole[: len(whole) // 2]

    r = await _send(project["owner"], ds, _Sender(_pieces(cut)), len(cut))

    assert r.status_code == 400
    assert "stopped before its end" in r.text
    assert _left_in(folder) == []
    assert (await _row(db_session, ds)).video_status == VideoStatus.pending


async def test_a_client_that_goes_away_leaves_nothing(project, db_session, uploads):
    """The browser closed mid-transfer: the server is told so, and nothing of
    the file stays (driven below the HTTP client, which cannot disconnect)."""
    from src.main import app

    folder, _ = uploads
    ds = project["ds"]["id"]
    body = _file_part(MP4_HEADER + os.urandom(1024 * 1024)) + _end()
    pieces = _pieces(body)[: len(_pieces(body)) // 2]
    messages = [{"type": "http.request", "body": p, "more_body": True} for p in pieces]
    messages.append({"type": "http.disconnect"})

    async def receive():
        return messages.pop(0) if len(messages) > 1 else messages[0]

    async def send(_message):
        pass

    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": f"/api/media/{ds}/upload",
        "raw_path": f"/api/media/{ds}/upload".encode(),
        "root_path": "",
        "query_string": b"",
        "headers": [
            (b"host", b"test"),
            (b"content-type", f"multipart/form-data; boundary={BOUNDARY}".encode()),
            (b"content-length", str(len(body)).encode()),
            (b"authorization", project["owner"]._h["Authorization"].encode()),
        ],
        "client": ("127.0.0.1", 50000),
        "server": ("test", 80),
    }
    try:
        await app(scope, receive, send)
    except Exception:
        pass  # the server has nobody to answer; what matters is the disk

    assert _left_in(folder) == []
    assert (await _row(db_session, ds)).video_status == VideoStatus.pending


async def test_more_than_one_file_or_none_is_refused(project, uploads):
    folder, _ = uploads
    ds = project["ds"]["id"]
    two = _file_part(MP4_HEADER) + _file_part(MP4_HEADER, filename="b.mp4") + _end()
    r = await _send(project["owner"], ds, _Sender([two]), len(two))
    assert r.status_code == 400
    assert "Too many files" in r.text
    assert _left_in(folder) == []

    none = _field("stream_quality", "720p") + _end()
    r = await _send(project["owner"], ds, _Sender([none]), len(none))
    assert r.status_code == 422
    assert "A file is required" in r.text


async def test_a_bad_setting_after_the_file_leaves_nothing(project, db_session, uploads):
    folder, _ = uploads
    ds = project["ds"]["id"]
    body = _file_part(MP4_HEADER + b"\x00" * 4096) + _field("stream_quality", "8k") + _end()

    r = await _send(project["owner"], ds, _Sender(_pieces(body)), len(body))

    assert r.status_code == 422
    assert "stream_quality" in r.text
    assert _left_in(folder) == []
    assert (await _row(db_session, ds)).video_status == VideoStatus.pending


async def test_a_dataset_taken_while_the_file_arrived_keeps_nothing_of_it(
    project, db_session, uploads, set_dataset_row
):
    """Another upload won the dataset during the transfer: this one is
    refused (409), and its file does not stay behind."""
    folder, _ = uploads
    ds = project["ds"]["id"]
    body = _file_part(MP4_HEADER + os.urandom(512 * 1024)) + _end()
    pieces = _pieces(body)

    class _TakenMidway(_Sender):
        async def __aiter__(self):
            for i, piece in enumerate(self.pieces):
                if i == len(self.pieces) // 2:
                    await set_dataset_row(ds, video_status="uploading")
                yield piece

    r = await _send(project["owner"], ds, _TakenMidway(pieces), len(body))

    assert r.status_code == 409, r.text
    assert _left_in(folder) == []


async def test_a_file_still_arriving_is_never_taken_for_an_upload(project, uploads):
    """Reprocess, reset, purge and the worker look for "<dataset id>_*"; the
    arriving file is named otherwise until it is moved into place."""
    folder, _ = uploads
    ds = project["ds"]["id"]
    seen: list[list[str]] = []
    looked_finished: list[bool] = []
    body = _file_part(MP4_HEADER + os.urandom(512 * 1024)) + _end()
    pieces = _pieces(body)

    class _Looking(_Sender):
        async def __aiter__(self):
            for i, piece in enumerate(self.pieces):
                if i == len(self.pieces) - 1:
                    seen.append(_left_in(folder))
                    looked_finished.append(stored_upload.has_upload(ds))
                yield piece

    r = await _send(project["owner"], ds, _Looking(pieces), len(body))

    assert r.status_code == 200, r.text
    # Mid-transfer: one file, under the arriving name, and Reset's lookup of
    # a stored upload does not see it.
    assert len(seen[0]) == 1
    assert seen[0][0].startswith(".incoming-")
    assert looked_finished == [False]
    # Done: moved into place, nothing left under the arriving name.
    assert stored_upload.has_upload(ds)
    assert all(not name.startswith(".incoming-") for name in _left_in(folder))


def test_files_left_by_a_killed_upload_are_cleared_after_a_while(tmp_path):
    old = tmp_path / ".incoming-old"
    fresh = tmp_path / ".incoming-fresh"
    upload = tmp_path / f"{uuid.uuid4()}_abcd1234_clip.mp4"
    for path in (old, fresh, upload):
        path.write_bytes(b"x")
    long_ago = time.time() - upload_stream._INCOMING_STALE_SECONDS - 60
    os.utime(old, (long_ago, long_ago))
    os.utime(upload, (long_ago, long_ago))

    upload_stream._clear_stale_incoming(str(tmp_path))

    # Only the stale arriving file goes: a fresh one is an upload in
    # progress, and a finished upload is never this cleanup's to touch.
    assert sorted(p.name for p in tmp_path.iterdir()) == sorted([fresh.name, upload.name])


@pytest.mark.parametrize(
    ("error", "said"),
    [
        (PermissionError(13, "Permission denied"), "not allowed to write into its upload folder"),
        (OSError(28, "No space left on device"), "disk is full"),
        (OSError(5, "Input/output error"), "could not store the video (Input/output error)"),
    ],
)
async def test_a_video_the_server_cannot_store_gives_the_reason(
    project, db_session, uploads, monkeypatch, error, said
):
    """The message names the reason, not "Upload failed. Please try again."
    whatever happened: on a fresh Linux install where the video folder belongs
    to root, every upload fails, and trying again can never work."""
    real_open = open

    def refuse(path, *a, **k):
        if str(path).startswith(str(uploads[0])):
            raise error
        return real_open(path, *a, **k)

    monkeypatch.setattr(upload_stream, "open", refuse, raising=False)
    ds = project["ds"]["id"]
    r = await project["owner"]._client.post(
        f"/api/media/{ds}/upload",
        files={"file": ("clip.mp4", MP4_HEADER + os.urandom(64 * 1024), "video/mp4")},
        headers=project["owner"]._h,
    )
    assert r.status_code == 500, r.text
    assert said in r.json()["detail"]
    assert "Please try again" not in r.json()["detail"]
    # Nothing changed on the dataset.
    assert (await _row(db_session, ds)).video_status != VideoStatus.uploading


async def test_the_dataset_shows_whether_a_stream_can_still_be_played(project, set_dataset_row):
    """`uploading` is both "a new video is arriving" (nothing left to play) and
    "a reprocess waits its turn" (the stream plays on). The dataset tells them
    apart, so an open editor does not lock itself over a picture still on
    screen for the whole wait in the queue."""
    owner, ds = project["owner"], project["ds"]["id"]

    async def said():
        r = await owner.get(f"/api/datasets/{ds}")
        assert r.status_code == 200, r.text
        return r.json()

    await set_dataset_row(ds, video_status="uploading", hls_path=None)
    assert (await said())["has_stream"] is False
    await set_dataset_row(ds, video_status="uploading", hls_path="/app/hls/x")
    body = await said()
    assert body["has_stream"] is True
    # The answer, not the server's folders.
    assert "hls_path" not in body


async def test_a_video_cannot_go_under_shapes_drawn_without_one(
    project, make_label, uploads, set_dataset_row
):
    """The refusal does not suggest Reprocess when there is no video to reprocess."""
    owner, sid, ds = project["owner"], project["sample"]["id"], project["ds"]["id"]
    label = await make_label(owner, project["ws"]["id"])
    entry = {
        "sample_id": sid,
        "label_id": label["id"],
        "frame_number": 0,
        "annotation_type": "point",
        "geometry": {"points": [[1, 1]]},
    }
    saved = await owner.put(f"/api/annotations/save/{sid}", {"annotations": [entry]})
    assert saved.status_code == 200
    r = await owner._client.post(
        f"/api/media/{ds}/upload",
        files={"file": ("clip.mp4", MP4_HEADER + os.urandom(1024), "video/mp4")},
        headers=owner._h,
    )
    assert r.status_code == 409, r.text
    assert "drawn before it had a video" in r.json()["detail"]
    assert "Reprocess" not in r.json()["detail"]
    # With a video there is something to reprocess, and the message suggests it.
    await set_dataset_row(ds, video_filename="clip.mp4", video_status="ready")
    r = await owner._client.post(
        f"/api/media/{ds}/upload",
        files={"file": ("clip.mp4", MP4_HEADER + os.urandom(1024), "video/mp4")},
        headers=owner._h,
    )
    assert r.status_code == 409, r.text
    assert "Use Reprocess" in r.json()["detail"]


# ── Bodies refused before they are read ──


async def test_an_upload_that_is_not_multipart_is_refused_unread(project):
    """Any other body type would be parsed in memory, a form-encoded one at a
    cost growing with the square of its size."""
    owner = project["owner"]
    r = await owner._client.post(
        f"/api/media/{project['ds']['id']}/upload",
        content=b"file=" + b"a" * 1000,
        headers={**owner._h, "Content-Type": "application/x-www-form-urlencoded"},
    )
    assert r.status_code == 415, r.text


async def test_an_upload_declared_too_large_is_refused_before_it_is_read(project, monkeypatch):
    monkeypatch.setattr(upload_stream, "MAX_UPLOAD_SIZE", 0)
    r = await project["owner"].post(
        f"/api/media/{project['ds']['id']}/upload",
        files={"file": ("clip.mp4", MP4_HEADER + b"\x00" * (1024 * 1024 + 10), "video/mp4")},
        data={},
    )
    assert r.status_code == 413, r.text


async def test_nothing_after_the_closing_line_is_read(project, uploads):
    body = _file_part(MP4_HEADER + b"\x00" * 4096) + _end() + b"x" * (2 * 1024 * 1024)
    sender = _Sender(_pieces(body, large=16384))

    r = await _send(project["owner"], project["ds"]["id"], sender, len(body))

    assert r.status_code == 200, r.text
    assert sender.taken < len(sender.pieces) // 2


async def test_a_file_in_another_field_is_refused_unread(project, db_session, uploads):
    folder, _ = uploads
    ds = project["ds"]["id"]
    body = _file_part(MP4_HEADER + b"\x00" * (2 * 1024 * 1024), name="video") + _end()
    sender = _Sender(_pieces(body, large=16384))

    r = await _send(project["owner"], ds, sender, len(body))

    assert r.status_code == 400
    assert r.json()["detail"] == 'The file must be sent in the form field named "file".'
    assert sender.taken < len(sender.pieces) // 2
    assert _left_in(folder) == []
    assert (await _row(db_session, ds)).video_status == VideoStatus.pending


async def test_a_body_of_unstated_length_is_read_only_up_to_the_limit(
    project, uploads, monkeypatch
):
    """Every byte counts, the fields' included."""
    folder, _ = uploads
    monkeypatch.setattr(upload_stream, "MAX_UPLOAD_SIZE", 64 * 1024)
    monkeypatch.setattr(upload_stream, "MAX_BODY_EXTRA", 64 * 1024)
    body = (
        _field("stream_quality", "a" * 100_000)
        + _field("target_fps", "1" * 100_000)
        + _file_part(MP4_HEADER)
        + _end()
    )
    sender = _Sender(_pieces(body, first=0, large=8192))
    owner = project["owner"]

    r = await owner._client.post(
        f"/api/media/{project['ds']['id']}/upload",
        content=sender,
        headers={**owner._h, "Content-Type": f"multipart/form-data; boundary={BOUNDARY}"},
    )

    assert r.status_code == 413, r.text
    assert sender.taken < len(sender.pieces)
    assert _left_in(folder) == []


async def test_part_headers_are_limited_in_number_and_length(project, uploads):
    """By the form parser itself (python-multipart 0.0.32 and later)."""
    folder, _ = uploads
    long_name = (
        (
            f"--{BOUNDARY}\r\nContent-Disposition: form-data; "
            f'name="file"; filename="{"a" * 100_000}.mp4"\r\n\r\n'
        ).encode()
        + MP4_HEADER
        + b"\r\n"
        + _end()
    )
    pad = "".join(f"X-Pad-{i}: a\r\n" for i in range(9))
    many = (
        (
            f"--{BOUNDARY}\r\n"
            f'Content-Disposition: form-data; name="file"; filename="clip.mp4"\r\n{pad}\r\n'
        ).encode()
        + MP4_HEADER
        + b"\r\n"
        + _end()
    )
    for body in (long_name, many):
        r = await _send(project["owner"], project["ds"]["id"], _Sender(_pieces(body)), len(body))
        assert r.status_code == 400, r.text
        assert _left_in(folder) == []


async def test_a_cancelled_upload_leaves_nothing(uploads):
    """The middleware runs the route in an anyio task group, which cancels a
    cancelled task again at each later await."""
    folder, _ = uploads
    first = _file_part(MP4_HEADER + b"\x00" * (2 * 1024 * 1024))[:-2]
    given: list[int] = []
    never = asyncio.Event()

    async def receive():
        if not given:
            given.append(1)
            return {"type": "http.request", "body": first, "more_body": True}
        await never.wait()
        return {"type": "http.disconnect"}

    scope = {
        "type": "http",
        "method": "POST",
        "path": "/x",
        "headers": [(b"content-type", f"multipart/form-data; boundary={BOUNDARY}".encode())],
    }
    async with anyio.create_task_group() as tg:
        tg.start_soon(upload_stream.receive_body, Request(scope, receive))
        for _ in range(100):
            await anyio.sleep(0.05)
            if _left_in(folder):
                break
        assert _left_in(folder), "the upload never started"
        tg.cancel_scope.cancel()

    assert _left_in(folder) == []


# ── The free disk space an upload must leave (services/disk_space.py) ──

_GB = 1024**3


def _disk(monkeypatch, copies: int, free: int) -> None:
    monkeypatch.setattr(disk_space, "_disks", lambda: (copies, free))


def test_an_upload_leaves_room_for_its_streams_and_twenty_gb(monkeypatch):
    monkeypatch.setattr(settings, "min_free_disk_gb", 20)
    # Uploads and streams on one disk: the file is there twice.
    _disk(monkeypatch, 2, 30 * _GB)
    assert disk_space.upload_room() == 5 * _GB
    # On two disks, the fuller one must keep one copy.
    _disk(monkeypatch, 1, 30 * _GB)
    assert disk_space.upload_room() == 10 * _GB
    _disk(monkeypatch, 2, 10 * _GB)
    assert disk_space.upload_room() == 0
    _disk(monkeypatch, 2, 30 * _GB)
    refusal = disk_space.no_room_error(10 * _GB)
    assert refusal.status_code == 507
    assert refusal.detail == (
        "The server does not have enough free disk space for this file (40 GB needed, 30 GB free)."
    )


def test_uploads_and_streams_in_one_folder_tree_count_as_one_disk(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "upload_dir", str(tmp_path / "uploads"))
    # Not created yet: its nearest existing parent is measured.
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path / "hls" / "later"))
    copies, free = disk_space._disks()
    assert copies == 2
    assert free > 0


async def test_an_upload_the_disk_has_no_room_for_is_refused_before_it_is_read(
    project, db_session, uploads, monkeypatch
):
    folder, _ = uploads
    ds = project["ds"]["id"]
    monkeypatch.setattr(settings, "min_free_disk_gb", 20)
    _disk(monkeypatch, 2, 20 * _GB + 64 * 1024)
    body = _file_part(MP4_HEADER + b"\x00" * (256 * 1024)) + _end()
    sender = _Sender(_pieces(body))

    r = await _send(project["owner"], ds, sender, len(body))

    assert r.status_code == 507, r.text
    assert "not have enough free disk space" in r.json()["detail"]
    assert sender.taken == 0
    assert _left_in(folder) == []
    assert (await _row(db_session, ds)).video_status == VideoStatus.pending


async def test_a_body_of_unstated_length_is_refused_once_the_disk_has_no_room(
    project, db_session, uploads, monkeypatch
):
    folder, _ = uploads
    ds = project["ds"]["id"]
    monkeypatch.setattr(settings, "min_free_disk_gb", 20)
    _disk(monkeypatch, 2, 20 * _GB + 128 * 1024)
    body = _file_part(MP4_HEADER + b"\x00" * (2 * 1024 * 1024)) + _end()
    sender = _Sender(_pieces(body, first=0, large=16384))
    owner = project["owner"]

    r = await owner._client.post(
        f"/api/media/{ds}/upload",
        content=sender,
        headers={**owner._h, "Content-Type": f"multipart/form-data; boundary={BOUNDARY}"},
    )

    assert r.status_code == 507, r.text
    assert sender.taken < len(sender.pieces) // 2
    assert _left_in(folder) == []
    assert (await _row(db_session, ds)).video_status == VideoStatus.pending


class _Held(_Sender):
    """A body whose last piece waits for ``gate``: the upload stays arriving."""

    def __init__(self, pieces: list[bytes], gate: asyncio.Event):
        super().__init__(pieces)
        self.gate = gate

    async def __aiter__(self):
        for i, piece in enumerate(self.pieces):
            if i == len(self.pieces) - 1:
                await self.gate.wait()
            self.taken += 1
            yield piece


async def test_a_second_upload_to_a_dataset_is_refused_while_the_first_arrives(
    project, db_session, uploads
):
    """Without this, every upload sent at once to one dataset was written to
    disk in full, and all but one refused only then."""
    folder, _ = uploads
    ds = project["ds"]["id"]
    body = _file_part(MP4_HEADER + os.urandom(1024 * 1024)) + _end()
    gate = asyncio.Event()
    first = asyncio.create_task(
        _send(project["owner"], ds, _Held(_pieces(body, large=65536), gate), len(body))
    )
    for _ in range(200):
        if any(n.startswith(".incoming-") for n in _left_in(folder)):
            break
        await asyncio.sleep(0.01)

    second = _Sender(_pieces(body, large=65536))
    r = await _send(project["owner"], ds, second, len(body))
    assert r.status_code == 409
    assert r.json()["detail"] == "A file is already being uploaded to this dataset."
    assert second.taken <= 1  # refused before its body was read
    assert len([n for n in _left_in(folder) if n.startswith(".incoming-")]) == 1

    gate.set()
    assert (await first).status_code == 200
    # Once the first has arrived, the dataset says it is being processed.
    again = await _send(project["owner"], ds, _Sender(_pieces(body)), len(body))
    assert again.status_code == 409
    assert "already being processed" in again.text


async def test_the_dataset_can_take_an_upload_again_after_one_is_refused(
    project, db_session, uploads
):
    """A refused upload lets go of the dataset: the next one is received."""
    ds = project["ds"]["id"]
    bad = _file_part(b"GIF89a" + b"\x00" * (1024 * 1024)) + _end()
    assert (await _send(project["owner"], ds, _Sender(_pieces(bad)), len(bad))).status_code == 400
    good = _file_part(MP4_HEADER + os.urandom(1024 * 1024)) + _end()
    r = await _send(project["owner"], ds, _Sender(_pieces(good)), len(good))
    assert r.status_code == 200, r.text
