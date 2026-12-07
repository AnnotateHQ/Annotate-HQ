import uuid
from datetime import datetime

from sqlalchemy import DateTime, func
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


class Base(DeclarativeBase):
    pass


class TimestampMixin:
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False
    )


class IdMixin:
    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)


# Import all models so SQLAlchemy registers them before mapper configuration
from src.models.adjudication import Adjudication  # noqa: E402, F401
from src.models.annotation import Annotation  # noqa: E402, F401
from src.models.dataset import Dataset  # noqa: E402, F401
from src.models.detection import DetectionRun  # noqa: E402, F401
from src.models.label import Label  # noqa: E402, F401
from src.models.organization import Organization, OrganizationMember  # noqa: E402, F401
from src.models.owed_purge import OwedPurge  # noqa: E402, F401
from src.models.review import Review, ReviewComment  # noqa: E402, F401
from src.models.sample import Sample  # noqa: E402, F401
from src.models.sample_assignment import SampleAssignment  # noqa: E402, F401
from src.models.sample_time_log import SampleTimeLog  # noqa: E402, F401
from src.models.scan_measure import ScanMeasure  # noqa: E402, F401
from src.models.segment import SegmentRun  # noqa: E402, F401
from src.models.status_log import SampleStatusLog  # noqa: E402, F401
from src.models.tracking import TrackedObject, TrackedShape, TrackingRun  # noqa: E402, F401
from src.models.training_export import TrainingExport  # noqa: E402, F401
from src.models.user import User  # noqa: E402, F401
from src.models.workspace import Workspace  # noqa: E402, F401
