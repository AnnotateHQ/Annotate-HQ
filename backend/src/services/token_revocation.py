"""Refresh-token revocation list backed by Redis.

Stores the ``jti`` claim of revoked refresh tokens with a TTL equal to the
token's remaining lifetime. Used for ``/auth/logout`` and to defend against
refresh-token replay after a rotation.

Fail-open in debug, fail-closed in production: if Redis is unreachable in
production nothing is accepted on trust. That is reported as its own error,
not as "revoked": a refusal caused by an outage must not look like a refusal
of the token, or every browser would sign its user out over a Redis restart.
"""

from __future__ import annotations

import logging
from datetime import UTC, datetime

import redis.asyncio as aioredis

from src.config import settings
from src.redis_client import get_redis

logger = logging.getLogger(__name__)

_KEY_PREFIX = "annotatehq:revoked_jti:"
# A whole session (the ``sid`` that every token of one sign-in contains),
# whatever rotation its refresh token is at.
_SESSION_PREFIX = "annotatehq:revoked_sid:"

# A rotated refresh token presented again while the token that replaced it
# has never been used means the browser that rotated it never received the
# reply. A reload, a second F5, or a tab closed or laptop put to sleep while
# the page renewed its session can abandon the request after the server has
# done it, so the browser still has the old cookie. Treating that as theft
# would end the whole session and lose unsaved editor work. Instead, the
# successor is kept for as long as the old token would have lived, and sent
# again (the lost reply, not a new token, so the session never forks) for as
# long as nobody has used it. A short grace period (identity providers
# usually allow 10 to 60 seconds) is not enough: it would still sign out
# everyone whose next renewal comes later, after a closed tab or a laptop
# that slept. A copy presented once the successor has been used is still a
# replay and ends the session.
#
# A token sent again this way is marked, and is never itself sent again in
# its turn: a reply is lost once, not at every renewal. Without the mark, two
# people sharing one copied cookie and renewing in turn (each presenting the
# token the other has just replaced) would get the next successor every time,
# both would keep renewing, and the copy would never be caught. With it, the
# second round ends the session. The cost is that a person whose two renewals
# in a row both lose their reply has to sign in again.
_SUCCESSOR_PREFIX = "annotatehq:rotated_to:"
_HANDED_BACK_PREFIX = "annotatehq:handed_back:"


class RevocationStoreUnavailable(RuntimeError):
    """The revocation list cannot be read or written right now (production)."""


def _get_redis() -> aioredis.Redis | None:
    """Return the shared client, or None when it cannot be made (a malformed URL)."""
    try:
        return get_redis()
    except ValueError as exc:
        logger.warning("Failed to init Redis for token revocation: %s", exc)
        return None


def _ttl_from_payload(payload: dict) -> int:
    exp = payload.get("exp")
    if exp is None:
        return 60 * 60 * 24 * 30  # 30d safety net
    remaining = int(exp - datetime.now(UTC).timestamp())
    return max(remaining, 1)


async def revoke_jti(payload: dict) -> bool:
    """Mark a token's ``jti`` as revoked until its natural ``exp``.

    Returns True when THIS call revoked it, False when it was revoked already.
    The write is a single atomic "set if absent", so of two requests presenting
    the same refresh token at the same instant exactly one gets True. The
    refresh route rotates only for that one: a check followed by a separate
    write would let both through, and one stolen cookie would become two live
    sessions.

    A payload with no ``jti`` has nothing to revoke and returns False. With the
    store unavailable this raises in production and, in debug mode, returns
    True so a developer without Redis can still work.
    """
    jti = payload.get("jti")
    if not jti:
        return False
    r = _get_redis()
    if r is None:
        if not settings.debug:
            raise RevocationStoreUnavailable("Token revocation store unavailable")
        return True
    try:
        newly = await r.set(f"{_KEY_PREFIX}{jti}", "1", ex=_ttl_from_payload(payload), nx=True)
        return bool(newly)
    except Exception as exc:  # any failure of Redis; refused in production, below
        if not settings.debug:
            raise RevocationStoreUnavailable("Token revocation store unavailable") from exc
        logger.warning("Failed to write revocation entry for jti=%s: %s", jti, exc)
        return True


async def revoke_session(payload: dict) -> None:
    """End the token's whole session: every refresh token of it, at whatever
    rotation, is refused from now on (is_revoked).

    Used for a sign-out, and for a rotated token presented again: that is a
    copy, and whoever has the newer token may be the one who copied it, so the
    chain ends for both. Revoking only the presented token would let a thief
    who refreshed first keep rotating for good, even after the person signs
    out.

    The entry is kept as long as a refresh token lives. A payload with no
    ``sid`` has no session to end. With the store unavailable, this behaves as
    revoke_jti does."""
    sid = payload.get("sid")
    if not sid:
        return
    r = _get_redis()
    if r is None:
        if not settings.debug:
            raise RevocationStoreUnavailable("Token revocation store unavailable")
        return
    try:
        await r.set(
            f"{_SESSION_PREFIX}{sid}", "1", ex=settings.refresh_token_expire_days * 24 * 60 * 60
        )
    except Exception as exc:  # any failure of Redis; refused in production, below
        if not settings.debug:
            raise RevocationStoreUnavailable("Token revocation store unavailable") from exc
        logger.warning("Failed to write revocation entry for sid=%s: %s", sid, exc)


