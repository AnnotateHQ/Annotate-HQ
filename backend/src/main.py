import asyncio
import logging
import sys
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.exc import TimeoutError as PoolTimeout
from sqlalchemy.orm.exc import StaleDataError

from src import error_codes
from src.config import settings
from src.db.engine import engine
from src.dependencies import get_current_superuser
from src.middleware import (
    AccessLogMiddleware,
    EarlyAuthMiddleware,
    ErrorHandlerMiddleware,
    RateLimitMiddleware,
    RejectNulMiddleware,
    RequestIdMiddleware,
    SecurityHeadersMiddleware,
    configure_logging,
)
from src.models.user import User
from src.redis_client import close_redis, redis_ok
from src.routes.adjudications import router as adjudication_router
from src.routes.admin import router as admin_router
from src.routes.agreement import router as agreement_router
from src.routes.ai import router as ai_router
from src.routes.annotations import router as annotation_router
from src.routes.auth import router as auth_router
from src.routes.config import router as config_router
from src.routes.datasets import router as ds_router
from src.routes.detection import router as detection_router
from src.routes.exports import router as export_router
from src.routes.final_set import router as final_set_router
from src.routes.insights import router as insights_router
from src.routes.internal import router as internal_router
from src.routes.labels import router as label_router
from src.routes.media import router as media_router
from src.routes.organizations import router as org_router
from src.routes.reviews import router as review_router
from src.routes.samples import router as sample_router
from src.routes.scan_measures import router as scan_measure_router
from src.routes.segment import router as segment_router
from src.routes.tracking import router as tracking_router
from src.routes.training_exports import router as training_export_router
from src.routes.workspaces import router as ws_router
from src.services import owed_purges, sam2_gateway
from src.services._locks import missing_reference
from src.services.errors import Refusal, ServiceRefused

_log = logging.getLogger("annotatehq")

configure_logging(debug=settings.debug, sql_echo=settings.sql_echo)

# Work done in threads (building an export, a mask) shares the interpreter
# with the event loop, which by default waits up to 5 ms for its turn at each
# step of a request. While a large sample (100,000 shapes) is exported, a
# cheap request could then take most of a second. A 1 ms switch interval
# costs the threads little.
sys.setswitchinterval(0.001)


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Startup: check database connectivity early so a misconfigured URL fails fast.
    try:
        async with engine.connect() as conn:
            await conn.execute(text("SELECT 1"))
            # A warning, not a refusal: a server whose database was set up
            # by hand may connect as a superuser, and the API still works
            # there; the warning says how to give it its own role.
            if not settings.debug:
                is_superuser = (
                    await conn.execute(
                        text("SELECT rolsuper FROM pg_roles WHERE rolname = current_user")
                    )
                ).scalar()
                if is_superuser:
                    _log.warning(
                        "The API is connected to Postgres as a SUPERUSER. Give it the "
                        "non-superuser role instead: infrastructure/scripts/ensure-app-db-role.sh."
                    )
    except Exception as exc:
        _log.critical("Database connection failed on startup: %s", exc)
        raise
    # Purges of deleted workspaces' models that did not finish are tried again
    # from time to time (services/owed_purges.py).
    retry_purges = asyncio.create_task(owed_purges.retry_loop())
    yield
    retry_purges.cancel()
    # Shutdown: close the connections kept for the life of the process, so none
    # is left open on a graceful stop (SIGTERM in container orchestrators).
    await engine.dispose()
    for close in (close_redis, sam2_gateway.close_http_client):
        try:
            await close()
        except Exception:  # noqa: BLE001 best effort, logged
            # Best-effort on shutdown, but leave a trace for diagnosis.
            _log.debug("Shutdown: %s failed", close.__qualname__, exc_info=True)


app = FastAPI(
    title=settings.app_name,
    version="1.0.0",
    docs_url="/api/docs" if settings.debug else None,
    openapi_url="/api/openapi.json" if settings.debug else None,
    redoc_url=None,
    lifespan=lifespan,
)

