"""A video's sound: kept in a file of its own beside the streams, in step with
the pictures (media_service.extract_sound, video_pipeline.make_sound), served
to the editor (GET /media/{id}/sound), and joined with the clips of a joined
video (clip_join.joined_sound).

The videos are made here with ffmpeg: a white picture and a beep at the same
frames, so the sound kept can be read back and each beep compared with the
time its picture is shown in the stream (frame k at k / fps)."""

import array
import os
import subprocess
import uuid
from fractions import Fraction

import numpy as np
import pytest
from sqlalchemy import select

from src.config import settings
from src.models.dataset import Dataset
from src.routes import media as media_route
from src.services import clip_join, stored_upload, video_pipeline
from src.services.media_service import (
    MAX_SOUND_STEPS,
    SOUND_FILE,
    SOUND_STEP,
    PacketScan,
    _stream_timing,
    extract_sound,
    extract_video_metadata,
    parse_rate,
    picture_drift,
    sound_steps,
)
from src.workers import video_tasks
from tests.helpers import needs_ffmpeg, upload_file
from tests.test_clip_join import _ready_video
from tests.test_workspace_clips import save, tag

RATE = Fraction(30000, 1001)
FLASHES = (15, 40, 70)
SAMPLE_RATE = 48000


def _ffmpeg(*args: str) -> None:
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *args], check=True)


def _make(
    path: str,
    *,
    frames: int = 90,
    rate: Fraction = RATE,
    flashes: tuple[int, ...] = FLASHES,
    sound: bool = True,
    size: str = "160x120",
    keep: str | None = None,
) -> None:
    """``frames`` black pictures, white at ``flashes``, with a 30 ms beep at
    each flash's time (k / rate). ``keep`` selects the pictures written
    (an ffmpeg select expression), the others left out as a camera that
    drops frames does, with their timestamps."""
    r = f"{rate.numerator}/{rate.denominator}"
    lit = "+".join(f"eq(n,{k})" for k in flashes)
    video = f"color=black:s={size}:r={r},drawbox=enable='{lit}':color=white:t=fill"
    if keep:
        video += f",select='{keep}'"
    inputs = ["-f", "lavfi", "-i", video]
    out = ["-frames:v", str(frames)]
    if sound:
        beeps = "+".join(
            f"between(t,{float(k / rate):.6f},{float(k / rate) + 0.03:.6f})" for k in flashes
        )
        length = float(frames / rate) + 0.5
        tone = f"aevalsrc='0.8*sin(2*PI*1000*t)*({beeps})':s=48000:d={length:.3f}"
        inputs += ["-f", "lavfi", "-i", tone]
        out += ["-c:a", "aac", "-b:a", "128k", "-shortest"]
    if keep:
        out += ["-fps_mode", "vfr"]
    x264 = ["-c:v", "libx264", "-preset", "ultrafast", "-bf", "2", "-pix_fmt", "yuv420p"]
    _ffmpeg(*inputs, *out, *x264, path)


def _onsets(path: str) -> tuple[list[float], float]:
    """When each beep in the sound of ``path`` starts, in seconds, and the
    sound's length, decoded as a player does (the MP4 file's priming skipped)."""
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", path, "-map", "0:a:0", "-f", "s16le", "-ac", "1",
         "-ar", str(SAMPLE_RATE), "-"],
        capture_output=True,
        check=True,
    ).stdout  # fmt: skip
    samples = array.array("h", raw)
    onsets, i = [], 0
    while i < len(samples):
        if abs(samples[i]) > 8000:
            onsets.append(i / SAMPLE_RATE)
            i += SAMPLE_RATE // 5
        else:
            i += 1
    return onsets, len(samples) / SAMPLE_RATE


# ── When sound is kept ──


def test_picture_drift_is_how_far_a_picture_is_from_its_own_time():
    thirty = [k / 30 for k in range(90)]
    assert picture_drift(thirty, 30.0) == pytest.approx(0.0, abs=1e-9)
    # One picture left out at 1 s: every later one is shown 1/30 s early.
    dropped = [t for t in thirty if t != 1.0 and abs(t - 1.0) > 1e-9]
    assert picture_drift(dropped, 30.0) == pytest.approx(1 / 30)
    # The rate measured, timestamps from a later start: still none.
    assert picture_drift([5.0 + k / 25 for k in range(50)], 25.0) == pytest.approx(0.0, abs=1e-9)
    assert picture_drift([], 30.0) == 0.0


