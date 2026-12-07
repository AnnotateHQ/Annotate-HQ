"""The migration that moves annotations drawn on a 720p stream whose width the
editor worked out differently from ffmpeg."""

import uuid


async def test_the_rescale_migration_moves_only_sources_whose_widths_disagree():
    """Older editors took the 720p stream's width to be round(720 * w / h),
    rounded down to even, while ffmpeg rounds half the width and doubles it.
    Annotations are moved only where the two disagree, by the ratio of the two
    widths."""
    import importlib.util
    from pathlib import Path

    path = next(Path("alembic/versions").glob("f3c9a1d2b7e4_*.py"))
    spec = importlib.util.spec_from_file_location("rescale", path)
    assert spec is not None
    assert spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    from src.services.annotation_space import even_scaled_width

    for w, h in ((854, 480), (1080, 1920), (1920, 1080), (3840, 2160), (1280, 720)):
        assert mod._new_width(w, h) == even_scaled_width(720, w, h)
    assert (mod._old_width(854, 480), mod._new_width(854, 480)) == (1280, 1282)
    assert mod._old_width(1920, 1080) == mod._new_width(1920, 1080) == 1280
    moved = mod._scaled_points([[1280, 5], [0, 0], "odd"], 1282 / 1280)
    assert moved == [[1282.0, 5], [0.0, 0], "odd"]


async def test_the_rescale_migration_moves_only_what_the_editor_drew_narrower():
    """Older editors used the width the browser reported for the 720p stream
    when it was wider than their own estimate. With square pixels the shapes
    are already in the stream's width, so nothing moves. With narrow pixels,
    or a taller top stream, they were drawn in the narrower width and are
    moved. Files that cannot be read are left alone."""
    import importlib.util
    from fractions import Fraction
    from pathlib import Path

    path = next(Path("alembic/versions").glob("f3c9a1d2b7e4_*.py"))
    spec = importlib.util.spec_from_file_location("rescale_rule", path)
    assert spec is not None
    assert spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    assert mod.factor(854, 480, 720, Fraction(2301, 2321)) == 1282 / 1280  # narrow pixels
    assert mod.factor(854, 480, 720, Fraction(1)) is None  # square pixels
    # What ffmpeg makes of a square-pixel source of this shape: not moved.
    assert mod.factor(854, 480, 720, Fraction(1281, 1282)) is None
    assert mod.factor(720, 1280, 720, Fraction(405, 406)) is None
    assert mod.factor(854, 480, 720, Fraction(4, 3)) is None  # wide pixels
    assert mod.factor(1080, 1920, 1080, None) == 406 / 404  # taller top stream
    assert mod.factor(1920, 1080, 1080, None) is None  # widths agree
    assert mod.factor(854, 480, None, None) is None  # files unreadable
    assert mod.factor(854, 480, 720, None) is None


async def test_the_rescale_migration_decodes_no_linked_file(tmp_path, monkeypatch):
    """The video worker writes the stream files, and the migration runs in the
    API: a link the worker planted is not followed to anything else."""
    import importlib.util
    from pathlib import Path

    path = next(Path("alembic/versions").glob("f3c9a1d2b7e4_*.py"))
    spec = importlib.util.spec_from_file_location("rescale_links", path)
    assert spec is not None
    assert spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    streams = tmp_path / "hls"
    rung = streams / "ds" / "720p"
    rung.mkdir(parents=True)
    monkeypatch.setattr(mod.settings, "hls_dir", str(streams))
    (rung / "a.ts").write_bytes(b"x")
    elsewhere = tmp_path / "elsewhere.ts"
    elsewhere.write_bytes(b"x")
    (rung / "b.ts").symlink_to(elsewhere)
    assert mod._unlinked(str(rung / "a.ts"))
    assert not mod._unlinked(str(rung / "b.ts"))
    # With only the link left, nothing is probed.
    (rung / "a.ts").unlink()
    assert mod._sar_720(str(streams / "ds")) is None


async def test_the_rescale_migration_reads_playlists_of_every_age(tmp_path):
    """Older playlists say "RESOLUTION=auto x 720", or give no size at all.
    Reading only "<w>x<h>" would skip every such dataset as unreadable, and one
    with narrow pixels among them would keep the old width."""
    import importlib.util
    from pathlib import Path

    path = next(Path("alembic/versions").glob("f3c9a1d2b7e4_*.py"))
    spec = importlib.util.spec_from_file_location("rescale_heights", path)
    assert spec is not None
    assert spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    def top(master: str) -> int | None:
        base = tmp_path / str(uuid.uuid4())
        base.mkdir()
        (base / "master.m3u8").write_bytes(master.encode())
        return mod._top_height(str(base))

    head = "#EXTM3U\n#EXT-X-VERSION:3\n"
    assert (
        top(
            head + "#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\n360p/playlist.m3u8\n"
            "#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\n1080p/playlist.m3u8\n"
        )
        == 1080
    )
    assert (
        top(
            head + "#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=auto x 360\n360p/playlist.m3u8\n"
            "#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=auto x 720\n720p/playlist.m3u8\n"
        )
        == 720
    )
    assert (
        top(
            head + "#EXT-X-STREAM-INF:BANDWIDTH=800000\n360p/playlist.m3u8\n"
            "#EXT-X-STREAM-INF:BANDWIDTH=2800000\n720p/playlist.m3u8\n"
        )
        == 720
    )
    assert mod._top_height(str(tmp_path / "missing")) is None
