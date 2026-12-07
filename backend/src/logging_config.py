"""Logging for every process of the backend: the API and the tracking worker
write the same lines, JSON in production and readable text in debug, each with
the id of the request it belongs to (empty outside a request)."""

import json
import logging
from contextvars import ContextVar

# Set by the API's RequestIdMiddleware for the length of each request.
request_id_ctx: ContextVar[str] = ContextVar("request_id", default="")


class RequestIdFilter(logging.Filter):
    """Inject request_id into log records."""

    def filter(self, record: logging.LogRecord) -> bool:
        record.request_id = request_id_ctx.get("")
        return True


class _JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        return json.dumps(
            {
                "ts": self.formatTime(record, "%Y-%m-%dT%H:%M:%S"),
                "level": record.levelname,
                "logger": record.name,
                "msg": record.getMessage(),
                "request_id": getattr(record, "request_id", ""),
                **({"exc": self.formatException(record.exc_info)} if record.exc_info else {}),
            }
        )


def configure_logging(debug: bool = False, sql_echo: bool = False) -> None:
    """Set up structured logging for the process.

    In production (debug=False), emits newline-delimited JSON to standard
    error (which Docker collects with standard output) so that log aggregators
    (Loki, Datadog, CloudWatch) can parse fields without regex.
    In debug mode, uses a human-readable format instead. ``sql_echo`` writes
    every SQL statement (settings.sql_echo), once, through the same handler.
    """
    handler = logging.StreamHandler()
    if debug:
        fmt = "%(asctime)s %(levelname)-8s [%(request_id)s] %(name)s: %(message)s"
        handler.setFormatter(logging.Formatter(fmt, datefmt="%Y-%m-%d %H:%M:%S"))
    else:
        handler.setFormatter(_JsonFormatter())
    handler.addFilter(RequestIdFilter())

    root = logging.getLogger()
    root.setLevel(logging.DEBUG if debug else logging.INFO)
    root.handlers.clear()
    root.addHandler(handler)

    # Quiet noisy libraries
    logging.getLogger("uvicorn.access").setLevel(logging.WARNING)
    logging.getLogger("sqlalchemy.engine").setLevel(logging.INFO if sql_echo else logging.WARNING)