def test_the_timing_of_a_scan_includes_the_drift_when_the_times_are_known():
    thirty = parse_rate("30/1")
    times = array.array("d", [k / 30 for k in range(300)])
    scan = PacketScan(300, 0, 0, 0.0, 10.0, 1 / 30, 0.0, 1 / 30, times=times)
    assert _stream_timing(scan, [thirty], 300, 10.0, 10.0)["picture_drift"] == pytest.approx(
        0.0, abs=1e-9
    )
    without = PacketScan(300, 0, 0, 0.0, 10.0, 1 / 30, 0.0, 1 / 30)
    assert _stream_timing(without, [thirty], 300, 10.0, 10.0)["picture_drift"] is None


def test_the_sound_moves_where_the_pictures_do():
    thirty = [k / 30 for k in range(90)]
    assert sound_steps(thirty, 30.0) == [(0.0, 0.0)]
    # A little jitter (a few ms) moves nothing.
    jitter = [k / 30 + (0.004 if k % 2 else 0.0) for k in range(90)]
    assert sound_steps(jitter, 30.0) == [(0.0, 0.0)]
    # Pictures 40 to 43 left out: from the time picture 40 had, the sound is
    # played 4/30 s earlier, so the sound of the left-out pictures is dropped.
    gap = [k / 30 for k in range(90) if not 40 <= k <= 43]
    steps = sound_steps(gap, 30.0)
    assert len(steps) == 2
    assert steps[1] == (pytest.approx(40 / 30), pytest.approx(4 / 30))
    # A last picture that comes late moves the sound for that picture only.
    late = [k / 30 for k in range(89)] + [89 / 30 + 0.1]
    assert sound_steps(late, 30.0)[1] == (pytest.approx(89 / 30), pytest.approx(0.1))
    # From the first picture's time, whatever it is.
    assert sound_steps([5.0 + t for t in gap], 30.0)[1][0] == pytest.approx(40 / 30)
    assert sound_steps([], 30.0) == [(0.0, 0.0)]
    assert SOUND_STEP < 0.045


@pytest.mark.parametrize(
    ("meta", "keep", "extracted", "expected"),
    [
        ({"sound": True, "sound_steps": [(0.0, 0.0)]}, False, True, (False, None)),
        ({"sound": False, "sound_steps": [(0.0, 0.0)]}, True, True, (False, None)),
        (
            {"sound": True, "sound_steps": None},
            True,
            True,
            (False, video_pipeline.SOUND_UNCHECKED),
        ),
        (
            {"sound": True, "sound_steps": [(k / 10, k / 10) for k in range(MAX_SOUND_STEPS + 1)]},
            True,
            True,
            (False, video_pipeline.SOUND_UNEVEN),
        ),
        (
            {"sound": True, "sound_steps": [(k / 10, k / 10) for k in range(MAX_SOUND_STEPS)]},
            True,
            True,
            (True, None),
        ),
        (
            {"sound": True, "sound_steps": [(0.0, 0.0)]},
            True,
            False,
            (False, video_pipeline.SOUND_UNREADABLE),
        ),
    ],
)
async def test_when_the_sound_is_kept(meta, keep, extracted, expected, monkeypatch, tmp_path):
    calls = []

    async def fake_extract(src, out_dir, **kw):
        calls.append(kw)
        return extracted

    monkeypatch.setattr(video_pipeline, "extract_sound", fake_extract)
    meta = {**meta, "first_picture": 0.25, "duration_seconds": 3.0}
    assert await video_pipeline.make_sound("src.mp4", str(tmp_path), meta, keep) == expected
    # Read only when it is to be kept, from the first picture, for the stream's
    # length, moved where the pictures move.
    if calls:
        assert calls == [{"first_picture": 0.25, "duration": 3.0, "steps": meta["sound_steps"]}]
    else:
        assert expected[0] is False


# ── In step with the pictures ──


def _late_sound(src: str, out: str, delay: float) -> None:
    _ffmpeg("-i", src, "-itsoffset", str(delay), "-i", src, "-map", "0:v", "-map", "1:a",
            "-c", "copy", out)  # fmt: skip


def _late_picture(src: str, out: str, delay: float) -> None:
    _ffmpeg("-itsoffset", str(delay), "-i", src, "-i", src, "-map", "0:v", "-map", "1:a",
            "-c", "copy", out)  # fmt: skip


