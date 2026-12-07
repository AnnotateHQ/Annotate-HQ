"""Password hashing, and creation and verification of JWT access and refresh tokens."""

import asyncio
import logging
import re
import uuid
from datetime import UTC, datetime, timedelta

import bcrypt
import jwt
from jwt import InvalidTokenError
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from src.config import settings
from src.models.user import User

logger = logging.getLogger(__name__)

_PASSWORD_RE = re.compile(r"^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).{12,}$")


# bcrypt reads the first 72 bytes of a password and ignores the rest, so a
# longer one is not the password it looks like: everything after byte 72 can
# be anything. A new password is refused past that rather than silently
# truncated. (72 bytes is 72 plain letters, fewer with accents or emoji.)
_BCRYPT_MAX_BYTES = 72


class WeakPassword(ValueError):
    """A new password the rules refuse (validate_password_strength)."""


class EmailTaken(ValueError):
    """Another account already uses this email."""


def validate_password_strength(password: str) -> None:
    """Raise WeakPassword if a new password does not meet the rules."""
    if not _PASSWORD_RE.match(password):
        raise WeakPassword(
            "Password must be at least 12 characters and include an uppercase letter, "
            "a lowercase letter, and a digit."
        )
    if len(password.encode("utf-8")) > _BCRYPT_MAX_BYTES:
        raise WeakPassword(
            "Password is too long: at most 72 bytes (72 plain letters; accented "
            "letters and emoji count for more)."
        )


def _secret(plain: str) -> bytes:
    # The bytes bcrypt reads. Cut at 72 here, as bcrypt itself does, so a
    # longer password typed at sign-in is checked rather than refused by the
    # library (the length rule applies when a password is set, not when it is
    # typed to sign in).
    return plain.encode("utf-8")[:_BCRYPT_MAX_BYTES]


def hash_password(plain: str) -> str:
    """Return a bcrypt hash ($2b$, cost 12) of the password."""
    return bcrypt.hashpw(_secret(plain), bcrypt.gensalt(rounds=12)).decode("ascii")


def verify_password(plain: str, hashed: str) -> bool:
    try:
        return bcrypt.checkpw(_secret(plain), hashed.encode("ascii"))
    except ValueError:
        # Not a bcrypt hash: no password matches it.
        return False


# A real bcrypt hash verified against when no user matches, so authentication of a
# non-existent email costs the same as a wrong password. Without it, the missing
# branch skips bcrypt and returns measurably faster, letting an attacker enumerate
# registered emails via response timing.
_DUMMY_PASSWORD_HASH = hash_password("timing-equalization-placeholder")

# bcrypt at cost 12 takes about a quarter of a second of CPU per call, by
# design, so async callers use the wrappers below: inline, it would stall
# every request on the event loop. At most this many run at once in each
# process, in the thread pool the rest of the server shares (file I/O,
# agreement): a burst of sign-ins, which anyone can send, would otherwise
# take every thread. Others wait their turn.
_bcrypt_slots = asyncio.Semaphore(4)


async def hash_password_async(plain: str) -> str:
    async with _bcrypt_slots:
        return await asyncio.to_thread(hash_password, plain)


async def verify_password_async(plain: str, hashed: str) -> bool:
    async with _bcrypt_slots:
        return await asyncio.to_thread(verify_password, plain, hashed)


def new_session_id() -> str:
    """Return a new id for one sign-in session.

    It is created at sign-in and included in every token of that session
    (the ``sid`` claim) through each refresh. What is counted per session,
    such as wrong re-entered passwords, is keyed on it."""
    return uuid.uuid4().hex


#: Every token names the platform that issued it (the ``iss`` claim), and one
#: that does not is refused (decode_token), whatever else it contains.
TOKEN_ISSUER = "annotatehq"


def create_access_token(
    user_id: str, password_changed_at: datetime | None = None, session_id: str | None = None
) -> str:
    now = datetime.now(UTC)
    expire = now + timedelta(minutes=settings.access_token_expire_minutes)
    payload = {
        "sub": user_id,
        "exp": expire,
        "iat": now,
        "type": "access",
        "iss": TOKEN_ISSUER,
        "jti": uuid.uuid4().hex,
        "pwc": password_stamp(password_changed_at),
        "sid": session_id or new_session_id(),
    }
    return jwt.encode(payload, settings.jwt_secret_key, algorithm=settings.jwt_algorithm)


def create_refresh_token(
    user_id: str, password_changed_at: datetime | None = None, session_id: str | None = None
) -> str:
    now = datetime.now(UTC)
    expire = now + timedelta(days=settings.refresh_token_expire_days)
    payload = {
        "sub": user_id,
        "exp": expire,
        "iat": now,
        "type": "refresh",
        "iss": TOKEN_ISSUER,
        "jti": uuid.uuid4().hex,
        "pwc": password_stamp(password_changed_at),
        "sid": session_id or new_session_id(),
    }
    return jwt.encode(payload, settings.jwt_secret_key, algorithm=settings.jwt_algorithm)


def decode_token(token: str, *, expected_type: str | None = None) -> dict | None:
    """Decode a JWT and optionally assert its ``type`` claim.

    Pass ``expected_type="access"`` or ``"refresh"`` to reject tokens of the
    wrong kind (defends against confused-deputy where a refresh token is
    presented as an access token or vice-versa).
    """
    try:
        payload = jwt.decode(
            token,
            settings.jwt_secret_key,
            algorithms=[settings.jwt_algorithm],
            issuer=TOKEN_ISSUER,
            options={"require": ["exp", "iat", "sub", "jti", "iss", "type"]},
        )
    except (InvalidTokenError, RecursionError):
        # RecursionError: a token whose header or payload is JSON nested
        # thousands deep. Some PyJWT releases let it escape their own error
        # hierarchy, so it is caught here: a token that cannot be parsed is
        # simply not a token.
        return None
    if expected_type is not None and payload.get("type") != expected_type:
        return None
    return payload