# ── Middleware stack ──
# Order matters, and the list below is innermost first: Starlette wraps each addition
# around the ones before it, so the LAST one added is the first to see a
# request. A request passes CORS, SecurityHeaders, RateLimit, RequestId,
# AccessLog, EarlyAuth, ErrorHandler, RejectNul, in that order, so a write
# refused by EarlyAuth is still rate limited, logged and given a request id,
# and a body is read for the NUL check only once its size has been checked.
app.add_middleware(RejectNulMiddleware)
app.add_middleware(ErrorHandlerMiddleware)
app.add_middleware(EarlyAuthMiddleware)
app.add_middleware(AccessLogMiddleware)
app.add_middleware(RequestIdMiddleware)
app.add_middleware(RateLimitMiddleware, requests_per_minute=300)
app.add_middleware(SecurityHeadersMiddleware)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type", "X-Request-ID"],
    max_age=600,
)


def _printable(value):
    """Return text that can always be written as JSON (a lone surrogate cannot)."""
    if isinstance(value, str):
        return value.encode("utf-8", "replace").decode("utf-8")
    return value if isinstance(value, int | float) else str(value)


def _email_code(err: dict) -> str | None:
    """The code (src/error_codes.py) of an email address that pydantic's
    EmailStr refused, or None for any other error.

    EmailStr reports the reason that email-validator gave, in words only: the
    library has no codes, so its reasons are read here, in the one place, and
    tests/test_error_codes.py checks them against the library itself."""
    reason = (err.get("ctx") or {}).get("reason")
    if err.get("type") != "value_error" or not isinstance(reason, str):
        return None
    reason = reason.lower()
    if "two periods in a row" in reason:
        return error_codes.EMAIL_DOUBLE_DOT
    if "start with a period" in reason or "period immediately before the @" in reason:
        return error_codes.EMAIL_EDGE_DOT
    if "special-use or reserved name" in reason:
        return error_codes.EMAIL_RESERVED
    if "too long" in reason:
        return error_codes.EMAIL_TOO_LONG
    return error_codes.EMAIL_INVALID


@app.exception_handler(RequestValidationError)
async def validation_error(_request: Request, exc: RequestValidationError) -> JSONResponse:
    """Return a 422 naming each field and what is wrong with it, without the
    value sent. An email address refused also gets a code saying why.

    FastAPI's default response repeats every value back (passwords included),
    and fails with a 500 on text it cannot encode."""
    detail = []
    for err in exc.errors():
        entry = {
            "type": err.get("type"),
            "loc": [_printable(part) for part in err.get("loc", ())],
            "msg": _printable(err.get("msg", "")),
        }
        code = _email_code(err)
        if code is not None:
            entry["code"] = code
        detail.append(entry)
    return JSONResponse(status_code=422, content={"detail": detail})


@app.exception_handler(Refusal)
@app.exception_handler(ServiceRefused)
async def refused(_request: Request, exc: Refusal | ServiceRefused) -> JSONResponse:
    """Answer a refusal with its message and, when it has one, its code
    (src/error_codes.py), which is what clients act on."""
    code: str | None = exc.code
    if isinstance(exc, Refusal):
        status, detail, headers = exc.status_code, exc.detail, exc.headers
    else:
        status, detail, headers = exc.status, str(exc), None
    content = {"detail": detail, **({"code": code} if code else {})}
    return JSONResponse(status_code=status, content=content, headers=headers)


@app.exception_handler(PoolTimeout)
async def server_busy(_request: Request, _exc: PoolTimeout) -> JSONResponse:
    """Return a 503 when every database connection of this worker stayed in
    use for 30 s.

    The server is busy, not broken, so the response tells the client that and
    gives a time to retry (Retry-After). Nothing of the request was done."""
    _log.warning("No database connection free for 30 s: answered 503")
    return JSONResponse(
        status_code=503,
        content={
            "detail": "The server is busy. Nothing was changed: try again in a moment.",
            "code": error_codes.SERVER_BUSY,
        },
        headers={"Retry-After": "5"},
    )