@needs_ffmpeg
@pytest.mark.parametrize(
    ("variant", "offset"),
    [
        ("mp4", 0.0),
        ("mkv", 0.0),
        # PCM sound in QuickTime, as a camera writes it.
        ("mov", 0.0),
        # Sound that starts after the picture keeps its delay: the gap is silence.
        ("late sound", 0.3),
        # A picture that starts after the sound: the sound before it is left out.
        ("late picture", -0.5),
    ],
)
async def test_the_sound_kept_is_in_step_with_the_stream(variant, offset, tmp_path):
    base = str(tmp_path / "base.mp4")
    _make(base)
    src = {
        "mp4": base,
        "mkv": str(tmp_path / "v.mkv"),
        "mov": str(tmp_path / "v.mov"),
        "late sound": str(tmp_path / "late_sound.mp4"),
        "late picture": str(tmp_path / "late_picture.mp4"),
    }[variant]
    if variant == "mkv":
        _ffmpeg("-i", base, "-c", "copy", src)
    elif variant == "mov":
        _ffmpeg("-i", base, "-c:v", "copy", "-c:a", "pcm_s16le", src)
    elif variant == "late sound":
        _late_sound(base, src, 0.3)
    elif variant == "late picture":
        _late_picture(base, src, 0.5)

    meta = await extract_video_metadata(src)
    assert meta["sound"] is True
    assert meta["picture_drift"] == pytest.approx(0.0, abs=0.001)
    assert await video_pipeline.make_sound(src, str(tmp_path), meta, True) == (True, None)

    onsets, length = _onsets(str(tmp_path / SOUND_FILE))
    # Each beep where its picture is in the stream (frame k at k / fps), moved
    # by the offset the file itself has between its sound and its pictures.
    expected = [float(k / RATE) + offset for k in FLASHES if float(k / RATE) + offset >= 0]
    assert len(onsets) == len(expected), (onsets, expected)
    for got, want in zip(onsets, expected, strict=True):
        assert got == pytest.approx(want, abs=0.002), (variant, onsets, expected)
    # As long as the stream (AAC ends on a whole frame of 1024 samples), less
    # what the file has none of: its sound ends with the base video, 0.5 s
    # before the late picture does.
    want = meta["duration_seconds"] + min(0.0, offset)
    assert length == pytest.approx(want, abs=0.03)


@needs_ffmpeg
@pytest.mark.parametrize(
    ("keep", "left_out"),
    [
        # Four pictures in a row left out, as a camera that drops frames does.
        ("not(between(n,40,43))", 4),
        # The last pictures come late, as at the end of a recording cut short.
        ("not(between(n,86,88))", 0),
    ],
)
async def test_a_video_with_pictures_left_out_keeps_its_sound_in_step(keep, left_out, tmp_path):
    """The stream shows every picture once, at its average rate, so the
    pictures after a gap come earlier than their time in the file: the sound is
    moved with them, so each beep stays with its picture, within the 45 ms
    from which viewers notice."""
    src = str(tmp_path / "gap.mp4")
    _make(src, keep=keep, flashes=(10, 60))
    meta = await extract_video_metadata(src)
    assert meta["picture_drift"] > 0.045, meta
    assert await video_pipeline.make_sound(src, str(tmp_path), meta, True) == (True, None)
    onsets, length = _onsets(str(tmp_path / SOUND_FILE))
    # Picture 60 of the source is picture 60 - left_out of the stream, shown
    # at its rate.
    want = [10 / meta["fps"], (60 - left_out) / meta["fps"]]
    assert len(onsets) == 2, onsets
    for got, w in zip(onsets, want, strict=True):
        assert got == pytest.approx(w, abs=0.045), (onsets, want)
    assert length == pytest.approx(meta["duration_seconds"], abs=0.03)


@needs_ffmpeg
async def test_sound_that_cannot_be_read_leaves_no_file(tmp_path):
    src = str(tmp_path / "v.mp4")
    _make(src)
    silent = str(tmp_path / "silent.mp4")
    # No sound track to read: ffmpeg fails.
    _ffmpeg("-i", src, "-map", "0:v", "-c", "copy", silent)
    assert await extract_sound(silent, str(tmp_path), first_picture=0.0, duration=3.0) is False
    assert [f for f in os.listdir(tmp_path) if f.endswith(".m4a")] == []


