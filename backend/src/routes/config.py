"""Deployment settings the browser needs to know before it acts."""

from fastapi import APIRouter, Depends

from src.config import settings
from src.dependencies import get_current_user
from src.models.user import User
from src.schemas.config import AppConfigResponse

router = APIRouter(prefix="/config", tags=["system"])


@router.get("", response_model=AppConfigResponse)
async def app_config(_user: User = Depends(get_current_user)) -> dict:
    """Deployment limits the UI has to know up front.

    Authenticated, unlike ``/auth/status``. That one has to be public because
    the login page reads it before anyone has an account; this one's only
    caller is the upload panel, which is already behind the auth guard, so
    there is no reason to widen the unauthenticated surface.

    The panel reads it before an upload starts, so a file the server would
    refuse is rejected at once rather than after an hour of sending. The limit
    is in bytes rather than gigabytes, so the browser compares it directly
    with a File's size and no rounding can make the two sides disagree.
    """
    return {"max_upload_bytes": settings.max_upload_gb * 1024**3}
