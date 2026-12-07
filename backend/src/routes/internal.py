"""Endpoints for the stack's own proxy, not for browsers.

nginx refuses outside requests to /api/internal/ (frontend/nginx.conf), and in
production the API's own port is not published, so only nginx reaches these.
"""

from fastapi import APIRouter, Request, Response, status

from src.middleware import bearer_token
from src.services.auth_service import decode_token

router = APIRouter(prefix="/internal", tags=["internal"])


@router.get("/token-check", include_in_schema=False)
async def token_check(request: Request) -> Response:
    """Return 204 if the request has a valid access token, else 401.

    Only the token's signature, type and expiry are checked, without the
    database. nginx calls this (auth_request) before it reads a large request
    body, so a body from someone not signed in is refused unread, and a body
    from a signed-in user is collected by nginx, however slowly it arrives,
    before the API spends a parsing slot on it. The API checks the request
    fully once it arrives."""
    token = bearer_token(request.headers.get("Authorization", ""))
    claims = decode_token(token, expected_type="access") if token else None
    if claims is not None:
        # nginx keeps the account (auth_request_set) to count each account's
        # large bodies on its own as well as all of them together, so that one
        # account sending slowly cannot take every slot.
        return Response(
            status_code=status.HTTP_204_NO_CONTENT,
            headers={"X-AnnotateHQ-Account": str(claims["sub"])},
        )
    return Response(status_code=status.HTTP_401_UNAUTHORIZED)