# ── Uploaded and processed ──


@pytest.fixture
def worker(tmp_path, monkeypatch):
    """Uploads and streams in a folder of the test's own; the processing each
    upload or reprocess asks for is recorded, for the test to run."""
    monkeypatch.setattr(settings, "upload_dir", str(tmp_path / "uploads"))
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path / "hls"))
    os.makedirs(settings.upload_dir, exist_ok=True)
    os.makedirs(settings.hls_dir, exist_ok=True)
    jobs: list[tuple[str, str, dict]] = []

    async def _dispatch(*a, **k) -> None:
        jobs.append((a[1], a[2], k))

    monkeypatch.setattr(media_route, "_dispatch_processing", _dispatch)
    return jobs


async def _process(jobs) -> None:
    dataset_id, path, k = jobs.pop(0)
    await video_pipeline.process_video(
        str(dataset_id),
        path,
        run_id=k["run_id"],
        reuse_rungs=k.get("reuse_rungs", False),
        reprocess=k.get("reprocess", False),
    )


async def _upload(owner, ds_id: str, path: str, **fields) -> None:
    with open(path, "rb") as f:
        r = await owner._client.post(
            f"/api/media/{ds_id}/upload",
            files={"file": (os.path.basename(path), f.read(), "video/mp4")},
            data={k: str(v) for k, v in fields.items()},
            headers=owner._h,
        )
    assert r.status_code == 200, r.text


@needs_ffmpeg
async def test_an_upload_keeps_its_sound_and_the_editor_can_fetch_it(project, worker, tmp_path):
    owner, ds = project["owner"], project["ds"]["id"]
    src = str(tmp_path / "clip.mp4")
    _make(src)
    await _upload(owner, ds, src)
    await _process(worker)

    row = (await owner.get(f"/api/datasets/{ds}")).json()
    assert row["video_status"] == "ready", row["video_error"]
    assert row["has_sound"] is True
    assert row["video_warning"] is None
    r = await owner.get(f"/api/media/{ds}/sound")
    assert r.status_code == 200
    assert r.headers["content-type"] == "audio/mp4"
    assert r.headers["cache-control"] == "private, no-cache"
    fetched = tmp_path / "fetched.m4a"
    fetched.write_bytes(r.content)
    onsets, _ = _onsets(str(fetched))
    assert onsets == pytest.approx([float(k / RATE) for k in FLASHES], abs=0.002)
    # Kept by the browser and asked again: unchanged, so no body.
    again = await owner._client.get(
        f"/api/media/{ds}/sound",
        headers={**owner._h, "If-None-Match": r.headers["etag"]},
    )
    assert again.status_code == 304


@needs_ffmpeg
@pytest.mark.parametrize(
    ("fields", "sound", "warning"),
    [
        # Unticked at upload.
        ({"keep_sound": "false"}, True, None),
        # Unticked, at a lower frame rate.
        ({"keep_sound": "false", "target_fps": 10}, True, None),
        # A file without sound.
        ({}, False, None),
    ],
)
async def test_videos_that_keep_no_sound(project, worker, tmp_path, fields, sound, warning):
    owner, ds = project["owner"], project["ds"]["id"]
    src = str(tmp_path / "clip.mp4")
    _make(src, sound=sound)
    await _upload(owner, ds, src, **fields)
    await _process(worker)
    row = (await owner.get(f"/api/datasets/{ds}")).json()
    assert row["video_status"] == "ready", row["video_error"]
    assert row["has_sound"] is False
    assert row["video_warning"] == warning
    assert (await owner.get(f"/api/media/{ds}/sound")).status_code == 404
    assert not os.path.exists(os.path.join(settings.hls_dir, ds, SOUND_FILE))


@needs_ffmpeg
async def test_a_video_at_a_lower_frame_rate_keeps_its_sound(project, worker, tmp_path):
    """Brought down to 10 fps at upload, the video keeps its sound on its own
    times: the editor plays its frames in real time."""
    owner, ds = project["owner"], project["ds"]["id"]
    src = str(tmp_path / "clip.mp4")
    _make(src)
    await _upload(owner, ds, src, target_fps=10)
    await _process(worker)
    row = (await owner.get(f"/api/datasets/{ds}")).json()
    assert (row["video_status"], row["has_sound"], row["fps"]) == ("ready", True, 10.0), row
    onsets, _ = _onsets(os.path.join(settings.hls_dir, ds, SOUND_FILE))
    assert onsets == pytest.approx([float(k / RATE) for k in FLASHES], abs=0.002)


