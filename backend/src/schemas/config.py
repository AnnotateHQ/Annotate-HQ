"""Deployment settings the browser needs to know (routes/config.py)."""

from pydantic import BaseModel


class AppConfigResponse(BaseModel):
    #: The largest upload accepted, in bytes.
    max_upload_bytes: int
