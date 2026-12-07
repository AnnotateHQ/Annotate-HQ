"""Pure-logic tests for upload validation (no database).

Security-relevant: magic-byte sniffing keeps non-video uploads out, and filename
sanitization defends against path traversal and odd charsets.
"""

from src.services.media_validation import sanitize_filename, validate_video_magic

# ── validate_video_magic ──


def test_accepts_mp4_ftyp():
    assert validate_video_magic(b"\x00\x00\x00\x18ftypmp42") is True


def test_accepts_avi_riff():
    assert validate_video_magic(b"RIFF\x00\x00\x00\x00AVI ") is True


def test_accepts_mkv_webm():
    assert validate_video_magic(b"\x1a\x45\xdf\xa3rest") is True


def test_rejects_plain_text():
    assert validate_video_magic(b"not a video at all") is False


def test_rejects_too_short_header():
    assert validate_video_magic(b"ft") is False


# ── sanitize_filename ──


def test_strips_path_components():
    assert "/" not in sanitize_filename("../../etc/passwd")
    assert "\\" not in sanitize_filename("..\\..\\windows\\system32")
    assert sanitize_filename("/var/tmp/clip.mp4") == "clip.mp4"


def test_replaces_unsafe_chars_keeps_safe_ones():
    assert sanitize_filename("my video (1).mp4") == "my video _1_.mp4"
    assert sanitize_filename("a-b_c.d.MP4") == "a-b_c.d.MP4"


def test_empty_becomes_placeholder():
    assert sanitize_filename("") == "upload"
    # all components stripped also yields the placeholder
    assert sanitize_filename("/") == "upload"


def test_a_long_name_is_cut_to_150_bytes_keeping_its_extension():
    long = "x" * 400 + ".mp4"
    out = sanitize_filename(long)
    assert len(out.encode("utf-8")) == 150
    assert out.endswith(".mp4")


def test_a_long_file_name_is_capped_in_bytes():
    from src.services.media_validation import sanitize_filename

    name = sanitize_filename("\u89c6" * 200 + ".mp4")
    assert 0 < len(name.encode("utf-8")) <= 150
    assert "\ufffd" not in name