@needs_ffmpeg
async def test_an_uneven_video_keeps_its_sound(project, worker, tmp_path):
    owner, ds = project["owner"], project["ds"]["id"]
    src = str(tmp_path / "gap.mp4")
    _make(src, keep="not(between(n,40,43))")
    await _upload(owner, ds, src)
    await _process(worker)
    row = (await owner.get(f"/api/datasets/{ds}")).json()
    assert row["video_status"] == "ready", row["video_error"]
    assert row["has_sound"] is True
    assert "No sound" not in (row["video_warning"] or "")
    assert row["keep_sound"] is True


@needs_ffmpeg
async def test_a_reprocess_keeps_the_sound_at_another_quality_and_a_lower_rate(
    project, worker, tmp_path
):
    owner, ds = project["owner"], project["ds"]["id"]
    src = str(tmp_path / "clip.mp4")
    _make(src)
    await _upload(owner, ds, src)
    await _process(worker)
    sound = os.path.join(settings.hls_dir, ds, SOUND_FILE)
    assert os.path.exists(sound)

    # A quality change: built beside the playing streams, the sound with them.
    r = await owner.post(f"/api/media/{ds}/reprocess", {"stream_quality": "720p"})
    assert r.status_code == 200, r.text
    await _process(worker)
    row = (await owner.get(f"/api/datasets/{ds}")).json()
    assert (row["video_status"], row["has_sound"]) == ("ready", True), row
    onsets, _ = _onsets(sound)
    assert onsets == pytest.approx([float(k / RATE) for k in FLASHES], abs=0.002)

    # Re-timed to a lower rate: the same sound, on the video's own times, as
    # the editor plays the frames in real time.
    r = await owner.post(f"/api/media/{ds}/reprocess", {"target_fps": 10})
    assert r.status_code == 200, r.text
    await _process(worker)
    row = (await owner.get(f"/api/datasets/{ds}")).json()
    assert (row["video_status"], row["has_sound"], row["fps"]) == ("ready", True, 10.0), row
    onsets, _ = _onsets(sound)
    assert onsets == pytest.approx([float(k / RATE) for k in FLASHES], abs=0.002)
    assert (await owner.get(f"/api/media/{ds}/sound")).status_code == 200


@needs_ffmpeg
async def test_a_new_file_takes_the_sound_of_the_old_one_away_at_once(project, worker, tmp_path):
    owner, ds = project["owner"], project["ds"]["id"]
    src = str(tmp_path / "clip.mp4")
    _make(src)
    await _upload(owner, ds, src)
    await _process(worker)
    assert (await owner.get(f"/api/datasets/{ds}")).json()["has_sound"] is True
    await _upload(owner, ds, src, keep_sound="false")
    row = (await owner.get(f"/api/datasets/{ds}")).json()
    assert (row["video_status"], row["has_sound"]) == ("uploading", False)
    assert (await owner.get(f"/api/media/{ds}/sound")).status_code == 404


async def test_a_scan_keeps_no_sound(ct_project, worker, db_session, tmp_path):
    import SimpleITK as sitk

    ds = ct_project["ds"]["id"]
    img = sitk.GetImageFromArray(np.full((8, 16, 16), -1000, np.int16))
    path = str(tmp_path / "ct.nii.gz")
    sitk.WriteImage(img, path)
    with open(path, "rb") as f:
        r = await upload_file(ct_project["owner"], ds, f.read(), "ct.nii.gz")
    assert r.status_code == 200, r.text
    row = (
        await db_session.execute(select(Dataset).where(Dataset.id == uuid.UUID(ds)))
    ).scalar_one()
    await db_session.refresh(row)
    assert (row.media_kind.value, row.keep_sound, row.has_sound) == ("ct", False, False)