_DELETED_MEANWHILE = "This was deleted in the meantime. Nothing was saved."


@app.exception_handler(StaleDataError)
async def deleted_meanwhile(_request: Request, _exc: StaleDataError) -> JSONResponse:
    """Return a 404 when the row a request changes was deleted by another
    request after this one read it (an edit sent while someone deletes the
    item): the update finds no row, and the request is rolled back."""
    return JSONResponse(status_code=404, content={"detail": _DELETED_MEANWHILE})


@app.exception_handler(IntegrityError)
async def missing_row(_request: Request, exc: IntegrityError) -> JSONResponse:
    """Return a 404 when an insert refers to a row deleted after the request
    checked it (a comment sent while its issue is deleted, a sample added
    while its dataset is deleted). Any other integrity error stays a server
    error."""
    if not missing_reference(exc):
        raise exc
    return JSONResponse(status_code=404, content={"detail": _DELETED_MEANWHILE})


@app.get("/api/health", tags=["system"])
async def health():
    return {"status": "ok"}


async def _database_ok() -> None:
    async with engine.connect() as conn:
        await conn.execute(text("SELECT 1"))


async def _readiness() -> dict[str, str]:
    """Each subsystem the API needs: "ok", or "error: <what went wrong>"."""
    checks: dict[str, str] = {}
    for name, probe in (("database", _database_ok), ("redis", redis_ok)):
        try:
            await probe()
            checks[name] = "ok"
        except Exception as exc:  # noqa: BLE001 any failure is reported as this check's result
            checks[name] = f"error: {exc}"
    return checks


@app.get("/api/health/ready", tags=["system"])
async def health_ready():
    """Deep readiness probe: checks DB and Redis connectivity.

    Returns a minimal payload to avoid leaking infrastructure details to
    anonymous callers (e.g. an ALB or any reachable client). For per-check
    diagnostics, hit ``/api/health/ready/detail`` as a superuser.
    """
    if any(v != "ok" for v in (await _readiness()).values()):
        raise HTTPException(status_code=503, detail={"status": "degraded"})
    return {"status": "ready"}


@app.get("/api/health/ready/detail", tags=["system"])
async def health_ready_detail(_user: User = Depends(get_current_superuser)):
    """Per-subsystem readiness diagnostics. Superuser-only."""
    checks = await _readiness()
    if any(v != "ok" for v in checks.values()):
        raise HTTPException(status_code=503, detail={"status": "degraded", "checks": checks})
    return {"status": "ready", "checks": checks}


app.include_router(config_router, prefix="/api")
app.include_router(auth_router, prefix="/api")
app.include_router(org_router, prefix="/api")
app.include_router(ws_router, prefix="/api")
app.include_router(ds_router, prefix="/api")
app.include_router(sample_router, prefix="/api")
app.include_router(media_router, prefix="/api")
app.include_router(annotation_router, prefix="/api")
app.include_router(scan_measure_router, prefix="/api")
app.include_router(adjudication_router, prefix="/api")
app.include_router(label_router, prefix="/api")
app.include_router(review_router, prefix="/api")
app.include_router(final_set_router, prefix="/api")
app.include_router(export_router, prefix="/api")
app.include_router(ai_router, prefix="/api")
app.include_router(tracking_router, prefix="/api")
app.include_router(training_export_router, prefix="/api")
app.include_router(insights_router, prefix="/api")
app.include_router(detection_router, prefix="/api")
app.include_router(segment_router, prefix="/api")
app.include_router(admin_router, prefix="/api")
app.include_router(agreement_router, prefix="/api")
app.include_router(internal_router, prefix="/api")