def _text(value: str | bytes | None) -> str | None:
    """Return a stored value as text (the client decodes, but its type hints allow bytes)."""
    return value.decode() if isinstance(value, bytes) else value


async def rotate(payload: dict, successor: str) -> str | None:
    """Record ``successor`` as the token that replaces this one, and revoke
    this one.

    Returns None when this call made the rotation; otherwise the token that
    another request recorded first (two tabs renewing at the same instant),
    for the caller to return instead, so one token never becomes two
    sessions. Setting the successor only if none is set yet is the atomic
    step: of several requests presenting the same token at once, only one
    rotates. Raises RevocationStoreUnavailable in production when the store
    fails; in debug mode without a store, every call rotates."""
    jti = payload.get("jti")
    r = _get_redis()
    if r is None or not jti:
        if not settings.debug:
            raise RevocationStoreUnavailable("Token revocation store unavailable")
        return None
    try:
        key = f"{_SUCCESSOR_PREFIX}{jti}"
        if await r.set(key, successor, ex=_ttl_from_payload(payload), nx=True):
            await r.set(f"{_KEY_PREFIX}{jti}", "1", ex=_ttl_from_payload(payload))
            return None
        return _text(await r.get(key))
    except Exception as exc:  # any failure of Redis; refused in production, below
        if not settings.debug:
            raise RevocationStoreUnavailable("Token revocation store unavailable") from exc
        logger.warning("Failed to record the rotation of jti=%s: %s", jti, exc)
        return None


async def unused_successor(payload: dict, successor_jti_of) -> str | None:
    """Return the token that replaced this one, which a browser whose reply
    was lost should have received.

    It is returned only if it is still unused, the session has not been
    revoked, and this token was not itself sent again after a lost reply
    (_HANDED_BACK_PREFIX). ``successor_jti_of`` reads a token's jti. Returns
    None whenever this cannot be determined (no store, an error), and the
    refresh is then refused."""
    jti = payload.get("jti")
    r = _get_redis()
    if not jti or r is None:
        return None
    try:
        successor = _text(await r.get(f"{_SUCCESSOR_PREFIX}{jti}"))
        if not successor:
            return None
        succ_jti = successor_jti_of(successor)
        keys = [f"{_KEY_PREFIX}{succ_jti}", f"{_HANDED_BACK_PREFIX}{jti}"]
        sid = payload.get("sid")
        if sid:
            keys.append(f"{_SESSION_PREFIX}{sid}")
        if not succ_jti or any(v is not None for v in await r.mget(keys)):
            return None
        await r.set(
            f"{_HANDED_BACK_PREFIX}{succ_jti}",
            "1",
            ex=settings.refresh_token_expire_days * 24 * 60 * 60,
        )
        return successor
    except Exception as exc:  # noqa: BLE001 logged; None means the refresh is refused
        logger.warning("Rotation lookup failed for jti=%s: %s", jti, exc)
        return None


async def session_ended(payload: dict) -> bool:
    """Return whether the session of an access token has been ended: signed
    out, or ended because a copied refresh token was found.

    Checked on every request, so the session's access tokens stop working at
    once rather than when they expire (15 minutes). Unlike is_revoked, an
    unreachable store lets the request through even in production: the token
    still expires on its own, and refusing would stop every request whenever
    Redis restarts."""
    sid = payload.get("sid")
    r = _get_redis()
    if not sid or r is None:
        return False
    try:
        return await r.get(f"{_SESSION_PREFIX}{sid}") is not None
    except Exception as exc:  # noqa: BLE001 logged; the token still expires on its own
        logger.warning("Session lookup failed for sid=%s: %s", sid, exc)
        return False


async def is_revoked(payload: dict) -> bool:
    """Return True if the token's ``jti``, or its whole session, is in the
    revocation list.

    A token without a ``jti`` is treated as revoked: every token this service
    creates has one, and a token without one could not be revoked at all.

    With the store unreachable this raises RevocationStoreUnavailable in
    production (the caller refuses, as a temporary failure) and answers
    "not revoked" in debug mode.
    """
    jti = payload.get("jti")
    if not jti:
        return True
    r = _get_redis()
    if r is None:
        if not settings.debug:
            raise RevocationStoreUnavailable("Token revocation store unavailable")
        return False
    keys = [f"{_KEY_PREFIX}{jti}"]
    sid = payload.get("sid")
    if sid:
        keys.append(f"{_SESSION_PREFIX}{sid}")
    try:
        return any(v is not None for v in await r.mget(keys))
    except Exception as exc:  # any failure of Redis; refused in production, below
        logger.warning("Revocation lookup failed for jti=%s: %s", jti, exc)
        if not settings.debug:
            raise RevocationStoreUnavailable("Token revocation store unavailable") from exc
        return False
