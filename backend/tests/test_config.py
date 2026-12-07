"""Settings resolution rules that guard production deployments.

No DB, no app: instantiates Settings directly with the env cleared, so these
pin the secure-by-default behavior regardless of the developer's local .env.
"""

import pytest
from pydantic import ValidationError

from src.config import Settings

REGISTRATION_ENV = "ANNOTATEHQ_ALLOW_REGISTRATION"


@pytest.fixture(autouse=True)
def _clear_registration_env(monkeypatch):
    monkeypatch.delenv(REGISTRATION_ENV, raising=False)


def test_registration_open_by_default_in_dev():
    s = Settings(_env_file=None, debug=True)
    assert s.allow_registration is True


def test_registration_closed_by_default_in_production():
    s = Settings(_env_file=None, debug=False)
    assert s.allow_registration is False


def test_registration_explicit_true_wins_in_production(monkeypatch):
    monkeypatch.setenv(REGISTRATION_ENV, "true")
    s = Settings(_env_file=None, debug=False)
    assert s.allow_registration is True


def test_registration_explicit_false_wins_in_dev(monkeypatch):
    monkeypatch.setenv(REGISTRATION_ENV, "false")
    s = Settings(_env_file=None, debug=True)
    assert s.allow_registration is False


def test_registration_empty_env_means_unset(monkeypatch):
    # docker-compose forwards "" when the variable is absent from the .env.
    monkeypatch.setenv(REGISTRATION_ENV, "")
    s = Settings(_env_file=None, debug=False)
    assert s.allow_registration is False


def test_upload_and_transcode_defaults_match_the_documented_ones():
    s = Settings(_env_file=None, debug=True)
    assert s.max_upload_gb == 20
    assert s.transcode_timeout_seconds == 3600


def test_upload_limit_must_be_a_sane_whole_number(monkeypatch):
    """nginx is handed this value as `client_max_body_size <n>G`, so a zero or
    negative one would generate a config that refuses every upload."""
    for bad in ("0", "-5"):
        monkeypatch.setenv("ANNOTATEHQ_MAX_UPLOAD_GB", bad)
        with pytest.raises(ValidationError):
            Settings(_env_file=None, debug=True)
    monkeypatch.setenv("ANNOTATEHQ_MAX_UPLOAD_GB", "50")
    assert Settings(_env_file=None, debug=True).max_upload_gb == 50


def test_the_signing_algorithm_must_be_one_that_uses_the_secret():
    assert Settings(_env_file=None, debug=True, jwt_algorithm="HS512").jwt_algorithm == "HS512"
    with pytest.raises(ValidationError):
        Settings(_env_file=None, debug=True, jwt_algorithm="none")
    with pytest.raises(ValidationError):
        Settings(_env_file=None, debug=True, jwt_algorithm="RS256")


def test_the_least_tracking_chunk_cannot_exceed_the_largest():
    s = Settings(_env_file=None, debug=True, tracking_chunk_frames=32, tracking_min_chunk_frames=32)
    assert s.tracking_min_chunk_frames == 32
    with pytest.raises(ValidationError, match="TRACKING_MIN_CHUNK_FRAMES"):
        Settings(_env_file=None, debug=True, tracking_chunk_frames=20, tracking_min_chunk_frames=64)


def test_the_limits_on_comparing_shapes_are_far_above_real_data():
    s = Settings(_env_file=None, debug=True)
    assert s.agreement_work_limit == 10**15
    assert s.final_set_work_limit == 10**15
    assert s.shape_pairs_limit == 10**12
    assert s.training_combine_seconds == 540
    assert s.training_final_check_seconds == 300
    assert s.insights_combine_seconds == 540


def test_the_final_set_check_must_end_before_the_combining():
    s = Settings(
        _env_file=None, debug=True, training_combine_seconds=90, training_final_check_seconds=30
    )
    assert s.training_final_check_seconds == 30
    with pytest.raises(ValidationError):
        Settings(_env_file=None, debug=True, training_final_check_seconds=540)