async def test_the_sound_is_for_members_only(
    client, project, make_user, set_dataset_row, tmp_path, monkeypatch
):
    owner, ds = project["owner"], project["ds"]["id"]
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path))
    (tmp_path / ds).mkdir()
    (tmp_path / ds / SOUND_FILE).write_bytes(b"sound")
    url = f"/api/media/{ds}/sound"
    # Not ready, or no sound: none to give.
    assert (await owner.get(url)).status_code == 404
    await set_dataset_row(ds, video_status="ready", hls_path=str(tmp_path / ds))
    assert (await owner.get(url)).status_code == 404
    await set_dataset_row(ds, has_sound=True)
    r = await owner.get(url)
    assert (r.status_code, r.content) == (200, b"sound")
    assert (await client.get(url)).status_code == 401
    outsider = await make_user("Outsider")
    assert (await outsider.get(url)).status_code == 403


async def test_a_sound_file_that_is_a_link_out_of_the_folder_is_not_served(
    project, set_dataset_row, tmp_path, monkeypatch
):
    owner, ds = project["owner"], project["ds"]["id"]
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path / "hls"))
    (tmp_path / "hls" / ds).mkdir(parents=True)
    (tmp_path / "secret").write_bytes(b"not a sound")
    os.symlink(tmp_path / "secret", tmp_path / "hls" / ds / SOUND_FILE)
    await set_dataset_row(
        ds, video_status="ready", hls_path=str(tmp_path / "hls" / ds), has_sound=True
    )
    assert (await owner.get(f"/api/media/{ds}/sound")).status_code == 400


# ── Joined clips ──


@pytest.fixture
def queued(monkeypatch):
    """The join jobs the API queues, instead of a queue."""
    jobs = []
    monkeypatch.setattr(
        video_tasks.join_clips_task, "apply_async", lambda args, retry: jobs.append(args)
    )
    return jobs


async def _with_sound(dataset_id: str, set_dataset_row) -> None:
    """Gives a ready video made by _ready_video its sound, as processing would."""
    path = stored_upload.newest_upload(dataset_id)
    assert path is not None
    meta = await extract_video_metadata(path)
    out = os.path.join(settings.hls_dir, dataset_id)
    os.makedirs(out, exist_ok=True)
    assert await video_pipeline.make_sound(path, out, meta, True) == (True, None)
    await set_dataset_row(dataset_id, has_sound=True, keep_sound=True)


@needs_ffmpeg
async def test_joined_clips_keep_the_sound_of_their_videos(
    project, make_label, set_dataset_row, queued, monkeypatch, tmp_path
):
    """A's clip has sound, B's has none: the joined video plays A's beeps where
    A's flashes are in it, and silence over B's clip."""
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path / "hls"))
    owner, ws = project["owner"], project["ws"]
    smoke = await make_label(owner, ws["id"], name="Smoke")
    a, a_sample = await _ready_video(owner, ws["id"], "A case", set_dataset_row)
    b, b_sample = await _ready_video(owner, ws["id"], "B case", set_dataset_row)
    # A's file again, with flashes and beeps at frames 15, 40, 70 (30 fps).
    _make(stored_upload.newest_upload(a["id"]), rate=Fraction(30), frames=90)
    _make(stored_upload.newest_upload(b["id"]), rate=Fraction(30), frames=90, sound=False)
    await _with_sound(a["id"], set_dataset_row)
    # A from 10 to 49 (flashes at 15 and 40), then B from 20 to 39.
    await save(owner, a_sample["id"], [tag(a_sample["id"], smoke["id"], 10, 49)])
    await save(owner, b_sample["id"], [tag(b_sample["id"], smoke["id"], 20, 39)])
    r = await owner.post(
        f"/api/workspaces/{ws['id']}/event-clips/dataset",
        {"label_id": smoke["id"], "name": "Smoke clips"},
    )
    assert r.status_code == 201, r.text
    (dataset_id, run_id), *_ = queued
    await clip_join.run_join(dataset_id, run_id)

    row = (await owner.get(f"/api/datasets/{dataset_id}")).json()
    assert row["video_status"] == "ready", row.get("video_error")
    assert (row["frame_count"], row["has_sound"]) == (60, True)
    onsets, length = _onsets(os.path.join(settings.hls_dir, dataset_id, SOUND_FILE))
    # A's frames 15 and 40 are frames 5 and 30 here; B's clip (frames 40 to
    # 59 here) is silent.
    assert onsets == pytest.approx([5 / 30, 30 / 30], abs=0.002)
    assert length == pytest.approx(60 / 30, abs=0.03)


