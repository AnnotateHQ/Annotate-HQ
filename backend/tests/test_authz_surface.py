"""Every API route must require authentication unless deliberately public.

Walks the app's full route tree (including routers FastAPI >= 0.139 includes
lazily) and asserts each endpoint's dependency graph reaches get_current_user
or get_current_superuser. New endpoints are authenticated by default: adding a
public one means adding it to PUBLIC_ROUTES here, which makes the exception
show up in code review.
"""

from fastapi.routing import APIRoute

from src.main import app

AUTH_DEPENDENCIES = {"get_current_user", "get_current_superuser"}

# Deliberately unauthenticated endpoints, each with a reason:
PUBLIC_ROUTES = {
    "/api/health",  # container liveness probe
    "/api/health/ready",  # orchestrator readiness probe
    "/api/auth/status",  # login page asks whether self-registration is open
    "/api/auth/register",  # entry point, no account yet
    "/api/auth/login",  # entry point, no account yet
    "/api/auth/refresh",  # exchanges the refresh cookie itself
    "/api/auth/logout",  # revokes the refresh cookie; must work even when
    # the access token has expired
    "/api/internal/token-check",  # nginx's own check of a token before a large
    # body; reads the token itself, touches nothing, and nginx refuses it to
    # anyone outside
    "/api/training-exports/{export_id}/file",  # signed link from /link, valid for
    # two minutes; the person it names must still be allowed to download
}


def _iter_api_routes(routes, prefix=""):
    for r in routes:
        if isinstance(r, APIRoute):
            yield prefix + r.path, r
        elif hasattr(r, "original_router"):  # lazy include (FastAPI >= 0.139)
            inner = prefix + getattr(r.include_context, "prefix", "")
            yield from _iter_api_routes(r.original_router.routes, inner)
        elif hasattr(r, "routes"):  # classic APIRouter mount, just in case
            yield from _iter_api_routes(r.routes, prefix)


def _dependency_names(route: APIRoute) -> set[str]:
    names: set[str] = set()
    stack = [route.dependant]
    while stack:
        dep = stack.pop()
        if dep.call is not None and hasattr(dep.call, "__name__"):
            names.add(dep.call.__name__)
        stack.extend(dep.dependencies)
    return names


def test_every_route_is_authenticated_or_deliberately_public():
    seen = []
    unauthenticated = []
    for path, route in _iter_api_routes(app.routes):
        seen.append(path)
        if path in PUBLIC_ROUTES:
            continue
        if not (_dependency_names(route) & AUTH_DEPENDENCIES):
            unauthenticated.append((sorted(route.methods), path))

    # The walk itself must be finding the real surface, not an empty shell.
    assert len(seen) > 50, f"route walk looks broken: only saw {len(seen)} routes"
    assert not unauthenticated, f"routes without auth: {unauthenticated}"


def test_public_allowlist_matches_reality():
    """Every allowlisted path exists: a stale entry would mask a regression."""
    actual = {path for path, _ in _iter_api_routes(app.routes)}
    stale = PUBLIC_ROUTES - actual
    assert not stale, f"PUBLIC_ROUTES entries no longer exist: {stale}"
