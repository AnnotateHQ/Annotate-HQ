"""Security events: one log line each, on the ``annotatehq.audit`` logger.

Who did what, from which address: sign-ins (and failed ones), sign-outs, a
refresh token presented a second time, password and email changes, wrong
re-entered passwords, every change of who may do what (accounts, members,
roles) and every deletion of an organization, workspace or dataset. The lines
go where the rest of the log goes (in production, JSON on standard error;
see ``configure_logging`` in logging_config.py), each with the request's id.

The access log alone shows which requests came in and how they ended, but
not from where or by whom. These lines make it possible, after an incident,
to tell which account deleted a dataset, or from which address someone was
guessing passwords.
"""

import hashlib
import hmac
import logging
import re
from contextvars import ContextVar

from src.config import settings

_log = logging.getLogger("annotatehq.audit")

#: The client's address and, once known, the signed-in account, for the log
#: lines of one request. Set by RequestIdMiddleware (the address) and
#: get_current_user (the account). A dict, so what the route adds is seen by
#: the access log line written after it.
request_context: ContextVar[dict[str, str] | None] = ContextVar("request_context", default=None)


def set_request_user(user_id: object) -> None:
    ctx = request_context.get()
    if ctx is not None:
        ctx["user"] = str(user_id)


def email_tag(email: str) -> str:
    """A short fingerprint of an email address, to tell repeated attempts on
    one account apart without writing the address itself into the log.

    Keyed with the server's signing secret: a plain hash could be reversed by
    anyone with a list of addresses (hash each, compare). To check a
    suspected address, an operator runs ``python -m src.cli email-tag <address>``
    on the server, which has the key. Changing the secret changes every tag.
    """
    # A key of its own, derived from the secret, rather than the secret itself.
    key = hmac.new(settings.jwt_secret_key.encode(), b"annotatehq audit email tag", hashlib.sha256)
    return hmac.new(key.digest(), email.strip().lower().encode(), hashlib.sha256).hexdigest()[:16]


# Ids, roles, addresses, fingerprints and lists of them: written as they are.
_PLAIN = re.compile(r"[\w.,:@/+-]+")


def _shown(value: object) -> str:
    """Return a field's value as one token of the line: anything with spaces, quotes,
    "=" or control characters is quoted (repr), so a value cannot pass for
    another field or start a line of its own."""
    text = str(value)
    return text if _PLAIN.fullmatch(text) else repr(text)


def audit(event: str, **fields: object) -> None:
    """Log one security event. ``fields`` describe what it was done to."""
    ctx = request_context.get() or {}
    parts = [
        f"audit={event}",
        f"ip={_shown(ctx.get('ip', '-'))}",
        f"actor={_shown(fields.pop('actor', None) or ctx.get('user', '-'))}",
    ]
    parts += [f"{key}={_shown(value)}" for key, value in fields.items()]
    _log.info(" ".join(parts))
