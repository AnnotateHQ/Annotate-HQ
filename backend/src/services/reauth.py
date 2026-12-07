"""Asking for the password again, with a cap on wrong guesses.

Deleting an organization, a workspace or a dataset, changing your email or
password, and the administrators' account changes all ask for the caller's own
password, so that a borrowed session (an unlocked browser, a stolen
fifteen-minute token) is not enough. This only works if the password cannot
simply be guessed through the same session: at the general rate limit, a
token's fifteen minutes would allow about 1,800 tries.

The count is kept per sign-in session, not per account. Per account, someone
with a stolen session could deliberately use up the five tries again and
again, and lock the real owner out of the one self-service way to end that
session: changing the password. Per session, a session can only lock itself.
A session id (the ``sid`` claim) is created at sign-in and kept through every
refresh, so rotating the refresh cookie does not reset the count.
"""

import logging
from contextvars import ContextVar

import redis.asyncio as aioredis
from fastapi import HTTPException

from src.audit import audit
from src.config import settings
from src.models.user import User
from src.redis_client import REDIS_ERRORS, get_redis
from src.services.auth_service import verify_password_async

logger = logging.getLogger(__name__)

_KEY_PREFIX = "annotatehq:reauth_attempts:"
_MAX_FAILURES = 5
_WINDOW_SECONDS = 15 * 60

#: The sign-in session of the request being served, set by get_current_user
#: from the access token. FastAPI runs a route's dependencies and the route in
#: one task, so the value set there is the one seen here.
current_session_id: ContextVar[str | None] = ContextVar("current_session_id", default=None)


def _redis() -> aioredis.Redis:
    # A stalled Redis fails fast (redis_client.get_redis), into the refusal below.
    return get_redis()


def _too_many() -> HTTPException:
    return HTTPException(
        status_code=429,
        detail="Too many wrong passwords. Try again in 15 minutes.",
        headers={"Retry-After": str(_WINDOW_SECONDS)},
    )


async def confirm_password(user: User, password: str | None) -> bool:
    """Return whether ``password`` is the user's own. Raises 429 once this
    session has given too many wrong answers within the window.

    Each attempt is counted BEFORE the password is checked, and refused when
    it is over the cap. Counting after the check would let a burst of
    requests all pass the "under the cap" test before the first of them was
    recorded. A right answer clears the count.

    With Redis unreachable: in development the password is still checked and
    only the cap is lost; in production the check is refused (503), as the
    sign-in refresh is, rather than run without a cap.
    """
    if not password:
        # A missing password is not counted as a wrong one. A page asks for
        # the password only once the server replies that it is needed (a promotion,
        # or an admin edit made from a list another admin has just changed),
        # and that first request must not use up one of the session's tries
        # before the person has typed anything.
        return False
    session = current_session_id.get() or "no-session"
    key = f"{_KEY_PREFIX}{user.id}:{session}"
    try:
        pipe = _redis().pipeline(transaction=True)
        # Start the window with the first attempt; INCR keeps the expiry.
        pipe.set(key, 0, ex=_WINDOW_SECONDS, nx=True)
        pipe.incr(key)
        _, attempts = await pipe.execute()
    except Exception as exc:  # any failure of Redis; a 503 in production, below
        logger.warning("Re-authentication attempt count unavailable (Redis)")
        if not settings.debug:
            raise HTTPException(
                status_code=503,
                detail="Password check briefly unavailable, please retry",
                headers={"Retry-After": "5"},
            ) from exc
        attempts = 0
    if int(attempts) > _MAX_FAILURES:
        audit("reauth_locked", actor=user.id, session=session)
        raise _too_many()
    ok = await verify_password_async(password, user.hashed_password)
    if not ok:
        audit("reauth_failed", actor=user.id, session=session, attempt=attempts)
    if ok:
        try:
            await _redis().delete(key)
        except REDIS_ERRORS:
            logger.warning("Could not clear the re-authentication count (Redis)")
    return ok
