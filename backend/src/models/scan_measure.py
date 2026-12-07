"""A measurement made on a CT scan's views: a length, an angle or an ellipse.

Measurements are not annotations: they are not in the final set, the agreement
or the COCO file. Each person's measurements on a sample are saved with their
work (routes/scan_measures.py) and listed in the sample's 3D mask download
(services/scan_export.py).
"""

import uuid
from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, Integer, String, func
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column

from src.models import Base, IdMixin


class ScanMeasure(Base, IdMixin):
    __tablename__ = "scan_measures"

    sample_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("samples.id", ondelete="CASCADE"), nullable=False, index=True
    )
    created_by_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), index=True
    )
    #: "length", "angle" or "ellipse".
    kind: Mapped[str] = mapped_column(String(16), nullable=False)
    #: The view it was made on: None for the axial view, else "coronal" or "sagittal".
    plane: Mapped[str | None] = mapped_column(String(16))
    #: The axial slice, or the side view's row (coronal) or column (sagittal), from 0.
    z: Mapped[int] = mapped_column(Integer, nullable=False)
    #: Points in voxels of that view, column then row: the two ends of a length,
    #: one end, the corner and the other end of an angle, the corners of the box
    #: around an ellipse.
    points: Mapped[list] = mapped_column(JSONB, nullable=False)
    #: Its place in its author's list, in the order they were made.
    position: Mapped[int] = mapped_column(Integer, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