_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)


def password_stamp(changed_at: datetime | None) -> int:
    """An account's last password change as whole microseconds (0: never).

    Every token contains the stamp it was created under, as the ``pwc`` claim.
    Integer arithmetic, not a float timestamp, so the value read back from the
    database always matches the one written into the token exactly.
    """
    if changed_at is None:
        return 0
    if changed_at.tzinfo is None:
        changed_at = changed_at.replace(tzinfo=UTC)
    return (changed_at - _EPOCH) // timedelta(microseconds=1)


def issued_before_password_change(payload: dict, user: User) -> bool:
    """True when a token predates the user's last password change.

    One rule for both kinds of token: ``get_current_user`` applies it to access
    tokens and the refresh route to refresh tokens.

    A token is valid only under the stamp it was created with (``pwc``).
    Comparing issue times instead would have to be done in whole seconds,
    because that is all a JWT's ``iat`` has, so a token created earlier in
    the same second as a reset would survive it. With refresh-token rotation,
    that token could then be exchanged for a new one, created after the reset
    and so accepted from then on, which would keep a stolen session for good.
    An exact stamp has no such window, and it also refuses a token created by
    a refresh that read the account just before the change was saved.

    A token without the claim is compared by its issue time instead.
    """
    if "pwc" in payload:
        return payload["pwc"] != password_stamp(user.password_changed_at)
    if user.password_changed_at is None or "iat" not in payload:
        return False
    issued_at = datetime.fromtimestamp(payload["iat"], tz=UTC)
    return issued_at < user.password_changed_at.replace(microsecond=0)


async def register_user(
    db: AsyncSession, email: str, password: str, full_name: str, *, is_superuser: bool = False
) -> User:
    """Create an account (flushed, not committed). Raises WeakPassword or
    EmailTaken."""
    email = email.strip().lower()
    validate_password_strength(password)
    # Hashed before the first query: bcrypt takes a quarter of a second, and
    # a transaction open across it would keep a pooled connection that long.
    hashed = await hash_password_async(password)
    existing = await db.execute(select(User).where(User.email == email))
    if existing.scalar_one_or_none() is not None:
        raise EmailTaken("A user with this email already exists")

    user = User(
        email=email,
        hashed_password=hashed,
        full_name=full_name,
        is_superuser=is_superuser,
    )
    try:
        # A savepoint: two sign-ups with one email at once can both pass the
        # check above, and then only the second insert is rolled back.
        async with db.begin_nested():
            db.add(user)
            await db.flush()
    except IntegrityError as exc:
        raise EmailTaken("A user with this email already exists") from exc
    return user


async def authenticate_user(db: AsyncSession, email: str, password: str) -> User | None:
    email = email.strip().lower()
    result = await db.execute(select(User).where(User.email == email))
    user = result.scalar_one_or_none()
    # End the read before bcrypt runs: an open transaction keeps its pooled
    # connection, and sign-in is open to anyone, so a burst of logins would
    # otherwise keep pool connections busy for a quarter of a second each.
    await db.commit()
    if user is None:
        # Verify against a dummy hash so a missing account takes the same time as
        # a wrong password, which closes the email-enumeration timing side channel.
        await verify_password_async(password, _DUMMY_PASSWORD_HASH)
        # The failed sign-in itself is in the audit log (routes/auth.py); the
        # reason is only for debugging.
        logger.debug("Login rejected: no account for the supplied email")
        return None
    if not await verify_password_async(password, user.hashed_password):
        logger.debug("Login rejected: wrong password for an existing account")
        return None
    # Checked after the password, so a deactivated account costs the same
    # bcrypt verify as any other and gets the same 401. Without this check,
    # login would confirm a deactivated account's password and give out a
    # refresh cookie that would start working again on reactivation.
    if not user.is_active:
        logger.debug("Login rejected: account is deactivated")
        return None
    return user


async def get_user_by_id(db: AsyncSession, user_id: str) -> User | None:
    try:
        uid = uuid.UUID(user_id) if isinstance(user_id, str) else user_id
    except ValueError:
        return None
    result = await db.execute(select(User).where(User.id == uid))
    return result.scalar_one_or_none()


def is_new_email(user: User, email: str) -> bool:
    """Return whether ``email`` differs from the account's own, compared in the form
    it is stored in (trimmed, lower case): the same address in other capitals
    is no change."""
    return email.strip().lower() != user.email


async def change_email(db: AsyncSession, user: User, email: str) -> None:
    """Give the account a new email (flushed, not committed), and end its
    sessions as a password change does. Raises EmailTaken."""
    new_email = email.strip().lower()
    taken = (await db.execute(select(User.id).where(User.email == new_email))).first()
    if taken:
        raise EmailTaken("Email already in use")
    user.email = new_email
    user.password_changed_at = datetime.now(UTC)
    try:
        # A savepoint: two changes to one address at once can both pass the
        # check above, and then only the second update is rolled back.
        async with db.begin_nested():
            await db.flush()
    except IntegrityError as exc:
        raise EmailTaken("Email already in use") from exc


async def change_password(user: User, new_password: str) -> None:
    """Set a new password and end the account's other sessions (each token
    has the password stamp). Raises WeakPassword. Not committed."""
    validate_password_strength(new_password)
    user.hashed_password = await hash_password_async(new_password)
    user.password_changed_at = datetime.now(UTC)