@needs_ffmpeg
async def test_joined_clips_stay_in_step(
    project, make_label, set_dataset_row, queued, monkeypatch, tmp_path
):
    """Clips of two videos joined: the sound of each clip still starts with
    its first picture. (Only videos at the same frame rate are joined.)"""
    monkeypatch.setattr(settings, "hls_dir", str(tmp_path / "hls"))
    owner, ws = project["owner"], project["ws"]
    smoke = await make_label(owner, ws["id"], name="Smoke")
    a, a_sample = await _ready_video(
        owner, ws["id"], "A case", set_dataset_row, rate=30, frames=180
    )
    b, b_sample = await _ready_video(owner, ws["id"], "B case", set_dataset_row)
    _make(stored_upload.newest_upload(a["id"]), rate=Fraction(30), frames=180, flashes=(30, 100))
    _make(stored_upload.newest_upload(b["id"]), rate=Fraction(30), frames=90, flashes=(50,))
    await _with_sound(a["id"], set_dataset_row)
    await _with_sound(b["id"], set_dataset_row)
    # A from 20 to 119 (flashes at 30 and 100), B from 40 to 69 (flash at 50).
    await save(owner, a_sample["id"], [tag(a_sample["id"], smoke["id"], 20, 119)])
    await save(owner, b_sample["id"], [tag(b_sample["id"], smoke["id"], 40, 69)])
    r = await owner.post(
        f"/api/workspaces/{ws['id']}/event-clips/dataset",
        {"label_id": smoke["id"], "name": "Smoke clips"},
    )
    assert r.status_code == 201, r.text
    (dataset_id, run_id), *_ = queued
    await clip_join.run_join(dataset_id, run_id)
    row = (await owner.get(f"/api/datasets/{dataset_id}")).json()
    assert row["video_status"] == "ready", row.get("video_error")
    parts = row["made_from"]["parts"]
    assert [(p["at"], p["frames"]) for p in parts] == [(0, 100), (100, 30)]
    onsets, _ = _onsets(os.path.join(settings.hls_dir, dataset_id, SOUND_FILE))
    # A: (30 - 20) / 30 and (100 - 20) / 30 s; B: 100 / 30 + (50 - 40) / 30 s.
    assert onsets == pytest.approx([10 / 30, 80 / 30, 100 / 30 + 10 / 30], abs=0.002)


@needs_ffmpeg
async def test_the_join_reads_its_sound_with_the_guard(
    project, make_label, set_dataset_row, queued, monkeypatch, tmp_path
):
    """Every file the joined sound is read from: local files only, as the
    sound files the platform wrote (MP4) or the WAV parts and their list."""
    from tests.test_clip_join import media_service_formats

    monkeypatch.setattr(settings, "hls_dir", str(tmp_path / "hls"))
    owner, ws = project["owner"], project["ws"]
    smoke = await make_label(owner, ws["id"], name="Smoke")
    a, a_sample = await _ready_video(owner, ws["id"], "A case", set_dataset_row)
    _make(stored_upload.newest_upload(a["id"]), rate=Fraction(30), frames=90)
    await _with_sound(a["id"], set_dataset_row)
    await save(owner, a_sample["id"], [tag(a_sample["id"], smoke["id"], 10, 19)])
    r = await owner.post(
        f"/api/workspaces/{ws['id']}/event-clips/dataset",
        {"label_id": smoke["id"], "name": "Smoke clips"},
    )
    assert r.status_code == 201, r.text
    real_run = clip_join.run_command
    runs = []

    async def recorded(cmd, **kw):
        runs.append(cmd)
        return await real_run(cmd, **kw)

    monkeypatch.setattr(clip_join, "run_command", recorded)

    async def not_processed(*_a, **_k):
        return None

    monkeypatch.setattr(video_pipeline, "process_video", not_processed)
    (dataset_id, run_id), *_ = queued
    await clip_join.run_join(dataset_id, run_id)
    sound_runs = [c for c in runs if c[0] == "ffmpeg" and ("pcm_s16le" in c or "alac" in c)]
    assert len(sound_runs) == 2, runs  # the clip's sound, then the list of parts
    for cmd in runs:
        for at in [i + 1 for i, a in enumerate(cmd) if a == "-i"]:
            before = cmd[:at]
            assert before[before.index("-protocol_whitelist") + 1] == "file", cmd
            formats = before[before.index("-format_whitelist") + 1]
            assert set(formats.split(",")) <= {*media_service_formats(), "concat", "wav"}, cmd
