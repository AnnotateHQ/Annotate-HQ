"""Deleted workspaces whose models are still in the AI service's store.

A workspace's models are removed from the AI service after the workspace is
deleted (sam2_gateway.purge_models_of). When that does not finish (the service
is down or refuses a call), the workspace is kept here and the purge is tried
again later (services/owed_purges.py).
"""

import uuid
from datetime import datetime

from sqlalchemy import DateTime, Integer, func
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import Mapped, mapped_column

from src.models import Base


class OwedPurge(Base):
    __tablename__ = "owed_purges"

    #: The deleted workspace: no foreign key, its row is gone.
    workspace_id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    #: The tries that did not finish.
    tries: Mapped[int] = mapped_column(Integer, server_default="0", nullable=False)
    #: When the next try is due.
    next_try: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
