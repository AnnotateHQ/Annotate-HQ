"""The coordinate space an export declares, and the ZIP names it writes.

Annotations are drawn on the 720p HLS rung, not the native video, so every
exported coordinate is in that rung's pixel space. The export says so in its
info block and tells the consumer to multiply by native_width / width. If that
declaration is wrong, nothing errors: masks simply land in the wrong place on
the video, and the person training on them has no way to tell. That makes it
the highest-stakes arithmetic in the export.
"""

import pytest

from src.models.dataset import Dataset
from src.services.annotation_space import ANNOTATION_HEIGHT, coordinate_space
from src.services.export_service import _zip_entry_name


def _ds(width: int | None, height: int | None) -> Dataset:
    """A bare dataset with only the dimensions the calculation reads."""
    return Dataset(name="d", workspace_id=None, width=width, height=height)


# ── The coordinate space ──


@pytest.mark.parametrize(
    ("native", "expected"),
    [
        ((3840, 2160), (1280, 720)),  # 4K, 16:9
        ((1920, 1080), (1280, 720)),  # 1080p, same aspect so same space
        ((1280, 720), (1280, 720)),  # already the annotation rung
        ((640, 480), (960, 720)),  # 4:3 is scaled up to the 720 rung, not left alone
    ],
)
def test_coordinate_space_is_the_720_rung(native, expected):
    assert coordinate_space(_ds(*native)) == expected


def test_height_is_always_the_annotation_rung():
    """Whatever the source, coordinates are in a 720-tall space."""
    for native in ((3840, 2160), (1920, 1080), (720, 1280), (1000, 3000)):
        assert coordinate_space(_ds(*native))[1] == ANNOTATION_HEIGHT


def test_width_stays_even():
    """ffmpeg's scale=-2 rounds width to an even number; the declared space must
    match what was actually produced, or every coordinate is off by a fraction."""
    # ffmpeg rounds half the width to the nearest integer and doubles it, so an
    # odd width can go up: 1001x720 becomes 1002, and 1080x1920 portrait
    # becomes 406, as test_media_ladder expects of the transcoder.
    assert coordinate_space(_ds(1001, 720)) == (1002, 720)
    assert coordinate_space(_ds(1080, 1920)) == (406, 720)


def test_aspect_ratio_is_preserved_within_a_pixel():
    """The whole mapping rests on the aspect ratio surviving the scale."""
    for nw, nh in ((3840, 2160), (1920, 1080), (1440, 1080), (1080, 1920)):
        cw, ch = coordinate_space(_ds(nw, nh))
        assert abs((cw / ch) - (nw / nh)) < 0.01, f"{nw}x{nh} -> {cw}x{ch}"


def test_the_documented_scale_factor_round_trips():
    """The note in the export says: multiply by native_width / width.

    Walk a coordinate out to native pixels the way a consumer would and check it
    lands where it started.
    """
    native_w, native_h = 3840, 2160
    cw, ch = coordinate_space(_ds(native_w, native_h))
    # A point on the annotation rung, at three quarters across and half down.
    x, y = cw * 0.75, ch * 0.5
    assert abs(x * (native_w / cw) - native_w * 0.75) < 1.0
    assert abs(y * (native_h / ch) - native_h * 0.5) < 1.0


def test_unknown_dimensions_are_passed_through_not_invented():
    """Before processing there is nothing to declare, and guessing would be worse."""
    assert coordinate_space(_ds(None, None)) == (0, 0)
    assert coordinate_space(_ds(0, 0)) == (0, 0)
    assert coordinate_space(_ds(1920, 0)) == (1920, 0)


# ── ZIP entry names ──


def test_zip_names_are_filename_safe():
    """Sample names are free text and go straight into a ZIP entry name."""
    used: set[str] = set()
    assert (
        _zip_entry_name("Case 12 / left-side: pass #2", used) == "Case 12 _ left-side_ pass _2.json"
    )


def test_zip_names_never_collide():
    """Two samples may legitimately share a name; the entries may not."""
    used: set[str] = set()
    assert _zip_entry_name("Pass", used) == "Pass.json"
    assert _zip_entry_name("Pass", used) == "Pass_2.json"
    assert _zip_entry_name("Pass", used) == "Pass_3.json"


def test_a_nameless_sample_still_gets_an_entry():
    """A name that survives sanitising as nothing must not produce a nameless file.

    A name with no letter or digit left (punctuation, emoji) falls back to the
    name the caller gives (the dataset export passes the sample's id), instead
    of becoming "_____.json" for every such name, told apart only by a suffix.
    """
    used: set[str] = set()
    assert _zip_entry_name("", used) == "sample.json"
    assert _zip_entry_name("   ", used) == "sample_2.json"
    assert _zip_entry_name("///", used, "sample_abc") == "sample_abc.json"


def test_unicode_names_do_not_vanish_entirely():
    """Non-ASCII should degrade to something openable, not to nothing."""
    used: set[str] = set()
    name = _zip_entry_name("Résection hépatique", used)
    assert name.endswith(".json")
    assert name != ".json"


# ── ZIP entry names that differ only in case ──


def test_zip_entry_names_differ_whatever_their_case():
    """'Case Test.json' and 'case test.json' are one file once extracted on
    Windows or a Mac: the second would overwrite the first."""
    from src.services.export_service import _zip_entry_name

    used: set[str] = set()
    names = [_zip_entry_name(n, used) for n in ("Case Test", "case test", "CASE TEST")]
    assert names == ["Case Test.json", "case test_2.json", "CASE TEST_3.json"]
    assert len({n.lower() for n in names}) == 3
