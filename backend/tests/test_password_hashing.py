"""Password hashes: bcrypt, called directly (services/auth_service.py)."""

from src.services.auth_service import hash_password, verify_password

# Made by passlib's bcrypt: the form every stored hash has.
_PASSLIB_HASH = "$2b$12$xD8j2v7Q/t26H7eL6hK53OyL/Yb0htWn4k2Wc3t438H7UAGO8qxF6"
_PASSLIB_HASH_OF_80_AS = "$2b$12$o2Zbh.cS7D49yWLyFNVKW.aIrdbf.Zvln.P9JGb9SH8aFrwmxuVeS"


def test_a_stored_hash_still_verifies():
    assert verify_password("Existing!passw0rd1", _PASSLIB_HASH)
    assert not verify_password("Existing!passw0rd2", _PASSLIB_HASH)


def test_a_password_longer_than_bcrypt_reads_is_checked_on_its_first_72_bytes():
    assert verify_password("A" * 80, _PASSLIB_HASH_OF_80_AS)
    assert verify_password("A" * 72 + "anything", _PASSLIB_HASH_OF_80_AS)
    assert not verify_password("A" * 71, _PASSLIB_HASH_OF_80_AS)


def test_new_hashes_have_the_same_form():
    hashed = hash_password("New!passw0rd123")
    assert hashed.startswith("$2b$12$")
    assert len(hashed) == 60
    assert verify_password("New!passw0rd123", hashed)


def test_something_that_is_not_a_hash_matches_nothing():
    assert not verify_password("anything", "not a bcrypt hash")


# ── bcrypt's 72-byte limit ──


async def test_a_new_password_past_bcrypts_72_bytes_is_refused(client):
    """bcrypt ignores everything after byte 72, so such a password would
    accept any ending."""
    long_pw = "Aa1" + "x" * 70  # 73 bytes
    r = await client.post(
        "/api/auth/register",
        json={"email": "long@example.com", "password": long_pw, "full_name": "Long"},
    )
    assert r.status_code == 400, r.text
    assert "72 bytes" in r.text
    ok = await client.post(
        "/api/auth/register",
        json={"email": "long@example.com", "password": long_pw[:72], "full_name": "Long"},
    )
    assert ok.status_code == 201, ok.text
